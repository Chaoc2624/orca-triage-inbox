// Level-triggered, monotonic-cursor state machine for local.triage-inbox:
// Buckets: working -> review (persistent until reply/complete/snooze) <-> snoozed -> done.
// Core invariants:
// 1. `ackCursor` is strictly monotonic and NEVER cleared on transient working/child/timeout/NO_REPLY/restart.
// 2. A `done` or `snoozed` session NEVER resurrects on unchanged reply text (timestamp/prompt jitter ignored).
// 3. `reconcileSessions` computes an exact `dirty` bit ignoring routine `lastSeenAt` heartbeats (zero idle disk writes).
// 4. Offline records stay anchored for 90 days; offline `done` records >7d compact to minimal anchors.
import type {
  LiveSession,
  NeedsYouItem,
  RawAgentState,
  ReviewBucket,
  ReviewCard,
  SnoozeModeSetting,
  WorkspaceOption
} from './protocol'

export interface AckCursor {
  replyHash: string | null
  /** Preserves legacy unnormalized hash from v1 storage so offline migrated anchors never falsely resurrect. */
  rawReplyHash?: string | null
  turnAt: number
  promptHash?: string | null
}

export interface StoredSnooze {
  mode: 'until_new_reply' | 'until_time'
  snoozedAt: number
  untilAt: number | null
  baselineReplyHash: string | null
  baselineRawReplyHash?: string | null
  baselineTurnAt: number
}

export interface StoredSessionRecord {
  id: string
  bucket: ReviewBucket
  lastRawState: RawAgentState
  lastUpdatedAt: number
  lastReplyHash: string
  workingSinceAt?: number | null
  reviewSinceAt: number | null
  completedAt: number | null
  /** Epoch ms when the user explicitly archived this `done` session out of the main Done list; cleared on new activity. */
  archivedAt?: number | null
  /** Monotonic read/ack cursor; NEVER cleared once set. */
  ackCursor: AckCursor | null
  /** Signature of the last interruption explicitly acknowledged by the user (`markCardDone` / `snoozeCard` / initial seed). */
  ackedInterruptionSig?: string | null
  /** Active snooze policy when bucket === 'snoozed' (also preserved across transient working flickers). */
  snooze?: StoredSnooze | null
  /** Legacy compatibility mirror for inspection/tests. */
  completedTurnAt?: number | null
  completedReplyHash?: string | null
  pendingReplyAt?: number | null
  pendingBaseUpdatedAt?: number | null
  pendingBaseReplyHash?: string | null
  waitingForChildren?: boolean
  waitingChildrenBaseUpdatedAt?: number | null
  waitingChildrenBaseReplyHash?: string | null
  childrenClearedAt?: number | null
  lastPromptHash?: string | null
  lastHumanPromptAt?: number | null
  pendingHumanTurn?: boolean
  agentDelegatedPromptHash?: string | null
  manualReopenAt?: number | null
  /** Optional compact title retained on 90d offline anchors. */
  title?: string
  /** True once an offline >7d done record has been stripped to minimal anchor fields. */
  compacted?: boolean
  lastSeenAt: number
}

export interface PersistedReviewStore {
  version: 2
  bootstrapped: boolean
  migratedFromLegacyV1?: boolean
  records: Record<string, StoredSessionRecord>
}

export type PersistedReviewStoreInput =
  | PersistedReviewStore
  | {
      version: 1 | 2
      bootstrapped: boolean
      records: Record<string, Partial<StoredSessionRecord> & { id: string }>
    }

export interface MigrationStats {
  totalLegacyRecords: number
  reviewKept: number
  reviewCleanedM1Lag: number
  reviewCleanedM2Stale: number
  reviewCleanedM3Offline: number
  workingKept: number
  workingOfflineCleanedM4: number
  doneAnchorKeptM5: number
  protectedNeedsDecision: number
  protectedManualReopen: number
}

export interface ClearNonBlockingOutcome {
  store: PersistedReviewStore
  clearedIds: string[]
  skippedDecisionIds: string[]
  previousRecords: Record<string, StoredSessionRecord | null>
}

export const PRUNE_AFTER_MS = 90 * 24 * 60 * 60 * 1000
export const COMPACT_AFTER_MS = 7 * 24 * 60 * 60 * 1000
export const HEARTBEAT_PERSIST_INTERVAL_MS = 12 * 60 * 60 * 1000
export const STALE_INTERRUPTION_REVIEW_MS = 12 * 60 * 60 * 1000
export const DEFAULT_MIGRATION_STALE_REVIEW_MS = 24 * 60 * 60 * 1000
export const MIGRATION_RESURRECTION_LAG_MS = 10 * 60 * 1000
export const MIGRATION_OFFLINE_STALE_MS = 2 * 60 * 60 * 1000

const QUICK_REPLY_GRACE_MS = 20_000
const CHILD_HANDOFF_GRACE_MS = 45_000
const COLD_AGENT_REPLY_WINDOW_MS = 3 * 60 * 1000
const STALE_DISCOVERY_MS = 10 * 60 * 1000
const TIMESTAMP_JITTER_MS = 5_000

export function emptyStore(): PersistedReviewStore {
  return { version: 2, bootstrapped: false, records: {} }
}

/** Deterministic lightweight FNV-1a hash (kept exported for compatibility and prompt hashing). */
export function hashText(text: string): string {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

/** Returns true when an assistant reply is empty or a silent NO_REPLY sentinel. */
export function isSilentReply(text: string | null | undefined): boolean {
  const trimmed = (text || '').trim()
  if (!trimmed) return true
  return /^NO_REPLY$/i.test(trimmed)
}

/**
 * Normalized assistant reply hash resilient to whitespace jitter and 200-char trailing ellipsis differences.
 * Returns empty string `''` for empty or `NO_REPLY` messages.
 */
export function normalizeReplyHash(text: string | null | undefined): string {
  if (isSilentReply(text)) return ''
  const normalized = (text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?:\.\.\.|…)+$/g, '')
    .trim()
  if (!normalized || /^NO_REPLY$/i.test(normalized)) return ''
  return hashText(normalized)
}

/** Stable signature for a detected session interruption so acknowledged interruptions never resurrect until a new turn/interruption occurs. */
export function interruptionSignature(session: LiveSession): string | null {
  if (!session.interruption) return null
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  return `${session.interruption.kind}|${session.updatedAt || 0}|${normHash}`
}

export function mergeAckCursor(
  prev: AckCursor | null | undefined,
  next: AckCursor | null | undefined
): AckCursor | null {
  if (!next) return prev ? { ...prev } : null
  if (!prev) return { ...next }
  const turnAt = Math.max(prev.turnAt || 0, next.turnAt || 0)
  if ((next.turnAt || 0) >= (prev.turnAt || 0)) {
    return {
      replyHash: next.replyHash || prev.replyHash || null,
      rawReplyHash: next.rawReplyHash || prev.rawReplyHash || null,
      turnAt,
      promptHash: next.promptHash ?? prev.promptHash ?? null
    }
  }
  return {
    replyHash: prev.replyHash || next.replyHash || null,
    rawReplyHash: prev.rawReplyHash || next.rawReplyHash || null,
    turnAt,
    promptHash: prev.promptHash ?? next.promptHash ?? null
  }
}

function makeAckCursorForSession(
  session: LiveSession,
  existing: AckCursor | null | undefined,
  fallbackTurnAt = 0
): AckCursor {
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const rawHash = isSilentReply(session.lastAssistantMessage) ? null : hashText(session.lastAssistantMessage)
  const promptHash = session.prompt?.trim() ? hashText(session.prompt) : null
  const turnAt = session.updatedAt > 0 ? session.updatedAt : fallbackTurnAt
  return mergeAckCursor(existing, {
    replyHash: normHash || null,
    rawReplyHash: rawHash,
    turnAt,
    promptHash
  })!
}

export function normalizeRecord(raw: unknown): StoredSessionRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<StoredSessionRecord> & {
    completedTurnAt?: number | null
    completedReplyHash?: string | null
  }
  if (typeof r.id !== 'string' || !r.id) return null
  const bucket: ReviewBucket =
    r.bucket === 'review' || r.bucket === 'working' || r.bucket === 'snoozed' || r.bucket === 'done'
      ? r.bucket
      : 'done'
  const lastRawState: RawAgentState =
    r.lastRawState === 'working' ||
    r.lastRawState === 'blocked' ||
    r.lastRawState === 'waiting' ||
    r.lastRawState === 'done'
      ? r.lastRawState
      : 'done'

  let ackCursor: AckCursor | null = null
  if (r.ackCursor && typeof r.ackCursor === 'object') {
    ackCursor = {
      replyHash: typeof r.ackCursor.replyHash === 'string' && r.ackCursor.replyHash ? r.ackCursor.replyHash : null,
      rawReplyHash:
        typeof r.ackCursor.rawReplyHash === 'string' && r.ackCursor.rawReplyHash ? r.ackCursor.rawReplyHash : null,
      turnAt: typeof r.ackCursor.turnAt === 'number' && Number.isFinite(r.ackCursor.turnAt) ? r.ackCursor.turnAt : 0,
      promptHash: typeof r.ackCursor.promptHash === 'string' ? r.ackCursor.promptHash : null
    }
  } else if (bucket === 'done' && (r.completedReplyHash || r.completedTurnAt || r.lastReplyHash)) {
    ackCursor = {
      replyHash: r.completedReplyHash || r.lastReplyHash || null,
      rawReplyHash: r.completedReplyHash || r.lastReplyHash || null,
      turnAt: Math.max(r.completedTurnAt || 0, r.lastUpdatedAt || 0),
      promptHash: r.lastPromptHash ?? null
    }
  }

  let snooze: StoredSnooze | null = null
  if (r.snooze && typeof r.snooze === 'object') {
    snooze = {
      mode: r.snooze.mode === 'until_time' ? 'until_time' : 'until_new_reply',
      snoozedAt: typeof r.snooze.snoozedAt === 'number' ? r.snooze.snoozedAt : 0,
      untilAt: typeof r.snooze.untilAt === 'number' ? r.snooze.untilAt : null,
      baselineReplyHash: typeof r.snooze.baselineReplyHash === 'string' ? r.snooze.baselineReplyHash : null,
      baselineRawReplyHash: typeof r.snooze.baselineRawReplyHash === 'string' ? r.snooze.baselineRawReplyHash : null,
      baselineTurnAt: typeof r.snooze.baselineTurnAt === 'number' ? r.snooze.baselineTurnAt : 0
    }
  }

  return {
    id: r.id,
    bucket,
    lastRawState,
    lastUpdatedAt: typeof r.lastUpdatedAt === 'number' && Number.isFinite(r.lastUpdatedAt) ? r.lastUpdatedAt : 0,
    lastReplyHash: typeof r.lastReplyHash === 'string' ? r.lastReplyHash : '',
    workingSinceAt: typeof r.workingSinceAt === 'number' && Number.isFinite(r.workingSinceAt) ? r.workingSinceAt : null,
    reviewSinceAt: typeof r.reviewSinceAt === 'number' ? r.reviewSinceAt : null,
    completedAt: typeof r.completedAt === 'number' ? r.completedAt : null,
    archivedAt:
      typeof r.archivedAt === 'number' && Number.isFinite(r.archivedAt) && r.archivedAt > 0 ? r.archivedAt : null,
    ackCursor,
    ackedInterruptionSig:
      typeof r.ackedInterruptionSig === 'string' && r.ackedInterruptionSig ? r.ackedInterruptionSig : null,
    snooze,
    completedTurnAt: ackCursor?.turnAt ?? (typeof r.completedTurnAt === 'number' ? r.completedTurnAt : null),
    completedReplyHash: ackCursor?.replyHash ?? (typeof r.completedReplyHash === 'string' ? r.completedReplyHash : null),
    pendingReplyAt: typeof r.pendingReplyAt === 'number' ? r.pendingReplyAt : null,
    pendingBaseUpdatedAt: typeof r.pendingBaseUpdatedAt === 'number' ? r.pendingBaseUpdatedAt : null,
    pendingBaseReplyHash: typeof r.pendingBaseReplyHash === 'string' ? r.pendingBaseReplyHash : null,
    waitingForChildren: Boolean(r.waitingForChildren),
    waitingChildrenBaseUpdatedAt:
      typeof r.waitingChildrenBaseUpdatedAt === 'number' ? r.waitingChildrenBaseUpdatedAt : null,
    waitingChildrenBaseReplyHash:
      typeof r.waitingChildrenBaseReplyHash === 'string' ? r.waitingChildrenBaseReplyHash : null,
    childrenClearedAt: typeof r.childrenClearedAt === 'number' ? r.childrenClearedAt : null,
    lastPromptHash: typeof r.lastPromptHash === 'string' ? r.lastPromptHash : null,
    lastHumanPromptAt:
      typeof r.lastHumanPromptAt === 'number' && Number.isFinite(r.lastHumanPromptAt) ? r.lastHumanPromptAt : null,
    pendingHumanTurn: Boolean(r.pendingHumanTurn),
    agentDelegatedPromptHash: typeof r.agentDelegatedPromptHash === 'string' ? r.agentDelegatedPromptHash : null,
    manualReopenAt: typeof r.manualReopenAt === 'number' ? r.manualReopenAt : null,
    ...(typeof r.title === 'string' && r.title ? { title: r.title } : {}),
    ...(r.compacted ? { compacted: true } : {}),
    lastSeenAt: typeof r.lastSeenAt === 'number' && Number.isFinite(r.lastSeenAt) ? r.lastSeenAt : 0
  }
}

export function normalizeStore(raw: unknown): PersistedReviewStore {
  if (!raw || typeof raw !== 'object') return emptyStore()
  const v = raw as {
    version?: number
    bootstrapped?: boolean
    migratedFromLegacyV1?: boolean
    records?: Record<string, unknown>
  }
  if ((v.version !== 2 && v.version !== 1) || !v.records || typeof v.records !== 'object') {
    return emptyStore()
  }
  const records: Record<string, StoredSessionRecord> = {}
  for (const [id, rec] of Object.entries(v.records)) {
    const norm = normalizeRecord(rec)
    if (norm) records[id] = norm
  }
  return {
    version: 2,
    bootstrapped: Boolean(v.bootstrapped),
    ...(v.migratedFromLegacyV1 ? { migratedFromLegacyV1: true } : {}),
    records
  }
}

export function compactReply(text: string, maxLen = 140): string {
  const cleaned = (text || '')
    .replace(/```[\s\S]*?```/g, ' [代码段] ')
    .replace(/```[\s\S]*$/g, ' [代码段] ')
    .replace(/\[([^\]]+)\]\(<[^>\n]+>\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/<[^>]*\/[^>]*>/g, '')
    .replace(/[#>*_`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}...` : cleaned
}

const ENVELOPE_PREFIX_RE = /^[─—–━-]{2,}\s*From:/i
const ENVELOPE_SINGLE_LINE_RE = /^[─—–━-]{2,}\s*From:[^\r\n]*?[─—–━-]{2,}/i
const ENVELOPE_MULTI_LINE_RE = /^[─—–━-]{2,}\s*From:(?:[^\r\n]*\r?\n){1,3}[^\r\n]*?[─—–━-]{2,}/i
const DECORATIVE_RULE_LINE_RE = /^[─—–━=_*]{2,}$/
const ENVELOPE_META_LINE_RE =
  /^(?:From|To|ID|Message[- ]?ID|Thread|Thread[- ]?ID|Task|Task[- ]?ID|Dispatch|Dispatch[- ]?ID|Run|Run[- ]?ID|Outcome|Status|Type|Files[- ]?modified|Report[- ]?path)\s*:/i
const ENVELOPE_FOOTER_LINE_RE =
  /^(?:(?:Reply with|Respond with|Use)\s*:|orca\s+orchestration\b|\[?(?:End of message|Automated notification)\]?$)/i
const PURE_INTERNAL_STATUS_RE =
  /^(?:ok|okay|done|ack|acked|succeeded|failed|completed|finished|ping|pong|heartbeat|status|worker_done|merge_ready|handoff|no_reply|hi|hello|test|re)$/i
const INTERNAL_HANDLE_TOKEN_RE =
  /\b(?:(?:chat:)?orca_session_id:[a-f0-9-]+|structworker_[a-f0-9-]+|dispatch:[a-z0-9_-]+|run:run_[a-z0-9_-]+|run_[a-z0-9_-]+|task_[a-z0-9_-]+|ctx_[a-z0-9_-]+|msg_[a-z0-9_-]+|bot:[^\s()]+)\b/gi

function normalizeMailCandidate(text: string, maxLen: number, stripRePrefix = false): string {
  let candidate = (text || '').trim()
  if (!candidate) return ''
  if (stripRePrefix) {
    candidate = candidate.replace(/^(?:(?:Re|Fwd|Fw)\s*[:：]\s*)+/i, '').trim()
  }
  const cleaned = compactReply(candidate, maxLen)
  if (!cleaned) return ''
  const core = cleaned.replace(/^(?:(?:Re|Fwd|Fw)\s*[:：]\s*)+/i, '').trim()
  if (!core || PURE_INTERNAL_STATUS_RE.test(core)) return ''
  const withoutHandles = core
    .replace(INTERNAL_HANDLE_TOKEN_RE, '')
    .replace(/[\s()[\]{}<>:：,，.。;；!！?？\-_─—–━/|]+/g, '')
  if (!withoutHandles) return ''
  return cleaned
}

/**
 * Cleans user prompt text for the card's `问：` preview line.
 * Strips Orca inter-agent mail envelopes (`──── From: ... ────`, including `—`/`-` variants and multiline/truncated forms),
 * extracts meaningful body text (or readable `Subject:`), and returns `''` for pure internal mail notifications.
 */
export function cleanPromptPreview(prompt: string | null | undefined, maxLen = 100): string {
  const raw = (prompt || '').trim()
  if (!raw) return ''
  if (!ENVELOPE_PREFIX_RE.test(raw)) {
    return compactReply(raw, maxLen)
  }

  let rest = raw
  let strippedAnyClosed = false
  for (let i = 0; i < 3 && ENVELOPE_PREFIX_RE.test(rest); i += 1) {
    const match = rest.match(ENVELOPE_SINGLE_LINE_RE) ?? rest.match(ENVELOPE_MULTI_LINE_RE)
    if (match) {
      strippedAnyClosed = true
      rest = rest.slice(match[0].length).trimStart()
      continue
    }
    // Truncated/unclosed envelope header: if single-line it is pure header noise; if multiline drop header line and inspect remaining lines.
    const nl = rest.indexOf('\n')
    if (nl < 0) return ''
    rest = rest.slice(nl + 1).trimStart()
    strippedAnyClosed = true
  }

  if (!strippedAnyClosed || !rest) return ''

  const lines = rest.split(/\r?\n/)
  let subjectCandidate = ''
  const bodyLines: string[] = []

  if (lines.length === 1) {
    const single = lines[0]
      .replace(/\s*[─—–━-]{2,}\s*$/, '')
      .replace(/\s*(?:Reply with|Respond with)\s*:\s*orca\s+orchestration[\s\S]*$/i, '')
      .replace(/\s+(?:ID|Message[- ]?ID|Thread|Task|Dispatch|Run|Outcome)\s*:\s*\S+/gi, '')
      .trim()
    const subjMatch = single.match(/^Subject\s*:\s*(.*)$/i)
    if (subjMatch) {
      subjectCandidate = subjMatch[1].trim()
    } else if (!ENVELOPE_META_LINE_RE.test(single) && !ENVELOPE_FOOTER_LINE_RE.test(single)) {
      bodyLines.push(single)
    }
  } else {
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (DECORATIVE_RULE_LINE_RE.test(trimmed)) continue
      const subjMatch = trimmed.match(/^Subject\s*:\s*(.*)$/i)
      if (subjMatch) {
        if (!subjectCandidate) subjectCandidate = subjMatch[1].trim()
        continue
      }
      if (ENVELOPE_META_LINE_RE.test(trimmed) || ENVELOPE_FOOTER_LINE_RE.test(trimmed)) continue
      bodyLines.push(trimmed)
    }
  }

  const bodyText = normalizeMailCandidate(bodyLines.join(' '), maxLen, false)
  if (bodyText) return bodyText
  return normalizeMailCandidate(subjectCandidate, maxLen, true)
}

export function parseHiddenWorkspaces(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function isWorkspaceHidden(workspaceName: string, hiddenWorkspaces: readonly string[]): boolean {
  const target = workspaceName.trim().toLowerCase()
  if (!target) return false
  return hiddenWorkspaces.some((w) => w.trim().toLowerCase() === target)
}

/**
 * Strict level-triggered check for a genuinely NEW assistant reply beyond `cursor`.
 * NEVER resurrects on timestamp or prompt change alone when assistant reply text is unchanged or silent/NO_REPLY.
 */
export function hasGenuineNewReply(
  session: LiveSession,
  normReplyHash: string,
  rawReplyHash: string,
  cursor: AckCursor | null | undefined
): boolean {
  if (!normReplyHash) return false
  if (!cursor) return true
  if (cursor.replyHash && normReplyHash === cursor.replyHash) return false
  if (cursor.rawReplyHash && rawReplyHash && rawReplyHash === cursor.rawReplyHash) return false
  // Also guard if legacy raw hash was stored in `replyHash`.
  if (cursor.replyHash && rawReplyHash && rawReplyHash === cursor.replyHash) return false
  // If both timestamps exist, require turn time to strictly advance past the acknowledged turn.
  if (session.updatedAt > 0 && cursor.turnAt > 0 && session.updatedAt <= cursor.turnAt) {
    return false
  }
  return true
}

function hasReplyTextChanged(
  normReplyHash: string,
  baseReplyHash: string | null | undefined
): boolean {
  return (
    normReplyHash !== '' &&
    baseReplyHash !== null &&
    baseReplyHash !== undefined &&
    normReplyHash !== baseReplyHash
  )
}

export function computeSnoozeUntil(
  mode: SnoozeModeSetting,
  now: number
): { mode: 'until_new_reply' | 'until_time'; untilAt: number | null } {
  if (mode === '2h') {
    return { mode: 'until_time', untilAt: now + 2 * 60 * 60 * 1000 }
  }
  if (mode === 'tomorrow_9am') {
    const d = new Date(now)
    d.setDate(d.getDate() + 1)
    d.setHours(9, 0, 0, 0)
    return { mode: 'until_time', untilAt: d.getTime() }
  }
  return { mode: 'until_new_reply', untilAt: null }
}

function clearPendingFields(): Pick<
  StoredSessionRecord,
  | 'pendingReplyAt'
  | 'pendingBaseUpdatedAt'
  | 'pendingBaseReplyHash'
  | 'waitingForChildren'
  | 'waitingChildrenBaseUpdatedAt'
  | 'waitingChildrenBaseReplyHash'
  | 'childrenClearedAt'
> {
  return {
    pendingReplyAt: null,
    pendingBaseUpdatedAt: null,
    pendingBaseReplyHash: null,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null
  }
}

function compactOfflineDoneRecord(rec: StoredSessionRecord): StoredSessionRecord {
  const anchorCursor =
    rec.ackCursor ??
    ({
      replyHash: rec.completedReplyHash || rec.lastReplyHash || null,
      rawReplyHash: rec.completedReplyHash || rec.lastReplyHash || null,
      turnAt: Math.max(rec.completedTurnAt || 0, rec.lastUpdatedAt || 0),
      promptHash: null
    } satisfies AckCursor)
  return {
    id: rec.id,
    bucket: 'done',
    lastRawState: 'done',
    lastUpdatedAt: rec.lastUpdatedAt,
    lastReplyHash: anchorCursor.replyHash || rec.lastReplyHash || '',
    reviewSinceAt: null,
    completedAt: rec.completedAt ?? (rec.lastUpdatedAt > 0 ? rec.lastUpdatedAt : rec.lastSeenAt),
    ...(rec.archivedAt ? { archivedAt: rec.archivedAt } : {}),
    ...(rec.lastHumanPromptAt ? { lastHumanPromptAt: rec.lastHumanPromptAt } : {}),
    ackCursor: {
      replyHash: anchorCursor.replyHash,
      ...(anchorCursor.rawReplyHash ? { rawReplyHash: anchorCursor.rawReplyHash } : {}),
      turnAt: anchorCursor.turnAt
    },
    ...(rec.ackedInterruptionSig ? { ackedInterruptionSig: rec.ackedInterruptionSig } : {}),
    ...(rec.title ? { title: rec.title } : {}),
    compacted: true,
    lastSeenAt: rec.lastSeenAt
  }
}

function ackCursorEqual(a: AckCursor | null | undefined, b: AckCursor | null | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    (a.replyHash ?? null) === (b.replyHash ?? null) &&
    (a.rawReplyHash ?? null) === (b.rawReplyHash ?? null) &&
    (a.turnAt ?? 0) === (b.turnAt ?? 0) &&
    (a.promptHash ?? null) === (b.promptHash ?? null)
  )
}

function snoozeEqual(a: StoredSnooze | null | undefined, b: StoredSnooze | null | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.mode === b.mode &&
    a.snoozedAt === b.snoozedAt &&
    (a.untilAt ?? null) === (b.untilAt ?? null) &&
    (a.baselineReplyHash ?? null) === (b.baselineReplyHash ?? null) &&
    (a.baselineRawReplyHash ?? null) === (b.baselineRawReplyHash ?? null) &&
    a.baselineTurnAt === b.baselineTurnAt
  )
}

function isRecordSemanticallyEqual(a: StoredSessionRecord, b: StoredSessionRecord): boolean {
  const bothWorking = a.bucket === 'working' && b.bucket === 'working'
  return (
    a.id === b.id &&
    a.bucket === b.bucket &&
    a.lastRawState === b.lastRawState &&
    (bothWorking || a.lastUpdatedAt === b.lastUpdatedAt) &&
    (bothWorking || a.lastReplyHash === b.lastReplyHash) &&
    (a.workingSinceAt ?? null) === (b.workingSinceAt ?? null) &&
    (a.reviewSinceAt ?? null) === (b.reviewSinceAt ?? null) &&
    (a.completedAt ?? null) === (b.completedAt ?? null) &&
    (a.archivedAt ?? null) === (b.archivedAt ?? null) &&
    ackCursorEqual(a.ackCursor, b.ackCursor) &&
    (a.ackedInterruptionSig ?? null) === (b.ackedInterruptionSig ?? null) &&
    snoozeEqual(a.snooze, b.snooze) &&
    (a.pendingReplyAt ?? null) === (b.pendingReplyAt ?? null) &&
    (a.pendingBaseUpdatedAt ?? null) === (b.pendingBaseUpdatedAt ?? null) &&
    (a.pendingBaseReplyHash ?? null) === (b.pendingBaseReplyHash ?? null) &&
    Boolean(a.waitingForChildren) === Boolean(b.waitingForChildren) &&
    (a.waitingChildrenBaseUpdatedAt ?? null) === (b.waitingChildrenBaseUpdatedAt ?? null) &&
    (a.waitingChildrenBaseReplyHash ?? null) === (b.waitingChildrenBaseReplyHash ?? null) &&
    (a.childrenClearedAt ?? null) === (b.childrenClearedAt ?? null) &&
    (a.lastPromptHash ?? null) === (b.lastPromptHash ?? null) &&
    (a.lastHumanPromptAt ?? null) === (b.lastHumanPromptAt ?? null) &&
    Boolean(a.pendingHumanTurn) === Boolean(b.pendingHumanTurn) &&
    (a.agentDelegatedPromptHash ?? null) === (b.agentDelegatedPromptHash ?? null) &&
    (a.manualReopenAt ?? null) === (b.manualReopenAt ?? null) &&
    (a.title ?? '') === (b.title ?? '') &&
    Boolean(a.compacted) === Boolean(b.compacted)
  )
}

function computeHumanTurnTracking(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  now: number
): {
  promptHash: string | null
  humanPromptAt: number | null
  pendingHumanTurn: boolean
  agentDelegatedPromptHash: string | null
  manualReopenAt: number | null
  promptChanged: boolean
} {
  const promptText = (s.prompt || '').trim()
  const promptHash = promptText ? hashText(promptText) : (old?.lastPromptHash ?? null)
  const promptChanged = Boolean(old?.lastPromptHash && promptHash && old.lastPromptHash !== promptHash)
  const isMailPrompt = Boolean(s.promptMailType)
  const isWorkerPrompt = Boolean(s.isDispatchedWorkerPrompt)
  const persistedDelegatedPrompt = Boolean(
    !promptChanged && old?.agentDelegatedPromptHash && promptHash && old.agentDelegatedPromptHash === promptHash
  )
  const isAgentDelegatedPrompt = Boolean(s.isAgentLaunchedDelegation) || persistedDelegatedPrompt
  let humanPromptAt = old?.lastHumanPromptAt ?? null
  let pendingHumanTurn = Boolean(old?.pendingHumanTurn && humanPromptAt !== null)
  const manualReopenAt = old?.manualReopenAt ?? null

  if (isAgentDelegatedPrompt && !promptChanged && !manualReopenAt) {
    pendingHumanTurn = false
    humanPromptAt = null
  }

  if (promptText && !isMailPrompt && !isWorkerPrompt && !isAgentDelegatedPrompt) {
    const repeatFastTurn =
      Boolean(old) &&
      old!.lastRawState === 'done' &&
      s.rawState === 'done' &&
      s.updatedAt - (old?.lastUpdatedAt ?? 0) > TIMESTAMP_JITTER_MS &&
      !isSilentReply(s.lastAssistantMessage)
    if (s.rawState === 'working') {
      const started = s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : now
      if (humanPromptAt === null || started > humanPromptAt || promptChanged) {
        humanPromptAt = started
      }
      pendingHumanTurn = true
    } else if (promptChanged || repeatFastTurn) {
      const turnTs = s.updatedAt > 0 ? s.updatedAt : now
      if (humanPromptAt === null || turnTs > humanPromptAt) {
        humanPromptAt = turnTs
      }
      pendingHumanTurn = true
    }
  }
  return {
    promptHash,
    humanPromptAt,
    pendingHumanTurn,
    agentDelegatedPromptHash: isAgentDelegatedPrompt ? promptHash : null,
    manualReopenAt,
    promptChanged
  }
}

/**
 * Determines whether a finished (`done`) turn is owned by another live Bot/coordinator
 * (so the Bot/coordinator reviews it rather than pushing a duplicate card to the user's review queue).
 */
export function isAgentReviewedTurn(
  s: LiveSession,
  lastHumanPromptAt: number | null,
  pendingHumanTurn = false,
  manualReopenAt: number | null = null,
  persistedAgentDelegatedPrompt = false
): boolean {
  const outReplyAt = s.lastOutgoingAgentReplyAt ?? 0
  const inDelegAt = s.lastIncomingDelegationAt ?? 0
  const humanAt = lastHumanPromptAt ?? 0
  const isActualBot = Boolean(s.isBotChat ?? s.botName)

  if (manualReopenAt && manualReopenAt >= Math.max(s.updatedAt, outReplyAt, inDelegAt)) {
    return false
  }

  const sentReplyThisTurn =
    outReplyAt > 0 &&
    (humanAt > 0
      ? outReplyAt >= humanAt
      : s.updatedAt > 0
        ? s.updatedAt >= outReplyAt - 5_000 && s.updatedAt - outReplyAt <= COLD_AGENT_REPLY_WINDOW_MS
        : false)

  const hasInterleavedDelegation = humanAt > 0 && inDelegAt > humanAt
  if (pendingHumanTurn && humanAt > 0) {
    if (!isActualBot && sentReplyThisTurn && !hasInterleavedDelegation) {
      return true
    }
    return false
  }

  if (
    s.hasLiveParent ||
    s.isSupervisedWorker ||
    s.isAgentLaunchedDelegation ||
    persistedAgentDelegatedPrompt ||
    s.promptMailFromRunId ||
    s.isDispatchedWorkerPrompt
  ) {
    return true
  }

  if (isActualBot) {
    return Boolean(s.lastOutgoingAgentReplyToIsBot && sentReplyThisTurn)
  }

  if (sentReplyThisTurn) return true

  const mailType = (s.promptMailType || '').toLowerCase()
  if (mailType) {
    if (mailType === 'question' || mailType === 'handoff' || mailType === 'directive' || mailType === 'dispatch') {
      if (humanAt <= Math.max(inDelegAt, outReplyAt, s.updatedAt)) {
        return true
      }
    }
    const latestUpstreamAt = Math.max(inDelegAt, outReplyAt)
    if (latestUpstreamAt > 0 && latestUpstreamAt >= humanAt) {
      return true
    }
  }

  return false
}

export interface ReconcileOptions {
  now: number
  seedExistingDoneOnFirstRun: boolean
}

export interface ReconcileResult {
  store: PersistedReviewStore
  newlyInReview: LiveSession[]
  /** True ONLY when semantic state changed (ignores routine lastSeenAt heartbeats < 12h). */
  dirty: boolean
}

function shouldRestoreSnoozeOrDone(
  s: LiveSession,
  old: StoredSessionRecord,
  normHash: string,
  rawHash: string,
  now: number
): 'snoozed' | 'done' | null {
  // Check manual reopen overriding ackCursor.
  const ackTurn = old.ackCursor?.turnAt ?? 0
  const hasNewerManualReopen = Boolean(old.manualReopenAt && old.manualReopenAt > ackTurn)

  // If a valid snooze was carried across a transient working flicker and neither timed out nor received a new reply:
  if (old.snooze) {
    const snoozeExpired =
      old.snooze.mode === 'until_time' && old.snooze.untilAt != null && now >= old.snooze.untilAt
    const snoozeCursor: AckCursor = {
      replyHash: old.snooze.baselineReplyHash,
      rawReplyHash: old.snooze.baselineRawReplyHash ?? null,
      turnAt: old.snooze.baselineTurnAt
    }
    const gotNewSinceSnooze = hasGenuineNewReply(s, normHash, rawHash, snoozeCursor)
    if (!snoozeExpired && !gotNewSinceSnooze) {
      return 'snoozed'
    }
    return null
  }

  // Monotonic ackCursor invariant: if an acknowledged cursor exists and no genuinely new reply arrived,
  // converge strictly back to `done` (prevents working flickers, 45s child timeout, and NO_REPLY resurrection).
  if (old.ackCursor && !hasNewerManualReopen && !hasGenuineNewReply(s, normHash, rawHash, old.ackCursor)) {
    return 'done'
  }

  return null
}

export function reconcileSessions(
  prevInput: PersistedReviewStoreInput,
  sessions: readonly LiveSession[],
  options: ReconcileOptions
): ReconcileResult {
  const prev = normalizeStore(prevInput)
  const nextRecords: Record<string, StoredSessionRecord> = {}
  const liveIds = new Set<string>()
  const newlyInReview: LiveSession[] = []
  const isFirstRun = !prev.bootstrapped
  let dirty = false

  for (const s of sessions) {
    liveIds.add(s.id)
    const old = prev.records[s.id]
    const normHash = normalizeReplyHash(s.lastAssistantMessage)
    const rawHash = isSilentReply(s.lastAssistantMessage) ? '' : hashText(s.lastAssistantMessage)
    const activeChildren = s.activeChildCount ?? 0
    const { promptHash, humanPromptAt, pendingHumanTurn, agentDelegatedPromptHash, manualReopenAt, promptChanged } =
      computeHumanTurnTracking(s, old, options.now)
    const promptMeta = {
      lastPromptHash: promptHash,
      lastHumanPromptAt: humanPromptAt,
      pendingHumanTurn,
      agentDelegatedPromptHash,
      manualReopenAt
    }
    const preservedCursor = old?.ackCursor ? { ...old.ackCursor } : null
    const preservedAckedInterruptionSig = old?.ackedInterruptionSig ?? null
    const curInterruptionSig = interruptionSignature(s)
    const hasUnackedInterruption = Boolean(
      curInterruptionSig && preservedAckedInterruptionSig !== curInterruptionSig
    )
    const preservedArchivedAt = old?.archivedAt ?? null
    const baseTitle = (s.title || '').trim() || old?.title
    let record: StoredSessionRecord

    // Rule A: Blocked / waiting ALWAYS needs human decision immediately (clears snooze & archive, preserves ackCursor).
    if (s.rawState === 'blocked' || s.rawState === 'waiting') {
      const enteredReview = !old || old.bucket !== 'review'
      record = {
        id: s.id,
        bucket: 'review',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: normHash,
        workingSinceAt: null,
        reviewSinceAt: old?.bucket === 'review' ? (old.reviewSinceAt ?? options.now) : options.now,
        completedAt: null,
        archivedAt: null,
        ackCursor: preservedCursor,
        ackedInterruptionSig: preservedAckedInterruptionSig,
        snooze: null,
        completedTurnAt: preservedCursor?.turnAt ?? null,
        completedReplyHash: preservedCursor?.replyHash ?? null,
        ...clearPendingFields(),
        ...promptMeta,
        ...(baseTitle ? { title: baseTitle } : {}),
        lastSeenAt: options.now
      }
      if (enteredReview && !isFirstRun) newlyInReview.push(s)
      nextRecords[s.id] = record
      continue
    }

    // Rule B: Actively running OR still waiting on live children -> ALWAYS `working`
    // CRITICAL: NEVER clear `ackCursor` or `snooze` during transient working states!
    if (s.rawState === 'working' || activeChildren > 0) {
      const waitingOnly = s.rawState !== 'working' && activeChildren > 0
      const hasNewHumanInput =
        s.rawState === 'working' &&
        Boolean((s.prompt || '').trim()) &&
        !s.promptMailType &&
        !s.isDispatchedWorkerPrompt &&
        !agentDelegatedPromptHash &&
        (promptChanged ||
          Boolean(s.stateStartedAt && s.stateStartedAt > (preservedArchivedAt ?? 0)) ||
          !old?.lastPromptHash)
      const stableWorkingSinceAt =
        old?.bucket === 'working' && old.workingSinceAt && old.workingSinceAt > 0
          ? old.workingSinceAt
          : s.stateStartedAt && s.stateStartedAt > 0
            ? s.stateStartedAt
            : s.updatedAt > 0
              ? s.updatedAt
              : options.now
      record = {
        id: s.id,
        bucket: 'working',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: normHash,
        workingSinceAt: stableWorkingSinceAt,
        reviewSinceAt: old?.reviewSinceAt ?? null,
        completedAt: null,
        archivedAt: hasNewHumanInput ? null : preservedArchivedAt,
        ackCursor: preservedCursor,
        ackedInterruptionSig: preservedAckedInterruptionSig,
        snooze: old?.snooze ? { ...old.snooze } : null,
        completedTurnAt: preservedCursor?.turnAt ?? null,
        completedReplyHash: preservedCursor?.replyHash ?? null,
        pendingReplyAt: null,
        pendingBaseUpdatedAt: null,
        pendingBaseReplyHash: null,
        waitingForChildren: waitingOnly,
        waitingChildrenBaseUpdatedAt: waitingOnly ? s.updatedAt : null,
        waitingChildrenBaseReplyHash: waitingOnly ? normHash : null,
        childrenClearedAt: null,
        ...promptMeta,
        ...(baseTitle ? { title: baseTitle } : {}),
        lastSeenAt: options.now
      }
      nextRecords[s.id] = record
      continue
    }

    // From here on: s.rawState === 'done' AND activeChildren === 0.

    // Rule C: Subordinate worker or Bot/upstream-delegated turn -> reviewed by its Bot/coordinator.
    // EXCEPTION: An abnormally interrupted subordinate worker MUST surface in `review` until the user explicitly completes or resumes it!
    if (
      !hasUnackedInterruption &&
      isAgentReviewedTurn(s, humanPromptAt, pendingHumanTurn, manualReopenAt, Boolean(agentDelegatedPromptHash))
    ) {
      const cursor = makeAckCursorForSession(s, preservedCursor, options.now)
      record = {
        id: s.id,
        bucket: 'done',
        lastRawState: 'done',
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: normHash,
        workingSinceAt: null,
        reviewSinceAt: null,
        completedAt: old?.completedAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
        archivedAt: preservedArchivedAt,
        ackCursor: cursor,
        ackedInterruptionSig: curInterruptionSig ?? preservedAckedInterruptionSig,
        snooze: null,
        completedTurnAt: cursor.turnAt,
        completedReplyHash: cursor.replyHash,
        ...clearPendingFields(),
        ...promptMeta,
        pendingHumanTurn: false,
        ...(baseTitle ? { title: baseTitle } : {}),
        lastSeenAt: options.now
      }
      nextRecords[s.id] = record
      continue
    }

    if (!old) {
      const isStaleHistoricalRediscovery =
        options.seedExistingDoneOnFirstRun && s.updatedAt > 0 && options.now - s.updatedAt > STALE_DISCOVERY_MS
      if (
        (isFirstRun && options.seedExistingDoneOnFirstRun) ||
        (!normHash && !hasUnackedInterruption) ||
        isStaleHistoricalRediscovery
      ) {
        const cursor = makeAckCursorForSession(s, null, options.now)
        record = {
          id: s.id,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: null,
          completedAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          ackCursor: cursor,
          ackedInterruptionSig: curInterruptionSig,
          snooze: null,
          completedTurnAt: cursor.turnAt,
          completedReplyHash: cursor.replyHash,
          ...clearPendingFields(),
          ...promptMeta,
          pendingHumanTurn: false,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      } else {
        record = {
          id: s.id,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedAt: null,
          ackCursor: null,
          ackedInterruptionSig: null,
          snooze: null,
          completedTurnAt: null,
          completedReplyHash: null,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
        if (!isFirstRun) newlyInReview.push(s)
      }
    } else if (old.bucket === 'done') {
      const effectiveCursor: AckCursor = old.ackCursor ?? {
        replyHash: old.completedReplyHash || old.lastReplyHash || null,
        rawReplyHash: old.completedReplyHash || old.lastReplyHash || null,
        turnAt: Math.max(old.completedTurnAt || 0, old.lastUpdatedAt || 0),
        promptHash: old.lastPromptHash ?? null
      }
      if (hasGenuineNewReply(s, normHash, rawHash, effectiveCursor) || hasUnackedInterruption) {
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedAt: null,
          archivedAt: null,
          ackCursor: effectiveCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          completedTurnAt: effectiveCursor.turnAt,
          completedReplyHash: effectiveCursor.replyHash,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          compacted: false,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      } else {
        record = {
          ...old,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          archivedAt: preservedArchivedAt,
          ackCursor: effectiveCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          compacted: false,
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'snoozed') {
      const snooze = old.snooze
      const snoozeExpired =
        Boolean(snooze && snooze.mode === 'until_time' && snooze.untilAt != null && options.now >= snooze.untilAt)
      const snoozeCursor: AckCursor | null = snooze
        ? {
            replyHash: snooze.baselineReplyHash,
            rawReplyHash: snooze.baselineRawReplyHash ?? null,
            turnAt: snooze.baselineTurnAt
          }
        : preservedCursor
      const gotNewReply = hasGenuineNewReply(s, normHash, rawHash, snoozeCursor)
      if (!snooze || snoozeExpired || gotNewReply || hasUnackedInterruption) {
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: options.now,
          completedAt: null,
          archivedAt: null,
          ackCursor: preservedCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      } else {
        record = {
          ...old,
          bucket: 'snoozed',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          archivedAt: null,
          ackCursor: preservedCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'working') {
      if (old.waitingForChildren) {
        const gotFinalReply = hasReplyTextChanged(normHash, old.waitingChildrenBaseReplyHash)
        const clearedAt = old.childrenClearedAt ?? options.now
        if (gotFinalReply || hasUnackedInterruption) {
          const fallback = hasUnackedInterruption
            ? null
            : shouldRestoreSnoozeOrDone(s, old, normHash, rawHash, options.now)
          if (fallback === 'done' || fallback === 'snoozed') {
            record = {
              ...old,
              bucket: fallback,
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: null,
              completedAt: fallback === 'done' ? (old.completedAt ?? options.now) : null,
              archivedAt: fallback === 'done' ? preservedArchivedAt : null,
              ackCursor: preservedCursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: fallback === 'snoozed' ? old.snooze ?? null : null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
          } else {
            record = {
              ...old,
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: options.now,
              completedAt: null,
              archivedAt: null,
              ackCursor: preservedCursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
            newlyInReview.push(s)
          }
        } else if (options.now - clearedAt < CHILD_HANDOFF_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'done',
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            childrenClearedAt: clearedAt,
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else {
          // Child handoff grace expired without a new reply: respect monotonic ackCursor / snooze!
          const fallback = shouldRestoreSnoozeOrDone(s, old, normHash, rawHash, options.now)
          if (fallback === 'done' || fallback === 'snoozed' || !normHash) {
            const targetBucket: ReviewBucket = fallback ?? 'done'
            const cursor =
              targetBucket === 'done' ? makeAckCursorForSession(s, preservedCursor, options.now) : preservedCursor
            record = {
              ...old,
              bucket: targetBucket,
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: null,
              completedAt: targetBucket === 'done' ? (old.completedAt ?? options.now) : null,
              archivedAt: targetBucket === 'done' ? preservedArchivedAt : null,
              ackCursor: cursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: targetBucket === 'snoozed' ? old.snooze ?? null : null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
          } else {
            record = {
              ...old,
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
              completedAt: null,
              archivedAt: null,
              ackCursor: preservedCursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
            newlyInReview.push(s)
          }
        }
      } else if (old.pendingReplyAt != null) {
        const gotNewReply = hasReplyTextChanged(normHash, old.pendingBaseReplyHash)
        const gotNewInterruption = Boolean(
          hasUnackedInterruption &&
            (s.updatedAt > (old.pendingBaseUpdatedAt ?? 0) ||
              (normHash !== '' && normHash !== (old.pendingBaseReplyHash ?? '')))
        )
        if (gotNewReply || gotNewInterruption) {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: options.now,
            completedAt: null,
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (options.now - old.pendingReplyAt < QUICK_REPLY_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'working',
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else {
          // Quick-reply grace expired without a new reply: restore review quietly without duplicate notification.
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        }
      } else {
        // Real working -> done transition (zero active children):
        // Abnormally interrupted turns ALWAYS enter `review` so users can immediately click Resume.
        const fallback = hasUnackedInterruption
          ? null
          : shouldRestoreSnoozeOrDone(s, old, normHash, rawHash, options.now)
        if (fallback === 'done' || fallback === 'snoozed') {
          record = {
            ...old,
            bucket: fallback,
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: null,
            completedAt: fallback === 'done' ? (old.completedAt ?? options.now) : null,
            archivedAt: fallback === 'done' ? preservedArchivedAt : null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: fallback === 'snoozed' ? old.snooze ?? null : null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else if (!normHash && !hasUnackedInterruption) {
          // Silent / NO_REPLY completion without any non-empty message does not create a review card.
          const cursor = makeAckCursorForSession(s, preservedCursor, options.now)
          record = {
            ...old,
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: '',
            reviewSinceAt: null,
            completedAt: old.completedAt ?? options.now,
            archivedAt: preservedArchivedAt,
            ackCursor: cursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: options.now,
            completedAt: null,
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        }
      }
    } else {
      // Already in `review`: stay in `review` until explicit complete, snooze, or user reply.
      // Auto-cleanup guard for stale historical records falsely pushed into `review` by v0.6.5 interruption detection:
      // when a `review` record no longer carries an interruption, is older than 12h, was never manually reopened,
      // and has `completedAt === null`, converge it back to `done` if its current reply was already acknowledged by
      // `ackCursor`, is empty/silent, or entered `review` long after the turn (>10m resurrection lag).
      const isStaleUninterruptedReview =
        !s.interruption &&
        s.updatedAt > 0 &&
        options.now - s.updatedAt > STALE_INTERRUPTION_REVIEW_MS &&
        !old.manualReopenAt &&
        old.completedAt === null
      const alreadyAckedByCursor = Boolean(old.ackCursor && !hasGenuineNewReply(s, normHash, rawHash, old.ackCursor))
      const resurrectedLongAfterTurn = Boolean(
        old.reviewSinceAt != null && s.updatedAt > 0 && old.reviewSinceAt - s.updatedAt > MIGRATION_RESURRECTION_LAG_MS
      )
      if (isStaleUninterruptedReview && (alreadyAckedByCursor || !normHash || resurrectedLongAfterTurn)) {
        const cursor = makeAckCursorForSession(s, preservedCursor, options.now)
        record = {
          ...old,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash || old.lastReplyHash,
          workingSinceAt: null,
          reviewSinceAt: null,
          completedAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          archivedAt: preservedArchivedAt,
          ackCursor: cursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          completedTurnAt: cursor.turnAt,
          completedReplyHash: cursor.replyHash,
          ...clearPendingFields(),
          ...promptMeta,
          pendingHumanTurn: false,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      } else {
        const replyChanged = normHash !== '' && normHash !== old.lastReplyHash
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash || old.lastReplyHash,
          reviewSinceAt: replyChanged ? options.now : (old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now)),
          archivedAt: null,
          ackCursor: preservedCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      }
    }

    // Preserve previous `lastSeenAt` when no semantic change occurred and heartbeat < 12h so `dirty` stays false.
    if (old && isRecordSemanticallyEqual(old, record)) {
      if (options.now - old.lastSeenAt < HEARTBEAT_PERSIST_INTERVAL_MS) {
        record.lastSeenAt = old.lastSeenAt
      } else {
        dirty = true
      }
    } else {
      dirty = true
    }

    nextRecords[s.id] = record
  }

  for (const [id, rec] of Object.entries(prev.records)) {
    if (liveIds.has(id)) continue
    const age = options.now - rec.lastSeenAt
    if (age > PRUNE_AFTER_MS) {
      dirty = true
      continue
    }
    if (rec.bucket === 'done' && age > COMPACT_AFTER_MS && !rec.compacted) {
      nextRecords[id] = compactOfflineDoneRecord(rec)
      dirty = true
    } else {
      nextRecords[id] = rec
    }
  }

  const nextBootstrapped = prev.bootstrapped || sessions.length > 0
  if (nextBootstrapped !== prev.bootstrapped) dirty = true

  return {
    store: {
      version: 2,
      bootstrapped: nextBootstrapped,
      ...(prev.migratedFromLegacyV1 ? { migratedFromLegacyV1: true } : {}),
      records: nextRecords
    },
    newlyInReview,
    dirty
  }
}

export function markCardDone(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const cursor = makeAckCursorForSession(session, existing?.ackCursor, now)
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: session.id,
    bucket: 'done',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: normHash || existing?.lastReplyHash || '',
    workingSinceAt: null,
    reviewSinceAt: null,
    completedAt: now,
    archivedAt: null,
    ackCursor: cursor,
    ackedInterruptionSig: interruptionSignature(session) ?? existing?.ackedInterruptionSig ?? null,
    snooze: null,
    completedTurnAt: cursor.turnAt,
    completedReplyHash: cursor.replyHash,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: existing?.lastHumanPromptAt ?? (existing?.pendingHumanTurn ? now : null),
    pendingHumanTurn: false,
    manualReopenAt: null,
    title: session.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: nextRecord
    }
  }
}

export function snoozeCard(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  mode: SnoozeModeSetting,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const rawHash = isSilentReply(session.lastAssistantMessage) ? null : hashText(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const schedule = computeSnoozeUntil(mode, now)
  const snooze: StoredSnooze = {
    mode: schedule.mode,
    snoozedAt: now,
    untilAt: schedule.untilAt,
    baselineReplyHash: normHash || existing?.lastReplyHash || null,
    baselineRawReplyHash: rawHash,
    baselineTurnAt: Math.max(session.updatedAt || 0, existing?.lastUpdatedAt || 0)
  }
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: session.id,
    bucket: 'snoozed',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: normHash || existing?.lastReplyHash || '',
    workingSinceAt: null,
    reviewSinceAt: existing?.reviewSinceAt ?? null,
    completedAt: null,
    archivedAt: null,
    ackCursor: existing?.ackCursor ? { ...existing.ackCursor } : null,
    ackedInterruptionSig: interruptionSignature(session) ?? existing?.ackedInterruptionSig ?? null,
    snooze,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    manualReopenAt: null,
    title: session.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: nextRecord
    }
  }
}

export function unsnoozeCard(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  return reopenCardToReview(prevInput, session, now)
}

export function reopenCardToReview(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: session.id,
    bucket: 'review',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: normHash || existing?.lastReplyHash || '',
    workingSinceAt: null,
    reviewSinceAt: now,
    completedAt: null,
    archivedAt: null,
    // Keep monotonic ackCursor intact; `manualReopenAt > ackCursor.turnAt` authorizes review state.
    ackCursor: existing?.ackCursor ? { ...existing.ackCursor } : null,
    ackedInterruptionSig: null,
    snooze: null,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    manualReopenAt: now,
    title: session.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: nextRecord
    }
  }
}

/**
 * Optimistically moves a session to `working` after quick-reply while preserving
 * both the monotonic `ackCursor` and pre-reply hash so stale polls never bounce it back.
 */
export function markCardWorking(
  prevInput: PersistedReviewStore,
  originalSession: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const baseReplyHash = normalizeReplyHash(originalSession.lastAssistantMessage)
  const existing = prev.records[originalSession.id]
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: originalSession.id,
    bucket: 'working',
    lastRawState: 'working',
    lastUpdatedAt: now,
    lastReplyHash: baseReplyHash,
    workingSinceAt: now,
    reviewSinceAt: existing?.reviewSinceAt ?? null,
    completedAt: null,
    archivedAt: null,
    ackCursor: existing?.ackCursor ? { ...existing.ackCursor } : null,
    ackedInterruptionSig: null,
    snooze: null,
    pendingReplyAt: now,
    pendingBaseUpdatedAt: originalSession.updatedAt,
    pendingBaseReplyHash: baseReplyHash,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null,
    lastPromptHash: originalSession.prompt?.trim() ? hashText(originalSession.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    agentDelegatedPromptHash: null,
    manualReopenAt: null,
    title: originalSession.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [originalSession.id]: nextRecord
    }
  }
}

/**
 * Explicitly archives a `done` session out of the main Done list while keeping its monotonic `ackCursor`.
 * Automatically cleared when the session receives a genuine new human message or new assistant reply.
 */
export function archiveCard(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.records[sessionId]
  if (!existing || existing.bucket !== 'done') return prev
  if (existing.archivedAt && existing.archivedAt > 0) return prev
  return {
    ...prev,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        archivedAt: now,
        lastSeenAt: Math.max(existing.lastSeenAt || 0, now)
      }
    }
  }
}

/** Restores an archived `done` session back into the main Done list. */
export function unarchiveCard(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.records[sessionId]
  if (!existing || !existing.archivedAt) return prev
  return {
    ...prev,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        archivedAt: null,
        lastSeenAt: Math.max(existing.lastSeenAt || 0, now)
      }
    }
  }
}

/**
 * Batch-archives visible non-blocking `review` sessions to `done` with monotonic `ackCursor`.
 * Safety rail: ALWAYS skips `blocked` / `waiting` (needsDecision) sessions.
 */
export function clearNonBlockingCards(
  prevInput: PersistedReviewStore,
  sessions: readonly LiveSession[],
  targetSessionIds: readonly string[],
  now: number
): ClearNonBlockingOutcome {
  let store = normalizeStore(prevInput)
  const targetSet = new Set(targetSessionIds)
  const clearedIds: string[] = []
  const skippedDecisionIds: string[] = []
  const previousRecords: Record<string, StoredSessionRecord | null> = {}

  for (const s of sessions) {
    if (!targetSet.has(s.id)) continue
    const rec = store.records[s.id]
    const bucket: ReviewBucket = rec
      ? rec.bucket
      : s.rawState === 'working' || (s.activeChildCount ?? 0) > 0
        ? 'working'
        : 'review'
    if (bucket !== 'review') continue
    if (s.rawState === 'blocked' || s.rawState === 'waiting') {
      skippedDecisionIds.push(s.id)
      continue
    }
    previousRecords[s.id] = rec ? { ...rec, ackCursor: rec.ackCursor ? { ...rec.ackCursor } : null, snooze: rec.snooze ? { ...rec.snooze } : null } : null
    store = markCardDone(store, s, now)
    clearedIds.push(s.id)
  }

  return { store, clearedIds, skippedDecisionIds, previousRecords }
}

/** Losslessly restores records captured before `clearNonBlockingCards`. */
export function undoClearCards(
  prevInput: PersistedReviewStore,
  previousRecords: Record<string, StoredSessionRecord | null>
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const nextRecords: Record<string, StoredSessionRecord> = { ...prev.records }
  for (const [id, snapshot] of Object.entries(previousRecords)) {
    if (snapshot === null) {
      delete nextRecords[id]
    } else {
      nextRecords[id] = {
        ...snapshot,
        ackCursor: snapshot.ackCursor ? { ...snapshot.ackCursor } : null,
        snooze: snapshot.snooze ? { ...snapshot.snooze } : null
      }
    }
  }
  return {
    ...prev,
    records: nextRecords
  }
}

/**
 * One-time read-only migration from legacy `ahang008.review-board` v1 store into v2 store.
 * Implements Phase 1 verified rules:
 * - Hard protections P1 (blocked/waiting), P2 (live working/activeChildren), P3 (recent manual reopen)
 * - Cleanup M1 (resurrection lag > 10m), M2 (stale > 24h), M3 (offline stale > 2h or non-human),
 *   M4 (offline working -> done), M5 (100% preserve done anchors with monotonic ackCursor).
 */
export function migrateLegacyV1Store(
  legacyRaw: unknown,
  liveSessions: readonly LiveSession[],
  now: number,
  staleReviewMs = DEFAULT_MIGRATION_STALE_REVIEW_MS
): { store: PersistedReviewStore; stats: MigrationStats } {
  const stats: MigrationStats = {
    totalLegacyRecords: 0,
    reviewKept: 0,
    reviewCleanedM1Lag: 0,
    reviewCleanedM2Stale: 0,
    reviewCleanedM3Offline: 0,
    workingKept: 0,
    workingOfflineCleanedM4: 0,
    doneAnchorKeptM5: 0,
    protectedNeedsDecision: 0,
    protectedManualReopen: 0
  }

  const unwrap = (raw: unknown): Record<string, unknown> | null => {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    if (obj['review-store-v1'] && typeof obj['review-store-v1'] === 'object') {
      return obj['review-store-v1'] as Record<string, unknown>
    }
    return obj
  }

  const legacyStore = unwrap(legacyRaw)
  const legacyRecordsObj =
    legacyStore && legacyStore.records && typeof legacyStore.records === 'object'
      ? (legacyStore.records as Record<string, unknown>)
      : null

  if (!legacyRecordsObj) {
    return {
      store: { version: 2, bootstrapped: false, migratedFromLegacyV1: true, records: {} },
      stats
    }
  }

  const bare = (id: string): string =>
    id.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase()

  const liveById = new Map<string, LiveSession>()
  for (const s of liveSessions) {
    liveById.set(s.id, s)
    liveById.set(bare(s.id), s)
  }

  const nextRecords: Record<string, StoredSessionRecord> = {}

  for (const [key, rawRec] of Object.entries(legacyRecordsObj)) {
    const rec = normalizeRecord(rawRec)
    if (!rec) continue
    stats.totalLegacyRecords += 1
    const live = liveById.get(rec.id) ?? liveById.get(bare(rec.id))
    const isLive = Boolean(live)
    const liveUpdatedAt = live?.updatedAt ?? 0
    const effUpdatedAt = Math.max(liveUpdatedAt, rec.lastUpdatedAt || 0)
    const liveNormHash = live ? normalizeReplyHash(live.lastAssistantMessage) : ''
    const liveRawHash = live && !isSilentReply(live.lastAssistantMessage) ? hashText(live.lastAssistantMessage) : ''
    const baseCursor: AckCursor = {
      replyHash: liveNormHash || rec.completedReplyHash || rec.lastReplyHash || null,
      rawReplyHash: liveRawHash || rec.completedReplyHash || rec.lastReplyHash || null,
      turnAt: Math.max(rec.completedTurnAt || 0, effUpdatedAt),
      promptHash: (live?.prompt?.trim() ? hashText(live.prompt) : rec.lastPromptHash) ?? null
    }
    const title = live?.title || rec.title

    // P1: live blocked/waiting always stays in review.
    if (live && (live.rawState === 'blocked' || live.rawState === 'waiting')) {
      stats.protectedNeedsDecision += 1
      stats.reviewKept += 1
      nextRecords[rec.id] = {
        ...rec,
        bucket: 'review',
        lastRawState: live.rawState,
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: liveNormHash || rec.lastReplyHash,
        reviewSinceAt: rec.reviewSinceAt ?? now,
        completedAt: null,
        ackCursor: rec.ackCursor ?? null,
        snooze: null,
        ...(title ? { title } : {}),
        lastSeenAt: now
      }
      continue
    }

    // P2: live working or activeChildren stays working.
    if (rec.bucket === 'working' || (live && (live.rawState === 'working' || (live.activeChildCount ?? 0) > 0))) {
      if (isLive) {
        stats.workingKept += 1
        nextRecords[rec.id] = {
          ...rec,
          bucket: 'working',
          lastRawState: live?.rawState ?? rec.lastRawState,
          lastUpdatedAt: effUpdatedAt,
          lastReplyHash: liveNormHash || rec.lastReplyHash,
          ackCursor: rec.ackCursor ?? null,
          snooze: null,
          ...(title ? { title } : {}),
          lastSeenAt: now
        }
      } else {
        // M4: offline working -> archive as done with ackCursor so reopening later never falsely triggers review.
        stats.workingOfflineCleanedM4 += 1
        const archived: StoredSessionRecord = {
          ...rec,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: effUpdatedAt,
          lastReplyHash: baseCursor.replyHash || '',
          reviewSinceAt: null,
          completedAt: effUpdatedAt > 0 ? effUpdatedAt : now,
          ackCursor: baseCursor,
          snooze: null,
          ...clearPendingFields(),
          pendingHumanTurn: false,
          ...(title ? { title } : {}),
          lastSeenAt: rec.lastSeenAt || now
        }
        nextRecords[rec.id] =
          now - archived.lastSeenAt > COMPACT_AFTER_MS ? compactOfflineDoneRecord(archived) : archived
      }
      continue
    }

    // M5: legacy done records 100% preserved as done anchors.
    if (rec.bucket === 'done') {
      stats.doneAnchorKeptM5 += 1
      const doneRec: StoredSessionRecord = {
        ...rec,
        bucket: 'done',
        lastRawState: 'done',
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: baseCursor.replyHash || rec.lastReplyHash,
        reviewSinceAt: null,
        completedAt: rec.completedAt ?? (effUpdatedAt > 0 ? effUpdatedAt : now),
        ackCursor: baseCursor,
        snooze: null,
        ...clearPendingFields(),
        pendingHumanTurn: false,
        ...(title ? { title } : {}),
        lastSeenAt: isLive ? now : rec.lastSeenAt || now
      }
      nextRecords[rec.id] =
        !isLive && now - doneRec.lastSeenAt > COMPACT_AFTER_MS ? compactOfflineDoneRecord(doneRec) : doneRec
      continue
    }

    // Legacy `review` record evaluation (P3 -> M1 -> M2 -> M3 -> keep).
    const recentManualReopen = rec.manualReopenAt != null && now - rec.manualReopenAt <= staleReviewMs
    if (recentManualReopen) {
      stats.protectedManualReopen += 1
      stats.reviewKept += 1
      nextRecords[rec.id] = {
        ...rec,
        bucket: 'review',
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: liveNormHash || rec.lastReplyHash,
        snooze: null,
        ...(title ? { title } : {}),
        lastSeenAt: isLive ? now : rec.lastSeenAt || now
      }
      continue
    }

    const lagMs = rec.reviewSinceAt != null && effUpdatedAt > 0 ? rec.reviewSinceAt - effUpdatedAt : 0
    const isLagResurrection = lagMs > MIGRATION_RESURRECTION_LAG_MS
    const isStaleReview = effUpdatedAt > 0 && now - effUpdatedAt > staleReviewMs
    const isOfflineZombie =
      !isLive && (now - Math.max(effUpdatedAt, rec.lastSeenAt || 0) > MIGRATION_OFFLINE_STALE_MS || !rec.pendingHumanTurn)

    if (isLagResurrection || isStaleReview || isOfflineZombie) {
      if (isLagResurrection) stats.reviewCleanedM1Lag += 1
      else if (isStaleReview) stats.reviewCleanedM2Stale += 1
      else stats.reviewCleanedM3Offline += 1

      const cleaned: StoredSessionRecord = {
        ...rec,
        bucket: 'done',
        lastRawState: 'done',
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: baseCursor.replyHash || '',
        reviewSinceAt: null,
        completedAt: effUpdatedAt > 0 ? effUpdatedAt : now,
        ackCursor: baseCursor,
        snooze: null,
        completedTurnAt: baseCursor.turnAt,
        completedReplyHash: baseCursor.replyHash,
        ...clearPendingFields(),
        pendingHumanTurn: false,
        manualReopenAt: null,
        ...(title ? { title } : {}),
        lastSeenAt: isLive ? now : rec.lastSeenAt || now
      }
      nextRecords[rec.id] =
        !isLive && now - cleaned.lastSeenAt > COMPACT_AFTER_MS ? compactOfflineDoneRecord(cleaned) : cleaned
      continue
    }

    // Recent genuine review card: keep!
    stats.reviewKept += 1
    nextRecords[key] = {
      ...rec,
      bucket: 'review',
      lastRawState: live?.rawState ?? rec.lastRawState,
      lastUpdatedAt: effUpdatedAt,
      lastReplyHash: liveNormHash || rec.lastReplyHash,
      snooze: null,
      ...(title ? { title } : {}),
      lastSeenAt: isLive ? now : rec.lastSeenAt || now
    }
  }

  return {
    store: {
      version: 2,
      bootstrapped: true,
      migratedFromLegacyV1: true,
      records: nextRecords
    },
    stats
  }
}

function bareId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

export function buildCards(
  store: PersistedReviewStore,
  sessions: readonly LiveSession[],
  hiddenWorkspaces: readonly string[],
  needsYouItems: readonly NeedsYouItem[] = []
): {
  cards: ReviewCard[]
  archivedCards: ReviewCard[]
  workspaces: WorkspaceOption[]
  counts: { review: number; needsDecision: number; working: number; snoozed: number; done: number }
} {
  const cards: ReviewCard[] = []
  const archivedCards: ReviewCard[] = []
  const wsMap = new Map<string, WorkspaceOption>()
  const sessionByBareId = new Map<string, LiveSession>()
  const derivedChildrenByParentBare = new Map<string, LiveSession[]>()
  for (const s of sessions) {
    sessionByBareId.set(bareId(s.id), s)
  }
  for (const s of sessions) {
    if (!s.parentSessionId) continue
    const pb = bareId(s.parentSessionId)
    if (!pb || pb === bareId(s.id)) continue
    const isActiveChild =
      s.rawState === 'working' || s.rawState === 'blocked' || s.rawState === 'waiting' || (s.activeChildCount ?? 0) > 0
    if (!isActiveChild) continue
    const list = derivedChildrenByParentBare.get(pb) ?? []
    list.push(s)
    derivedChildrenByParentBare.set(pb, list)
  }

  const needsYouChatIds = new Set<string>()
  const seenItemIds = new Set<string>()
  for (const item of needsYouItems) {
    if (!item?.id || seenItemIds.has(item.id)) continue
    if (isWorkspaceHidden(item.botName, hiddenWorkspaces)) continue
    seenItemIds.add(item.id)

    const linkedChatBare = bareId(item.chatId)
    if (linkedChatBare) needsYouChatIds.add(linkedChatBare)
    const matchedSession = linkedChatBare ? sessionByBareId.get(linkedChatBare) : undefined
    const primaryQuestion = item.questions[0]?.prompt || item.questionSummary || ''
    const previewSource = primaryQuestion || item.context || ''

    cards.push({
      id: item.id,
      kind: 'item',
      agent: matchedSession?.agent || 'antigravity',
      rawState: 'waiting',
      bucket: 'review',
      needsDecision: true,
      activeChildCount: 0,
      waitingForChildren: false,
      worktreeId: matchedSession?.worktreeId || `bot:${item.botName}`,
      workspace: item.botName,
      repo: 'Bots',
      paneKey: matchedSession?.paneKey || '',
      isBotChat: true,
      ...(matchedSession?.isHomeChat ? { isHomeChat: true } : {}),
      ...(matchedSession?.taskSteps && matchedSession.taskSteps.length > 0
        ? { taskSteps: matchedSession.taskSteps }
        : {}),
      botName: item.botName,
      title: item.title,
      replyPreview: compactReply(previewSource, 160),
      ...(item.number > 0 ? { itemNumber: item.number } : {}),
      ...(item.uid ? { itemUid: item.uid } : {}),
      ...(item.chatId ? { itemChatId: item.chatId } : {}),
      ...(item.chatTitle ? { itemChatTitle: item.chatTitle } : {}),
      ...(item.context ? { itemContext: item.context } : {}),
      itemQuestions: item.questions,
      itemVersion: item.version,
      updatedAt: item.updatedAt,
      reviewSinceAt: item.updatedAt,
      completedAt: null,
      snooze: null
    })

    const ws = wsMap.get(item.botName) ?? {
      name: item.botName,
      repo: 'Bots',
      reviewCount: 0,
      workingCount: 0,
      snoozedCount: 0
    }
    ws.reviewCount += 1
    wsMap.set(item.botName, ws)
  }

  for (const s of sessions) {
    if (isWorkspaceHidden(s.workspace, hiddenWorkspaces)) continue
    const rec = store.records[s.id]
    const activeChildCount = s.activeChildCount ?? 0
    const bucket: ReviewBucket = rec
      ? rec.bucket
      : s.rawState === 'working' || activeChildCount > 0
        ? 'working'
        : 'review'
    // Deduplicate: when a Bot's chat already has an active pinned `Needs you` decision card in `review`,
    // avoid rendering a duplicate session card for the exact same chat in the `review` tab.
    if (bucket === 'review' && needsYouChatIds.has(bareId(s.id))) {
      continue
    }
    // Keep `done` focused on top-level human/Bot conversations: hide completed subordinate dispatched workers
    // that were never directly taken over by a human (they still show under their parent while `working`).
    const hadHumanInteraction =
      Boolean(rec?.pendingHumanTurn) ||
      Boolean(rec?.lastHumanPromptAt && rec.lastHumanPromptAt > 0) ||
      Boolean(rec?.manualReopenAt && rec.manualReopenAt > 0)
    const isCompletedSubordinateWorker =
      bucket === 'done' &&
      !s.isBotChat &&
      !hadHumanInteraction &&
      !s.interruption &&
      Boolean(s.hasLiveParent || s.isDispatchedWorkerPrompt || s.isSupervisedWorker)
    if (isCompletedSubordinateWorker) {
      continue
    }
    const needsDecision = s.rawState === 'blocked' || s.rawState === 'waiting'
    const waitingForChildren = bucket === 'working' && (activeChildCount > 0 || Boolean(rec?.waitingForChildren))
    const delegatedReviewerName =
      bucket === 'working' && !rec?.pendingHumanTurn ? s.delegatedReviewerName : undefined
    const normHash = normalizeReplyHash(s.lastAssistantMessage)
    const promptPreview = cleanPromptPreview(s.prompt, 100)
    const parentSess = s.parentSessionId ? sessionByBareId.get(bareId(s.parentSessionId)) : undefined
    const resolvedParentId = parentSess?.id
    const resolvedParentTitle =
      s.parentSessionTitle || (parentSess ? parentSess.botName || parentSess.title || parentSess.workspace : undefined)
    const childCandidates = new Map<string, LiveSession>()
    for (const cid of s.activeChildSessionIds ?? []) {
      const hit = sessionByBareId.get(bareId(cid))
      if (hit && bareId(hit.id) !== bareId(s.id)) childCandidates.set(hit.id, hit)
    }
    for (const derived of derivedChildrenByParentBare.get(bareId(s.id)) ?? []) {
      if (bareId(derived.id) !== bareId(s.id)) childCandidates.set(derived.id, derived)
    }
    const childSessionIds =
      childCandidates.size > 0
        ? [...childCandidates.values()]
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .map((c) => c.id)
        : undefined

    const workingPhase =
      bucket === 'working'
        ? waitingForChildren && s.rawState !== 'working'
          ? ('waiting_children' as const)
          : s.activeToolName
            ? ('executing' as const)
            : ('thinking' as const)
        : undefined

    const isArchivedDone = bucket === 'done' && Boolean(rec?.archivedAt && rec.archivedAt > 0)
    const card: ReviewCard = {
      id: s.id,
      kind: s.kind,
      agent: s.agent,
      rawState: s.rawState,
      bucket,
      needsDecision,
      activeChildCount,
      waitingForChildren,
      ...(workingPhase ? { workingPhase } : {}),
      ...(bucket === 'working' && s.activeToolName ? { activeToolName: s.activeToolName } : {}),
      ...(needsDecision && s.pendingQuestions && s.pendingQuestions.length > 0
        ? { pendingQuestions: s.pendingQuestions }
        : {}),
      ...(s.taskSteps && s.taskSteps.length > 0 ? { taskSteps: s.taskSteps } : {}),
      ...(bucket !== 'working' && s.interruption ? { interruption: s.interruption } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
      ...(resolvedParentId ? { parentSessionId: resolvedParentId } : {}),
      ...(resolvedParentTitle && resolvedParentId ? { parentSessionTitle: resolvedParentTitle } : {}),
      ...(childSessionIds ? { childSessionIds } : {}),
      worktreeId: s.worktreeId,
      workspace: s.workspace,
      repo: s.repo,
      paneKey: s.paneKey,
      ...(s.isBotChat ? { isBotChat: true } : {}),
      ...(s.isHomeChat ? { isHomeChat: true } : {}),
      ...(s.botName ? { botName: s.botName } : {}),
      title: s.title || s.workspace || '未命名对话',
      replyPreview: compactReply(s.lastAssistantMessage),
      ...(promptPreview ? { promptPreview } : {}),
      ...(normHash ? { replyHash: normHash } : {}),
      updatedAt: s.updatedAt,
      workingSinceAt:
        bucket === 'working'
          ? (rec?.workingSinceAt ??
              (s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : s.updatedAt > 0 ? s.updatedAt : null))
          : null,
      reviewSinceAt: rec?.reviewSinceAt ?? null,
      completedAt: rec?.completedAt ?? null,
      ...(isArchivedDone ? { archivedAt: rec!.archivedAt } : {}),
      snooze:
        bucket === 'snoozed' && rec?.snooze
          ? {
              mode: rec.snooze.mode,
              snoozedAt: rec.snooze.snoozedAt,
              untilAt: rec.snooze.untilAt
            }
          : null
    }
    if (isArchivedDone) {
      archivedCards.push(card)
    } else {
      cards.push(card)
    }

    const ws = wsMap.get(s.workspace) ?? {
      name: s.workspace,
      repo: s.repo,
      reviewCount: 0,
      workingCount: 0,
      snoozedCount: 0
    }
    if (bucket === 'review') ws.reviewCount += 1
    if (bucket === 'working') ws.workingCount += 1
    if (bucket === 'snoozed') ws.snoozedCount += 1
    wsMap.set(s.workspace, ws)
  }

  const compareWorkingStable = (a: ReviewCard, b: ReviewCard): number => {
    const aTs = a.workingSinceAt ?? a.updatedAt ?? 0
    const bTs = b.workingSinceAt ?? b.updatedAt ?? 0
    if (bTs !== aTs) return bTs - aTs
    return a.id.localeCompare(b.id)
  }

  const sortWorkingTopologically = (workingList: ReviewCard[]): ReviewCard[] => {
    if (workingList.length <= 1) return workingList
    const byBare = new Map<string, ReviewCard>()
    for (const c of workingList) {
      byBare.set(bareId(c.id), c)
    }
    const childrenByParent = new Map<string, ReviewCard[]>()
    const roots: ReviewCard[] = []
    for (const c of workingList) {
      const pb = c.parentSessionId ? bareId(c.parentSessionId) : ''
      if (pb && pb !== bareId(c.id) && byBare.has(pb)) {
        const list = childrenByParent.get(pb) ?? []
        list.push(c)
        childrenByParent.set(pb, list)
      } else {
        roots.push(c)
      }
    }
    roots.sort(compareWorkingStable)
    for (const list of childrenByParent.values()) {
      list.sort(compareWorkingStable)
    }

    const ordered: ReviewCard[] = []
    const visited = new Set<string>()
    const visit = (card: ReviewCard): void => {
      const key = bareId(card.id)
      if (visited.has(key)) return
      visited.add(key)
      ordered.push(card)
      for (const child of childrenByParent.get(key) ?? []) {
        visit(child)
      }
    }
    for (const r of roots) visit(r)
    const remaining = workingList.filter((c) => !visited.has(bareId(c.id))).sort(compareWorkingStable)
    for (const rem of remaining) visit(rem)
    return ordered
  }

  const workingCardsSorted = sortWorkingTopologically(cards.filter((c) => c.bucket === 'working'))
  const otherCards = cards.filter((c) => c.bucket !== 'working')
  otherCards.sort((a, b) => {
    if (a.bucket === 'review' && b.bucket === 'review') {
      const aIsItem = a.kind === 'item'
      const bIsItem = b.kind === 'item'
      if (aIsItem !== bIsItem) {
        return aIsItem ? -1 : 1
      }
      if (a.needsDecision !== b.needsDecision) {
        return a.needsDecision ? -1 : 1
      }
      return (b.reviewSinceAt ?? b.updatedAt) - (a.reviewSinceAt ?? a.updatedAt)
    }
    if (a.bucket === 'snoozed' && b.bucket === 'snoozed') {
      const aUntil = a.snooze?.untilAt ?? Number.MAX_SAFE_INTEGER
      const bUntil = b.snooze?.untilAt ?? Number.MAX_SAFE_INTEGER
      if (aUntil !== bUntil) return aUntil - bUntil
      return b.updatedAt - a.updatedAt
    }
    return b.updatedAt - a.updatedAt
  })

  // Keep global bucket order deterministic: review -> working -> snoozed -> done.
  const orderedCards = [
    ...otherCards.filter((c) => c.bucket === 'review'),
    ...workingCardsSorted,
    ...otherCards.filter((c) => c.bucket === 'snoozed'),
    ...otherCards.filter((c) => c.bucket === 'done')
  ]

  const workspaces = [...wsMap.values()].sort((a, b) => {
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount
    if (b.snoozedCount !== a.snoozedCount) return b.snoozedCount - a.snoozedCount
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  const counts = { review: 0, needsDecision: 0, working: 0, snoozed: 0, done: 0 }
  for (const c of orderedCards) {
    counts[c.bucket] += 1
    if (c.bucket === 'review' && c.needsDecision) counts.needsDecision += 1
  }

  archivedCards.sort(
    (a, b) => (b.archivedAt ?? b.completedAt ?? b.updatedAt) - (a.archivedAt ?? a.completedAt ?? a.updatedAt)
  )

  return { cards: orderedCards, archivedCards, workspaces, counts }
}
