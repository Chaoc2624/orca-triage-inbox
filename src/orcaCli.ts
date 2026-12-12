// Local Orca CLI adapter for dual-track session collection (fast agent-list + slow worktree-ps + conditional slim --full orchestration),
// authoritative Bot topic titles & Home Chat resolution, native chat tab/bot focus, reply reading, and quick replies.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import type {
  LiveSession,
  NeedsYouItem,
  NeedsYouQuestion,
  NeedsYouQuestionOption,
  RawAgentState,
  SessionInterruption,
  TaskStepItem,
  TaskStepStatus
} from './protocol'
import type { BotCatalogRow } from './commandRoom'
import type { TranscriptMessage } from './titler'

export interface FocusNativeChatOptions {
  initialDelayMs?: number
}

export interface ListSessionsOptions {
  /** 'fast' runs ONLY `agent list --json` and overlays cached hierarchy; 'slow' refreshes `worktree ps` + conditional orchestration. */
  track?: 'fast' | 'slow'
  /** Force fetching orchestration commands (inbox/worker-list/run-list) even if no active working/mail session is seen. */
  forceOrchestration?: boolean
}

export interface OrcaCliAdapter {
  listSessions(options?: ListSessionsOptions): Promise<LiveSession[]>
  listNeedsYouItems(): Promise<NeedsYouItem[]>
  answerNeedsYouItem(
    item: NeedsYouItem,
    answer: string
  ): Promise<{ ok: boolean; via?: 'handoff' | 'agent_send'; message?: string }>
  focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }>
  focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }>
  focusNativeChatTab(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }>
  sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }>
  resumeSession?(session: LiveSession): Promise<{ ok: boolean; via?: 'dispatch' | 'agent_send'; message?: string }>
  readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }>
  listBots?(): Promise<BotCatalogRow[]>
  readSessionTranscript?(sessionId: string): Promise<TranscriptMessage[]>
  renameSessionTitle?(session: Pick<LiveSession, 'id' | 'kind' | 'paneKey' | 'botName'>, title: string): Promise<boolean>
}

export interface BotChatsMeta {
  homeChatId: string | null
  titlesById: ReadonlyMap<string, string>
  fetchedAt: number
}

const ORCA_BUNDLE_ID = 'com.stablyai.orca'
const BOT_META_TTL_MS = 10 * 60 * 1000
const BOT_LIST_TTL_MS = 5 * 60 * 1000
const ITEM_DETAIL_CACHE_MAX = 64
const LAUNCH_PROBE_RECENT_WINDOW_MS = 15 * 60 * 1000
const MAX_LAUNCH_PROBES_PER_POLL = 2

function resolveOrcaExecutable(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const candidates: string[] = []
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'))
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }
  candidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca')

  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

/** Strip structured-session caller tokens so plugin worker CLI calls act as normal local host calls. */
function cleanCliEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_AGENT_SESSION_TOOL_TOKEN
  delete env.ORCA_AGENT_SESSION_ID
  delete env.ORCA_TERMINAL_HANDLE
  delete env.ORCA_AGENT_SESSION_SPAWN_TOKEN
  return env
}

function runOrcaJson(
  args: string[],
  timeoutMs = 15000,
  cwd?: string
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const exe = resolveOrcaExecutable()
  return new Promise((resolve) => {
    execFile(
      exe,
      args,
      { cwd: cwd ?? tmpdir(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: cleanCliEnv() },
      (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: { message?: string } }
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === false) {
                resolve({ ok: false, error: parsed.error?.message || stderr.trim() || 'Orca 命令执行失败' })
                return
              }
              resolve({ ok: true, result: parsed.result })
              return
            }
          } catch {
            // Fall through to error handling.
          }
        }
        if (err) {
          resolve({ ok: false, error: stderr.trim() || err.message || '无法连接 Orca 运行时' })
          return
        }
        resolve({ ok: true, result: null })
      }
    )
  })
}

function normalizeState(raw: unknown): RawAgentState {
  if (raw === 'working' || raw === 'blocked' || raw === 'waiting' || raw === 'done') return raw
  return 'done'
}

export function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

/**
 * Updates cached Bot chat titles (`botMetaCache`) and cached `worktree ps` activity titles in place
 * right after a successful session rename so subsequent fast/slow polls never overwrite the new title with stale cache.
 */
export function syncCachedSessionTitle(
  botMetaCache: Map<string, BotChatsMeta>,
  worktrees: readonly RawPsWorktree[],
  sessionId: string,
  nextTitle: string,
  botName?: string
): void {
  const bare = bareSessionId(sessionId)
  const clean = (nextTitle || '').trim()
  if (!bare || !clean) return

  let updatedBotMeta = false
  for (const [key, meta] of botMetaCache.entries()) {
    const matchesBot = Boolean(botName && key.trim().toLowerCase() === botName.trim().toLowerCase())
    if (meta.titlesById.has(bare) || matchesBot) {
      const nextTitles = new Map(meta.titlesById)
      nextTitles.set(bare, clean)
      botMetaCache.set(key, { ...meta, titlesById: nextTitles })
      updatedBotMeta = true
    }
  }
  if (!updatedBotMeta && botName && botName.trim()) {
    const cleanBot = botName.trim()
    const existing = botMetaCache.get(cleanBot)
    if (existing) {
      const nextTitles = new Map(existing.titlesById)
      nextTitles.set(bare, clean)
      botMetaCache.set(cleanBot, { ...existing, titlesById: nextTitles })
    }
  }

  for (const w of worktrees) {
    for (const a of w.agents ?? []) {
      if (bareSessionId(a.orcaSessionId) === bare) {
        a.activity = { ...(a.activity ?? {}), title: clean }
      }
    }
  }
}

export function formatSessionRef(sessionId: string): string {
  const bare = sessionId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim()
  return `orca_session_id:${bare}`
}

/** Extracts `<orcaSessionId>` from a structured pane key (`structured-agent-session-<uuid>:<convId>`). */
export function extractSessionIdFromPaneKey(paneKey: string | null | undefined): string {
  const m = (paneKey || '').trim().match(/^structured-agent-session-([a-f0-9-]+)(?::|$)/i)
  return m ? m[1].toLowerCase() : ''
}

/** Detects `orca computer click` refusing a chat tab/row whose long title ends with an ellipsis (`…`). */
export function shouldRetryClickWithRestoreWindow(error: string | null | undefined): boolean {
  return Boolean(error && /(?:ellipsis|--restore-window)/i.test(error))
}

/** Detects transient/unclickable AX element errors where another candidate or subsequent retry should be attempted. */
export function shouldFallbackToNextClickCandidate(error: string | null | undefined): boolean {
  return Boolean(error && /(?:no clickable frame|not clickable|offscreen|zero[- ]size|stale element)/i.test(error))
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function findChatElementsInTree(
  treeText: string,
  title: string
): { index: number; via: 'tab' | 'sidebar' }[] {
  const cleanTitle = (title || '').trim()
  if (!cleanTitle || !treeText) return []

  const lines = treeText.split(/\r?\n/)
  const escaped = escapeRegExp(cleanTitle)
  const closePattern = new RegExp(`(?:关闭选项卡|Close tab)\\s+${escaped}\\s*$`, 'i')
  const tabPrefixPattern = new RegExp(`(?:^|\\s)${escaped}\\s+(?:关闭选项卡|Close tab)(?:\\s|$)`, 'i')
  const homeTabPattern = new RegExp(`(?:^|\\s)${escaped},\\s*(?:主聊天|Home Chat)`, 'i')
  const sidebarPattern = new RegExp(`(?:^|\\s|Text:\\s*)${escaped}\\s+-\\s+`)
  const sidebarBarePattern = new RegExp(`(?:^|\\s|Text:\\s*)${escaped}(?:\\s|$|,)`)

  const shortPrefix12 = cleanTitle.length > 14 ? cleanTitle.slice(0, 12) : ''
  const shortPrefix8 = cleanTitle.length > 10 ? cleanTitle.slice(0, 8) : ''
  const escapedShort12 = shortPrefix12 ? escapeRegExp(shortPrefix12) : ''
  const escapedShort8 = shortPrefix8 ? escapeRegExp(shortPrefix8) : ''
  const shortSidebarPattern12 = escapedShort12
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort12}[^\\n]*?(?:…|\\.\\.\\.)?\\s+-\\s+`)
    : null
  const shortSidebarPattern8 = escapedShort8
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort8}[^\\n]*?(?:…|\\.\\.\\.)?\\s+-\\s+`)
    : null
  const shortSidebarBarePattern8 = escapedShort8
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort8}[^\\n]*?(?:…|\\.\\.\\.)(?:\\s|$|,)`)
    : null

  const exactTabs: number[] = []
  const fallbackTabs: number[] = []
  const shortTabs12: number[] = []
  const shortTabs8: number[] = []
  const plainTabs: number[] = []
  const sidebarMatches: number[] = []
  const sidebarBareMatches: number[] = []
  const shortSidebarMatches12: number[] = []
  const shortSidebarMatches8: number[] = []
  const shortSidebarBareMatches8: number[] = []

  for (const line of lines) {
    const tabMatch = line.match(/^\s*(\d+)\s+sortable\s+(.+)$/)
    if (tabMatch) {
      const idx = Number(tabMatch[1])
      const label = tabMatch[2]
      if (closePattern.test(label) || tabPrefixPattern.test(label) || homeTabPattern.test(label)) {
        exactTabs.push(idx)
        continue
      }
      const isTabChrome = /(关闭选项卡|Close tab|主聊天|Home Chat)/i.test(label)
      if (label.includes(cleanTitle) && isTabChrome) {
        fallbackTabs.push(idx)
      } else if (shortPrefix12 && label.includes(shortPrefix12) && isTabChrome) {
        shortTabs12.push(idx)
      } else if (shortPrefix8 && label.includes(shortPrefix8) && isTabChrome) {
        shortTabs8.push(idx)
      } else if (
        label.trim() === cleanTitle ||
        label.trim().startsWith(`${cleanTitle} `) ||
        label.includes(` ${cleanTitle}`)
      ) {
        plainTabs.push(idx)
      }
      continue
    }

    const rowMatch = line.match(/^\s*(\d+)\s+outline row\s+(.+)$/)
    if (rowMatch) {
      const idx = Number(rowMatch[1])
      const label = rowMatch[2]
      if (sidebarPattern.test(label)) {
        sidebarMatches.push(idx)
      } else if (sidebarBarePattern.test(label)) {
        sidebarBareMatches.push(idx)
      } else if (shortSidebarPattern12 && shortSidebarPattern12.test(label)) {
        shortSidebarMatches12.push(idx)
      } else if (shortSidebarPattern8 && shortSidebarPattern8.test(label)) {
        shortSidebarMatches8.push(idx)
      } else if (shortSidebarBarePattern8 && shortSidebarBarePattern8.test(label)) {
        shortSidebarBareMatches8.push(idx)
      }
    }
  }

  const ordered: { index: number; via: 'tab' | 'sidebar' }[] = []
  const seen = new Set<number>()
  const pushAll = (ids: number[], via: 'tab' | 'sidebar'): void => {
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.add(id)
      ordered.push({ index: id, via })
    }
  }

  pushAll(exactTabs, 'tab')
  pushAll(fallbackTabs, 'tab')
  pushAll(shortTabs12, 'tab')
  pushAll(shortTabs8, 'tab')
  pushAll(plainTabs, 'tab')
  pushAll(sidebarMatches, 'sidebar')
  pushAll(sidebarBareMatches, 'sidebar')
  pushAll(shortSidebarMatches12, 'sidebar')
  pushAll(shortSidebarMatches8, 'sidebar')
  pushAll(shortSidebarBareMatches8, 'sidebar')
  return ordered
}

export function findChatElementInTree(
  treeText: string,
  title: string
): { index: number; via: 'tab' | 'sidebar' } | null {
  return findChatElementsInTree(treeText, title)[0] ?? null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type RawAgentRow = {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string
  workspace?: string
  repo?: string
  paneKey?: string
  title?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
}

type RawTerminalRow = {
  handle?: string
  tabId?: string
  leafId?: string
}

type RawPsChild = {
  state?: string
  membership?: string
}

type RawPsAgent = {
  orcaSessionId?: string
  paneKey?: string
  parentPaneKey?: string | null
  state?: string
  interrupted?: boolean | null
  mainAgent?: {
    state?: string | null
    outcome?: string | null
  } | null
  prompt?: string | null
  stateStartedAt?: number | null
  toolName?: string | null
  children?: RawPsChild[]
  activity?: { title?: string | null } | null
}

export type RawPsWorktree = {
  repo?: string | null
  bot?: string | null
  botHome?: boolean | null
  displayName?: string | null
  agents?: RawPsAgent[]
}

export type RawInboxMessage = {
  id?: string
  type?: string
  from_handle?: string | null
  to_handle?: string | null
  thread_id?: string | null
  sender_pane_key?: string | null
  read?: number | boolean | null
  created_at?: string | null
}

export type RawWorkerRow = {
  dispatchId?: string | null
  taskId?: string | null
  runId?: string | null
  workerState?: string | null
  state?: string | null
  dispatchStatus?: string | null
  agentTerminalHandle?: string | null
  terminal?: string | null
  resource?: {
    terminalHandle?: string | null
    endpointIncarnation?: string | null
    originDispatchId?: string | null
    ownerDispatchId?: string | null
    priorOwnerDispatchIds?: string[] | null
  } | null
}

export type RawRunRow = {
  id?: string | null
  objective?: string | null
  coordinator_handle?: string | null
}

type RawBotChatRow = {
  id?: string | null
  title?: string | null
  home?: boolean | null
  closed?: boolean | null
}

type RawBotRow = {
  id?: string | null
  name?: string | null
  paused?: boolean | null
}

export type RawBotItemOption =
  | string
  | {
      label?: string | null
      text?: string | null
      detail?: string | null
      hint?: string | null
    }

export type RawBotItemQuestion = {
  prompt?: string | null
  ask?: string | null
  text?: string | null
  question?: string | null
  options?: RawBotItemOption[] | null
  recommended?: number | null
  multi?: boolean | null
}

export type RawBotItemRow = {
  uid?: string | null
  number?: number | null
  title?: string | null
  description?: string | null
  status?: string | null
  owner?: { botId?: string | null; name?: string | null } | null
  chat?: { id?: string | null; kind?: string | null; title?: string | null } | null
  question?:
    | string
    | (RawBotItemQuestion & {
        comment?: string | null
        context?: string | null
        questions?: RawBotItemQuestion[] | null
      })
    | null
  version?: number | null
  updatedAt?: number | null
  lastActivityAt?: number | null
  createdAt?: number | null
}

export type RawBotItemAsk = {
  context?: string | null
  comment?: string | null
  text?: string | null
  questions?: RawBotItemQuestion[] | null
}

export type RawBotItemEvent = {
  id?: string | null
  kind?: string | null
  actor?: { kind?: string | null; botId?: string | null; chatId?: string | null } | null
  data?: {
    text?: string | null
    from?: string | null
    to?: string | null
    questions?: RawBotItemQuestion[] | null
    ask?: RawBotItemAsk | null
  } | null
  at?: number | null
}

const RECOMMENDED_SUFFIX_RE = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i

export function isNeedsYouStatus(status: string | null | undefined): boolean {
  const norm = (status || '').trim().toLowerCase()
  return norm === 'needs_you' || norm === 'needs-you'
}

function preserveLines(raw: string | null | undefined): string {
  return (raw || '').replace(/\r\n?/g, '\n').trim()
}

function stripRecommendedSuffix(text: string): { text: string; isRecommended: boolean } {
  if (RECOMMENDED_SUFFIX_RE.test(text)) {
    return { text: text.replace(RECOMMENDED_SUFFIX_RE, '').trim(), isRecommended: true }
  }
  return { text: text.trim(), isRecommended: false }
}

function parseQuestionOption(raw: RawBotItemOption): { option: NeedsYouQuestionOption; isRecommended: boolean } | null {
  if (typeof raw === 'string') {
    const trimmed = preserveLines(raw)
    if (!trimmed) return null
    const pipeIdx = trimmed.indexOf('|')
    if (pipeIdx > 0) {
      const labelInfo = stripRecommendedSuffix(trimmed.slice(0, pipeIdx))
      const detailInfo = stripRecommendedSuffix(trimmed.slice(pipeIdx + 1))
      if (!labelInfo.text) return null
      return {
        option: detailInfo.text ? { label: labelInfo.text, detail: detailInfo.text } : { label: labelInfo.text },
        isRecommended: labelInfo.isRecommended || detailInfo.isRecommended
      }
    }
    const labelInfo = stripRecommendedSuffix(trimmed)
    return labelInfo.text ? { option: { label: labelInfo.text }, isRecommended: labelInfo.isRecommended } : null
  }
  if (!raw || typeof raw !== 'object') return null
  const labelInfo = stripRecommendedSuffix(preserveLines(raw.label || raw.text || ''))
  if (!labelInfo.text) return null
  const detailInfo = stripRecommendedSuffix(preserveLines(raw.detail || raw.hint || ''))
  return {
    option: detailInfo.text ? { label: labelInfo.text, detail: detailInfo.text } : { label: labelInfo.text },
    isRecommended: labelInfo.isRecommended || detailInfo.isRecommended
  }
}

function parseSingleQuestion(raw: RawBotItemQuestion | null | undefined): NeedsYouQuestion | null {
  if (!raw || typeof raw !== 'object') return null
  const prompt = preserveLines(raw.prompt || raw.ask || raw.text || raw.question || '')
  const parsedOptions = Array.isArray(raw.options)
    ? raw.options
        .map(parseQuestionOption)
        .filter((o): o is { option: NeedsYouQuestionOption; isRecommended: boolean } => Boolean(o))
    : []
  const options = parsedOptions.map((o) => o.option)
  if (!prompt && options.length === 0) return null
  const rawRec = typeof raw.recommended === 'number' && Number.isInteger(raw.recommended) ? raw.recommended : null
  const inferredRec = parsedOptions.findIndex((o) => o.isRecommended)
  const recommended =
    rawRec !== null && rawRec >= 0 && rawRec < options.length
      ? rawRec
      : inferredRec >= 0
        ? inferredRec
        : null
  return {
    prompt: prompt || '请选择处理方案：',
    options,
    ...(recommended !== null ? { recommended } : {}),
    ...(raw.multi ? { multi: true } : {})
  }
}

/**
 * Fallback parser for legacy/plain-text ask payloads that bundle context and numbered option blocks together.
 * Preserves newlines in context and only splits numbered questions that carry explicit `- ` option lines.
 */
export function extractStructuredFromAskText(rawText: string): {
  context: string
  questions: NeedsYouQuestion[]
} | null {
  const normalized = preserveLines(rawText)
  if (!normalized || !normalized.includes('\n')) return null
  const lines = normalized.split('\n')

  const parsedBlocks: { startLine: number; question: NeedsYouQuestion }[] = []
  let i = 0
  while (i < lines.length) {
    const qMatch = lines[i].match(/^\s*\d+[.、)]\s+(.+)$/)
    if (!qMatch) {
      i += 1
      continue
    }
    const startLine = i
    const promptLines = [qMatch[1].trim()]
    let j = i + 1
    const options: NeedsYouQuestionOption[] = []
    let recommended: number | null = null

    while (j < lines.length) {
      const line = lines[j]
      if (!line.trim()) {
        if (options.length > 0) break
        j += 1
        continue
      }
      const optMatch = line.match(/^\s*[-*•]\s+(.+)$/)
      if (optMatch) {
        const parsedOpt = parseQuestionOption(optMatch[1])
        if (parsedOpt) {
          if (parsedOpt.isRecommended && recommended === null) recommended = options.length
          options.push(parsedOpt.option)
        }
        j += 1
        continue
      }
      if (/^\s*\d+[.、)]\s+/.test(line)) break
      if (options.length === 0) {
        promptLines.push(line.trim())
        j += 1
        continue
      }
      break
    }

    if (options.length > 0) {
      parsedBlocks.push({
        startLine,
        question: {
          prompt: promptLines.join('\n').trim(),
          options,
          ...(recommended !== null ? { recommended } : {})
        }
      })
      i = j
    } else {
      i += 1
    }
  }

  if (parsedBlocks.length === 0) return null
  const context = lines.slice(0, parsedBlocks[0].startLine).join('\n').trim()
  return {
    context,
    questions: parsedBlocks.map((b) => b.question)
  }
}

/**
 * Parses a raw Orca Bot `Needs you` item (and optional `orca bot item show` events) into a structured `NeedsYouItem`.
 * Strictly enforces live `needs_you` status, extracts `ev.data.ask.{context, questions}` and legacy `ev.data.questions`,
 * and preserves original newlines for structured Markdown rendering.
 */
export function parseNeedsYouItem(
  raw: RawBotItemRow,
  showEvents?: readonly RawBotItemEvent[],
  fallbackBotName = ''
): NeedsYouItem | null {
  const num = typeof raw.number === 'number' && Number.isFinite(raw.number) ? raw.number : 0
  const uid = (raw.uid || '').trim()
  if (num <= 0 && !uid) return null

  // Guard #1: strictly reject items whose current live status is not `needs_you` / `needs-you`.
  if (typeof raw.status === 'string' && raw.status.trim() && !isNeedsYouStatus(raw.status)) {
    return null
  }

  // Guard #2: if `showEvents` has a newer status transition leaving `needs_you`, reject stale item immediately.
  if (Array.isArray(showEvents) && showEvents.length > 0) {
    for (let i = showEvents.length - 1; i >= 0; i -= 1) {
      const ev = showEvents[i]
      if (ev.kind === 'status' && typeof ev.data?.to === 'string' && ev.data.to.trim()) {
        if (!isNeedsYouStatus(ev.data.to)) return null
        break
      }
    }
  }

  const botName = (raw.owner?.name || fallbackBotName || '').trim() || 'Bot'
  const botId = (raw.owner?.botId || '').trim() || undefined
  const chatId = bareSessionId(raw.chat?.id) || undefined
  const chatTitle = (raw.chat?.title || '').trim() || undefined
  const title = (raw.title || '').trim() || `事项 #${num || uid.slice(0, 8)}`
  const version = typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 0
  const updatedAt =
    (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? raw.updatedAt
      : typeof raw.lastActivityAt === 'number' && Number.isFinite(raw.lastActivityAt) && raw.lastActivityAt > 0
        ? raw.lastActivityAt
        : typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
          ? raw.createdAt
          : 0) || 0

  let context = ''
  const questions: NeedsYouQuestion[] = []
  let inlineQuestionText = ''

  // 1. Parse inline `item.question` if provided by `bot item list`.
  if (typeof raw.question === 'string' && preserveLines(raw.question)) {
    inlineQuestionText = preserveLines(raw.question)
    questions.push({ prompt: inlineQuestionText, options: [] })
  } else if (raw.question && typeof raw.question === 'object') {
    const qObj = raw.question
    if (typeof qObj.comment === 'string' && preserveLines(qObj.comment)) {
      context = preserveLines(qObj.comment)
    } else if (typeof qObj.context === 'string' && preserveLines(qObj.context)) {
      context = preserveLines(qObj.context)
    }
    if (Array.isArray(qObj.questions) && qObj.questions.length > 0) {
      for (const q of qObj.questions) {
        const parsed = parseSingleQuestion(q)
        if (parsed) questions.push(parsed)
      }
    } else {
      const single = parseSingleQuestion(qObj)
      if (single) questions.push(single)
    }
  }

  // 2. Enrich from `orca bot item show` events (most authoritative source for `ask.{context, questions}` and legacy `questions`).
  if (Array.isArray(showEvents) && showEvents.length > 0) {
    let latestNeedsYouIdx = -1
    for (let i = showEvents.length - 1; i >= 0; i -= 1) {
      const ev = showEvents[i]
      if (ev.kind === 'status' && isNeedsYouStatus(ev.data?.to)) {
        latestNeedsYouIdx = i
        break
      }
    }
    const scanStart = latestNeedsYouIdx >= 0 ? latestNeedsYouIdx : showEvents.length - 1
    let eventQuestions: NeedsYouQuestion[] = []
    let eventAskContext = ''
    let eventTextFallback = ''
    for (let i = scanStart; i >= 0; i -= 1) {
      const ev = showEvents[i]
      // Stop if we walk past an earlier owner answer or earlier status transition.
      if (i < scanStart && ev.kind === 'status') break
      if (ev.kind === 'commented' && ev.actor?.kind === 'owner') break
      if (ev.kind === 'commented' && ev.data) {
        const askObj = ev.data.ask
        const rawQuestions =
          Array.isArray(askObj?.questions) && askObj.questions.length > 0
            ? askObj.questions
            : Array.isArray(ev.data.questions) && ev.data.questions.length > 0
              ? ev.data.questions
              : null
        if (rawQuestions && eventQuestions.length === 0) {
          eventQuestions = rawQuestions
            .map((q: RawBotItemQuestion) => parseSingleQuestion(q))
            .filter((q: NeedsYouQuestion | null): q is NeedsYouQuestion => Boolean(q))
        }
        const askCtx = preserveLines(askObj?.context || askObj?.comment || askObj?.text || '')
        if (askCtx && !eventAskContext) {
          eventAskContext = askCtx
        }
        const plainText = preserveLines(ev.data.text || '')
        if (plainText && !eventTextFallback) {
          eventTextFallback = plainText
        }
        if (eventQuestions.length > 0 && (eventAskContext || eventTextFallback)) break
      }
    }
    if (eventQuestions.length > 0) {
      questions.length = 0
      questions.push(...eventQuestions)
    }
    if (eventAskContext) {
      context = eventAskContext
    } else if (eventTextFallback && !context) {
      context = eventTextFallback
    }
  }

  // 3. Fallback: if no structured options were extracted yet, split plain multi-line numbered question/option text cleanly.
  const hasStructuredOptions = questions.some((q) => q.options.length > 0)
  if (!hasStructuredOptions) {
    const candidateText =
      (context && context.includes('\n') ? context : '') ||
      (inlineQuestionText && inlineQuestionText.includes('\n') ? inlineQuestionText : '') ||
      (questions[0]?.prompt && questions[0].prompt.includes('\n') ? questions[0].prompt : '')
    const split = candidateText ? extractStructuredFromAskText(candidateText) : null
    if (split && split.questions.length > 0) {
      if (split.context) context = split.context
      else if (context === candidateText) context = ''
      questions.length = 0
      questions.push(...split.questions)
    }
  }

  // Avoid showing identical full text twice in both `context` and `questions[0].prompt`.
  if (
    context &&
    questions.length === 1 &&
    questions[0].options.length === 0 &&
    preserveLines(questions[0].prompt) === preserveLines(context)
  ) {
    questions.length = 0
  }

  if (!context && typeof raw.description === 'string' && preserveLines(raw.description)) {
    context = preserveLines(raw.description)
  }

  const questionSummary = questions[0]?.prompt || inlineQuestionText || undefined

  return {
    id: num > 0 ? `item:${num}` : `item:${uid}`,
    number: num,
    uid,
    title,
    botName,
    ...(botId ? { botId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(chatTitle ? { chatTitle } : {}),
    ...(context ? { context } : {}),
    questions,
    ...(questionSummary ? { questionSummary } : {}),
    updatedAt,
    version
  }
}

export interface ParsedInterAgentPrompt {
  mailType: string
  fromSessionId?: string
  fromBotName?: string
  fromRunId?: string
  fromStructWorkerHandle?: string
  fromDispatchHandle?: string
  fromHandleRaw: string
}

export interface ParsedDelegatedLaunchPrompt {
  targetHandle?: string
  replyMessageId?: string
}

export function parseInterAgentPrompt(prompt: string): ParsedInterAgentPrompt | null {
  const text = (prompt || '').trimStart()
  const m = text.match(/^─{2,}\s*From:\s*(.+?)\s*\(([a-zA-Z0-9_-]+)\)\s*─{2,}/)
  if (!m) return null
  const fromPart = m[1].trim()
  const mailType = m[2].trim().toLowerCase()
  const sidMatch = fromPart.match(/orca_session_id:([a-f0-9-]+)/i)
  const botMatch = fromPart.match(/\(bot:([^)\r\n]+)\)/i) ?? fromPart.match(/bot:([^\s()\r\n]+)/i)
  const runMatch = fromPart.match(/run:(run_[a-z0-9_-]+)/i)
  const swMatch = fromPart.match(/(structworker_[a-f0-9-]+)/i)
  const dispMatch = fromPart.match(/(dispatch:[a-z0-9_-]+)/i)
  return {
    mailType,
    fromSessionId: sidMatch ? sidMatch[1].toLowerCase() : undefined,
    fromBotName: botMatch ? botMatch[1].trim() : undefined,
    fromRunId: runMatch ? runMatch[1].toLowerCase() : undefined,
    fromStructWorkerHandle: swMatch ? swMatch[1].toLowerCase() : undefined,
    fromDispatchHandle: dispMatch ? dispMatch[1].toLowerCase() : undefined,
    fromHandleRaw: fromPart
  }
}

export function isOrcaWorkerPreamble(prompt: string): boolean {
  return /^You are working inside Orca, a multi-agent IDE\.\s*Your task ID is:\s*task_/i.test((prompt || '').trimStart())
}

export function parseDelegatedLaunchPrompt(prompt: string): ParsedDelegatedLaunchPrompt | null {
  const text = (prompt || '').trim()
  if (!text) return null

  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    if (/orchestration\s+send\b/i.test(line)) {
      const hasReportType = /--type(?:=|\s+)["']?(?:status|worker_done|answer|merge_ready)\b/i.test(line)
      const toMatch = line.match(
        /--to(?:=|\s+)["']?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`]+|structworker_[a-f0-9-]{8,}|dispatch:[a-z0-9_-]+|run:run_[a-z0-9_-]+)["']?/i
      )
      if (hasReportType && toMatch) {
        return { targetHandle: toMatch[1].trim() }
      }
    }
    if (/orchestration\s+reply\b/i.test(line)) {
      const idMatch = line.match(/--id(?:=|\s+)["']?(msg_[a-z0-9_]+)["']?/i)
      if (idMatch) {
        return { replyMessageId: idMatch[1].trim() }
      }
    }
  }

  if (/任务式指挥单/.test(text)) {
    const senderMatch = text.match(
      /发起方[^\r\n]*?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`）)]+|structworker_[a-f0-9-]{8,})/i
    )
    if (senderMatch) {
      return { targetHandle: senderMatch[1].trim() }
    }
  }

  return null
}

function normalizeWhitespace(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim()
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function isChildActive(child: RawPsChild): boolean {
  const st = (child.state || '').toLowerCase()
  const mem = (child.membership || '').toLowerCase()
  if (mem === 'completed' || mem === 'exited' || mem === 'stopped') return false
  return (
    st === 'working' ||
    st === 'running' ||
    st === 'queued' ||
    st === 'starting' ||
    st === 'blocked' ||
    st === 'waiting' ||
    st === 'pending' ||
    st === 'active'
  )
}

function isHomeActivityTitle(title: string | null | undefined): boolean {
  return /^(?:Home|主聊天|Home Chat)$/i.test((title || '').trim())
}

const DELEGATION_REQUEST_TYPES = new Set(['question', 'handoff', 'directive', 'dispatch'])
const AGENT_REPLY_TYPES = new Set(['status', 'worker_done', 'answer', 'merge_ready'])
const UNREAD_DELEGATION_WINDOW_MS = 2 * 60 * 1000

function isDynamicOrchestrationHandle(handle: string): boolean {
  const lower = handle.trim().toLowerCase()
  return lower.startsWith('structworker_') || lower.startsWith('dispatch:') || lower.startsWith('run:')
}

function normalizeDispatchHandle(id: string | null | undefined): string {
  const clean = (id || '').trim().toLowerCase()
  if (!clean) return ''
  return clean.startsWith('dispatch:') ? clean : `dispatch:${clean}`
}

function extractIncarnationSessionId(incarnation: string | null | undefined): string {
  const m = (incarnation || '').trim().match(/^structured:([a-f0-9-]+)$/i)
  return m ? m[1].toLowerCase() : ''
}

const CLOSED_DISPATCH_STATES = new Set([
  'closed',
  'completed',
  'succeeded',
  'settled',
  'abandoned',
  'stopped',
  'done',
  'cancelled',
  'canceled'
])

export function isWorkerDispatchClosed(w: RawWorkerRow): boolean {
  const candidates = [w.dispatchStatus, w.workerState, w.state]
  for (const raw of candidates) {
    const norm = (raw || '').trim().toLowerCase()
    if (norm && CLOSED_DISPATCH_STATES.has(norm)) return true
  }
  return false
}

export const INTERRUPTION_RECENCY_WINDOW_MS = 12 * 60 * 60 * 1000
export const OPEN_DISPATCH_INTERRUPTION_WINDOW_MS = 24 * 60 * 60 * 1000

export interface DetectSessionInterruptionInput {
  rawState: RawAgentState
  activeChildCount?: number
  interrupted?: boolean | null
  turnOutcome?: string | null
  mainAgentOutcome?: string | null
  dbTurnOutcome?: string | null
  turnState?: string | null
  lastAssistantMessage?: string | null
  taskSteps?: readonly TaskStepItem[] | null
  updatedAt?: number | null
  now?: number
  openDispatchId?: string | null
}

const QUOTA_ERROR_RE =
  /(?:individual quota reached|quota exceeded|out of quota|usage limit reached|hit (?:your|the) (?:usage |rate )?limit|rate[_ ]limit(?:ed| exceeded)?|too many requests|http\s*429|\b429\b[^\n]{0,40}(?:rate|quota|limit)|insufficient[_ ]quota|billing hard limit|配额已用尽|额度已耗尽|额度不足)/i

const NETWORK_ERROR_RE =
  /(?:there was a network issue|network error|connection (?:reset|refused|closed|lost|dropped)|econnreset|econnrefused|etimedout|enotfound|socket hang up|fetch failed|request timed out|gateway timeout|timed out(?:\s+(?:waiting|after|while|connecting))?|service unavailable|bad gateway|server restart(?:ed|ing)?|upstream connect error|stream disconnected|broken pipe|网络中断|网络连接失败|连接超时|请求超时)/i

const CANCELLED_ERROR_RE =
  /(?:stopped without reporting|turn was (?:cancelled|canceled|interrupted)|interrupted by user|aborted by user|process exited unexpectedly)/i

const GENERIC_FAILURE_ERROR_RE =
  /(?:please try again(?:\s+later)?|unexpected error occurred|internal server error|an error occurred while)/i

const STRONG_SYSTEM_ERROR_RE =
  /(?:individual quota reached|quota exceeded|there was a network issue|stopped without reporting|insufficient[_ ]quota|rate[_ ]limit exceeded|server restart(?:ed|ing)?|please try again(?:\s+later)?)/i

function compactInterruptionDetail(text: string | null | undefined, maxLen = 140): string | undefined {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}…` : cleaned
}

function looksLikeErrorReply(msg: string): boolean {
  if (!msg) return false
  if (msg.includes('```')) return false
  const lineCount = msg.split(/\r?\n/).length
  if (lineCount > 8) return false
  return msg.length <= 420
}

/**
 * Pure detector for abnormal session interruptions (quota/network/cancelled/failed/stalled steps).
 * Never flags actively working sessions, sessions waiting on active children, or normal human-decision waits (`blocked`/`waiting`).
 */
export function detectSessionInterruption(input: DetectSessionInterruptionInput): SessionInterruption | undefined {
  if (input.rawState !== 'done') return undefined
  if ((input.activeChildCount ?? 0) > 0) return undefined

  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const updatedAt = typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) ? input.updatedAt : 0
  const hasOpenDispatch = Boolean(input.openDispatchId && input.openDispatchId.trim())
  const recencyCapMs = hasOpenDispatch ? OPEN_DISPATCH_INTERRUPTION_WINDOW_MS : INTERRUPTION_RECENCY_WINDOW_MS
  if (updatedAt > 0 && now - updatedAt > recencyCapMs) {
    return undefined
  }

  const msg = (input.lastAssistantMessage || '').trim()
  const outcomes = [input.turnOutcome, input.mainAgentOutcome, input.dbTurnOutcome]
    .map((v) => (v || '').trim().toLowerCase())
    .filter(Boolean)
  const turnState = (input.turnState || '').trim().toLowerCase()

  const isCancelledSignal =
    outcomes.some((o) => o === 'cancellation' || o === 'cancelled' || o === 'canceled') ||
    input.interrupted === true ||
    turnState === 'interrupted'
  const isFailedSignal = outcomes.some((o) => o === 'failure' || o === 'failed' || o === 'error')
  const hasHardSignal = isCancelledSignal || isFailedSignal
  const isExplicitSuccess = !hasHardSignal && outcomes.some((o) => o === 'success' || o === 'succeeded')

  if (hasHardSignal) {
    if (msg && QUOTA_ERROR_RE.test(msg)) {
      return { kind: 'quota', label: '配额不足', detail: compactInterruptionDetail(msg) }
    }
    if (msg && NETWORK_ERROR_RE.test(msg)) {
      return { kind: 'network', label: '网络中断', detail: compactInterruptionDetail(msg) }
    }
    if (isCancelledSignal) {
      return {
        kind: 'cancelled',
        label: '意外中止',
        ...(msg ? { detail: compactInterruptionDetail(msg) } : {})
      }
    }
    return {
      kind: 'failed',
      label: '执行失败',
      ...(msg ? { detail: compactInterruptionDetail(msg) } : {})
    }
  }

  // Fallback to assistant message error patterns when hard outcome is absent or when an agent emitted a raw system error message.
  if (msg && looksLikeErrorReply(msg)) {
    const allowMsgMatch = !isExplicitSuccess || STRONG_SYSTEM_ERROR_RE.test(msg)
    if (allowMsgMatch) {
      if (QUOTA_ERROR_RE.test(msg)) {
        return { kind: 'quota', label: '配额不足', detail: compactInterruptionDetail(msg) }
      }
      if (NETWORK_ERROR_RE.test(msg)) {
        return { kind: 'network', label: '网络中断', detail: compactInterruptionDetail(msg) }
      }
      if (!isExplicitSuccess && CANCELLED_ERROR_RE.test(msg)) {
        return { kind: 'cancelled', label: '意外中止', detail: compactInterruptionDetail(msg) }
      }
      if (!isExplicitSuccess && GENERIC_FAILURE_ERROR_RE.test(msg)) {
        return { kind: 'failed', label: '执行失败', detail: compactInterruptionDetail(msg) }
      }
    }
  }

  // Fallback to checklist steps: ONLY when there is no explicit `success` outcome
  // and the session stopped in `done` with an unfinished `in_progress` step within the recency window.
  if (!isExplicitSuccess) {
    const inProgressStep = Array.isArray(input.taskSteps)
      ? input.taskSteps.find((st) => st.status === 'in_progress')
      : undefined
    if (inProgressStep) {
      return {
        kind: 'stalled',
        label: '步骤中断',
        detail: compactInterruptionDetail(inProgressStep.title)
      }
    }
  }

  return undefined
}

/**
 * Enriches live sessions with hierarchy, Bot Chat vs child worktree separation,
 * real Bot topic titles, and authoritative Home Chat binding (NEVER falls back to list[0] on multi-chat Bots).
 */
export function applyWorktreeHierarchy(
  sessions: LiveSession[],
  worktrees: readonly RawPsWorktree[],
  inboxMessages: readonly RawInboxMessage[] = [],
  nowMs = Date.now(),
  workers: readonly RawWorkerRow[] = [],
  runs: readonly RawRunRow[] = [],
  launchDelegationsBySessionId: ReadonlyMap<string, ParsedDelegatedLaunchPrompt> = new Map(),
  botMetaByName: ReadonlyMap<string, BotChatsMeta> = new Map()
): LiveSession[] {
  const psByPane = new Map<string, RawPsAgent>()
  const psBySessionId = new Map<string, RawPsAgent>()
  const botChatByPane = new Map<string, string>()
  const botChatBySessionId = new Map<string, string>()
  const ownerBotByPane = new Map<string, string>()
  const ownerBotBySessionId = new Map<string, string>()

  for (const w of worktrees) {
    // Distinguish actual Bot Home worktrees (`botHome: true` or `repo: 'Bots'`, or legacy test fixtures where `bot` is set without a non-Bots repo)
    // from Git child worktrees created/managed by a Bot (`botHome: false` with a real repo name).
    const hasNonBotRepo = Boolean(w.repo && w.repo !== 'Bots')
    const isBotHomeWt = w.botHome === true || w.repo === 'Bots' || (w.botHome !== false && Boolean(w.bot) && !hasNonBotRepo)
    const botLabel = (w.bot || '').trim() || (w.repo === 'Bots' ? (w.displayName || '').trim() : '')
    for (const a of w.agents ?? []) {
      const aid = bareSessionId(a.orcaSessionId)
      if (a.paneKey) {
        psByPane.set(a.paneKey, a)
        if (botLabel) {
          if (isBotHomeWt) botChatByPane.set(a.paneKey, botLabel)
          else ownerBotByPane.set(a.paneKey, botLabel)
        }
      }
      if (aid) {
        psBySessionId.set(aid, a)
        if (botLabel) {
          if (isBotHomeWt) botChatBySessionId.set(aid, botLabel)
          else ownerBotBySessionId.set(aid, botLabel)
        }
      }
    }
  }

  const livePaneKeys = new Set<string>()
  const sessionById = new Map<string, LiveSession>()
  const sessionByPane = new Map<string, LiveSession>()
  const sessionsByBotName = new Map<string, LiveSession[]>()
  const resolvedBotById = new Map<string, string>()
  const resolvedOwnerBotById = new Map<string, string>()

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const botName =
      (paneKey ? botChatByPane.get(paneKey) : undefined) ??
      botChatBySessionId.get(sid) ??
      (s.isBotChat && s.botName ? s.botName : undefined) ??
      (s.repo === 'Bots' ? s.workspace : undefined)
    const ownerBotName =
      !botName
        ? ((paneKey ? ownerBotByPane.get(paneKey) : undefined) ?? ownerBotBySessionId.get(sid) ?? s.ownerBotName)
        : undefined
    if (paneKey) {
      livePaneKeys.add(paneKey)
      sessionByPane.set(paneKey, s)
    }
    sessionById.set(sid, s)
    if (botName) {
      resolvedBotById.set(sid, botName)
      const key = botName.toLowerCase()
      const list = sessionsByBotName.get(key) ?? []
      list.push(s)
      sessionsByBotName.set(key, list)
    } else if (ownerBotName) {
      resolvedOwnerBotById.set(sid, ownerBotName)
    }
  }

  const sessionFromPaneKey = (paneKey: string | null | undefined): LiveSession | undefined => {
    if (!paneKey) return undefined
    const exact = sessionByPane.get(paneKey)
    if (exact) return exact
    const extractedId = extractSessionIdFromPaneKey(paneKey)
    return extractedId ? sessionById.get(extractedId) : undefined
  }

  const getBotMeta = (botName: string): BotChatsMeta | undefined => {
    const exact = botMetaByName.get(botName)
    if (exact) return exact
    const lower = botName.trim().toLowerCase()
    for (const [k, v] of botMetaByName.entries()) {
      if (k.trim().toLowerCase() === lower) return v
    }
    return undefined
  }

  // Authoritative Bot Home Chat resolution:
  // 1. Exact `homeChatId` from `orca bot chats --bot <name> --json` (`home === true && !closed`)
  // 2. Unique live session whose `worktree ps` `activity.title` is `"Home"` / `"主聊天"` / `"Home Chat"`
  // 3. Single-session Bot (only 1 live chat in that Bot Home)
  // 4. NEVER fall back to `list[0]` when a Bot has multiple live chats without a confirmed Home match!
  const resolveBotHome = (botName: string): LiveSession | undefined => {
    const clean = botName.trim()
    const list = sessionsByBotName.get(clean.toLowerCase())
    if (!list || list.length === 0) return undefined

    const meta = getBotMeta(clean)
    if (meta?.homeChatId) {
      const targetSid = bareSessionId(meta.homeChatId)
      const byMeta = list.find((s) => bareSessionId(s.id) === targetSid)
      if (byMeta) return byMeta
    }

    const byActivityHome = list.filter((s) => {
      const sid = bareSessionId(s.id)
      const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
      const act = (ps?.activity?.title ?? s.activityTitle ?? '').trim()
      return isHomeActivityTitle(act) || Boolean(s.isHomeChat)
    })
    if (byActivityHome.length === 1) return byActivityHome[0]

    const byTitleHome = list.filter((s) => /主聊天|Home Chat/i.test(s.title))
    if (byTitleHome.length === 1) return byTitleHome[0]

    if (list.length === 1) return list[0]
    return undefined
  }

  const parsedPromptById = new Map<string, ParsedInterAgentPrompt | null>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    parsedPromptById.set(sid, prompt ? parseInterAgentPrompt(prompt) : null)
  }

  const msgById = new Map<string, RawInboxMessage>()
  for (const m of inboxMessages) {
    if (m.id) msgById.set(m.id, m)
  }

  const resolveBaseHandle = (handle: string | null | undefined): LiveSession | undefined => {
    if (!handle) return undefined
    const clean = handle.trim()
    const sidMatch = clean.match(/^(?:chat:)?orca_session_id:([a-f0-9-]+)$/i)
    if (sidMatch) return sessionById.get(sidMatch[1].toLowerCase())
    const botMatch = clean.match(/^bot:(.+)$/i)
    if (botMatch) return resolveBotHome(botMatch[1])
    return undefined
  }

  const handleToSession = new Map<string, LiveSession>()
  const supervisedWorkerIds = new Set<string>()
  const workerRunIdsBySession = new Map<string, Set<string>>()
  const openDispatchIdBySession = new Map<string, string>()

  const registerHandle = (handle: string | null | undefined, target: LiveSession | undefined): boolean => {
    if (!handle || !target) return false
    const key = handle.trim().toLowerCase()
    if (!key || !isDynamicOrchestrationHandle(key)) return false
    if (handleToSession.has(key)) return false
    handleToSession.set(key, target)
    return true
  }

  const registerWorkerSession = (w: RawWorkerRow, target: LiveSession): boolean => {
    let added = false
    const sid = bareSessionId(target.id)
    supervisedWorkerIds.add(sid)
    if (!isWorkerDispatchClosed(w)) {
      const candidateDispatch = (w.dispatchId || w.resource?.ownerDispatchId || w.resource?.originDispatchId || '')
        .replace(/^dispatch:/i, '')
        .trim()
      if (candidateDispatch && (!openDispatchIdBySession.has(sid) || Boolean(w.dispatchId))) {
        openDispatchIdBySession.set(sid, candidateDispatch)
      }
    }
    if (w.runId) {
      const runKey = w.runId.trim().toLowerCase()
      if (runKey) {
        let set = workerRunIdsBySession.get(sid)
        if (!set) {
          set = new Set<string>()
          workerRunIdsBySession.set(sid, set)
        }
        set.add(runKey)
      }
    }
    const termHandles = [w.agentTerminalHandle, w.resource?.terminalHandle, w.terminal]
    for (const th of termHandles) {
      if (registerHandle(th, target)) added = true
    }
    const dispatchIds = [
      w.dispatchId,
      w.resource?.originDispatchId,
      w.resource?.ownerDispatchId,
      ...(w.resource?.priorOwnerDispatchIds ?? [])
    ]
    for (const did of dispatchIds) {
      const dh = normalizeDispatchHandle(did)
      if (dh && registerHandle(dh, target)) added = true
    }
    return added
  }

  const resolveHandle = (handle: string | null | undefined): LiveSession | undefined => {
    const base = resolveBaseHandle(handle)
    if (base) return base
    if (!handle) return undefined
    return handleToSession.get(handle.trim().toLowerCase())
  }

  // Pass 1: Bind `structworker_*` and `dispatch:*` from `worker-list --full` (`endpointIncarnation`).
  for (const w of workers) {
    const incSid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
    const target = incSid ? sessionById.get(incSid) : undefined
    if (target) registerWorkerSession(w, target)
  }

  // Pass 2: Bind dynamic handles from `inbox` `sender_pane_key`.
  for (const m of inboxMessages) {
    const sender = sessionFromPaneKey(m.sender_pane_key)
    if (sender && m.from_handle) {
      registerHandle(m.from_handle, sender)
    }
  }

  // Pass 3: Fixpoint propagation across `run-list`, `inbox` `thread_id`, `worker-list`, and `worker_done` prompt -> `run:`.
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false

    for (const w of workers) {
      const known =
        resolveHandle(w.agentTerminalHandle) ??
        resolveHandle(w.resource?.terminalHandle) ??
        resolveHandle(w.terminal) ??
        resolveHandle(normalizeDispatchHandle(w.dispatchId))
      if (known && registerWorkerSession(w, known)) changed = true
    }

    for (const r of runs) {
      const runId = (r.id || '').trim().toLowerCase()
      if (!runId || !r.coordinator_handle) continue
      const coord = resolveHandle(r.coordinator_handle)
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      if (coord && registerHandle(runHandle, coord)) changed = true
    }

    for (const m of inboxMessages) {
      if (!m.thread_id) continue
      const orig = msgById.get(m.thread_id)
      if (!orig) continue
      const responder = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
      if (responder && orig.to_handle && registerHandle(orig.to_handle, responder)) {
        changed = true
      }
      const origTarget = resolveHandle(orig.to_handle)
      if (origTarget && m.from_handle && registerHandle(m.from_handle, origTarget)) {
        changed = true
      }
    }

    for (const s of sessions) {
      const parsed = parsedPromptById.get(bareSessionId(s.id))
      if (!parsed || parsed.mailType !== 'worker_done') continue
      const senderHandle = parsed.fromStructWorkerHandle || parsed.fromDispatchHandle
      if (!senderHandle) continue
      for (const m of inboxMessages) {
        if ((m.type || '').toLowerCase() !== 'worker_done') continue
        if ((m.from_handle || '').trim().toLowerCase() !== senderHandle) continue
        const toHandle = (m.to_handle || '').trim().toLowerCase()
        if (toHandle.startsWith('run:') && registerHandle(toHandle, s)) {
          changed = true
        }
      }
    }

    if (!changed) break
  }

  const labelForSession = (target: LiveSession | undefined): string | undefined => {
    if (!target) return undefined
    return resolvedBotById.get(bareSessionId(target.id)) || target.title || target.workspace || undefined
  }

  const isParentPaneDescendant = (childId: string, ancestorId: string): boolean => {
    const child = sessionById.get(childId)
    const anc = sessionById.get(ancestorId)
    if (!child || !anc) return false
    const ancPane = anc.paneKey || psBySessionId.get(ancestorId)?.paneKey || ''
    const visited = new Set<string>()
    let cur: string | null =
      (child.paneKey ? psByPane.get(child.paneKey) : psBySessionId.get(childId))?.parentPaneKey || null
    while (cur && !visited.has(cur)) {
      if ((ancPane && cur === ancPane) || extractSessionIdFromPaneKey(cur) === ancestorId) return true
      visited.add(cur)
      const nextPs =
        psByPane.get(cur) ??
        (extractSessionIdFromPaneKey(cur) ? psBySessionId.get(extractSessionIdFromPaneKey(cur)) : undefined)
      cur = nextPs?.parentPaneKey || null
    }
    return false
  }

  const runWorkersByCoord = new Map<string, Set<string>>()
  const liveRunParentBySession = new Map<string, LiveSession>()
  for (const [workerSid, runIds] of workerRunIdsBySession.entries()) {
    for (const runId of runIds) {
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      const coord = resolveHandle(runHandle)
      if (!coord) continue
      const coordId = bareSessionId(coord.id)
      if (coordId === workerSid) continue
      let set = runWorkersByCoord.get(coordId)
      if (!set) {
        set = new Set<string>()
        runWorkersByCoord.set(coordId, set)
      }
      set.add(workerSid)
      if (!liveRunParentBySession.has(workerSid)) {
        liveRunParentBySession.set(workerSid, coord)
      }
    }
  }

  const directChildrenById = new Map<string, number>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const count = (ps?.children ?? []).filter(isChildActive).length
    if (count > 0) directChildrenById.set(sid, count)
  }

  const sortedInbox = [...inboxMessages].sort((a, b) => parseIsoMs(a.created_at) - parseIsoMs(b.created_at))
  const delegatedTargetsByCoord = new Map<string, Set<string>>()
  const lastOutReplyById = new Map<string, { ts: number; to: LiveSession }>()
  const lastInDelegById = new Map<string, { ts: number; from: LiveSession }>()
  const repliedThreadIds = new Set<string>()
  for (const m of sortedInbox) {
    if (m.thread_id && AGENT_REPLY_TYPES.has((m.type || '').toLowerCase())) {
      repliedThreadIds.add(m.thread_id)
    }
  }

  const isKnownSubordinate = (workerId: string, coordId: string): boolean => {
    if (isParentPaneDescendant(workerId, coordId)) return true
    if (runWorkersByCoord.get(coordId)?.has(workerId)) return true
    if (delegatedTargetsByCoord.get(coordId)?.has(workerId)) return true
    if (resolvedBotById.has(coordId) && !resolvedBotById.has(workerId)) return true
    return false
  }

  const unreadDelegationsBySender = new Map<string, number>()

  for (const m of sortedInbox) {
    const msgType = (m.type || '').toLowerCase()
    const ts = parseIsoMs(m.created_at)
    if (ts <= 0) continue
    const fromSess = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
    const toSess = resolveHandle(m.to_handle)
    if (!fromSess || !toSess || bareSessionId(fromSess.id) === bareSessionId(toSess.id)) continue

    const fid = bareSessionId(fromSess.id)
    const tid = bareSessionId(toSess.id)

    if (DELEGATION_REQUEST_TYPES.has(msgType)) {
      if (msgType === 'question' && isKnownSubordinate(fid, tid)) {
        continue
      }
      let set = delegatedTargetsByCoord.get(fid)
      if (!set) {
        set = new Set<string>()
        delegatedTargetsByCoord.set(fid, set)
      }
      set.add(tid)
      const prev = lastInDelegById.get(tid)
      if (!prev || ts >= prev.ts) {
        lastInDelegById.set(tid, { ts, from: fromSess })
      }
      const isUnread = m.read === 0 || m.read === false
      const isReplied = Boolean(m.id && repliedThreadIds.has(m.id))
      if (isUnread && !isReplied && nowMs - ts <= UNREAD_DELEGATION_WINDOW_MS) {
        unreadDelegationsBySender.set(fid, (unreadDelegationsBySender.get(fid) ?? 0) + 1)
      }
    } else if (AGENT_REPLY_TYPES.has(msgType)) {
      if (msgType === 'worker_done') {
        let set = delegatedTargetsByCoord.get(tid)
        if (!set) {
          set = new Set<string>()
          delegatedTargetsByCoord.set(tid, set)
        }
        set.add(fid)
        const prev = lastOutReplyById.get(fid)
        if (!prev || ts >= prev.ts) {
          lastOutReplyById.set(fid, { ts, to: toSess })
        }
        continue
      }
      if (isKnownSubordinate(tid, fid)) {
        continue
      }
      const toIsDispatch = (m.to_handle || '').trim().toLowerCase().startsWith('dispatch:')
      if (toIsDispatch && (msgType === 'answer' || (supervisedWorkerIds.has(tid) && !supervisedWorkerIds.has(fid)))) {
        continue
      }
      const prev = lastOutReplyById.get(fid)
      if (!prev || ts >= prev.ts) {
        lastOutReplyById.set(fid, { ts, to: toSess })
      }
    }
  }

  const resolvePromptSender = (parsed: ParsedInterAgentPrompt | null): LiveSession | undefined => {
    if (!parsed) return undefined
    if (parsed.fromSessionId) {
      const byId = sessionById.get(parsed.fromSessionId)
      if (byId) return byId
    }
    if (parsed.fromBotName) {
      const byBot = resolveBotHome(parsed.fromBotName)
      if (byBot) return byBot
    }
    if (parsed.fromStructWorkerHandle) {
      const bySw = resolveHandle(parsed.fromStructWorkerHandle)
      if (bySw) return bySw
    }
    if (parsed.fromDispatchHandle) {
      const byDisp = resolveHandle(parsed.fromDispatchHandle)
      if (byDisp) return byDisp
    }
    if (parsed.fromRunId) {
      const byRun = resolveHandle(`run:${parsed.fromRunId}`)
      if (byRun) return byRun
    }
    return undefined
  }

  const launchTargetById = new Map<string, LiveSession>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    if (resolvedBotById.has(sid)) continue
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    const detected = launchDelegationsBySessionId.get(sid) ?? (prompt ? parseDelegatedLaunchPrompt(prompt) : null)
    if (!detected) continue
    let target: LiveSession | undefined
    if (detected.targetHandle) {
      target = resolveHandle(detected.targetHandle)
    } else if (detected.replyMessageId) {
      const orig = msgById.get(detected.replyMessageId)
      if (orig) {
        target = resolveHandle(orig.from_handle) ?? sessionFromPaneKey(orig.sender_pane_key)
      }
    }
    if (target && bareSessionId(target.id) !== sid) {
      launchTargetById.set(sid, target)
    }
  }

  const parentIdsByChild = new Map<string, Set<string>>()
  const addParentEdge = (childId: string, parentId: string): void => {
    if (!childId || !parentId || childId === parentId) return
    let set = parentIdsByChild.get(childId)
    if (!set) {
      set = new Set<string>()
      parentIdsByChild.set(childId, set)
    }
    set.add(parentId)
  }

  for (const [coordId, workerSet] of runWorkersByCoord.entries()) {
    for (const workerSid of workerSet) {
      addParentEdge(workerSid, coordId)
    }
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const parentPane = ps?.parentPaneKey || null
    if (parentPane) {
      const parentSess = sessionFromPaneKey(parentPane)
      if (parentSess) addParentEdge(sid, bareSessionId(parentSess.id))
    }

    const parsed = parsedPromptById.get(sid)
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt

    if (parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType)) {
      const requester = resolvePromptSender(parsed)
      if (requester) {
        const rid = bareSessionId(requester.id)
        if (!(parsed.mailType === 'question' && isKnownSubordinate(rid, sid))) {
          addParentEdge(sid, rid)
        }
      }
    } else if (!resolvedBotById.has(sid)) {
      const inDeleg = lastInDelegById.get(sid)
      const outReply = lastOutReplyById.get(sid)
      const hasUnrepliedUpstream = Boolean(inDeleg && (!outReply || inDeleg.ts > outReply.ts))
      if (
        hasUnrepliedUpstream &&
        inDeleg &&
        (Boolean(parsed) || supervisedWorkerIds.has(sid) || !stateStartedAt || stateStartedAt <= inDeleg.ts + 15_000)
      ) {
        addParentEdge(sid, bareSessionId(inDeleg.from.id))
      }
    }

    const launchTarget = launchTargetById.get(sid)
    if (launchTarget) {
      const targetId = bareSessionId(launchTarget.id)
      const targetPs =
        (launchTarget.paneKey ? psByPane.get(launchTarget.paneKey) : undefined) ?? psBySessionId.get(targetId)
      const targetStartedAt =
        typeof targetPs?.stateStartedAt === 'number' && Number.isFinite(targetPs.stateStartedAt)
          ? targetPs.stateStartedAt
          : launchTarget.stateStartedAt
      const targetParsed = parsedPromptById.get(targetId)
      const targetMovedOnToNewHumanTurn = Boolean(
        !targetParsed && targetStartedAt && stateStartedAt && targetStartedAt > stateStartedAt + 10_000
      )
      if (!targetMovedOnToNewHumanTurn) {
        addParentEdge(sid, targetId)
      }
    }
  }

  const activeDescendantsById = new Map<string, Set<string>>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ownDirect = directChildrenById.get(sid) ?? 0
    const isActiveSource =
      s.rawState === 'working' || s.rawState === 'blocked' || s.rawState === 'waiting' || ownDirect > 0
    if (!isActiveSource) continue

    const visited = new Set<string>([sid])
    const queue: string[] = [...(parentIdsByChild.get(sid) ?? [])]
    while (queue.length > 0) {
      const ancId = queue.shift()!
      if (visited.has(ancId)) continue
      visited.add(ancId)
      let desc = activeDescendantsById.get(ancId)
      if (!desc) {
        desc = new Set<string>()
        activeDescendantsById.set(ancId, desc)
      }
      desc.add(sid)
      for (const nextParent of parentIdsByChild.get(ancId) ?? []) {
        if (!visited.has(nextParent)) queue.push(nextParent)
      }
    }
  }

  return sessions.map((s) => {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const directChildren = directChildrenById.get(sid) ?? 0
    const delegatedDescendants = activeDescendantsById.get(sid)?.size ?? 0
    const unreadPending = unreadDelegationsBySender.get(sid) ?? 0
    const parentPane = ps?.parentPaneKey || null
    const parentSess = parentPane ? sessionFromPaneKey(parentPane) : undefined
    const runParentSess = liveRunParentBySession.get(sid)
    const hasLiveParent = Boolean(
      (parentPane && (livePaneKeys.has(parentPane) || psByPane.has(parentPane) || parentSess)) || runParentSess
    )
    const isSupervisedWorker = supervisedWorkerIds.has(sid)
    const botName = resolvedBotById.get(sid)
    const ownerBotName = resolvedOwnerBotById.get(sid)
    const isBotChat = Boolean(botName)
    const activityTitle = (ps?.activity?.title || '').trim() || s.activityTitle || undefined
    const botMeta = botName ? getBotMeta(botName) : undefined
    const isHomeChat =
      isBotChat &&
      Boolean(
        (botMeta?.homeChatId && bareSessionId(botMeta.homeChatId) === sid) ||
          isHomeActivityTitle(activityTitle) ||
          s.isHomeChat
      )

    // Real topic title resolution for multi-chat Bots:
    // - Home Chat displays concise "主聊天" (avoiding duplicating botName in title + subtitle)
    // - Topic chats display `worktree ps` `activity.title` (100% parity with `bot chats`), falling back to `bot chats` cache.
    let resolvedTitle = s.title
    if (isBotChat) {
      if (isHomeChat) {
        resolvedTitle = '主聊天'
      } else if (activityTitle && activityTitle.toLowerCase() !== botName!.toLowerCase()) {
        resolvedTitle = activityTitle
      } else {
        const cachedTitle = botMeta?.titlesById.get(sid)?.trim()
        if (cachedTitle && !isHomeActivityTitle(cachedTitle) && cachedTitle.toLowerCase() !== botName!.toLowerCase()) {
          resolvedTitle = cachedTitle
        }
      }
    }

    const prompt = (ps?.prompt ?? s.prompt ?? '').trim() || undefined
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt
    const parsed = parsedPromptById.get(sid) ?? null

    const outReply = lastOutReplyById.get(sid)
    const inDeleg = lastInDelegById.get(sid)
    const launchTarget = launchTargetById.get(sid)

    const promptRequester =
      parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType) ? resolvePromptSender(parsed) : undefined
    const validPromptRequester =
      promptRequester &&
      !(parsed?.mailType === 'question' && isKnownSubordinate(bareSessionId(promptRequester.id), sid))
        ? promptRequester
        : undefined
    const delegatedReviewerName =
      labelForSession(validPromptRequester) ??
      labelForSession(launchTarget) ??
      (hasLiveParent ? labelForSession(parentSess ?? runParentSess) : undefined) ??
      (!isBotChat && (parsed || isSupervisedWorker || Boolean(outReply)) && (inDeleg || outReply)
        ? labelForSession(inDeleg?.from ?? outReply?.to)
        : undefined)

    const fallbackParentFromGraph = [...(parentIdsByChild.get(sid) ?? [])]
      .map((pid) => sessionById.get(pid))
      .find((cand): cand is LiveSession => Boolean(cand && bareSessionId(cand.id) !== sid))

    const resolvedParentSession =
      validPromptRequester ??
      launchTarget ??
      (hasLiveParent ? (parentSess ?? runParentSess) : undefined) ??
      fallbackParentFromGraph ??
      (!isBotChat && (parsed || isSupervisedWorker || Boolean(outReply)) ? (inDeleg?.from ?? outReply?.to) : undefined)
    const parentSession =
      resolvedParentSession && bareSessionId(resolvedParentSession.id) !== sid ? resolvedParentSession : undefined
    const parentSessionId = parentSession?.id
    const parentSessionTitle = labelForSession(parentSession)

    const activeChildSessions = [...(activeDescendantsById.get(sid) ?? [])]
      .map((cid) => sessionById.get(cid))
      .filter((cand): cand is LiveSession => Boolean(cand && bareSessionId(cand.id) !== sid))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const activeChildSessionIds =
      activeChildSessions.length > 0 ? activeChildSessions.map((c) => c.id) : undefined

    const outReplyToIsBot = outReply ? resolvedBotById.has(bareSessionId(outReply.to.id)) : false
    const workerPreamble = prompt ? isOrcaWorkerPreamble(prompt) : false

    const activeToolName =
      s.rawState === 'working' && typeof ps?.toolName === 'string' && ps.toolName.trim()
        ? ps.toolName.trim()
        : s.rawState === 'working' && s.activeToolName
          ? s.activeToolName
          : undefined

    const activeChildCount = directChildren + delegatedDescendants + unreadPending
    const openDispatchId = openDispatchIdBySession.get(sid) || s.openDispatchId
    const interruption = detectSessionInterruption({
      rawState: s.rawState,
      activeChildCount,
      interrupted: ps?.interrupted,
      turnOutcome: ps?.mainAgent?.outcome,
      mainAgentOutcome: ps?.mainAgent?.outcome,
      turnState: ps?.mainAgent?.state,
      lastAssistantMessage: s.lastAssistantMessage,
      taskSteps: s.taskSteps,
      updatedAt: s.updatedAt,
      now: nowMs,
      openDispatchId
    })

    const { interruption: _dropPrevInterruption, ...sessionBase } = s
    return {
      ...sessionBase,
      title: resolvedTitle,
      paneKey,
      activeChildCount,
      hasLiveParent,
      ...(isSupervisedWorker ? { isSupervisedWorker: true } : {}),
      ...(launchTarget
        ? { isAgentLaunchedDelegation: true, delegatedLaunchTargetSessionId: launchTarget.id }
        : {}),
      ...(isBotChat ? { isBotChat: true, botName } : {}),
      ...(isHomeChat ? { isHomeChat: true } : {}),
      ...(ownerBotName ? { ownerBotName } : {}),
      ...(activityTitle ? { activityTitle } : {}),
      ...(prompt ? { prompt } : {}),
      ...(stateStartedAt ? { stateStartedAt } : {}),
      ...(activeToolName ? { activeToolName } : {}),
      ...(parsed?.mailType ? { promptMailType: parsed.mailType } : {}),
      ...(parsed?.fromSessionId ? { promptMailFromSessionId: parsed.fromSessionId } : {}),
      ...(parsed?.fromRunId ? { promptMailFromRunId: parsed.fromRunId } : {}),
      ...(workerPreamble ? { isDispatchedWorkerPrompt: true } : {}),
      ...(outReply ? { lastOutgoingAgentReplyAt: outReply.ts, lastOutgoingAgentReplyToIsBot: outReplyToIsBot } : {}),
      ...(inDeleg ? { lastIncomingDelegationAt: inDeleg.ts } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(parentSessionTitle ? { parentSessionTitle } : {}),
      ...(activeChildSessionIds ? { activeChildSessionIds } : {}),
      ...(openDispatchId ? { openDispatchId } : {}),
      ...(interruption ? { interruption } : {})
    }
  })
}

export function parsePendingQuestionPayload(rawPayload: unknown): NeedsYouQuestion[] {
  const payload =
    typeof rawPayload === 'string'
      ? (() => {
          try {
            return JSON.parse(rawPayload) as Record<string, unknown>
          } catch {
            return null
          }
        })()
      : (rawPayload as Record<string, unknown> | null)
  if (!payload || typeof payload !== 'object') return []
  const body = (payload.body ?? payload) as Record<string, unknown>
  if (!body || typeof body !== 'object') return []
  const resolution = body.resolution as { state?: string } | undefined
  if (resolution?.state === 'resolved') return []

  const rawQuestions = Array.isArray(body.questions) ? (body.questions as Array<Record<string, unknown>>) : []
  const parseOpts = (
    rawOpts: unknown
  ): { options: NeedsYouQuestionOption[]; recommended: number | null } => {
    const arr = Array.isArray(rawOpts) ? (rawOpts as Array<Record<string, unknown> | string>) : []
    const options: NeedsYouQuestionOption[] = []
    let recommended: number | null = null
    for (let i = 0; i < arr.length; i += 1) {
      const item = arr[i]
      const rawLabel =
        typeof item === 'string'
          ? item.trim()
          : typeof item?.label === 'string'
            ? item.label.trim()
            : ''
      if (!rawLabel) continue
      const isRec =
        /^\s*\(?recommended\)?\s*/i.test(rawLabel) ||
        /\(recommended\)/i.test(rawLabel) ||
        /（推荐）|\(推荐\)/.test(rawLabel)
      if (isRec && recommended === null) recommended = options.length
      const cleanLabel = rawLabel.replace(/^\s*\(?recommended\)?\s*/i, '').trim() || rawLabel
      const detail =
        typeof item === 'object' && item && typeof item.description === 'string' && item.description.trim()
          ? item.description.trim()
          : undefined
      options.push(detail ? { label: cleanLabel, detail } : { label: cleanLabel })
    }
    return { options, recommended }
  }

  const out: NeedsYouQuestion[] = []
  if (rawQuestions.length > 0) {
    for (const q of rawQuestions) {
      const prompt = (typeof q.question === 'string' ? q.question : typeof q.header === 'string' ? q.header : '').trim()
      if (!prompt) continue
      const { options, recommended } = parseOpts(q.options)
      out.push({
        prompt,
        options,
        ...(recommended !== null ? { recommended } : {}),
        ...(q.multiSelect === true ? { multi: true } : {})
      })
    }
    return out
  }

  const singlePrompt = typeof body.question === 'string' ? body.question.trim() : ''
  if (singlePrompt) {
    const { options, recommended } = parseOpts(body.options)
    out.push({
      prompt: singlePrompt,
      options,
      ...(recommended !== null ? { recommended } : {})
    })
  }
  return out
}

function resolveSessionDbPath(): string | null {
  const envDir = process.env.ORCA_USER_DATA_PATH?.trim()
  const candidates: string[] = []
  if (envDir) candidates.push(path.join(envDir, 'agent-session-domain.db'))
  if (process.platform === 'darwin') {
    candidates.push(path.join(homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db'))
  } else if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'orca', 'agent-session-domain.db'))
  } else {
    candidates.push(path.join(homedir(), '.config', 'orca', 'agent-session-domain.db'))
  }
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

/**
 * Read-only lookup of unresolved `kind='question'` elicitation prompts for currently waiting/blocked sessions.
 * Only runs when at least one session is actively waiting on user input (usually 0-2 sessions).
 */
async function readPendingQuestionsForSessions(
  sessionIds: readonly string[]
): Promise<Map<string, NeedsYouQuestion[]>> {
  const result = new Map<string, NeedsYouQuestion[]>()
  if (sessionIds.length === 0) return result
  const dbPath = resolveSessionDbPath()
  if (!dbPath) return result
  const bareIds = [...new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))]
  if (bareIds.length === 0) return result

  const uri = `file:${encodeURI(dbPath)}?mode=ro`
  const script = [
    'import json, sqlite3, sys',
    'uri = sys.argv[1]',
    'ids = json.loads(sys.argv[2])',
    'con = sqlite3.connect(uri, uri=True, timeout=1.5)',
    'out = {}',
    'for sid in ids:',
    '    row = con.execute("SELECT lifecycle_state, payload_json FROM journal_items WHERE session_id = ? AND kind = \'question\' ORDER BY rowid DESC LIMIT 1", (sid,)).fetchone()',
    '    if row and row[0] != "resolved" and row[1]:',
    '        out[sid] = row[1]',
    'print(json.dumps(out, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri, JSON.stringify(bareIds)],
      { timeout: 2500, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve(result)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, string>
          for (const [sid, raw] of Object.entries(parsed)) {
            const qs = parsePendingQuestionPayload(raw)
            if (qs.length > 0) result.set(sid, qs)
          }
        } catch {
          // ignore parse error
        }
        resolve(result)
      }
    )
  })
}

export interface TaskStepTurnPosition {
  sequence?: number | null
  ordinal?: number | null
  rowId?: number | null
}

export interface TaskStepTurnCheckInput {
  steps: readonly TaskStepItem[]
  stepTurnItemId?: string | null
  derivedTurnItemId?: string | null
  latestTurnItemId?: string | null
  stepPos?: TaskStepTurnPosition | null
  latestTurnPos?: TaskStepTurnPosition | null
  latestUserPromptPos?: TaskStepTurnPosition | null
}

export interface TaskStepsLookupEntry {
  steps: TaskStepItem[]
  turnItemId?: string | null
  derivedTurnItemId?: string | null
  latestTurnItemId?: string | null
  stepPos?: TaskStepTurnPosition | null
  latestTurnPos?: TaskStepTurnPosition | null
  latestUserPromptPos?: TaskStepTurnPosition | null
  turnOutcome?: string | null
  turnState?: string | null
}

function normalizeTaskStepStatus(raw: unknown): TaskStepStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished' || s === 'success' || s === 'succeeded') {
    return 'done'
  }
  if (s === 'in_progress' || s === 'in-progress' || s === 'inprogress' || s === 'running' || s === 'active' || s === 'working') {
    return 'in_progress'
  }
  if (s === 'skipped' || s === 'skip' || s === 'cancelled' || s === 'canceled' || s === 'aborted') {
    return 'skipped'
  }
  if (s === 'failed' || s === 'fail' || s === 'error' || s === 'errored') {
    return 'failed'
  }
  return 'pending'
}

/**
 * Parse a `journal_items` tool-call payload for real-time task steps.
 * Supports Antigravity (`update_steps`), Claude Code (`TodoWrite`), and Codex (`update_plan`).
 */
export function parseTaskStepsPayload(rawPayload: unknown): TaskStepItem[] {
  let obj: Record<string, unknown> | null = null
  if (typeof rawPayload === 'string') {
    try {
      const parsed = JSON.parse(rawPayload)
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>
    } catch {
      return []
    }
  } else if (rawPayload && typeof rawPayload === 'object') {
    obj = rawPayload as Record<string, unknown>
  }
  if (!obj) return []

  const body =
    obj.body && typeof obj.body === 'object' ? (obj.body as Record<string, unknown>) : obj
  const toolName = typeof body.name === 'string' ? body.name.trim() : ''
  const lowerName = toolName.toLowerCase()
  const input =
    body.input && typeof body.input === 'object'
      ? (body.input as Record<string, unknown>)
      : null
  if (!input) return []

  let rawList: unknown = null
  if (lowerName === 'update_steps') {
    rawList = input.steps
  } else if (lowerName === 'todowrite') {
    rawList = input.todos
  } else if (lowerName === 'update_plan') {
    rawList = input.plan
  } else {
    return []
  }

  if (!Array.isArray(rawList) || rawList.length === 0) return []

  const out: TaskStepItem[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawTitle =
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title
        : typeof rec.content === 'string' && rec.content.trim()
          ? rec.content
          : typeof rec.step === 'string' && rec.step.trim()
            ? rec.step
            : typeof rec.text === 'string' && rec.text.trim()
              ? rec.text
              : typeof rec.activeForm === 'string' && rec.activeForm.trim()
                ? rec.activeForm
                : ''
    const title = rawTitle.replace(/\s+/g, ' ').trim()
    if (!title) continue
    out.push({
      title,
      status: normalizeTaskStepStatus(rec.status)
    })
    if (out.length >= 50) break
  }
  return out
}

function toFiniteNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function compareTurnPositions(
  a?: TaskStepTurnPosition | null,
  b?: TaskStepTurnPosition | null
): number | null {
  if (!a || !b) return null
  const pairs: Array<[number | null, number | null]> = [
    [toFiniteNum(a.sequence), toFiniteNum(b.sequence)],
    [toFiniteNum(a.ordinal), toFiniteNum(b.ordinal)],
    [toFiniteNum(a.rowId), toFiniteNum(b.rowId)]
  ]
  let comparedAny = false
  for (const [av, bv] of pairs) {
    if (av === null || bv === null) continue
    comparedAny = true
    if (av !== bv) return av < bv ? -1 : 1
  }
  return comparedAny ? 0 : null
}

/**
 * Determines whether a session's latest task-step checklist actually belongs to an older turn
 * and must be discarded so multi-turn chats (especially Bot Home Chats) never leak an earlier task's
 * checklist onto a brand-new conversation turn (Item 165).
 *
 * Rules:
 * 1. Any real human prompt posted strictly after the step tool-call starts a new user turn -> hide stale steps.
 * 2. Exact turn-id match (`stepTurn === currentTurn`, where `currentTurn = derivedTurnItemId || latestTurnItemId`) -> keep.
 * 3. Cross-turn mismatch (`stepTurn !== currentTurn`, or fallback `stepPos < latestTurnPos`):
 *    - If the checklist is 100% settled (`done` / `skipped`), always hide (regardless of `rawState`).
 *    - If still in flight (`in_progress` / `pending` / `failed`), keep ONLY when no newer real human prompt
 *      occurred after the step (e.g., an active coordinator subtask woken up by a child worker's Agent Mail).
 */
export function shouldHideStaleTaskSteps(input: TaskStepTurnCheckInput): boolean {
  if (input.steps.length === 0) return true
  const allSettled = input.steps.every((st) => st.status === 'done' || st.status === 'skipped')

  const cmpToUserPrompt = compareTurnPositions(input.stepPos, input.latestUserPromptPos)
  if (cmpToUserPrompt !== null && cmpToUserPrompt < 0) {
    return true
  }

  const stepTurn = (input.stepTurnItemId || '').trim()
  const currentTurn = (input.derivedTurnItemId || '').trim() || (input.latestTurnItemId || '').trim()
  if (stepTurn && currentTurn) {
    if (stepTurn === currentTurn) return false
    return allSettled
  }

  const cmpToLatestTurn = compareTurnPositions(input.stepPos, input.latestTurnPos)
  if (cmpToLatestTurn !== null && cmpToLatestTurn < 0) {
    return allSettled
  }

  return false
}

/**
 * Backward-compatible wrapper checking whether task steps belong to an older turn and should be hidden.
 */
export function shouldHideStaleCompletedSteps(
  steps: readonly TaskStepItem[],
  _rawState: RawAgentState,
  turnItemId?: string | null,
  derivedTurnItemId?: string | null,
  latestTurnItemId?: string | null,
  positions?: {
    stepPos?: TaskStepTurnPosition | null
    latestTurnPos?: TaskStepTurnPosition | null
    latestUserPromptPos?: TaskStepTurnPosition | null
  }
): boolean {
  return shouldHideStaleTaskSteps({
    steps,
    stepTurnItemId: turnItemId,
    derivedTurnItemId,
    latestTurnItemId,
    stepPos: positions?.stepPos,
    latestTurnPos: positions?.latestTurnPos,
    latestUserPromptPos: positions?.latestUserPromptPos
  })
}

/**
 * Single batched read-only SQLite query fetching the latest step-tool call, latest turn anchor/outcome,
 * and latest real user prompt position per session_id across all requested sessions (zero extra subprocess spawns).
 */
async function readTaskStepsForSessions(
  sessionIds: readonly string[]
): Promise<Map<string, TaskStepsLookupEntry>> {
  const result = new Map<string, TaskStepsLookupEntry>()
  if (sessionIds.length === 0) return result
  const dbPath = resolveSessionDbPath()
  if (!dbPath) return result
  const bareIds = [...new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))]
  if (bareIds.length === 0) return result

  const uri = `file:${encodeURI(dbPath)}?mode=ro`
  const script = [
    'import json, sqlite3, sys',
    'uri = sys.argv[1]',
    'ids = json.loads(sys.argv[2])',
    'con = sqlite3.connect(uri, uri=True, timeout=1.5)',
    'steps_out = {}',
    'turns_out = {}',
    'prompts_out = {}',
    'CHUNK = 400',
    'for i in range(0, len(ids), CHUNK):',
    '    chunk = ids[i:i+CHUNK]',
    '    ph = ",".join("?" for _ in chunk)',
    '    step_sql = f"""',
    '        WITH ranked AS (',
    '            SELECT',
    '                ji.session_id,',
    '                COALESCE(NULLIF(ji.turn_item_id, \'\'), json_extract(ji.payload_json, \'$.turnScope.turnItemId\')) AS step_turn_item_id,',
    '                cs.derived_turn_item_id,',
    '                ji.sequence AS step_seq,',
    '                ji.ordinal AS step_ord,',
    '                ji.rowid AS step_rowid,',
    '                ji.payload_json,',
    '                ROW_NUMBER() OVER (',
    '                    PARTITION BY ji.session_id',
    '                    ORDER BY ji.sequence DESC, ji.ordinal DESC, ji.rowid DESC',
    '                ) AS rn',
    '            FROM journal_chat_state cs',
    '            JOIN journal_items ji',
    '              ON ji.session_id = cs.session_id',
    '             AND ji.epoch = cs.epoch',
    '             AND ji.hidden = 0',
    '             AND ji.kind = \'tool-call\'',
    '             AND ji.sequence >= cs.context_boundary',
    '            WHERE cs.session_id IN ({ph})',
    '              AND json_extract(ji.payload_json, \'$.body.name\') IN (\'update_steps\', \'TodoWrite\', \'update_plan\')',
    '        )',
    '        SELECT session_id, step_turn_item_id, derived_turn_item_id, step_seq, step_ord, step_rowid, payload_json',
    '        FROM ranked',
    '        WHERE rn = 1',
    '    """',
    '    chunk_step_sids = []',
    '    for sid, turn_id, derived_turn_id, step_seq, step_ord, step_rowid, payload in con.execute(step_sql, chunk):',
    '        if payload:',
    '            steps_out[sid] = [turn_id, derived_turn_id, step_seq, step_ord, step_rowid, payload]',
    '            chunk_step_sids.append(sid)',
    '    turn_sql = f"""',
    '        WITH ranked_turns AS (',
    '            SELECT',
    '                ji.session_id,',
    '                ji.item_id AS latest_turn_item_id,',
    '                ji.sequence AS latest_turn_seq,',
    '                ji.ordinal AS latest_turn_ord,',
    '                ji.rowid AS latest_turn_rowid,',
    '                COALESCE(json_extract(ji.payload_json, \'$.body.outcome\'), json_extract(ji.payload_json, \'$.outcome\')) AS outcome,',
    '                COALESCE(json_extract(ji.payload_json, \'$.body.state\'), json_extract(ji.payload_json, \'$.state\')) AS state,',
    '                ROW_NUMBER() OVER (',
    '                    PARTITION BY ji.session_id',
    '                    ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '                ) AS rn',
    '            FROM journal_chat_state cs',
    '            JOIN journal_items ji',
    '              ON ji.session_id = cs.session_id',
    '             AND ji.epoch = cs.epoch',
    '             AND ji.hidden = 0',
    '             AND ji.kind = \'turn\'',
    '            WHERE cs.session_id IN ({ph})',
    '        )',
    '        SELECT session_id, latest_turn_item_id, latest_turn_seq, latest_turn_ord, latest_turn_rowid, outcome, state',
    '        FROM ranked_turns',
    '        WHERE rn = 1',
    '    """',
    '    for sid, latest_turn_id, t_seq, t_ord, t_rowid, outcome, state in con.execute(turn_sql, chunk):',
    '        if latest_turn_id or outcome or state:',
    '            turns_out[sid] = [latest_turn_id, t_seq, t_ord, t_rowid, outcome, state]',
    '    if chunk_step_sids:',
    '        sph = ",".join("?" for _ in chunk_step_sids)',
    '        prompt_sql = f"""',
    '            WITH ranked_prompts AS (',
    '                SELECT',
    '                    ji.session_id,',
    '                    ji.sequence AS prompt_seq,',
    '                    ji.ordinal AS prompt_ord,',
    '                    ji.rowid AS prompt_rowid,',
    '                    ROW_NUMBER() OVER (',
    '                        PARTITION BY ji.session_id',
    '                        ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '                    ) AS rn',
    '                FROM journal_chat_state cs',
    '                JOIN journal_items ji',
    '                  ON ji.session_id = cs.session_id',
    '                 AND ji.epoch = cs.epoch',
    '                 AND ji.hidden = 0',
    '                 AND ji.prompt = 1',
    '                 AND ji.item_id NOT LIKE \'legacy:%:step%\'',
    '                 AND COALESCE(json_extract(ji.payload_json, \'$.body.blocks[0].text\'), \'\') NOT LIKE \'──── From:%\'',
    '                 AND COALESCE(json_extract(ji.payload_json, \'$.body.blocks[0].text\'), \'\') NOT LIKE \'Orca restarted.%\'',
    '                WHERE cs.session_id IN ({sph})',
    '            )',
    '            SELECT session_id, prompt_seq, prompt_ord, prompt_rowid',
    '            FROM ranked_prompts',
    '            WHERE rn = 1',
    '        """',
    '        for sid, p_seq, p_ord, p_rowid in con.execute(prompt_sql, chunk_step_sids):',
    '            prompts_out[sid] = [p_seq, p_ord, p_rowid]',
    'print(json.dumps({"steps": steps_out, "turns": turns_out, "prompts": prompts_out}, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri, JSON.stringify(bareIds)],
      { timeout: 2500, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve(result)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as {
            steps?: Record<string, [string | null, string | null, number | null, number | null, number | null, string]>
            turns?: Record<string, [string | null, number | null, number | null, number | null, string | null, string | null]>
            prompts?: Record<string, [number | null, number | null, number | null]>
          }
          const stepsMap = parsed?.steps ?? {}
          const turnsMap = parsed?.turns ?? {}
          const promptsMap = parsed?.prompts ?? {}
          const allSids = new Set<string>([...Object.keys(stepsMap), ...Object.keys(turnsMap)])
          for (const sid of allSids) {
            const tuple = stepsMap[sid]
            const turnTuple = turnsMap[sid]
            const promptTuple = promptsMap[sid]
            const rawSteps = Array.isArray(tuple) && tuple.length >= 6 ? parseTaskStepsPayload(tuple[5]) : []
            const stepTurnItemId = Array.isArray(tuple) ? (tuple[0] ?? null) : null
            const derivedTurnItemId = Array.isArray(tuple) ? (tuple[1] ?? null) : null
            const stepPos: TaskStepTurnPosition | null =
              Array.isArray(tuple) && tuple.length >= 5
                ? { sequence: tuple[2], ordinal: tuple[3], rowId: tuple[4] }
                : null
            const latestTurnItemId = Array.isArray(turnTuple) ? (turnTuple[0] ?? null) : null
            const latestTurnPos: TaskStepTurnPosition | null =
              Array.isArray(turnTuple) && turnTuple.length >= 4
                ? { sequence: turnTuple[1], ordinal: turnTuple[2], rowId: turnTuple[3] }
                : null
            const latestUserPromptPos: TaskStepTurnPosition | null =
              Array.isArray(promptTuple) && promptTuple.length >= 3
                ? { sequence: promptTuple[0], ordinal: promptTuple[1], rowId: promptTuple[2] }
                : null
            const turnOutcome = Array.isArray(turnTuple) ? (turnTuple[4] ?? null) : null
            const turnState = Array.isArray(turnTuple) ? (turnTuple[5] ?? null) : null

            const steps =
              rawSteps.length > 0 &&
              !shouldHideStaleTaskSteps({
                steps: rawSteps,
                stepTurnItemId,
                derivedTurnItemId,
                latestTurnItemId,
                stepPos,
                latestTurnPos,
                latestUserPromptPos
              })
                ? rawSteps
                : []

            if (steps.length > 0 || turnOutcome || turnState) {
              result.set(sid, {
                steps,
                turnItemId: stepTurnItemId,
                derivedTurnItemId,
                latestTurnItemId,
                stepPos,
                latestTurnPos,
                latestUserPromptPos,
                turnOutcome,
                turnState
              })
            }
          }
        } catch {
          // ignore parse error
        }
        resolve(result)
      }
    )
  })
}

export function createOrcaCliAdapter(): OrcaCliAdapter {
  const launchPromptCache = new Map<
    string,
    { updatedAt: number; promptKey: string; parsed: ParsedDelegatedLaunchPrompt | null }
  >()
  const taskStepsCache = new Map<
    string,
    { updatedAt: number; rawState: RawAgentState; entry: TaskStepsLookupEntry | null }
  >()
  const botMetaCache = new Map<string, BotChatsMeta>()
  const itemDetailCache = new Map<string, { item?: RawBotItemRow; events: readonly RawBotItemEvent[] }>()
  const cachedItemsByBot = new Map<string, NeedsYouItem[]>()
  let cachedBotNames: string[] = []
  let cachedBotCatalog: BotCatalogRow[] = []
  let botListFetchedAt = 0
  let cachedNeedsYouItems: NeedsYouItem[] = []
  let cachedWorktrees: RawPsWorktree[] = []
  let cachedInbox: RawInboxMessage[] = []
  let cachedWorkers: RawWorkerRow[] = []
  let cachedRuns: RawRunRow[] = []
  let hasSlowBaseline = false
  let lastHadActiveOrchestration = false

  async function tryClickNativeChat(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }> {
    const clean = title.trim()
    if (!clean) return { ok: false, error: '对话标题为空' }

    const rawQueries =
      clean.length > 14
        ? [clean.slice(0, 24), clean.slice(0, 12), clean.slice(0, 8)]
        : clean.length > 10
          ? [clean, clean.slice(0, 8)]
          : [clean, clean]
    const queries = rawQueries.filter((q, idx) => q.length > 0 && (idx === 0 || q !== rawQueries[idx - 1]))
    if (queries.length < 2) queries.push(clean)

    const initialDelay = Math.max(0, options?.initialDelayMs ?? 0)
    if (initialDelay > 0) await sleep(initialDelay)

    let lastClickError: string | undefined
    for (let attempt = 0; attempt < queries.length; attempt += 1) {
      if (attempt > 0) await sleep(attempt === 1 ? 240 : 320)
      const query = queries[attempt]
      const snap = await runOrcaJson(
        [
          'computer',
          'get-app-state',
          '--app',
          ORCA_BUNDLE_ID,
          `--query=${query}`,
          '--no-screenshot',
          '--json'
        ],
        8000,
        tmpdir()
      )
      if (!snap.ok) {
        return { ok: false, error: snap.error || '无法读取 Orca 窗口元素' }
      }
      const treeText = (snap.result as { snapshot?: { treeText?: string } } | null)?.snapshot?.treeText || ''
      const hits = findChatElementsInTree(treeText, clean)
      if (hits.length === 0) continue

      let retryOnNextAttempt = false
      for (const hit of hits) {
        const clickArgs = [
          'computer',
          'click',
          '--app',
          ORCA_BUNDLE_ID,
          '--element-index',
          String(hit.index),
          '--no-screenshot',
          '--json'
        ]
        let clicked = await runOrcaJson(clickArgs, 8000, tmpdir())
        if (!clicked.ok && shouldRetryClickWithRestoreWindow(clicked.error)) {
          clicked = await runOrcaJson([...clickArgs, '--restore-window'], 8000, tmpdir())
        }
        if (clicked.ok) {
          return { ok: true, via: hit.via }
        }
        lastClickError = clicked.error || '点击目标对话标签失败'
        if (shouldFallbackToNextClickCandidate(clicked.error)) {
          retryOnNextAttempt = true
          continue
        }
        return { ok: false, error: lastClickError }
      }
      if (!retryOnNextAttempt) break
    }
    return { ok: false, error: lastClickError || '未在当前窗口找到对应对话标签' }
  }

  async function probeLaunchDelegation(
    sessionId: string,
    psPrompt: string
  ): Promise<{ ok: boolean; parsed: ParsedDelegatedLaunchPrompt | null }> {
    const res = await runOrcaJson(
      ['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'],
      5000,
      tmpdir()
    )
    if (!res.ok) return { ok: false, parsed: null }
    const entries =
      ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
    const targetPrefix = normalizeWhitespace(psPrompt).slice(0, 40)
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry.kind !== 'message' || entry.role !== 'user' || !entry.text?.trim()) continue
      if (targetPrefix && !normalizeWhitespace(entry.text).startsWith(targetPrefix)) {
        continue
      }
      return { ok: true, parsed: parseDelegatedLaunchPrompt(entry.text) }
    }
    return { ok: true, parsed: null }
  }

  async function fetchBotChatsMeta(botName: string, nowMs: number): Promise<void> {
    const res = await runOrcaJson(['bot', 'chats', '--bot', botName, '--json'], 8000)
    if (!res.ok) return
    const chats = ((res.result as { chats?: RawBotChatRow[] } | null)?.chats ?? []) as RawBotChatRow[]
    let homeChatId: string | null = null
    const titlesById = new Map<string, string>()
    for (const c of chats) {
      const cid = bareSessionId(c.id)
      if (!cid) continue
      if (c.home === true && c.closed !== true && !homeChatId) {
        homeChatId = cid
      }
      if (c.title && c.title.trim()) {
        titlesById.set(cid, c.title.trim())
      }
    }
    botMetaCache.set(botName, { homeChatId, titlesById, fetchedAt: nowMs })
  }

  function parseAgentListRows(result: unknown): { sessions: LiveSession[]; liveIds: Set<string> } {
    const rows = ((result as { agents?: RawAgentRow[] } | null)?.agents ?? []) as RawAgentRow[]
    const sessions: LiveSession[] = []
    const liveIds = new Set<string>()
    for (const row of rows) {
      if (!row.orcaSessionId) continue
      const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
      liveIds.add(bareSessionId(row.orcaSessionId))
      sessions.push({
        id: row.orcaSessionId,
        kind: row.kind === 'terminal' ? 'terminal' : 'chat',
        agent: row.agent || 'agent',
        rawState: normalizeState(row.state),
        worktreeId: row.worktreeId || '',
        workspace: row.workspace || '未分组工作区',
        repo: row.repo || '',
        paneKey: row.paneKey || '',
        title: (row.title || '').trim() || row.workspace || '未命名对话',
        lastAssistantMessage: (row.lastAssistantMessage || '').trim(),
        updatedAt,
        activeChildCount: 0,
        hasLiveParent: false
      })
    }
    return { sessions, liveIds }
  }

  function needsOrchestrationFetch(worktrees: readonly RawPsWorktree[], sessions: readonly LiveSession[]): boolean {
    if (sessions.some((s) => s.rawState === 'working')) return true
    for (const w of worktrees) {
      for (const a of w.agents ?? []) {
        if ((a.children ?? []).some(isChildActive)) return true
        const p = (a.prompt || '').trim()
        if (!p) continue
        if (parseInterAgentPrompt(p) || isOrcaWorkerPreamble(p)) return true
      }
    }
    return false
  }

  function botsNeedingMetaRefresh(worktrees: readonly RawPsWorktree[], nowMs: number): string[] {
    const toFetch: string[] = []
    for (const w of worktrees) {
      if (!(w.botHome === true || w.repo === 'Bots')) continue
      const botName = (w.bot || w.displayName || '').trim()
      if (!botName) continue
      const agents = w.agents ?? []
      if (agents.length === 0) continue
      const cached = botMetaCache.get(botName)
      const cacheFresh = Boolean(cached && nowMs - cached.fetchedAt < BOT_META_TTL_MS)
      if (cacheFresh) continue
      const homeCandidates = agents.filter((a) => isHomeActivityTitle(a.activity?.title))
      const missingTopicTitle = agents.some((a) => {
        const t = (a.activity?.title || '').trim()
        return !t || t.toLowerCase() === botName.toLowerCase()
      })
      if (homeCandidates.length !== 1 || missingTopicTitle) {
        toFetch.push(botName)
      }
    }
    return toFetch
  }

  async function attachSessionDbEnrichments(
    list: LiveSession[],
    opts: { fullStepsScan: boolean; nowMs?: number }
  ): Promise<LiveSession[]> {
    const nowMs = opts.nowMs ?? Date.now()
    const liveBareIds = new Set<string>()
    const waitingIds: string[] = []
    const stepQueryIds: string[] = []
    const updatedAtByBare = new Map<string, number>()
    const rawStateByBare = new Map<string, RawAgentState>()
    const psByPane = new Map<string, RawPsAgent>()
    const psBySid = new Map<string, RawPsAgent>()
    for (const w of cachedWorktrees) {
      for (const a of w.agents ?? []) {
        if (a.paneKey) psByPane.set(a.paneKey, a)
        const aid = bareSessionId(a.orcaSessionId)
        if (aid) psBySid.set(aid, a)
      }
    }

    for (const s of list) {
      const bare = bareSessionId(s.id)
      if (!bare) continue
      liveBareIds.add(bare)
      updatedAtByBare.set(bare, s.updatedAt || 0)
      rawStateByBare.set(bare, s.rawState)
      if (s.rawState === 'waiting' || s.rawState === 'blocked') {
        waitingIds.push(s.id)
      }
      if (s.kind === 'chat') {
        const cached = taskStepsCache.get(bare)
        if (
          opts.fullStepsScan ||
          s.rawState === 'working' ||
          !cached ||
          cached.updatedAt !== (s.updatedAt || 0) ||
          cached.rawState !== s.rawState
        ) {
          stepQueryIds.push(s.id)
        }
      }
    }

    for (const cachedBare of taskStepsCache.keys()) {
      if (!liveBareIds.has(cachedBare)) taskStepsCache.delete(cachedBare)
    }

    const [pendingMap, freshStepsMap] = await Promise.all([
      waitingIds.length > 0 ? readPendingQuestionsForSessions(waitingIds) : Promise.resolve(new Map<string, NeedsYouQuestion[]>()),
      stepQueryIds.length > 0 ? readTaskStepsForSessions(stepQueryIds) : Promise.resolve(new Map<string, TaskStepsLookupEntry>())
    ])

    for (const id of stepQueryIds) {
      const bare = bareSessionId(id)
      if (!bare) continue
      taskStepsCache.set(bare, {
        updatedAt: updatedAtByBare.get(bare) ?? 0,
        rawState: rawStateByBare.get(bare) ?? 'done',
        entry: freshStepsMap.get(bare) ?? null
      })
    }

    return list.map((s) => {
      const bare = bareSessionId(s.id)
      const qs = pendingMap.get(bare)
      const cachedStep = s.kind === 'chat' ? taskStepsCache.get(bare)?.entry : null
      const taskSteps =
        cachedStep &&
        cachedStep.steps.length > 0 &&
        !shouldHideStaleCompletedSteps(
          cachedStep.steps,
          s.rawState,
          cachedStep.turnItemId,
          cachedStep.derivedTurnItemId,
          cachedStep.latestTurnItemId,
          {
            stepPos: cachedStep.stepPos,
            latestTurnPos: cachedStep.latestTurnPos,
            latestUserPromptPos: cachedStep.latestUserPromptPos
          }
        )
          ? cachedStep.steps
          : undefined
      const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySid.get(bare)
      const effectiveOutcome = ps?.mainAgent?.outcome || cachedStep?.turnOutcome || null
      const effectiveTurnState = ps?.mainAgent?.state || cachedStep?.turnState || null
      const interruption = detectSessionInterruption({
        rawState: s.rawState,
        activeChildCount: s.activeChildCount,
        interrupted: ps?.interrupted,
        turnOutcome: effectiveOutcome,
        mainAgentOutcome: ps?.mainAgent?.outcome,
        dbTurnOutcome: cachedStep?.turnOutcome,
        turnState: effectiveTurnState,
        lastAssistantMessage: s.lastAssistantMessage,
        taskSteps: taskSteps ?? s.taskSteps,
        updatedAt: s.updatedAt,
        now: nowMs,
        openDispatchId: s.openDispatchId
      })
      const hasQs = Boolean(qs && qs.length > 0)
      const interruptionChanged =
        (interruption?.kind ?? '') !== (s.interruption?.kind ?? '') ||
        (interruption?.label ?? '') !== (s.interruption?.label ?? '') ||
        (interruption?.detail ?? '') !== (s.interruption?.detail ?? '')
      if (!hasQs && !taskSteps && !interruptionChanged) return s
      const { interruption: _prevInt, ...base } = s
      return {
        ...base,
        ...(hasQs ? { pendingQuestions: qs } : {}),
        ...(taskSteps ? { taskSteps } : {}),
        ...(interruption ? { interruption } : {})
      }
    })
  }

  return {
    async listSessions(options?: ListSessionsOptions): Promise<LiveSession[]> {
      const track = options?.track ?? (hasSlowBaseline ? 'slow' : 'slow')
      const nowMs = Date.now()

      // Fast track: 1 single subprocess (`agent list --json`, ~43 KB) overlaid with cached slow hierarchy.
      if (track === 'fast' && hasSlowBaseline) {
        const listRes = await runOrcaJson(['agent', 'list', '--json'])
        if (!listRes.ok) throw new Error(listRes.error || '读取对话列表失败')
        const { sessions, liveIds } = parseAgentListRows(listRes.result)
        for (const cachedId of launchPromptCache.keys()) {
          if (!liveIds.has(cachedId)) launchPromptCache.delete(cachedId)
        }
        const cachedLaunchDelegations = new Map<string, ParsedDelegatedLaunchPrompt>()
        for (const [sid, entry] of launchPromptCache.entries()) {
          if (entry.parsed) cachedLaunchDelegations.set(sid, entry.parsed)
        }
        const fastEnriched = applyWorktreeHierarchy(
          sessions,
          cachedWorktrees,
          cachedInbox,
          nowMs,
          cachedWorkers,
          cachedRuns,
          cachedLaunchDelegations,
          botMetaCache
        )
        return attachSessionDbEnrichments(fastEnriched, { fullStepsScan: false, nowMs })
      }

      // Slow track: run `agent list` + `worktree ps --limit 200` + conditional slim-paged `--full` orchestration
      // in ONE parallel wave whenever orchestration was active or forced, cutting slow-track p50 from ~475ms to ~255ms!
      const prefetchOrch = Boolean(options?.forceOrchestration) || !hasSlowBaseline || lastHadActiveOrchestration
      const [listRes, psRes, preInboxRes, preWorkersRes, preRunsRes] = await Promise.all([
        runOrcaJson(['agent', 'list', '--json']),
        runOrcaJson(['worktree', 'ps', '--limit', '200', '--json']),
        prefetchOrch ? runOrcaJson(['orchestration', 'inbox', '--limit', '30', '--full', '--json']) : Promise.resolve(null),
        prefetchOrch
          ? runOrcaJson(['orchestration', 'worker-list', '--limit', '30', '--full', '--json'])
          : Promise.resolve(null),
        prefetchOrch ? runOrcaJson(['orchestration', 'run-list', '--limit', '20', '--full', '--json']) : Promise.resolve(null)
      ])
      if (!listRes.ok) throw new Error(listRes.error || '读取对话列表失败')
      if (!psRes.ok) throw new Error(psRes.error || '读取后台子任务状态失败')

      const { sessions, liveIds } = parseAgentListRows(listRes.result)
      for (const cachedId of launchPromptCache.keys()) {
        if (!liveIds.has(cachedId)) launchPromptCache.delete(cachedId)
      }

      const worktrees = ((psRes.result as { worktrees?: RawPsWorktree[] } | null)?.worktrees ?? []) as RawPsWorktree[]
      cachedWorktrees = worktrees

      const hasActiveOrchNow = needsOrchestrationFetch(worktrees, sessions)
      lastHadActiveOrchestration = hasActiveOrchNow
      const shouldFetchOrch = Boolean(options?.forceOrchestration) || hasActiveOrchNow
      const botsToRefresh = botsNeedingMetaRefresh(worktrees, nowMs)

      if (prefetchOrch) {
        let inboxRes = preInboxRes!
        if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
          inboxRes = await runOrcaJson(['orchestration', 'inbox', '--limit', '15', '--full', '--json'])
        }
        if (inboxRes.ok) {
          cachedInbox = ((inboxRes.result as { messages?: RawInboxMessage[] } | null)?.messages ??
            []) as RawInboxMessage[]
        }
        if (preWorkersRes?.ok) {
          cachedWorkers = ((preWorkersRes.result as { workers?: RawWorkerRow[] } | null)?.workers ??
            []) as RawWorkerRow[]
        }
        if (preRunsRes?.ok) {
          cachedRuns = ((preRunsRes.result as { runs?: RawRunRow[] } | null)?.runs ?? []) as RawRunRow[]
        }
        if (botsToRefresh.length > 0) {
          await Promise.all(botsToRefresh.map((name) => fetchBotChatsMeta(name, nowMs)))
        }
      } else if (shouldFetchOrch || botsToRefresh.length > 0) {
        const orchPromises = shouldFetchOrch
          ? [
              runOrcaJson(['orchestration', 'inbox', '--limit', '30', '--full', '--json']),
              runOrcaJson(['orchestration', 'worker-list', '--limit', '30', '--full', '--json']),
              runOrcaJson(['orchestration', 'run-list', '--limit', '20', '--full', '--json'])
            ]
          : []
        const botPromises = botsToRefresh.map((name) => fetchBotChatsMeta(name, nowMs))
        const [orchResults] = await Promise.all([Promise.all(orchPromises), Promise.all(botPromises)])

        if (shouldFetchOrch) {
          let inboxRes = orchResults[0]
          const workersRes = orchResults[1]
          const runsRes = orchResults[2]
          if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
            inboxRes = await runOrcaJson(['orchestration', 'inbox', '--limit', '15', '--full', '--json'])
          }
          if (inboxRes.ok) {
            cachedInbox = ((inboxRes.result as { messages?: RawInboxMessage[] } | null)?.messages ??
              []) as RawInboxMessage[]
          }
          if (workersRes.ok) {
            cachedWorkers = ((workersRes.result as { workers?: RawWorkerRow[] } | null)?.workers ??
              []) as RawWorkerRow[]
          }
          if (runsRes.ok) {
            cachedRuns = ((runsRes.result as { runs?: RawRunRow[] } | null)?.runs ?? []) as RawRunRow[]
          }
        }
      }

      hasSlowBaseline = true

      const initialEnriched = applyWorktreeHierarchy(
        sessions,
        cachedWorktrees,
        cachedInbox,
        nowMs,
        cachedWorkers,
        cachedRuns,
        new Map(),
        botMetaCache
      )
      const launchDelegations = new Map<string, ParsedDelegatedLaunchPrompt>()
      const probeQueue: { sid: string; sessionId: string; updatedAt: number; prompt: string; promptKey: string }[] = []

      for (const s of initialEnriched) {
        const sid = bareSessionId(s.id)
        if (s.kind !== 'chat' || s.isBotChat || s.promptMailType || s.isDispatchedWorkerPrompt || s.isSupervisedWorker) {
          continue
        }
        const prompt = (s.prompt || '').trim()
        if (!prompt || s.isAgentLaunchedDelegation) continue
        const promptKey = normalizeWhitespace(prompt)
        const cached = launchPromptCache.get(sid)
        if (cached && (cached.updatedAt === s.updatedAt || cached.promptKey === promptKey)) {
          if (cached.parsed) launchDelegations.set(sid, cached.parsed)
          continue
        }
        const isActiveOrRecent =
          s.rawState === 'working' || (s.updatedAt > 0 && nowMs - s.updatedAt <= LAUNCH_PROBE_RECENT_WINDOW_MS)
        if (isActiveOrRecent && probeQueue.length < MAX_LAUNCH_PROBES_PER_POLL) {
          probeQueue.push({ sid, sessionId: s.id, updatedAt: s.updatedAt, prompt, promptKey })
        }
      }

      if (probeQueue.length > 0) {
        const probed = await Promise.all(
          probeQueue.map(async (item) => ({
            ...item,
            outcome: await probeLaunchDelegation(item.sessionId, item.prompt)
          }))
        )
        for (const res of probed) {
          if (res.outcome.ok) {
            launchPromptCache.set(res.sid, {
              updatedAt: res.updatedAt,
              promptKey: res.promptKey,
              parsed: res.outcome.parsed
            })
          }
          if (res.outcome.parsed) launchDelegations.set(res.sid, res.outcome.parsed)
        }
      }

      if (launchDelegations.size === 0) {
        return attachSessionDbEnrichments(initialEnriched, { fullStepsScan: true, nowMs })
      }
      const finalEnriched = applyWorktreeHierarchy(
        sessions,
        cachedWorktrees,
        cachedInbox,
        nowMs,
        cachedWorkers,
        cachedRuns,
        launchDelegations,
        botMetaCache
      )
      return attachSessionDbEnrichments(finalEnriched, { fullStepsScan: true, nowMs })
    },

    async listNeedsYouItems(): Promise<NeedsYouItem[]> {
      const nowMs = Date.now()
      try {
        if (cachedBotNames.length === 0 || nowMs - botListFetchedAt >= BOT_LIST_TTL_MS) {
          const botsRes = await runOrcaJson(['bot', 'list', '--json'], 6000)
          if (botsRes.ok) {
            const bots = ((botsRes.result as { bots?: RawBotRow[] } | null)?.bots ?? []) as RawBotRow[]
            cachedBotNames = bots.map((b) => (b.name || '').trim()).filter(Boolean)
            cachedBotCatalog = bots
              .filter((b) => Boolean((b.name || '').trim()))
              .map((b) => {
                const raw = b as RawBotRow & { id?: string; agent?: string; paused?: boolean; emoji?: string }
                return {
                  id: raw.id || `bot:${(raw.name || '').trim()}`,
                  name: (raw.name || '').trim(),
                  ...(raw.emoji ? { emoji: raw.emoji } : {}),
                  ...(raw.agent ? { agent: raw.agent } : {}),
                  ...(raw.paused ? { paused: true } : {})
                }
              })
            botListFetchedAt = nowMs
          }
        }
        if (cachedBotNames.length === 0) return cachedNeedsYouItems

        const perBot = await Promise.all(
          cachedBotNames.map(async (botName) => {
            const res = await runOrcaJson(
              ['bot', 'item', 'list', '--bot', botName, '--status', 'needs-you', '--json'],
              6000
            )
            if (!res.ok) {
              return { botName, ok: false as const, rows: [] as RawBotItemRow[] }
            }
            const rows = ((res.result as { items?: RawBotItemRow[] } | null)?.items ?? []) as RawBotItemRow[]
            const liveRows = rows.filter((r) => !r.status || isNeedsYouStatus(r.status))
            return { botName, ok: true as const, rows: liveRows }
          })
        )

        const allBotItems = await Promise.all(
          perBot.map(async ({ botName, ok, rows }) => {
            if (!ok) {
              return cachedItemsByBot.get(botName) ?? []
            }
            if (rows.length === 0) {
              cachedItemsByBot.set(botName, [])
              return [] as NeedsYouItem[]
            }

            const parsed = await Promise.all(
              rows.map(async (raw) => {
                const initial = parseNeedsYouItem(raw, undefined, botName)
                if (!initial) return null
                const rawHasStructured =
                  typeof raw.question === 'object' &&
                  raw.question !== null &&
                  Array.isArray(raw.question.questions) &&
                  raw.question.questions.some((q) => Array.isArray(q.options) && q.options.length > 0)
                const needsShowDetail = initial.number > 0 && (!rawHasStructured || !initial.context)
                if (!needsShowDetail) return initial

                const cacheKey = `${initial.uid || initial.number}:${initial.version}:${initial.updatedAt}`
                let detail = itemDetailCache.get(cacheKey)
                if (!detail) {
                  const showRes = await runOrcaJson(['bot', 'item', 'show', String(initial.number), '--json'], 6000)
                  if (showRes.ok) {
                    const showObj = showRes.result as { item?: RawBotItemRow; events?: RawBotItemEvent[] } | null
                    const showItem = showObj?.item
                    const showEvents = (showObj?.events ?? []) as RawBotItemEvent[]
                    // If the item already transitioned out of `needs_you`, drop it immediately without caching.
                    if (showItem?.status && !isNeedsYouStatus(showItem.status)) {
                      itemDetailCache.delete(cacheKey)
                      return null
                    }
                    detail = { item: showItem, events: showEvents }
                    itemDetailCache.set(cacheKey, detail)
                    if (itemDetailCache.size > ITEM_DETAIL_CACHE_MAX) {
                      const oldest = itemDetailCache.keys().next().value
                      if (oldest) itemDetailCache.delete(oldest)
                    }
                  }
                }
                if (!detail) return initial
                const mergedRaw = detail.item ? { ...raw, ...detail.item } : raw
                return parseNeedsYouItem(mergedRaw, detail.events, botName)
              })
            )

            const liveItems = parsed.filter((item): item is NeedsYouItem => Boolean(item))
            cachedItemsByBot.set(botName, liveItems)
            return liveItems
          })
        )

        const items = allBotItems.flat().sort((a, b) => b.updatedAt - a.updatedAt)
        cachedNeedsYouItems = items
        return items
      } catch {
        return cachedNeedsYouItems
      }
    },

    async answerNeedsYouItem(
      item: NeedsYouItem,
      answer: string
    ): Promise<{ ok: boolean; via?: 'handoff' | 'agent_send'; message?: string }> {
      const body = answer.trim()
      if (!body) return { ok: false, message: '请输入回答内容' }

      // Empirically verified on local Orca (1.4.302): `orca bot item comment` rejects non-bot callers
      // (`Only a bot writes items, from one of its own chats`). Route the owner's decision directly to the owning
      // Bot's conversation via `orchestration send --type handoff` (requiring `--from` in a clean worker env)
      // so the Bot wakes immediately, executes the decision, and transitions item #<number> out of Needs you.
      const handoffBody = [
        `针对事项 #${item.number}「${item.title}」的拍板回复：`,
        '',
        body,
        '',
        `请按此决定继续推进，并将事项 #${item.number} 状态更新为 in-progress 或完成后关闭。`
      ].join('\n')

      const orchArgs = [
        'orchestration',
        'send',
        '--from',
        'plugin:triage-inbox',
        '--to',
        `bot:${item.botName}`,
        ...(item.chatId ? ['--chat', bareSessionId(item.chatId)] : ['--item', String(item.number)]),
        '--type',
        'handoff',
        '--subject',
        `回复事项 #${item.number}`,
        `--body=${handoffBody}`,
        '--json'
      ]
      const orchRes = await runOrcaJson(orchArgs, 15000)
      if (orchRes.ok) {
        return {
          ok: true,
          via: 'handoff',
          message: `已将拍板回复发给 ${item.botName}（#${item.number}），正在唤醒继续处理`
        }
      }

      // Fallback: if the item has a live chatId, send directly to the chat session.
      if (item.chatId) {
        const directRes = await runOrcaJson(
          ['agent', 'send', '--json', '--id', formatSessionRef(item.chatId), `--text=${handoffBody}`],
          15000
        )
        if (directRes.ok) {
          return {
            ok: true,
            via: 'agent_send',
            message: `已直接将拍板回复发送到 ${item.botName} 对话（#${item.number}）`
          }
        }
      }

      return { ok: false, message: orchRes.error || `发送拍板回复给 ${item.botName} 失败` }
    },

    async focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }> {
      const bot = botName.trim()
      const bareId = sessionId.replace(/^chat:/, '').replace(/^orca_session_id:/, '').trim()
      if (!bot || !bareId) return { ok: false, error: '缺少 bot 名称或会话编号' }
      const res = await runOrcaJson(
        ['bot', 'chats', 'open', `--chat=${bareId}`, `--bot=${bot}`, '--focus', '--json'],
        10000,
        tmpdir()
      )
      if (!res.ok) {
        return { ok: false, error: res.error || '打开 bot 对话失败' }
      }
      const focused = (res.result as { focused?: boolean } | null)?.focused
      if (focused === false) {
        return { ok: false, error: 'bot 对话已打开但未获得焦点' }
      }
      return { ok: true }
    },

    async focusNativeChatTab(
      title: string,
      options?: FocusNativeChatOptions
    ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }> {
      return tryClickNativeChat(title, options)
    },

    async focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }> {
      // Only actual Bot Home chats go through `focusBotChat` (never non-BotHome child worktrees!).
      if ((session.isBotChat ?? Boolean(session.botName && !session.ownerBotName)) && session.botName) {
        const res = await this.focusBotChat(session.botName, session.id)
        if (res.ok) return { ok: true }
      }
      if (session.kind === 'terminal' && session.paneKey) {
        const list = await runOrcaJson(['terminal', 'list', '--json'])
        if (list.ok) {
          const terms = ((list.result as { terminals?: RawTerminalRow[] } | null)?.terminals ?? []) as RawTerminalRow[]
          const hit = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
          if (hit?.handle) {
            const sw = await runOrcaJson(['terminal', 'switch', '--terminal', hit.handle, '--json'])
            if (sw.ok) return { ok: true }
          }
        }
      }
      if (session.kind === 'chat') {
        const jumped = await tryClickNativeChat(session.title)
        if (jumped.ok) return { ok: true }
      }
      if (!session.worktreeId) {
        return { ok: false, message: `请在左侧栏点击工作区「${session.workspace}」中的「${session.title}」` }
      }
      const wtSelector = /^(?:folder:|id:|identity:|name:|path:)/.test(session.worktreeId)
        ? session.worktreeId
        : `id:${session.worktreeId}`
      const act = await runOrcaJson(['worktree', 'activate', '--worktree', wtSelector, '--json'])
      if (!act.ok) {
        return {
          ok: false,
          message: `未能自动切到该标签，请在左侧栏打开「${session.workspace}」中的「${session.title}」`
        }
      }
      if (session.kind === 'chat') {
        const jumped = await tryClickNativeChat(session.title, { initialDelayMs: 180 })
        if (jumped.ok) return { ok: true }
      }
      return { ok: true, message: `已打开工作区「${session.workspace}」，点击「${session.title}」即可` }
    },

    async sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }> {
      const body = text.trim()
      if (!body) return { ok: false, message: '请输入回复内容' }
      if (session.kind !== 'chat') {
        return { ok: false, message: '终端类智能体请点击「去查看」后在终端中回复' }
      }
      const res = await runOrcaJson(
        ['agent', 'send', '--json', '--id', formatSessionRef(session.id), `--text=${body}`],
        20000
      )
      if (!res.ok) {
        return { ok: false, message: res.error || '发送回复失败' }
      }
      return { ok: true, message: '已发送回复，状态已切回进行中' }
    },

    async resumeSession(session: LiveSession): Promise<{ ok: boolean; via?: 'dispatch' | 'agent_send'; message?: string }> {
      const dispatchRef = normalizeDispatchHandle(session.openDispatchId)
      if (dispatchRef) {
        const res = await runOrcaJson(
          [
            'orchestration',
            'send',
            '--from',
            'plugin:triage-inbox',
            '--to',
            dispatchRef,
            '--type',
            'handoff',
            '--subject',
            '继续',
            '--body=请从当前断点继续完成剩余任务。',
            '--json'
          ],
          15000
        )
        if (res.ok) {
          return { ok: true, via: 'dispatch', message: '已发送继续指令' }
        }
      }
      const sent = await this.sendReply(session, '继续')
      if (!sent.ok) {
        return { ok: false, message: sent.message || '发送继续指令失败' }
      }
      return { ok: true, via: 'agent_send', message: '已发送继续指令' }
    },

    async readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }> {
      const res = await runOrcaJson(['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'])
      if (!res.ok) {
        return { ok: false, text: '', error: res.error || '读取对话记录失败' }
      }
      const entries =
        ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim()) {
          const full = entry.text.trim()
          // Stay safely below Orca's 16 KiB per-text render cap (UTF-8 Chinese chars are 3 bytes).
          const maxChars = 4000
          if (full.length > maxChars) {
            return {
              ok: true,
              text: `${full.slice(0, maxChars).trimEnd()}\n\n...（完整回复较长，请点击「去查看」回到原对话阅读全文）`
            }
          }
          return { ok: true, text: full }
        }
      }
      return { ok: true, text: '暂未读到助手正文回复。' }
    },

    async listBots(): Promise<BotCatalogRow[]> {
      const nowMs = Date.now()
      if (cachedBotCatalog.length === 0 || nowMs - botListFetchedAt >= BOT_LIST_TTL_MS) {
        const botsRes = await runOrcaJson(['bot', 'list', '--json'], 6000)
        if (botsRes.ok) {
          const bots = ((botsRes.result as { bots?: RawBotRow[] } | null)?.bots ?? []) as RawBotRow[]
          cachedBotNames = bots.map((b) => (b.name || '').trim()).filter(Boolean)
          cachedBotCatalog = bots
            .filter((b) => Boolean((b.name || '').trim()))
            .map((b) => {
              const raw = b as RawBotRow & { id?: string; agent?: string; paused?: boolean; emoji?: string }
              return {
                id: raw.id || `bot:${(raw.name || '').trim()}`,
                name: (raw.name || '').trim(),
                ...(raw.emoji ? { emoji: raw.emoji } : {}),
                ...(raw.agent ? { agent: raw.agent } : {}),
                ...(raw.paused ? { paused: true } : {})
              }
            })
          botListFetchedAt = nowMs
        }
      }
      return cachedBotCatalog
    },

    async readSessionTranscript(sessionId: string): Promise<TranscriptMessage[]> {
      const res = await runOrcaJson(
        ['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'],
        10000
      )
      if (!res.ok) return []
      const entries =
        ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
      const out: TranscriptMessage[] = []
      for (const entry of entries) {
        if (entry.kind !== 'message' || !entry.text?.trim()) continue
        if (entry.role === 'user' || entry.role === 'assistant') {
          out.push({ role: entry.role, text: entry.text.trim() })
        }
      }
      return out
    },

    async renameSessionTitle(
      session: Pick<LiveSession, 'id' | 'kind' | 'paneKey' | 'botName'>,
      title: string
    ): Promise<boolean> {
      const clean = title.trim()
      if (!clean || !session.id) return false
      const bare = bareSessionId(session.id)
      let ok = false
      const chatRes = await runOrcaJson(['chat', 'rename', '--session', bare, '--name', clean, '--json'], 8000)
      if (chatRes.ok) ok = true

      if (session.kind === 'terminal' && session.paneKey) {
        const termsRes = await runOrcaJson(['terminal', 'list', '--json'], 6000)
        if (termsRes.ok) {
          const terms =
            ((termsRes.result as { terminals?: { handle?: string; tabId?: string; leafId?: string }[] } | null)
              ?.terminals ?? [])
          const matched = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
          if (matched?.handle) {
            const termRename = await runOrcaJson(
              ['terminal', 'rename', '--terminal', matched.handle, '--title', clean, '--json'],
              8000
            )
            if (termRename.ok) ok = true
          }
        }
      }
      if (ok) {
        syncCachedSessionTitle(botMetaCache, cachedWorktrees, session.id, clean, session.botName)
      }
      return ok
    }
  }
}
