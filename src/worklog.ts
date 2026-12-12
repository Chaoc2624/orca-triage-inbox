// Pure daily worklog storage, history backfill, deduplication, and Markdown report generator for Orca Board Pro.
import type {
  LiveSession,
  NeedsYouItem,
  ReviewCard,
  TodoItem,
  WorklogCommit,
  WorklogDaySummary,
  WorklogEntry,
  WorklogKind,
  WorklogSnapshot,
  WorklogSource,
  WorklogSummaryProjectStat,
  WorklogSummaryRange,
  WorklogSummaryReport,
  WorklogSummaryRow,
  WorklogSummaryStateNode
} from './protocol'
import { compactReply } from './state'

export interface PersistedWorklogStore {
  version: 1
  entries: Record<string, WorklogEntry>
}

export interface HistorySessionRow {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  branch: string | null
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export interface WorkspaceMeta {
  id: string
  name: string
  project?: string | null
  branch?: string | null
  path?: string | null
}

const WORKLOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const WORKLOG_MAX_ENTRIES = 600
const SOURCE_RANK: Record<WorklogSource, number> = {
  history: 1,
  live: 2,
  completed: 3
}

export function emptyWorklogStore(): PersistedWorklogStore {
  return { version: 1, entries: {} }
}

/** Formats epoch ms into local YYYY-MM-DD so day boundaries match the user's clock. */
export function formatLocalDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function recentLocalDates(now: number, spanDays: number): string[] {
  const count = Math.max(1, Math.min(90, Math.floor(spanDays)))
  const base = new Date(now)
  base.setHours(12, 0, 0, 0)
  const result: string[] = []
  for (let i = 0; i < count; i += 1) {
    const d = new Date(base.getTime() - i * 24 * 60 * 60 * 1000)
    result.push(formatLocalDate(d.getTime()))
  }
  return result
}

function normalizeBareId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

function normalizeCommits(raw: unknown): WorklogCommit[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const seen = new Set<string>()
  const out: WorklogCommit[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const c = item as Partial<WorklogCommit>
    const sha = typeof c.sha === 'string' ? c.sha.trim().slice(0, 12) : ''
    const subject = typeof c.subject === 'string' ? c.subject.trim() : ''
    const at = typeof c.at === 'number' && Number.isFinite(c.at) ? c.at : 0
    if (!sha || !subject || seen.has(sha)) continue
    seen.add(sha)
    out.push({ sha, subject, at })
  }
  return out.length > 0 ? out.slice(0, 8) : undefined
}

function mergeCommits(a?: readonly WorklogCommit[], b?: readonly WorklogCommit[]): WorklogCommit[] | undefined {
  const combined = [...(a ?? []), ...(b ?? [])]
  if (combined.length === 0) return undefined
  const bySha = new Map<string, WorklogCommit>()
  for (const c of combined) {
    if (!c.sha || !c.subject) continue
    if (!bySha.has(c.sha)) bySha.set(c.sha, c)
  }
  return [...bySha.values()].sort((x, y) => y.at - x.at).slice(0, 8)
}

export function normalizeWorklogStore(raw: unknown): PersistedWorklogStore {
  if (!raw || typeof raw !== 'object') return emptyWorklogStore()
  const obj = raw as { version?: number; entries?: Record<string, unknown> }
  if (obj.version !== 1 || !obj.entries || typeof obj.entries !== 'object') {
    return emptyWorklogStore()
  }
  const entries: Record<string, WorklogEntry> = {}
  for (const [key, val] of Object.entries(obj.entries)) {
    if (!val || typeof val !== 'object') continue
    const e = val as Partial<WorklogEntry>
    const id = typeof e.id === 'string' && e.id ? e.id : key
    const at = typeof e.at === 'number' && Number.isFinite(e.at) && e.at > 0 ? e.at : 0
    const date = typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? e.date : at > 0 ? formatLocalDate(at) : ''
    if (!id || !date) continue
    const kind: WorklogKind = e.kind === 'decision' || e.kind === 'todo' ? e.kind : 'session'
    const source: WorklogSource = e.source === 'completed' || e.source === 'history' ? e.source : 'live'
    const commits = normalizeCommits(e.commits)
    entries[id] = {
      id,
      date,
      at,
      project: typeof e.project === 'string' && e.project.trim() ? e.project.trim() : '未分组项目',
      workspace: typeof e.workspace === 'string' && e.workspace.trim() ? e.workspace.trim() : '未分组工作区',
      ...(typeof e.workspaceId === 'string' && e.workspaceId ? { workspaceId: e.workspaceId } : {}),
      ...(typeof e.branch === 'string' && e.branch ? { branch: e.branch } : {}),
      agent: typeof e.agent === 'string' && e.agent.trim() ? e.agent.trim() : 'agent',
      ...(typeof e.sessionId === 'string' && e.sessionId ? { sessionId: e.sessionId } : {}),
      title: typeof e.title === 'string' && e.title.trim() ? e.title.trim() : '未命名任务',
      summary: typeof e.summary === 'string' ? e.summary.trim() : '',
      kind,
      source,
      ...(typeof e.parentSessionId === 'string' && e.parentSessionId ? { parentSessionId: e.parentSessionId } : {}),
      ...(typeof e.ownerBotName === 'string' && e.ownerBotName ? { ownerBotName: e.ownerBotName } : {}),
      ...(e.isSubtask ? { isSubtask: true } : {}),
      ...(commits ? { commits } : {}),
      ...(typeof e.messageCount === 'number' && Number.isFinite(e.messageCount) ? { messageCount: e.messageCount } : {}),
      ...(typeof e.totalTokens === 'number' && Number.isFinite(e.totalTokens) ? { totalTokens: e.totalTokens } : {})
    }
  }
  return { version: 1, entries }
}

export function makeSessionWorklogId(date: string, sessionId: string): string {
  return `wl:${date}:s:${normalizeBareId(sessionId)}`
}

export function pruneWorklogStore(store: PersistedWorklogStore, now: number): PersistedWorklogStore {
  const cutoff = now - WORKLOG_RETENTION_MS
  const surviving = Object.values(store.entries)
    .filter((e) => e.at <= 0 || e.at >= cutoff)
    .sort((a, b) => b.at - a.at)
    .slice(0, WORKLOG_MAX_ENTRIES)
  const entries: Record<string, WorklogEntry> = {}
  for (const e of surviving) entries[e.id] = e
  return { version: 1, entries }
}

export function upsertWorklogEntry(
  prev: PersistedWorklogStore,
  incoming: WorklogEntry,
  now = Date.now()
): { store: PersistedWorklogStore; changed: boolean } {
  const existing = prev.entries[incoming.id]
  if (!existing) {
    const next = pruneWorklogStore(
      { version: 1, entries: { ...prev.entries, [incoming.id]: incoming } },
      now
    )
    return { store: next, changed: true }
  }

  const incomingStronger = SOURCE_RANK[incoming.source] >= SOURCE_RANK[existing.source]
  const mergedSummary =
    incomingStronger && incoming.summary
      ? incoming.summary
      : existing.summary || incoming.summary
  const mergedTitle =
    incomingStronger && incoming.title && incoming.title !== '未命名任务'
      ? incoming.title
      : existing.title || incoming.title
  const mergedSource: WorklogSource =
    SOURCE_RANK[incoming.source] >= SOURCE_RANK[existing.source] ? incoming.source : existing.source
  const mergedKind: WorklogKind =
    existing.kind === 'decision' || existing.kind === 'todo' ? existing.kind : incoming.kind
  const mergedCommits = mergeCommits(existing.commits, incoming.commits)

  const merged: WorklogEntry = {
    id: existing.id,
    date: existing.date,
    at: Math.max(existing.at, incoming.at),
    project: incoming.project && incoming.project !== '未分组项目' ? incoming.project : existing.project,
    workspace: incoming.workspace && incoming.workspace !== '未分组工作区' ? incoming.workspace : existing.workspace,
    ...(incoming.workspaceId || existing.workspaceId ? { workspaceId: incoming.workspaceId || existing.workspaceId } : {}),
    ...(incoming.branch || existing.branch ? { branch: incoming.branch || existing.branch } : {}),
    agent: incoming.agent && incoming.agent !== 'agent' ? incoming.agent : existing.agent,
    ...(incoming.sessionId || existing.sessionId ? { sessionId: incoming.sessionId || existing.sessionId } : {}),
    title: mergedTitle,
    summary: mergedSummary,
    kind: mergedKind,
    source: mergedSource,
    ...(incoming.parentSessionId || existing.parentSessionId
      ? { parentSessionId: incoming.parentSessionId || existing.parentSessionId }
      : {}),
    ...(incoming.ownerBotName || existing.ownerBotName
      ? { ownerBotName: incoming.ownerBotName || existing.ownerBotName }
      : {}),
    ...(incoming.isSubtask || existing.isSubtask ? { isSubtask: true } : {}),
    ...(mergedCommits ? { commits: mergedCommits } : {}),
    ...(Math.max(existing.messageCount ?? 0, incoming.messageCount ?? 0) > 0
      ? { messageCount: Math.max(existing.messageCount ?? 0, incoming.messageCount ?? 0) }
      : {}),
    ...(Math.max(existing.totalTokens ?? 0, incoming.totalTokens ?? 0) > 0
      ? { totalTokens: Math.max(existing.totalTokens ?? 0, incoming.totalTokens ?? 0) }
      : {})
  }

  const changed = JSON.stringify(existing) !== JSON.stringify(merged)
  if (!changed) return { store: prev, changed: false }
  return {
    store: {
      version: 1,
      entries: { ...prev.entries, [merged.id]: merged }
    },
    changed: true
  }
}

export function recordSessionToWorklog(
  prev: PersistedWorklogStore,
  session: LiveSession,
  source: 'live' | 'completed',
  now: number,
  commits?: readonly WorklogCommit[],
  branch?: string | null
): { store: PersistedWorklogStore; changed: boolean } {
  const ts = session.updatedAt > 0 ? session.updatedAt : now
  const date = formatLocalDate(ts)
  const summary = compactReply(session.lastAssistantMessage, 220)
  const project = (session.repo || '').trim() || (session.isBotChat ? 'Bots' : session.workspace || '未分组项目')
  const workspace = session.botName || session.workspace || '未分组工作区'
  const isSubtask = Boolean(
    session.hasLiveParent ||
      session.parentSessionId ||
      session.isDispatchedWorkerPrompt ||
      session.isSupervisedWorker ||
      (!session.isBotChat && session.ownerBotName)
  )
  const entry: WorklogEntry = {
    id: makeSessionWorklogId(date, session.id),
    date,
    at: ts,
    project,
    workspace,
    ...(session.worktreeId ? { workspaceId: session.worktreeId } : {}),
    ...(branch ? { branch } : {}),
    agent: session.agent || 'agent',
    sessionId: session.id,
    title: (session.title || '').trim() || workspace,
    summary,
    kind: 'session',
    source,
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(session.ownerBotName ? { ownerBotName: session.ownerBotName } : {}),
    ...(isSubtask ? { isSubtask: true } : {}),
    ...(commits && commits.length > 0 ? { commits: [...commits] } : {})
  }
  return upsertWorklogEntry(prev, entry, now)
}

export function recordDecisionToWorklog(
  prev: PersistedWorklogStore,
  item: NeedsYouItem,
  answer: string,
  now: number
): { store: PersistedWorklogStore; changed: boolean } {
  const date = formatLocalDate(now)
  const entry: WorklogEntry = {
    id: `wl:${date}:item:${item.number || item.uid}`,
    date,
    at: now,
    project: 'Bots',
    workspace: item.botName,
    agent: 'antigravity',
    ...(item.chatId ? { sessionId: item.chatId } : {}),
    title: `拍板 #${item.number}：${item.title}`,
    summary: compactReply(`已回复：${answer}`, 220),
    kind: 'decision',
    source: 'completed'
  }
  return upsertWorklogEntry(prev, entry, now)
}

export function recordTodoDoneToWorklog(
  prev: PersistedWorklogStore,
  todo: { id: string; title: string; notes: string; project?: string | null; workspaceName?: string | null; workspaceId?: string | null; linkedSessionId?: string | null; linkedAgent?: string | null },
  now: number
): { store: PersistedWorklogStore; changed: boolean } {
  const date = formatLocalDate(now)
  const entry: WorklogEntry = {
    id: `wl:${date}:todo:${todo.id}`,
    date,
    at: now,
    project: (todo.project || '').trim() || (todo.workspaceName || '').trim() || '待办事项',
    workspace: (todo.workspaceName || '').trim() || (todo.project || '').trim() || '待办事项',
    ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
    agent: todo.linkedAgent || 'manual',
    ...(todo.linkedSessionId ? { sessionId: todo.linkedSessionId } : {}),
    title: todo.title,
    summary: compactReply(todo.notes || '待办已完成', 220),
    kind: 'todo',
    source: 'completed'
  }
  return upsertWorklogEntry(prev, entry, now)
}

export function mergeHistorySessions(
  prev: PersistedWorklogStore,
  historySessions: readonly HistorySessionRow[],
  workspacesById: ReadonlyMap<string, WorkspaceMeta>,
  now: number,
  lookbackDays = 14
): { store: PersistedWorklogStore; changed: boolean } {
  const cutoff = now - lookbackDays * 24 * 60 * 60 * 1000
  let store = prev
  let anyChanged = false

  for (const h of historySessions) {
    if (!h.sessionId || !h.updatedAt || h.updatedAt < cutoff) continue
    if (h.messageCount <= 0 && !h.title?.trim()) continue
    const ws = h.workspaceId ? workspacesById.get(h.workspaceId) : undefined
    const date = formatLocalDate(h.updatedAt)
    const project = (ws?.project || ws?.name || '未分组项目').trim()
    const workspace = (ws?.name || '未分组工作区').trim()
    const entry: WorklogEntry = {
      id: makeSessionWorklogId(date, h.sessionId),
      date,
      at: h.updatedAt,
      project,
      workspace,
      ...(h.workspaceId ? { workspaceId: h.workspaceId } : {}),
      ...(h.branch || ws?.branch ? { branch: h.branch || ws?.branch || undefined } : {}),
      agent: h.agent || 'agent',
      sessionId: h.sessionId,
      title: compactReply(h.title || workspace, 96) || workspace,
      summary: '',
      kind: 'session',
      source: 'history',
      messageCount: h.messageCount,
      totalTokens: h.totalTokens
    }
    const res = upsertWorklogEntry(store, entry, now)
    store = res.store
    if (res.changed) anyChanged = true
  }

  return { store, changed: anyChanged }
}

const NOISE_TITLE_RE = /^(tidy-up|home)$/i
const GENERIC_AGENT_TITLE_RE = /^(claude|codex|antigravity|omp|opencode|cursor|gemini|pi|droid)\s+[0-9a-f]{6,}$/i
const SUBTASK_TITLE_RE = /^(you are working inside orca|任务[:：]|跟进(?:优化)?任务[:：]|子任务[:：])/i
const STOP_TOKENS = new Set([
  'head',
  'main',
  'master',
  'feat',
  'fix',
  'sinn',
  'local',
  'orca',
  'bots',
  'task',
  'work',
  'v0',
  'v1',
  'v2'
])

function isNoiseWorklogEntry(e: WorklogEntry): boolean {
  if (e.kind !== 'session' || e.source !== 'history') return false
  if (e.summary || (e.commits && e.commits.length > 0)) return false
  if (e.project !== '未分组项目' && e.workspaceId) return false
  const title = (e.title || '').trim()
  if (!title) return true
  if (NOISE_TITLE_RE.test(title)) return true
  if (GENERIC_AGENT_TITLE_RE.test(title) && (e.messageCount ?? 0) <= 2) return true
  return false
}

function isSubtaskWorklogEntry(e: WorklogEntry): boolean {
  if (e.kind !== 'session') return false
  if (e.isSubtask || e.parentSessionId || e.ownerBotName) return true
  const title = (e.title || '').trim()
  if (SUBTASK_TITLE_RE.test(title)) return true
  if (e.project === '未分组项目' && !e.workspaceId && e.source === 'history') {
    return true
  }
  return false
}

function extractMatchTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const matches = (text || '').toLowerCase().match(/[a-z][a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g) ?? []
  for (const raw of matches) {
    if (STOP_TOKENS.has(raw)) continue
    tokens.add(raw)
  }
  return tokens
}

function cleanDisplayTitle(e: WorklogEntry): string {
  const title = (e.title || '').trim()
  if (/^you are working inside orca/i.test(title)) {
    return e.branch && e.branch !== 'HEAD' ? `子任务 (${e.branch})` : `派发子任务 (${e.agent})`
  }
  return title || e.workspace
}

/**
 * Cleans system noise and attaches subtask/ephemeral-worktree entries as nested `children`
 * under their parent Bot or workspace card on the same day.
 */
export function groupWorklogEntriesByParent(rawEntries: readonly WorklogEntry[]): WorklogEntry[] {
  const cleaned = rawEntries.filter((e) => !isNoiseWorklogEntry(e))
  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of cleaned) {
    const list = byDate.get(e.date) ?? []
    const { children: _drop, ...rest } = e
    list.push({ ...rest, title: cleanDisplayTitle(e) })
    byDate.set(e.date, list)
  }

  const out: WorklogEntry[] = []

  for (const dayList of byDate.values()) {
    const parents: WorklogEntry[] = []
    const subtasks: WorklogEntry[] = []

    for (const e of dayList) {
      if (isSubtaskWorklogEntry(e)) subtasks.push(e)
      else parents.push(e)
    }

    const sessionParents = parents.filter((p) => p.kind === 'session')
    const attachableParents = sessionParents.length > 0 ? sessionParents : parents

    const parentByBareSession = new Map<string, WorklogEntry>()
    const parentTokens = new Map<string, Set<string>>()
    for (const p of attachableParents) {
      const bare = normalizeBareId(p.sessionId)
      if (bare) parentByBareSession.set(bare, p)
      parentTokens.set(p.id, extractMatchTokens([p.project, p.workspace, p.branch, p.title, p.summary].filter(Boolean).join(' ')))
    }

    const childrenByParentId = new Map<string, WorklogEntry[]>()
    const attach = (parent: WorklogEntry, child: WorklogEntry): void => {
      const list = childrenByParentId.get(parent.id) ?? []
      list.push(child)
      childrenByParentId.set(parent.id, list)
    }

    const orphans: WorklogEntry[] = []
    for (const sub of subtasks) {
      let target: WorklogEntry | undefined

      // 1. Exact parentSessionId match.
      const parentBare = normalizeBareId(sub.parentSessionId)
      if (parentBare) {
        target = parentByBareSession.get(parentBare)
      }

      // 2. Owning Bot match (closest timestamp on same day).
      if (!target && sub.ownerBotName) {
        const botCandidates = attachableParents.filter((p) => p.workspace === sub.ownerBotName || p.project === sub.ownerBotName)
        if (botCandidates.length > 0) {
          botCandidates.sort((a, b) => Math.abs(a.at - sub.at) - Math.abs(b.at - sub.at))
          target = botCandidates[0]
        }
      }

      // 3. Lexical / project / branch / title overlap match with a real same-day parent card.
      if (!target && attachableParents.length > 0) {
        const subTokens = extractMatchTokens([sub.project, sub.workspace, sub.branch, sub.title].filter(Boolean).join(' '))
        let bestScore = 0
        let bestCandidate: WorklogEntry | undefined
        for (const p of attachableParents) {
          let score = 0
          if (sub.project !== '未分组项目' && p.project === sub.project) score += 4
          const pTok = parentTokens.get(p.id)!
          for (const tok of subTokens) {
            if (pTok.has(tok)) score += tok.length >= 4 ? 2 : 1
          }
          // Prefer parents within +/- 4 hours of the subtask.
          const deltaHrs = Math.abs(p.at - sub.at) / 3_600_000
          if (score > 0 && deltaHrs <= 4) score += 1
          if (
            score > bestScore ||
            (score > 0 && score === bestScore && bestCandidate && Math.abs(p.at - sub.at) < Math.abs(bestCandidate.at - sub.at))
          ) {
            bestScore = score
            bestCandidate = p
          }
        }
        if (bestScore >= 2 && bestCandidate) {
          target = bestCandidate
        }
      }

      // 4. Explicit dispatched worker fallback -> closest Bot or same-day parent within 6 hours.
      const isExplicitWorker = Boolean(
        sub.isSubtask ||
          sub.parentSessionId ||
          sub.ownerBotName ||
          SUBTASK_TITLE_RE.test(sub.title) ||
          sub.title.startsWith('子任务 (') ||
          sub.title.startsWith('派发子任务 (')
      )
      if (!target && isExplicitWorker && attachableParents.length > 0) {
        const withinWindow = attachableParents.filter((p) => Math.abs(p.at - sub.at) <= 6 * 3_600_000)
        const pool = withinWindow.length > 0 ? withinWindow : attachableParents
        const botPool = pool.filter((p) => p.project === 'Bots')
        const pickFrom = botPool.length > 0 ? botPool : pool
        pickFrom.sort((a, b) => Math.abs(a.at - sub.at) - Math.abs(b.at - sub.at))
        target = pickFrom[0]
      }

      if (target) {
        attach(target, sub)
      } else {
        // Standalone ungrouped session: use branch name when meaningful instead of "未分组项目".
        const fallbackProject =
          sub.project !== '未分组项目'
            ? sub.project
            : sub.branch && sub.branch !== 'HEAD'
              ? sub.branch
              : '独立会话'
        orphans.push({ ...sub, project: fallbackProject })
      }
    }

    for (const p of parents) {
      const kids = childrenByParentId.get(p.id)
      if (kids && kids.length > 0) {
        kids.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
        out.push({ ...p, children: kids })
      } else {
        out.push(p)
      }
    }
    for (const o of orphans) {
      out.push(o)
    }
  }

  return out.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
}

export function buildWorklogSnapshot(
  store: PersistedWorklogStore,
  now: number,
  spanDays = 14
): WorklogSnapshot {
  const dates = recentLocalDates(now, spanDays)
  const dateSet = new Set(dates)
  const rawInWindow = Object.values(store.entries).filter((e) => dateSet.has(e.date))
  const entries = groupWorklogEntriesByParent(rawInWindow)

  const byDate = new Map<string, { count: number; projects: Set<string> }>()
  const projectCounts = new Map<string, number>()
  const agentSet = new Set<string>()

  for (const d of dates) {
    byDate.set(d, { count: 0, projects: new Set<string>() })
  }
  for (const e of entries) {
    const bucket = byDate.get(e.date)
    if (bucket) {
      bucket.count += 1
      bucket.projects.add(e.project)
    }
    projectCounts.set(e.project, (projectCounts.get(e.project) ?? 0) + 1)
    if (e.agent) agentSet.add(e.agent)
    for (const child of e.children ?? []) {
      if (child.agent) agentSet.add(child.agent)
    }
  }

  const days: WorklogDaySummary[] = dates.map((date) => {
    const b = byDate.get(date)!
    return { date, count: b.count, projects: [...b.projects] }
  })
  const projects = [...projectCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .map(([name]) => name)
  const agents = [...agentSet].sort((a, b) => a.localeCompare(b))

  return { entries, days, projects, agents, refreshedAt: now }
}

export function renderWorklogMarkdown(
  entries: readonly WorklogEntry[],
  options: { date?: string; spanDays?: number; project?: string; now?: number } = {}
): string {
  const now = options.now ?? Date.now()
  const targetDates = options.date
    ? new Set([options.date])
    : new Set(recentLocalDates(now, options.spanDays ?? 1))
  const projectFilter = (options.project || '').trim()
  const grouped = groupWorklogEntriesByParent(entries)
  const filtered = grouped
    .filter((e) => targetDates.has(e.date) && (!projectFilter || e.project === projectFilter))
    .sort((a, b) => b.at - a.at)

  const headerLabel = options.date
    ? `工作日志 ${options.date}`
    : (options.spanDays ?? 1) <= 1
      ? `今日工作日志 (${formatLocalDate(now)})`
      : `近 ${options.spanDays} 天工作日志`

  if (filtered.length === 0) {
    return `# ${headerLabel}\n\n暂无工作记录。`
  }

  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of filtered) {
    const list = byDate.get(e.date) ?? []
    list.push(e)
    byDate.set(e.date, list)
  }

  const lines: string[] = [`# ${headerLabel}`, '']
  for (const [date, dayEntries] of [...byDate.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
    lines.push(`## ${date}（共 ${dayEntries.length} 项）`, '')
    const byProject = new Map<string, WorklogEntry[]>()
    for (const e of dayEntries) {
      const list = byProject.get(e.project) ?? []
      list.push(e)
      byProject.set(e.project, list)
    }
    for (const [proj, list] of byProject.entries()) {
      lines.push(`### ${proj}`)
      for (const e of list) {
        const d = new Date(e.at)
        const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        const meta = [e.agent, e.branch].filter(Boolean).join(' · ')
        lines.push(`- **${e.title}**（${hhmm}${meta ? ` · ${meta}` : ''}）`)
        if (e.summary) lines.push(`  - ${e.summary}`)
        if (e.commits && e.commits.length > 0) {
          for (const c of e.commits.slice(0, 3)) {
            lines.push(`  - Commit \`${c.sha}\`: ${c.subject}`)
          }
        }
        if (e.children && e.children.length > 0) {
          for (const child of e.children) {
            const cd = new Date(child.at)
            const chhmm = `${String(cd.getHours()).padStart(2, '0')}:${String(cd.getMinutes()).padStart(2, '0')}`
            const cmeta = [child.agent, child.branch].filter(Boolean).join(' · ')
            lines.push(`  - 子任务：${child.title}（${chhmm}${cmeta ? ` · ${cmeta}` : ''}）`)
          }
        }
      }
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}

function resolveSummaryWindow(
  range: WorklogSummaryRange,
  now: number,
  explicitDate?: string
): { label: string; match: (e: WorklogEntry) => boolean; date?: string } {
  const today = formatLocalDate(now)
  const yesterday = formatLocalDate(now - 24 * 60 * 60 * 1000)

  if (range === '24h') {
    const cutoff = now - 24 * 60 * 60 * 1000
    return { label: '最近 24 小时', match: (e) => e.at >= cutoff }
  }
  if (range === 'yesterday') {
    return { label: `昨天 (${yesterday})`, date: yesterday, match: (e) => e.date === yesterday }
  }
  if (range === '3d') {
    const dates = new Set(recentLocalDates(now, 3))
    return { label: '近 3 天', match: (e) => dates.has(e.date) }
  }
  if (range === '7d') {
    const dates = new Set(recentLocalDates(now, 7))
    return { label: '近 7 天', match: (e) => dates.has(e.date) }
  }
  if (range === 'date' && explicitDate && /^\d{4}-\d{2}-\d{2}$/.test(explicitDate)) {
    return { label: `指定日期 (${explicitDate})`, date: explicitDate, match: (e) => e.date === explicitDate }
  }
  return { label: `今天 (${today})`, date: today, match: (e) => e.date === today }
}

function escapeMdCell(raw: string): string {
  return (raw || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

export function buildWorklogSummary(
  rawEntries: readonly WorklogEntry[],
  options: {
    range: WorklogSummaryRange
    date?: string
    project?: string
    now?: number
    liveCards?: readonly ReviewCard[]
    todos?: readonly TodoItem[]
  }
): WorklogSummaryReport {
  const now = options.now ?? Date.now()
  const win = resolveSummaryWindow(options.range, now, options.date)
  const projectFilter = (options.project || '').trim()

  const grouped = groupWorklogEntriesByParent(rawEntries)
  const matched = grouped.filter((e) => win.match(e) && (!projectFilter || e.project === projectFilter))

  const liveCardBySession = new Map<string, ReviewCard>()
  for (const c of options.liveCards ?? []) {
    const bare = normalizeBareId(c.id)
    if (bare) liveCardBySession.set(bare, c)
    const chatBare = normalizeBareId(c.itemChatId)
    if (chatBare && !liveCardBySession.has(chatBare)) liveCardBySession.set(chatBare, c)
  }

  let totalSubtasks = 0
  let totalCommits = 0
  let totalDecisions = 0
  let totalTodosDone = 0
  let totalTokens = 0

  let activeStateCount = 0
  let decisionStateCount = 0
  let doneStateCount = 0

  const projectMap = new Map<string, WorklogSummaryProjectStat>()
  const rows: WorklogSummaryRow[] = []

  for (const e of matched) {
    const children = e.children ?? []
    const subtaskCount = children.length
    const commitCount = (e.commits?.length ?? 0) + children.reduce((acc, c) => acc + (c.commits?.length ?? 0), 0)
    const msgCount = (e.messageCount ?? 0) + children.reduce((acc, c) => acc + (c.messageCount ?? 0), 0)
    const tokens = (e.totalTokens ?? 0) + children.reduce((acc, c) => acc + (c.totalTokens ?? 0), 0)

    totalSubtasks += subtaskCount
    totalCommits += commitCount
    totalTokens += tokens

    const liveCard = e.sessionId ? liveCardBySession.get(normalizeBareId(e.sessionId)) : undefined
    let status: WorklogSummaryRow['status'] = 'done'
    let statusLabel = '已完成'

    if (e.kind === 'decision' || liveCard?.needsDecision) {
      status = 'decision'
      statusLabel = e.kind === 'decision' ? '已拍板' : '待拍板'
      totalDecisions += 1
      decisionStateCount += 1
    } else if (liveCard?.bucket === 'working') {
      status = 'active'
      statusLabel = '执行中'
      activeStateCount += 1
    } else if (liveCard?.bucket === 'review') {
      status = 'active'
      statusLabel = '待审查'
      activeStateCount += 1
    } else if (e.kind === 'todo') {
      status = 'todo'
      statusLabel = '待办完成'
      totalTodosDone += 1
      doneStateCount += 1
    } else {
      status = 'done'
      statusLabel = '已完成'
      doneStateCount += 1
    }

    rows.push({
      entryId: e.id,
      project: e.project,
      workspace: e.workspace,
      title: e.title,
      summary: e.summary || (subtaskCount > 0 ? `调度 ${subtaskCount} 个子任务协同推进` : '会话已记录'),
      status,
      statusLabel,
      agent: e.agent,
      subtaskCount,
      commitCount,
      messageCount: msgCount,
      totalTokens: tokens,
      at: e.at
    })

    const stat = projectMap.get(e.project) ?? {
      project: e.project,
      total: 0,
      done: 0,
      active: 0,
      decision: 0,
      subtasks: 0,
      commits: 0,
      highlights: []
    }
    stat.total += 1
    if (status === 'done' || status === 'todo') stat.done += 1
    else if (status === 'active') stat.active += 1
    else stat.decision += 1
    stat.subtasks += subtaskCount
    stat.commits += commitCount
    if (stat.highlights.length < 3) stat.highlights.push(e.title)
    projectMap.set(e.project, stat)
  }

  const openTodosCount = (options.todos ?? []).filter(
    (t) => t.status !== 'done' && (!projectFilter || t.project === projectFilter)
  ).length
  const intakeCount = matched.length + openTodosCount
  const activeNodeCount = activeStateCount + totalSubtasks

  const nodes: WorklogSummaryStateNode[] = [
    {
      id: 'intake',
      label: '任务输入',
      count: intakeCount,
      subLabel: openTodosCount > 0 ? `含 ${openTodosCount} 条待办` : '本时段全部事项',
      tone: 'neutral'
    },
    {
      id: 'active',
      label: '执行与子任务',
      count: activeNodeCount,
      subLabel: totalSubtasks > 0 ? `${activeStateCount} 主线 + ${totalSubtasks} 子任务` : 'Agent 协同执行',
      tone: 'accent'
    },
    {
      id: 'decision',
      label: '人工拍板',
      count: decisionStateCount,
      subLabel: decisionStateCount > 0 ? '决策与阻塞放行' : '无阻塞拍板',
      tone: 'danger'
    },
    {
      id: 'done',
      label: '已完成归档',
      count: doneStateCount,
      subLabel: totalCommits > 0 ? `沉淀 ${totalCommits} 个提交` : '已闭环产出',
      tone: 'success'
    }
  ]

  const transitions: WorklogSummaryReport['statechart']['transitions'] = [
    { from: 'intake', to: 'active', count: Math.max(matched.length, activeNodeCount), label: '派发执行' },
    { from: 'active', to: 'decision', count: decisionStateCount, label: '请求拍板' },
    { from: 'decision', to: 'active', count: totalDecisions, label: '确认放行' },
    { from: 'active', to: 'done', count: doneStateCount, label: '验收闭环' }
  ]

  const mermaidLines = [
    'stateDiagram-v2',
    '  direction LR',
    `  intake: 任务输入 (${intakeCount})`,
    `  active: 执行与子任务 (${activeNodeCount})`,
    `  decision: 人工拍板 (${decisionStateCount})`,
    `  done: 已完成归档 (${doneStateCount})`,
    `  [*] --> intake`,
    `  intake --> active: 派发 (${matched.length})`,
    `  active --> decision: 需拍板 (${decisionStateCount})`,
    `  decision --> active: 拍板放行 (${totalDecisions})`,
    `  active --> done: 闭环归档 (${doneStateCount})`,
    `  done --> [*]`
  ]
  const mermaid = mermaidLines.join('\n')

  const byProject = [...projectMap.values()].sort(
    (a, b) => b.total - a.total || b.subtasks - a.subtasks || a.project.localeCompare(b.project, 'zh-Hans-CN')
  )

  const mdLines: string[] = [
    `# 工作总结 · ${win.label}`,
    '',
    `- 主任务 **${matched.length}** 项 · 子任务 **${totalSubtasks}** 次 · 涉及 **${byProject.length}** 个项目 · Commits **${totalCommits}**`,
    '',
    '## 状态流转图 (Statechart)',
    '',
    '```mermaid',
    mermaid,
    '```',
    '',
    '## 项目产出汇总表',
    '',
    '| 项目 | 状态 | 核心事项 | Agent / 子任务 | 摘要 |',
    '| :--- | :--- | :--- | :--- | :--- |'
  ]

  if (rows.length === 0) {
    mdLines.push('| 暂无 | - | 该时间范围内无工作记录 | - | - |')
  } else {
    for (const r of rows) {
      const ag = r.subtaskCount > 0 ? `${r.agent} (+${r.subtaskCount}子任务)` : r.agent
      mdLines.push(
        `| ${escapeMdCell(r.project)} | ${escapeMdCell(r.statusLabel)} | ${escapeMdCell(r.title)} | ${escapeMdCell(ag)} | ${escapeMdCell(r.summary)} |`
      )
    }
  }

  return {
    range: options.range,
    rangeLabel: win.label,
    ...(win.date ? { date: win.date } : {}),
    generatedAt: now,
    totals: {
      entries: matched.length,
      subtasks: totalSubtasks,
      projects: byProject.length,
      commits: totalCommits,
      decisions: totalDecisions,
      todosDone: totalTodosDone,
      totalTokens
    },
    statechart: {
      nodes,
      transitions,
      mermaid
    },
    byProject,
    rows,
    markdown: mdLines.join('\n') + '\n'
  }
}

export function buildAiSummaryAgentPrompt(report: WorklogSummaryReport): string {
  return [
    `请基于以下【${report.rangeLabel}】的真实工作日志数据，为我生成一份清晰、精炼、可直接复盘的中文 AI 总结报告：`,
    '1. 先用 3-5 句话提炼这段时间最核心的进展、关键决策与遗留风险；',
    '2. 用 Markdown 表格按「项目 / 核心产出 / 状态 / 下一步」结构化整理；',
    '3. 用一段简洁的 Mermaid `stateDiagram-v2` 状态流转图呈现关键事项的推进状态。',
    '',
    '--- 原始结构化工作日志 ---',
    report.markdown
  ].join('\n')
}
