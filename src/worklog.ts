// Pure daily worklog storage, history backfill, deduplication, and Markdown report generator for Orca Board Pro.
import type {
  LiveSession,
  NeedsYouItem,
  WorklogCommit,
  WorklogDaySummary,
  WorklogEntry,
  WorklogKind,
  WorklogSnapshot,
  WorklogSource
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

export function buildWorklogSnapshot(
  store: PersistedWorklogStore,
  now: number,
  spanDays = 14
): WorklogSnapshot {
  const dates = recentLocalDates(now, spanDays)
  const dateSet = new Set(dates)
  const entries = Object.values(store.entries)
    .filter((e) => dateSet.has(e.date))
    .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))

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
  const filtered = entries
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
      }
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}
