// Lock-free background worker for local.triage-inbox:
// - Dual-track CLI polling outside any write lock + monotonic Fencing Token (`stateRevision`)
// - Zero idle disk writes (`dirty === false` skips storage.set, panels.post, and redundant statusBar.update)
// - Sub-millisecond hot panel reads + persisted view cache hydration (`board-view-cache-v1`) + async SWR
// - One-time read-only migration from legacy `ahang008.review-board` (NEVER writes to legacy directory)
// - First-class Snooze, non-blocking batch clear + 60s Undo, and `(sessionId, replyHash)` full-reply cache
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ActionResult,
  BoardSettingsView,
  BoardSnapshot,
  ClearNonBlockingResult,
  CommandRoomSnapshot,
  DensityMode,
  LiveSession,
  NeedsYouItem,
  RawAgentState,
  RecentArrivalsView,
  ReplyDetailResult,
  SnoozeModeSetting,
  TitleProviderSetting,
  TodoDispatchResult,
  TodoMutationResult,
  TodoSnapshot,
  TodoWorkspaceOption,
  WorklogCommit,
  WorklogSnapshot,
  WorkspaceScopeSetting
} from './protocol'
import { buildCommandRoomSnapshot } from './commandRoom'
import {
  buildTitleContextFromTranscript,
  emptyTitleLedger,
  generateSemanticTitle,
  normalizeTitleLedger,
  rememberTitle,
  titleNeedsAiUpgrade,
  type PersistedTitleLedger,
  type TitleConfig
} from './titler'
import { bareSessionId, createOrcaCliAdapter, type ListSessionsOptions, type OrcaCliAdapter } from './orcaCli'
import {
  archiveCard,
  buildCards,
  clearNonBlockingCards,
  emptyStore,
  isWorkspaceHidden,
  markCardDone,
  markCardWorking,
  migrateLegacyV1Store,
  normalizeReplyHash,
  normalizeStore,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  snoozeCard,
  unarchiveCard,
  undoClearCards,
  unsnoozeCard,
  type PersistedReviewStore,
  type StoredSessionRecord
} from './state'
import {
  buildTodoPrompt,
  createTodo,
  deleteTodo,
  emptyTodoStore,
  markTodoDispatched,
  normalizeTodoStore,
  sortTodos,
  updateTodo,
  type PersistedTodoStore
} from './todos'
import {
  buildAiSummaryAgentPrompt,
  buildWorklogSnapshot,
  buildWorklogSummary,
  emptyWorklogStore,
  mergeHistorySessions,
  normalizeWorklogStore,
  recordDecisionToWorklog,
  recordSessionToWorklog,
  recordTodoDoneToWorklog,
  renderWorklogMarkdown,
  type PersistedWorklogStore,
  type WorkspaceMeta
} from './worklog'

export const STORE_KEY = 'triage-store-v2'
export const VIEW_CACHE_KEY = 'board-view-cache-v1'
export const WORKLOG_STORE_KEY = 'worklog-store-v1'
export const TODO_STORE_KEY = 'todo-store-v1'
export const TITLE_LEDGER_KEY = 'title-ledger-v1'

const HUB_RELATIVE_PATH = '.orca-board/OrcaBoard'
const HISTORY_SYNC_INTERVAL_MS = 3 * 60 * 1000
const DEFAULT_DISPATCH_AGENTS = ['antigravity', 'codex', 'claude', 'cursor', 'opencode'] as const
const RESUMABLE_AGENTS = new Set([
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes'
])

const POLL_ACTIVE_NEEDS_YOU_MS = 4_000
const POLL_HIDDEN_NEEDS_YOU_MS = 10_000
const POLL_VISIBLE_MS = 8_000
const POLL_HIDDEN_MS = 30_000
const POLL_IDLE_BACKOFF_MS = 60_000
const SLOW_TRACK_INTERVAL_MS = 60_000
const DEBOUNCE_MS = 500
const NEEDS_YOU_FOLLOWUP_MS = 3_500
const FOCUS_REFRESH_THROTTLE_MS = 1_500
const UNDO_TTL_MS = 60_000
const ARRIVAL_HIGHLIGHT_TTL_MS = 25_000
const OPTIMISTIC_ANSWER_TTL_MS = 90_000
const REPLY_DETAIL_CACHE_MAX = 100

/** Computes the next poll delay; active `Needs you` items stay on a short cadence and never fall into 60s idle backoff. */
export function computePollIntervalMs(opts: {
  panelVisible: boolean
  consecutiveIdlePolls: number
  hasActiveNeedsYou: boolean
}): number {
  if (opts.hasActiveNeedsYou) {
    return opts.panelVisible ? POLL_ACTIVE_NEEDS_YOU_MS : POLL_HIDDEN_NEEDS_YOU_MS
  }
  if (opts.consecutiveIdlePolls >= 3) return POLL_IDLE_BACKOFF_MS
  return opts.panelVisible ? POLL_VISIBLE_MS : POLL_HIDDEN_MS
}

let injectedAdapter: OrcaCliAdapter | null = null
let injectedLegacyDir: string | null | undefined = undefined
let injectedTitleGenerator: ((ctx: ReturnType<typeof buildTitleContextFromTranscript>, cfg: TitleConfig) => Promise<string | null>) | null = null
let activeStop: (() => void) | null = null

/** Test hook: inject a mock Orca CLI adapter so unit tests never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

/** Test hook: override legacy plugin data directory (`null` disables legacy auto-migration in tests). */
export function __setLegacyDataDirForTests(dir: string | null | undefined): void {
  injectedLegacyDir = dir
}

/** Test hook: inject a deterministic title generator so unit tests never call external LLM CLIs. */
export function __setTitleGeneratorForTests(
  fn: ((ctx: ReturnType<typeof buildTitleContextFromTranscript>, cfg: TitleConfig) => Promise<string | null>) | null
): void {
  injectedTitleGenerator = fn
}

function resolveLegacyDataDir(isTestAdapter: boolean): string | null {
  if (injectedLegacyDir !== undefined) return injectedLegacyDir
  if (isTestAdapter) return null
  const userData = process.env.ORCA_USER_DATA_PATH
  if (userData && userData.trim()) {
    return path.join(userData.trim(), 'plugins-data', 'ahang008.review-board')
  }
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'orca', 'plugins-data', 'ahang008.review-board')
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'orca', 'plugins-data', 'ahang008.review-board')
  }
  return path.join(homedir(), '.config', 'orca', 'plugins-data', 'ahang008.review-board')
}

interface UndoEntry {
  batchId: string
  clearedIds: string[]
  skippedDecisionCount: number
  previousRecords: Record<string, StoredSessionRecord | null>
  expiresAt: number
}

function normalizeWorkspaceKey(id: string | null | undefined): string {
  return (id || '').replace(/^folder:/i, '').trim().toLowerCase()
}

function sessionMatchesWorkspace(
  session: { worktreeId: string; workspace: string },
  workspaceId: string | null,
  workspaceName: string | null
): boolean {
  if (workspaceId) {
    const targetKey = normalizeWorkspaceKey(workspaceId)
    const sessionKey = normalizeWorkspaceKey(session.worktreeId)
    if (targetKey && sessionKey && targetKey === sessionKey) return true
  }
  if (workspaceName && session.workspace === workspaceName) return true
  return false
}

function snapshotSemanticDigest(snap: BoardSnapshot): string {
  // Exclude `refreshedAt` and `revision` so identical visual state does not cause redundant panel pushes.
  return JSON.stringify({
    cards: snap.cards,
    archivedCards: snap.archivedCards ?? [],
    workspaces: snap.workspaces,
    focusedWorkspace: snap.focusedWorkspace,
    focusedWorkspaceId: snap.focusedWorkspaceId ?? null,
    focusedSessionId: snap.focusedSessionId ?? null,
    recentArrivals: snap.recentArrivals ?? null,
    titlingSessionIds: snap.titlingSessionIds ?? [],
    settings: snap.settings,
    counts: snap.counts,
    error: snap.error
  })
}

function snapshotCachePersistDigest(snap: BoardSnapshot): string {
  // Ignore volatile `updatedAt`/`replyPreview` ticks AND mutual ordering flips among concurrent `working` cards
  // so streaming progress never causes disk writes to `board-view-cache-v1`!
  const nonWorking = snap.cards.filter((c) => c.bucket !== 'working')
  const workingStable = snap.cards
    .filter((c) => c.bucket === 'working')
    .map((c) => ({
      id: c.id,
      bucket: c.bucket,
      rawState: c.rawState,
      activeChildCount: c.activeChildCount,
      waitingForChildren: c.waitingForChildren,
      title: c.title,
      workspace: c.workspace
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return JSON.stringify({
    nonWorking,
    archivedCards: snap.archivedCards ?? [],
    workingStable,
    workspaces: snap.workspaces,
    settings: snap.settings,
    counts: snap.counts,
    error: snap.error
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  activeStop?.()
  activeStop = null

  const cli = injectedAdapter ?? createOrcaCliAdapter()
  const isTestAdapter = injectedAdapter !== null

  let storeLoaded = false
  let cachedStore: PersistedReviewStore = emptyStore()
  let worklogLoaded = false
  let cachedWorklog: PersistedWorklogStore = emptyWorklogStore()
  let lastHistorySyncAt = 0
  let todoLoaded = false
  let cachedTodos: PersistedTodoStore = emptyTodoStore()
  let titleLedgerLoaded = false
  let cachedTitleLedger: PersistedTitleLedger = emptyTitleLedger()
  const titleQueue: string[] = []
  const activeTitlingSessionIds = new Set<string>()
  let titleWorkerRunning = false
  const titleAttemptedAt = new Map<string, number>()
  let liveSessions: LiveSession[] = []
  let liveNeedsYouItems: NeedsYouItem[] = []
  let knownNeedsYouIds = new Set<string>()
  let needsYouBaselineEstablished = false
  const optimisticAnsweredItems = new Map<string, { version: number; answeredAt: number }>()
  let latestSnapshot: BoardSnapshot | null = null
  let lastPublishedDigest = ''
  let lastPersistedCacheDigest = ''
  let lastStatusBarDigest = ''
  let focusedWorkspace: string | null = null
  let focusedWorkspaceId: string | null = null
  let focusedSessionId: string | null = null
  let lastError: string | null = null
  let refreshedAt = 0
  let lastSlowTrackAt = 0
  let stateRevision = 0

  let arrivalBaselineEstablished = false
  let baselineReviewIds = new Set<string>()
  let baselineWorkingIds = new Set<string>()
  let baselineReviewCount = 0
  let baselineWorkingCount = 0
  let activeArrivalReviewMap = new Map<string, number>()
  let activeArrivalWorkingMap = new Map<string, number>()
  let activeArrivalReviewDelta = 0
  let activeArrivalWorkingDelta = 0
  let arrivalExpiryTimer: ReturnType<typeof setTimeout> | null = null

  let panelVisible = false
  let consecutiveIdlePolls = 0
  let knownSessionIds = new Set<string>()
  let lastRawStateById = new Map<string, RawAgentState>()

  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let postAnswerRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let needsYouFollowupTimer: ReturnType<typeof setTimeout> | null = null
  let lastFocusRefreshAt = 0
  let refreshInFlight = false
  let refreshPendingOpts: ListSessionsOptions | null = null
  let disposed = false

  let undoSeq = 0
  let lastUndoEntry: UndoEntry | null = null
  const replyDetailCache = new Map<string, string>()

  // Storage persistence queue ONLY for storage.set calls (NEVER wraps CLI subprocess calls!).
  let persistChain: Promise<unknown> = Promise.resolve()
  const enqueuePersist = (fn: () => Promise<void>): Promise<void> => {
    const run = persistChain.then(fn, fn)
    persistChain = run.catch(() => undefined)
    return run
  }

  async function ensureStoreLoaded(): Promise<PersistedReviewStore> {
    if (storeLoaded) return cachedStore
    const raw = await orca.storage.get(STORE_KEY)
    cachedStore = normalizeStore(raw)
    storeLoaded = true
    return cachedStore
  }

  async function ensureWorklogLoaded(): Promise<PersistedWorklogStore> {
    if (worklogLoaded) return cachedWorklog
    const raw = await orca.storage.get(WORKLOG_STORE_KEY)
    cachedWorklog = normalizeWorklogStore(raw)
    worklogLoaded = true
    return cachedWorklog
  }

  async function ensureTodosLoaded(): Promise<PersistedTodoStore> {
    if (todoLoaded) return cachedTodos
    const raw = await orca.storage.get(TODO_STORE_KEY)
    cachedTodos = normalizeTodoStore(raw)
    todoLoaded = true
    return cachedTodos
  }

  async function persistWorklog(store: PersistedWorklogStore): Promise<void> {
    cachedWorklog = store
    await enqueuePersist(async () => {
      await orca.storage.set(WORKLOG_STORE_KEY, store as unknown as Record<string, never>)
    })
  }

  async function persistTodos(store: PersistedTodoStore): Promise<void> {
    cachedTodos = store
    await enqueuePersist(async () => {
      await orca.storage.set(TODO_STORE_KEY, store as unknown as Record<string, never>)
    })
  }

  function readRecentGitCommits(repoPath: string | null | undefined, sinceMs: number): Promise<WorklogCommit[]> {
    if (!repoPath || !existsSync(repoPath) || isTestAdapter) return Promise.resolve([])
    const sinceSec = Math.floor(Math.max(0, sinceMs) / 1000)
    return new Promise((resolve) => {
      execFile(
        'git',
        ['-C', repoPath, 'log', `--since=@${sinceSec}`, '-n', '5', '--pretty=format:%h\t%ct\t%s'],
        { timeout: 2500, maxBuffer: 512 * 1024 },
        (err, stdout) => {
          if (err || !stdout?.trim()) {
            resolve([])
            return
          }
          const commits: WorklogCommit[] = []
          for (const line of stdout.trim().split(/\r?\n/)) {
            const [sha, secRaw, ...subjParts] = line.split('\t')
            const subject = subjParts.join('\t').trim()
            const sec = Number(secRaw)
            if (sha && subject) {
              commits.push({ sha: sha.trim(), subject, at: Number.isFinite(sec) ? sec * 1000 : Date.now() })
            }
          }
          resolve(commits)
        }
      )
    })
  }

  async function listHostWorkspaces(): Promise<
    { id: string; name: string; project: string; kind: string; path: string; branch: string | null }[]
  > {
    try {
      const listed = await orca.host.call('workspace.list')
      return (listed.workspaces ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        project: (w.project || w.name || '').trim(),
        kind: w.kind,
        path: w.path,
        branch: w.branch
      }))
    } catch {
      return []
    }
  }

  async function syncHistoryIntoWorklog(force = false): Promise<WorklogSnapshot> {
    await ensureWorklogLoaded()
    const now = Date.now()
    let store = cachedWorklog
    let changed = false

    const shouldSyncHistory = force || lastHistorySyncAt === 0 || now - lastHistorySyncAt >= HISTORY_SYNC_INTERVAL_MS
    if (shouldSyncHistory) {
      lastHistorySyncAt = now
      const workspaces = await listHostWorkspaces()
      const wsMap = new Map<string, WorkspaceMeta>()
      for (const w of workspaces) {
        wsMap.set(w.id, { id: w.id, name: w.name, project: w.project, branch: w.branch, path: w.path })
      }
      try {
        const hist = await orca.host.call('agent.listSessions', { limit: 200 })
        if (hist && Array.isArray(hist.sessions)) {
          const merged = mergeHistorySessions(store, hist.sessions, wsMap, now, 14)
          store = merged.store
          if (merged.changed) changed = true
        }
      } catch {
        // Ignore when host does not expose agent.listSessions or in mock tests without history stub.
      }
      // Also fold live sessions that already produced a real reply today.
      for (const s of liveSessions) {
        if (!s.lastAssistantMessage?.trim()) continue
        const wsMeta = s.worktreeId ? wsMap.get(s.worktreeId) : undefined
        const res = recordSessionToWorklog(store, s, 'live', now, undefined, wsMeta?.branch ?? null)
        store = res.store
        if (res.changed) changed = true
      }
    }

    if (changed) {
      await persistWorklog(store)
      const snap = buildWorklogSnapshot(store, now, 14)
      orca.panels.post('worklog.changed', snap)
      return snap
    }
    return buildWorklogSnapshot(store, now, 14)
  }

  async function buildTodoSnapshotView(): Promise<TodoSnapshot> {
    await ensureTodosLoaded()
    const workspaces = await listHostWorkspaces()
    const wsOptions: TodoWorkspaceOption[] = workspaces.map((w) => ({
      id: w.id,
      name: w.name,
      project: w.project,
      kind: w.kind
    }))
    const agentSet = new Set<string>(DEFAULT_DISPATCH_AGENTS)
    for (const s of liveSessions) {
      if (s.agent) agentSet.add(s.agent)
    }
    return {
      items: sortTodos(Object.values(cachedTodos.items)),
      workspaces: wsOptions,
      agents: [...agentSet],
      updatedAt: Date.now()
    }
  }

  function ensureGitExcludeForHub(repoRoot: string): void {
    try {
      const gitDir = path.join(repoRoot, '.git')
      if (!existsSync(gitDir)) return
      let excludePath = path.join(gitDir, 'info', 'exclude')
      // Worktrees have a `.git` file pointing to `gitdir: ...`.
      if (!existsSync(excludePath)) {
        const statText = readFileSync(gitDir, 'utf8')
        const m = statText.match(/^gitdir:\s*(.+)$/m)
        if (m) {
          const resolvedGitDir = path.resolve(repoRoot, m[1].trim())
          excludePath = path.join(resolvedGitDir, 'info', 'exclude')
        }
      }
      const parentDir = path.dirname(excludePath)
      if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true })
      const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
      if (!current.includes('.orca-board/')) {
        appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}.orca-board/\n`, 'utf8')
      }
    } catch {
      // Non-git folder or read-only gitdir; ignore safely.
    }
  }

  async function openHubInEditor(): Promise<{ ok: boolean; message?: string }> {
    const workspaces = await listHostWorkspaces()
    const target =
      (focusedWorkspaceId ? workspaces.find((w) => w.id === focusedWorkspaceId) : undefined) ??
      (focusedWorkspace ? workspaces.find((w) => w.name === focusedWorkspace) : undefined) ??
      workspaces.find((w) => Boolean(w.path && existsSync(w.path))) ??
      workspaces[0]

    if (!target || !target.path) {
      return { ok: false, message: '请先在 Orca 中打开至少一个工作区，再打开全屏大看板' }
    }

    try {
      const root = target.path.replace(/[\\/]+$/, '')
      ensureGitExcludeForHub(root)
      const hubFull = path.join(root, HUB_RELATIVE_PATH)
      const hubDir = path.dirname(hubFull)
      if (!existsSync(hubDir)) mkdirSync(hubDir, { recursive: true })
      if (!existsSync(hubFull)) writeFileSync(hubFull, '', 'utf8')
      await orca.host.call('editor.open', { workspaceId: target.id, path: HUB_RELATIVE_PATH })
      return { ok: true }
    } catch (err) {
      return { ok: false, message: `打开全屏大看板失败：${(err as Error).message}` }
    }
  }

  async function ensureTitleLedgerLoaded(): Promise<PersistedTitleLedger> {
    if (titleLedgerLoaded) return cachedTitleLedger
    const raw = await orca.storage.get(TITLE_LEDGER_KEY)
    cachedTitleLedger = normalizeTitleLedger(raw)
    titleLedgerLoaded = true
    return cachedTitleLedger
  }

  async function persistTitleLedger(next: PersistedTitleLedger): Promise<void> {
    cachedTitleLedger = next
    titleLedgerLoaded = true
    await orca.storage.set(TITLE_LEDGER_KEY, next as never)
  }

  async function readTitleConfig(): Promise<TitleConfig> {
    try {
      const all = await orca.settings.get()
      const rawProv = String(all.titleProvider || 'auto')
      const provider: TitleProviderSetting =
        rawProv === 'claude' || rawProv === 'codex' || rawProv === 'openai-compatible' ? rawProv : 'auto'
      const apiKey = typeof all.titleApiKey === 'string' ? all.titleApiKey.trim() : ''
      return {
        enabled: all.autoTitleEnabled !== false,
        provider,
        model: typeof all.titleModel === 'string' ? all.titleModel.trim() : '',
        apiBaseUrl: typeof all.titleApiBaseUrl === 'string' ? all.titleApiBaseUrl.trim() : '',
        apiKey
      }
    } catch {
      return { enabled: true, provider: 'auto', model: '', apiBaseUrl: '', apiKey: '' }
    }
  }

  async function retitleSessionById(
    sessionId: string,
    force = false
  ): Promise<{ ok: boolean; title?: string; message?: string; snapshot?: BoardSnapshot }> {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const bare = bareSessionId(sessionId)
    const session = liveSessions.find((s) => bareSessionId(s.id) === bare)
    if (!session) return { ok: false, message: '未找到该活跃对话' }
    if (session.isHomeChat) return { ok: false, message: '主聊天不参与自动改标题' }
    if (!force && (session.hasLiveParent || session.isDispatchedWorkerPrompt || session.isSupervisedWorker)) {
      return { ok: false, message: '子任务 Worker 不参与自动改标题' }
    }

    await ensureTitleLedgerLoaded()
    const ledgerRec = cachedTitleLedger.records[bare]
    if (!force && !titleNeedsAiUpgrade(session.title, ledgerRec)) {
      return { ok: false, message: '当前标题无需更新' }
    }

    if (!cli.readSessionTranscript || !cli.renameSessionTitle) {
      return { ok: false, message: '当前运行环境不支持会话重命名' }
    }
    const messages = await cli.readSessionTranscript(session.id)
    const ctx = buildTitleContextFromTranscript(messages)
    if (!ctx.ready && !force) {
      return { ok: false, message: '对话内容还不够明确，等待后续 1-2 轮再生成标题' }
    }
    if (ctx.userSamples.length === 0 && !ctx.assistantSample) {
      return { ok: false, message: '未读取到可用对话内容' }
    }

    const cfg = await readTitleConfig()
    activeTitlingSessionIds.add(session.id)
    await pushTransientSnapshot()
    try {
      const nextTitle = injectedTitleGenerator
        ? await injectedTitleGenerator(ctx, cfg)
        : await generateSemanticTitle(ctx, cfg)
      if (!nextTitle) {
        return { ok: false, message: 'AI 未能生成有效标题，请检查模型通道配置' }
      }

      const renamed = await cli.renameSessionTitle(session, nextTitle)
      if (!renamed) {
        return { ok: false, message: '写入 Orca 标题失败' }
      }

      const now = Date.now()
      const nextLedger = rememberTitle(cachedTitleLedger, bare, {
        title: nextTitle,
        turnCount: ctx.turnCount,
        updatedAt: now,
        settled: ctx.richEnough || force
      })
      await persistTitleLedger(nextLedger)

      // Synchronize in-memory live session, persisted store record title (without altering bucket/cursor), and board snapshot immediately.
      liveSessions = liveSessions.map((s) =>
        bareSessionId(s.id) === bare
          ? {
              ...s,
              title: nextTitle,
              ...(s.activityTitle !== undefined || s.isBotChat ? { activityTitle: nextTitle } : {})
            }
          : s
      )
      const existingRec = cachedStore.records[session.id]
      const nextStore: PersistedReviewStore = existingRec
        ? {
            ...cachedStore,
            records: {
              ...cachedStore.records,
              [session.id]: {
                ...existingRec,
                title: nextTitle
              }
            }
          }
        : cachedStore
      activeTitlingSessionIds.delete(session.id)
      const snapshot = await commitUserMutation(nextStore)
      return { ok: true, title: nextTitle, message: `已更新标题：${nextTitle}`, snapshot }
    } finally {
      if (activeTitlingSessionIds.delete(session.id)) {
        await pushTransientSnapshot()
      }
    }
  }

  function enqueueAutoTitle(session: LiveSession): void {
    if (isTestAdapter || disposed) return
    if (session.isHomeChat || session.hasLiveParent || session.isDispatchedWorkerPrompt || session.isSupervisedWorker) {
      return
    }
    const bare = bareSessionId(session.id)
    if (!bare) return
    const now = Date.now()
    const lastTry = titleAttemptedAt.get(bare) ?? 0
    if (now - lastTry < 45_000) return
    if (titleQueue.includes(bare)) return
    titleQueue.push(bare)
    if (!titleWorkerRunning) void drainTitleQueue()
  }

  async function drainTitleQueue(): Promise<void> {
    if (titleWorkerRunning || disposed) return
    titleWorkerRunning = true
    try {
      while (titleQueue.length > 0 && !disposed) {
        const bare = titleQueue.shift()!
        const cfg = await readTitleConfig()
        if (!cfg.enabled) break
        titleAttemptedAt.set(bare, Date.now())
        try {
          await retitleSessionById(bare, false)
        } catch (err) {
          orca.log(`auto-title skipped for ${bare}: ${(err as Error).message}`)
        }
      }
    } finally {
      titleWorkerRunning = false
    }
  }

  async function buildCommandRoomView(): Promise<CommandRoomSnapshot> {
    const settings = await readSettings()
    const bots = cli.listBots ? await cli.listBots() : []
    return buildCommandRoomSnapshot({
      bots,
      sessions: liveSessions,
      needsYouItems: getActiveNeedsYouItems(Date.now()),
      hiddenWorkspaces: settings.hiddenWorkspaces,
      now: Date.now()
    })
  }

  async function readSettings(): Promise<BoardSettingsView & { seedExistingDoneOnFirstRun: boolean }> {
    try {
      const all = await orca.settings.get()
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      const defaultDensity: DensityMode = all.defaultDensity === 'compact' ? 'compact' : 'standard'
      const defaultSnoozeMode: SnoozeModeSetting =
        all.defaultSnoozeMode === '2h' || all.defaultSnoozeMode === 'tomorrow_9am'
          ? all.defaultSnoozeMode
          : 'until_new_reply'
      const rawProv = String(all.titleProvider || 'auto')
      const titleProvider: TitleProviderSetting =
        rawProv === 'claude' || rawProv === 'codex' || rawProv === 'openai-compatible' ? rawProv : 'auto'
      return {
        workspaceScope: scope,
        defaultDensity,
        defaultSnoozeMode,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces),
        autoTitleEnabled: all.autoTitleEnabled !== false,
        titleProvider,
        titleModel: typeof all.titleModel === 'string' ? all.titleModel.trim() : ''
      }
    } catch {
      return {
        workspaceScope: 'all',
        defaultDensity: 'standard',
        defaultSnoozeMode: 'until_new_reply',
        showLastReply: true,
        notifyOnReviewReady: false,
        seedExistingDoneOnFirstRun: true,
        hiddenWorkspaces: [],
        autoTitleEnabled: true,
        titleProvider: 'auto',
        titleModel: ''
      }
    }
  }

  async function readFocusedContext(): Promise<{
    workspace: string | null
    workspaceId: string | null
    terminals: { id: string; title?: string }[]
  }> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return {
        workspace: ctx?.displayName || null,
        workspaceId: ctx?.workspaceId || null,
        terminals: Array.isArray(ctx?.terminals) ? ctx.terminals : []
      }
    } catch {
      return { workspace: null, workspaceId: null, terminals: [] }
    }
  }

  function reconcileFocusedSession(
    nextWorkspace: string | null,
    nextWorkspaceId: string | null,
    terminals: readonly { id: string; title?: string }[] = []
  ): void {
    focusedWorkspace = nextWorkspace
    focusedWorkspaceId = nextWorkspaceId

    if (focusedSessionId) {
      const existing = liveSessions.find((s) => s.id === focusedSessionId)
      if (
        !existing ||
        ((nextWorkspaceId || nextWorkspace) &&
          !sessionMatchesWorkspace(existing, nextWorkspaceId, nextWorkspace))
      ) {
        focusedSessionId = null
      }
    }

    if (!focusedSessionId && (nextWorkspaceId || nextWorkspace)) {
      const wsSessions = liveSessions.filter((s) => sessionMatchesWorkspace(s, nextWorkspaceId, nextWorkspace))
      if (wsSessions.length === 1) {
        focusedSessionId = wsSessions[0].id
      } else if (wsSessions.length > 1 && terminals.length === 1) {
        const term = terminals[0]
        const byTerm = wsSessions.find(
          (s) => s.id === term.id || (term.title && (s.title === term.title || s.activityTitle === term.title))
        )
        if (byTerm) focusedSessionId = byTerm.id
      }
    }
  }

  function getActiveNeedsYouItems(now = Date.now()): NeedsYouItem[] {
    const liveIds = new Set(liveNeedsYouItems.map((i) => i.id))
    for (const [id, entry] of optimisticAnsweredItems.entries()) {
      if (!liveIds.has(id) || now - entry.answeredAt >= OPTIMISTIC_ANSWER_TTL_MS) {
        optimisticAnsweredItems.delete(id)
      }
    }
    return liveNeedsYouItems.filter((item) => {
      const entry = optimisticAnsweredItems.get(item.id)
      if (!entry) return true
      if (item.version > entry.version) {
        optimisticAnsweredItems.delete(item.id)
        return true
      }
      return false
    })
  }

  function clearArrivalTimer(): void {
    if (arrivalExpiryTimer) {
      clearTimeout(arrivalExpiryTimer)
      arrivalExpiryTimer = null
    }
  }

  function pruneActiveArrivals(now: number, currentReviewIds?: Set<string>, currentWorkingIds?: Set<string>): void {
    for (const [id, exp] of activeArrivalReviewMap.entries()) {
      if (exp <= now || (currentReviewIds && !currentReviewIds.has(id))) {
        activeArrivalReviewMap.delete(id)
      }
    }
    for (const [id, exp] of activeArrivalWorkingMap.entries()) {
      if (exp <= now || (currentWorkingIds && !currentWorkingIds.has(id))) {
        activeArrivalWorkingMap.delete(id)
      }
    }
    if (activeArrivalReviewMap.size === 0) activeArrivalReviewDelta = 0
    else activeArrivalReviewDelta = activeArrivalReviewMap.size
    if (activeArrivalWorkingMap.size === 0) activeArrivalWorkingDelta = 0
    else activeArrivalWorkingDelta = activeArrivalWorkingMap.size
  }

  function getActiveArrivalsView(now = Date.now()): RecentArrivalsView | null {
    pruneActiveArrivals(now)
    const reviewIds = [...activeArrivalReviewMap.keys()]
    const workingIds = [...activeArrivalWorkingMap.keys()]
    if (reviewIds.length === 0 && workingIds.length === 0 && activeArrivalReviewDelta === 0 && activeArrivalWorkingDelta === 0) {
      return null
    }
    let maxExp = 0
    for (const exp of activeArrivalReviewMap.values()) maxExp = Math.max(maxExp, exp)
    for (const exp of activeArrivalWorkingMap.values()) maxExp = Math.max(maxExp, exp)
    return {
      reviewIds,
      workingIds,
      reviewDelta: activeArrivalReviewDelta,
      workingDelta: activeArrivalWorkingDelta,
      expiresAt: maxExp
    }
  }

  function scheduleArrivalExpiry(): void {
    clearArrivalTimer()
    if (disposed || isTestAdapter) return
    let nextExp = Infinity
    for (const exp of activeArrivalReviewMap.values()) nextExp = Math.min(nextExp, exp)
    for (const exp of activeArrivalWorkingMap.values()) nextExp = Math.min(nextExp, exp)
    if (!Number.isFinite(nextExp)) return
    const delay = Math.max(200, nextExp - Date.now() + 50)
    arrivalExpiryTimer = setTimeout(() => {
      arrivalExpiryTimer = null
      if (disposed) return
      pruneActiveArrivals(Date.now())
      if (latestSnapshot) {
        void buildSnapshot(cachedStore).then(async (snap) => {
          latestSnapshot = snap
          await updateStatusBar(snap.counts)
          const digest = snapshotSemanticDigest(snap)
          if (digest !== lastPublishedDigest) {
            lastPublishedDigest = digest
            orca.panels.post('board.changed', snap)
          }
        })
      }
      scheduleArrivalExpiry()
    }, delay)
  }

  function trackBucketArrivals(
    cards: readonly { id: string; bucket: string }[],
    now: number,
    options?: { suppress?: boolean }
  ): void {
    const nextReviewIds = new Set(cards.filter((c) => c.bucket === 'review').map((c) => c.id))
    const nextWorkingIds = new Set(cards.filter((c) => c.bucket === 'working').map((c) => c.id))
    const nextReviewCount = nextReviewIds.size
    const nextWorkingCount = nextWorkingIds.size

    if (!arrivalBaselineEstablished) {
      arrivalBaselineEstablished = true
      baselineReviewIds = nextReviewIds
      baselineWorkingIds = nextWorkingIds
      baselineReviewCount = nextReviewCount
      baselineWorkingCount = nextWorkingCount
      return
    }

    pruneActiveArrivals(now, nextReviewIds, nextWorkingIds)

    if (!options?.suppress) {
      const addedReview = [...nextReviewIds].filter((id) => !baselineReviewIds.has(id))
      const addedWorking = [...nextWorkingIds].filter((id) => !baselineWorkingIds.has(id))
      const expiresAt = now + ARRIVAL_HIGHLIGHT_TTL_MS

      for (const id of addedReview) activeArrivalReviewMap.set(id, expiresAt)
      for (const id of addedWorking) activeArrivalWorkingMap.set(id, expiresAt)

      if (addedReview.length > 0 || addedWorking.length > 0) {
        scheduleArrivalExpiry()
      }
    }

    // Derive deltas strictly from active surviving IDs so delta can never exceed live bucket count or double-count.
    activeArrivalReviewDelta = activeArrivalReviewMap.size
    activeArrivalWorkingDelta = activeArrivalWorkingMap.size

    baselineReviewIds = nextReviewIds
    baselineWorkingIds = nextWorkingIds
    baselineReviewCount = nextReviewCount
    baselineWorkingCount = nextWorkingCount
  }

  async function updateStatusBar(
    counts: { review: number; needsDecision: number; working: number }
  ): Promise<void> {
    const payload =
      counts.review > 0
        ? {
            id: 'review-badge',
            text: `待审查 ${counts.review}${counts.working > 0 ? ` / 进行中 ${counts.working}` : ''}`,
            icon: 'layers' as const,
            tone: (counts.needsDecision > 0 ? 'danger' : 'warning') as 'danger' | 'warning',
            tooltip:
              counts.needsDecision > 0
                ? `有 ${counts.needsDecision} 条需拍板、共 ${counts.review} 条等待审查，点击打开审查看板`
                : `有 ${counts.review} 条对话等待你审查，点击打开审查看板`,
            visible: true
          }
        : counts.working > 0
          ? {
              id: 'review-badge',
              text: `进行中 ${counts.working}`,
              icon: 'activity' as const,
              tone: 'accent' as const,
              tooltip: `有 ${counts.working} 条对话正在运行，点击打开审查看板`,
              visible: true
            }
          : {
              id: 'review-badge',
              text: 'Orca Board Pro',
              icon: 'check' as const,
              tone: 'success' as const,
              tooltip: '当前没有待审查对话，点击打开 Orca Board Pro',
              visible: true
            }

    const digest = `${payload.text}|${payload.icon}|${payload.tone}|${payload.tooltip}`
    if (digest === lastStatusBarDigest) return
    lastStatusBarDigest = digest
    try {
      await orca.host.call('statusBar.update', payload)
    } catch {
      // Ignore in headless or test environments.
    }
  }

  async function buildSnapshot(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    const { cards, archivedCards, workspaces, counts } = buildCards(
      store,
      liveSessions,
      fullSettings.hiddenWorkspaces,
      getActiveNeedsYouItems()
    )
    return {
      cards,
      archivedCards,
      workspaces,
      focusedWorkspace,
      focusedWorkspaceId,
      focusedSessionId,
      recentArrivals: getActiveArrivalsView(),
      ...(activeTitlingSessionIds.size > 0 ? { titlingSessionIds: [...activeTitlingSessionIds].sort() } : {}),
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        defaultDensity: fullSettings.defaultDensity,
        defaultSnoozeMode: fullSettings.defaultSnoozeMode,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts,
      revision: stateRevision,
      refreshedAt,
      error: lastError
    }
  }

  async function persistStoreAndViewCache(
    storeToSave: PersistedReviewStore | null,
    snapshotToCache: BoardSnapshot | null
  ): Promise<void> {
    await enqueuePersist(async () => {
      if (storeToSave) {
        await orca.storage.set(STORE_KEY, storeToSave as unknown as Record<string, never>)
      }
      if (snapshotToCache) {
        await orca.storage.set(VIEW_CACHE_KEY, snapshotToCache as unknown as Record<string, never>)
      }
    })
  }

  async function pushTransientSnapshot(): Promise<void> {
    if (disposed) return
    const snapshot = await buildSnapshot(cachedStore)
    latestSnapshot = snapshot
    const digest = snapshotSemanticDigest(snapshot)
    if (digest === lastPublishedDigest) return
    lastPublishedDigest = digest
    orca.panels.post('board.changed', snapshot)
  }

  async function commitUserMutation(nextStore: PersistedReviewStore): Promise<BoardSnapshot> {
    cachedStore = nextStore
    stateRevision += 1
    const fullSettings = await readSettings()
    const previewBuild = buildCards(
      cachedStore,
      liveSessions,
      fullSettings.hiddenWorkspaces,
      getActiveNeedsYouItems()
    )
    // User's own actions (reopen/unsnooze/reply/undo) update baseline quietly without triggering fake external arrival alerts.
    trackBucketArrivals(previewBuild.cards, Date.now(), { suppress: true })
    const snapshot = await buildSnapshot(cachedStore)
    latestSnapshot = snapshot
    lastPublishedDigest = snapshotSemanticDigest(snapshot)
    lastPersistedCacheDigest = snapshotCachePersistDigest(snapshot)
    await updateStatusBar(snapshot.counts)
    orca.panels.post('board.changed', snapshot)
    // Persist asynchronously in ordered queue (await in tests/actions so callers observe durable writes).
    await persistStoreAndViewCache(cachedStore, snapshot)
    return snapshot
  }

  async function tryOneTimeLegacyMigration(
    sessions: readonly LiveSession[],
    now: number
  ): Promise<{ migrated: boolean; store: PersistedReviewStore }> {
    const legacyDir = resolveLegacyDataDir(isTestAdapter)
    if (!legacyDir) {
      return { migrated: false, store: cachedStore }
    }
    const legacyStoragePath = path.join(legacyDir, 'storage.json')
    const legacySettingsPath = path.join(legacyDir, 'settings.json')

    let legacyRaw: unknown = null
    if (existsSync(legacyStoragePath)) {
      try {
        legacyRaw = JSON.parse(readFileSync(legacyStoragePath, 'utf8'))
      } catch (err) {
        orca.log(`legacy storage.json unreadable (graceful fallback): ${(err as Error).message}`)
      }
    }

    // Best-effort read-only migration of compatible settings from legacy settings.json.
    if (existsSync(legacySettingsPath)) {
      try {
        const legacyCfg = JSON.parse(readFileSync(legacySettingsPath, 'utf8')) as Record<string, unknown>
        if (legacyCfg && typeof legacyCfg === 'object') {
          const current = await orca.settings.get().catch(() => ({} as Record<string, unknown>))
          const copyKeys = ['workspaceScope', 'showLastReply', 'notifyOnReviewReady', 'hiddenWorkspaces'] as const
          for (const k of copyKeys) {
            if (legacyCfg[k] !== undefined && current[k] !== legacyCfg[k]) {
              await orca.settings.set(k, legacyCfg[k] as never).catch(() => undefined)
            }
          }
        }
      } catch (err) {
        orca.log(`legacy settings.json unreadable (ignored): ${(err as Error).message}`)
      }
    }

    if (!legacyRaw) {
      const marked: PersistedReviewStore = { ...cachedStore, migratedFromLegacyV1: true }
      return { migrated: false, store: marked }
    }

    const { store: migratedStore, stats } = migrateLegacyV1Store(legacyRaw, sessions, now)
    orca.log(
      `legacy v1 read-only migration done: total=${stats.totalLegacyRecords}, reviewKept=${stats.reviewKept}, ` +
        `cleanedM1Lag=${stats.reviewCleanedM1Lag}, cleanedM2Stale=${stats.reviewCleanedM2Stale}, ` +
        `cleanedM3Offline=${stats.reviewCleanedM3Offline}, workingKept=${stats.workingKept}, ` +
        `workingOfflineM4=${stats.workingOfflineCleanedM4}, doneAnchorsM5=${stats.doneAnchorKeptM5}`
    )
    return { migrated: true, store: migratedStore }
  }

  function nextPollIntervalMs(): number {
    return computePollIntervalMs({
      panelVisible,
      consecutiveIdlePolls,
      hasActiveNeedsYou: getActiveNeedsYouItems().length > 0
    })
  }

  function scheduleNextPoll(): void {
    if (disposed || isTestAdapter) return
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      pollTimer = null
      enqueueCoalescedRefresh({ track: 'fast' })
    }, nextPollIntervalMs())
  }

  async function refreshInternal(options?: ListSessionsOptions & { push?: boolean }): Promise<BoardSnapshot> {
    await ensureStoreLoaded()
    const push = options?.push !== false
    const nowStart = Date.now()
    const needSlowByInterval = lastSlowTrackAt === 0 || nowStart - lastSlowTrackAt >= SLOW_TRACK_INTERVAL_MS
    let effectiveTrack: 'fast' | 'slow' = options?.track === 'slow' || needSlowByInterval ? 'slow' : 'fast'
    let forceOrchestration = Boolean(options?.forceOrchestration)

    // Snapshot fencing token BEFORE starting any lock-free CLI subprocess.
    const startRev = stateRevision
    const fullSettings = await readSettings()
    const nextFocused = await readFocusedContext()

    let fetched: LiveSession[] = []
    let fetchedNeedsYou: NeedsYouItem[] = liveNeedsYouItems
    let fetchFailed = false
    const needsYouPromise = cli
      .listNeedsYouItems()
      .then((items) => items)
      .catch((err) => {
        orca.log(`listNeedsYouItems failed (keeping cached): ${(err as Error).message}`)
        return liveNeedsYouItems
      })
    try {
      const [sessionsRes, itemsRes] = await Promise.all([
        cli.listSessions({ track: effectiveTrack, forceOrchestration }),
        needsYouPromise
      ])
      fetched = sessionsRes
      fetchedNeedsYou = itemsRes
      lastError = null
    } catch (err) {
      fetchFailed = true
      lastError = (err as Error).message || '读取 Orca 会话列表失败'
      orca.log(`listSessions(${effectiveTrack}) failed: ${lastError}`)
    }

    // Fencing check #1: if user mutated state while CLI was running, drop stale poll result!
    if (stateRevision !== startRev) {
      return latestSnapshot ?? buildSnapshot(cachedStore)
    }

    if (fetchFailed) {
      reconcileFocusedSession(nextFocused.workspace, nextFocused.workspaceId, nextFocused.terminals)
      const snap = await buildSnapshot(cachedStore)
      latestSnapshot = snap
      const digest = snapshotSemanticDigest(snap)
      if (digest !== lastPublishedDigest) {
        lastPublishedDigest = digest
        if (push) orca.panels.post('board.changed', snap)
      }
      return snap
    }

    // If fast track discovered a brand-new sessionId or a rawState transition (e.g. working -> done),
    // immediately upgrade to a slow pass so Bot topic titles & orchestration hierarchy stay 100% accurate.
    if (effectiveTrack === 'fast') {
      let hasNewSession = false
      let hasStateTransition = false
      let hasWorkingToDone = false
      for (const s of fetched) {
        if (!knownSessionIds.has(s.id)) hasNewSession = true
        const prevState = lastRawStateById.get(s.id)
        if (prevState && prevState !== s.rawState) {
          hasStateTransition = true
          if (prevState === 'working' && s.rawState === 'done') hasWorkingToDone = true
        }
      }
      if (hasNewSession || hasStateTransition) {
        try {
          const [upgraded, refreshedItems] = await Promise.all([
            cli.listSessions({ track: 'slow', forceOrchestration: hasWorkingToDone }),
            liveNeedsYouItems.length > 0 || fetchedNeedsYou.length > 0
              ? cli.listNeedsYouItems().catch(() => fetchedNeedsYou)
              : Promise.resolve(fetchedNeedsYou)
          ])
          if (stateRevision !== startRev) {
            return latestSnapshot ?? buildSnapshot(cachedStore)
          }
          fetched = upgraded
          fetchedNeedsYou = refreshedItems
          effectiveTrack = 'slow'
          lastSlowTrackAt = Date.now()
        } catch (err) {
          orca.log(`slow upgrade failed (using fast result): ${(err as Error).message}`)
        }
      }
    } else {
      lastSlowTrackAt = Date.now()
    }

    // Fencing check #2 before touching state.
    if (stateRevision !== startRev) {
      return latestSnapshot ?? buildSnapshot(cachedStore)
    }

    const now = Date.now()
    let didMigrate = false
    if (!cachedStore.migratedFromLegacyV1 && Object.keys(cachedStore.records).length === 0) {
      const mig = await tryOneTimeLegacyMigration(fetched, now)
      if (stateRevision !== startRev) {
        return latestSnapshot ?? buildSnapshot(cachedStore)
      }
      cachedStore = mig.store
      didMigrate = mig.migrated
    }

    const reconciled = reconcileSessions(cachedStore, fetched, {
      now,
      seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun
    })

    // Update live session & Needs you item tracking maps.
    const prevNeedsYouSig = [...knownNeedsYouIds].sort().join('|')
    liveSessions = fetched
    liveNeedsYouItems = fetchedNeedsYou
    const activeNeedsYou = getActiveNeedsYouItems(now)
    const newlyArrivedItems = needsYouBaselineEstablished
      ? activeNeedsYou.filter((item) => !knownNeedsYouIds.has(item.id))
      : []
    needsYouBaselineEstablished = true
    knownNeedsYouIds = new Set(activeNeedsYou.map((item) => item.id))
    const nextNeedsYouSig = [...knownNeedsYouIds].sort().join('|')
    const needsYouChanged = prevNeedsYouSig !== nextNeedsYouSig

    reconcileFocusedSession(nextFocused.workspace, nextFocused.workspaceId, nextFocused.terminals)
    knownSessionIds = new Set(fetched.map((s) => s.id))
    lastRawStateById = new Map(fetched.map((s) => [s.id, s.rawState]))
    cachedStore = reconciled.store
    refreshedAt = now

    const hasActiveWorking = fetched.some((s) => s.rawState === 'working' || (s.activeChildCount ?? 0) > 0)
    const hasActiveNeedsYou = activeNeedsYou.length > 0
    const stateDirty = didMigrate || reconciled.dirty
    if (!stateDirty && !hasActiveWorking && !hasActiveNeedsYou && !needsYouChanged) {
      consecutiveIdlePolls += 1
    } else {
      consecutiveIdlePolls = 0
    }

    if (fullSettings.notifyOnReviewReady && (reconciled.newlyInReview.length > 0 || newlyArrivedItems.length > 0)) {
      const visibleNew = reconciled.newlyInReview.filter(
        (s) => !isWorkspaceHidden(s.workspace, fullSettings.hiddenWorkspaces)
      )
      const visibleNewItems = newlyArrivedItems.filter(
        (item) => !isWorkspaceHidden(item.botName, fullSettings.hiddenWorkspaces)
      )
      if (visibleNewItems.length === 1 && visibleNew.length === 0) {
        const one = visibleNewItems[0]
        void orca.host
          .call('notifications.show', {
            title: `需你拍板 #${one.number}：${one.title}`,
            body: `${one.botName} 正在等待你的决策确认。`
          })
          .catch(() => undefined)
      } else if (visibleNew.length === 1 && visibleNewItems.length === 0) {
        const one = visibleNew[0]
        void orca.host
          .call('notifications.show', {
            title: `待你审查：${one.title}`,
            body: `工作区「${one.workspace}」已回复，等待你确认。`
          })
          .catch(() => undefined)
      } else if (visibleNew.length + visibleNewItems.length > 0) {
        const total = visibleNew.length + visibleNewItems.length
        const titles = [
          ...visibleNewItems.map((i) => `#${i.number} ${i.title}`),
          ...visibleNew.map((s) => s.title)
        ]
        void orca.host
          .call('notifications.show', {
            title: `有 ${total} 条新事项/回复待你审查`,
            body: titles.slice(0, 3).join('、')
          })
          .catch(() => undefined)
      }
    }

    if (!isTestAdapter && fullSettings.autoTitleEnabled !== false) {
      await ensureTitleLedgerLoaded()
      const autoTitleCandidates = new Map<string, LiveSession>()
      for (const s of reconciled.newlyInReview) {
        autoTitleCandidates.set(s.id, s)
      }
      for (const s of liveSessions) {
        const rec = cachedStore.records[s.id]
        if (s.rawState === 'working' || rec?.bucket === 'working' || rec?.bucket === 'review') {
          const bare = bareSessionId(s.id)
          if (bare && titleNeedsAiUpgrade(s.title, cachedTitleLedger.records[bare])) {
            autoTitleCandidates.set(s.id, s)
          }
        }
      }
      for (const s of autoTitleCandidates.values()) {
        enqueueAutoTitle(s)
      }
    }

    if (reconciled.newlyInReview.length > 0 && !isTestAdapter) {
      void ensureWorklogLoaded().then(async () => {
        let wl = cachedWorklog
        let wlChanged = false
        for (const s of reconciled.newlyInReview) {
          if (!s.lastAssistantMessage?.trim()) continue
          const res = recordSessionToWorklog(wl, s, 'live', now)
          wl = res.store
          if (res.changed) wlChanged = true
        }
        if (wlChanged) {
          await persistWorklog(wl)
          orca.panels.post('worklog.changed', buildWorklogSnapshot(wl, Date.now(), 14))
        }
      })
    }

    const nextBuild = buildCards(cachedStore, liveSessions, fullSettings.hiddenWorkspaces, activeNeedsYou)
    trackBucketArrivals(nextBuild.cards, now)

    const snapshot = await buildSnapshot(cachedStore)
    latestSnapshot = snapshot
    const digest = snapshotSemanticDigest(snapshot)
    const cacheDigest = snapshotCachePersistDigest(snapshot)
    const viewChanged = digest !== lastPublishedDigest
    const cacheChanged = cacheDigest !== lastPersistedCacheDigest

    // ZERO-IDLE-WRITE INVARIANT:
    // Only persist store on semantic state changes, and only persist view cache on durable visual changes
    // (ignoring transient working-card timestamp/preview ticks).
    if (stateDirty || cacheChanged) {
      lastPersistedCacheDigest = cacheDigest
      await persistStoreAndViewCache(stateDirty ? cachedStore : null, cacheChanged ? snapshot : null)
    }

    await updateStatusBar(snapshot.counts)
    if (viewChanged) {
      lastPublishedDigest = digest
      if (push) {
        orca.panels.post('board.changed', snapshot)
        if (!isTestAdapter) {
          void buildCommandRoomView()
            .then((roomSnap) => orca.panels.post('room.changed', roomSnap))
            .catch(() => undefined)
        }
      }
    }

    return snapshot
  }

  function enqueueCoalescedRefresh(opts?: ListSessionsOptions): void {
    if (disposed) return
    if (refreshInFlight) {
      refreshPendingOpts = {
        track: refreshPendingOpts?.track === 'slow' || opts?.track === 'slow' ? 'slow' : 'fast',
        forceOrchestration: Boolean(refreshPendingOpts?.forceOrchestration || opts?.forceOrchestration)
      }
      return
    }
    refreshInFlight = true
    void refreshInternal({ ...opts, push: true }).finally(() => {
      refreshInFlight = false
      if (refreshPendingOpts && !disposed) {
        const next = refreshPendingOpts
        refreshPendingOpts = null
        enqueueCoalescedRefresh(next)
      } else {
        scheduleNextPoll()
      }
    })
  }

  function scheduleDebouncedRefresh(opts?: ListSessionsOptions): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      enqueueCoalescedRefresh(opts)
    }, DEBOUNCE_MS)
  }

  function getCachedReplyDetail(sessionId: string, replyHash: string): string | undefined {
    if (!replyHash) return undefined
    return replyDetailCache.get(`${sessionId}:${replyHash}`)
  }

  function putCachedReplyDetail(sessionId: string, replyHash: string, text: string): void {
    if (!replyHash) return
    const key = `${sessionId}:${replyHash}`
    if (replyDetailCache.has(key)) replyDetailCache.delete(key)
    replyDetailCache.set(key, text)
    if (replyDetailCache.size > REPLY_DETAIL_CACHE_MAX) {
      const oldestKey = replyDetailCache.keys().next().value
      if (oldestKey) replyDetailCache.delete(oldestKey)
    }
  }

  // --- Panel RPC handlers ---

  orca.panels.handle('board.get', async (input) => {
    panelVisible = true
    // Explicit forced refresh (e.g. user clicked manual Refresh icon or test explicitly requests refresh: true).
    if (input?.refresh) {
      return refreshInternal({
        track: input.track ?? 'slow',
        forceOrchestration: true,
        push: false
      })
    }

    // Hot memory hit: sub-millisecond return + non-blocking async SWR!
    if (latestSnapshot) {
      if (!isTestAdapter) {
        enqueueCoalescedRefresh({ track: 'fast' })
      }
      return latestSnapshot
    }

    // Cold worker boot: check persisted view cache first (~0.5 ms) before falling back to live CLI fetch.
    const cachedView = (await orca.storage.get(VIEW_CACHE_KEY)) as BoardSnapshot | null
    if (cachedView && Array.isArray(cachedView.cards)) {
      latestSnapshot = cachedView
      if (!isTestAdapter) {
        enqueueCoalescedRefresh({ track: 'slow' })
      }
      return cachedView
    }

    return refreshInternal({ track: 'slow', forceOrchestration: true, push: false })
  })

  orca.panels.handle('panel.visibility', async ({ visible, forceRefresh }) => {
    const nextVisible = Boolean(visible)
    const becameVisible = nextVisible && !panelVisible
    panelVisible = nextVisible
    const now = Date.now()
    const shouldForce = Boolean(forceRefresh) && nextVisible && now - lastFocusRefreshAt >= FOCUS_REFRESH_THROTTLE_MS
    if (shouldForce) {
      lastFocusRefreshAt = now
      consecutiveIdlePolls = 0
      if (isTestAdapter) {
        await refreshInternal({ track: 'fast', push: true })
      } else {
        enqueueCoalescedRefresh({ track: 'fast' })
      }
      return { ok: true }
    }
    if (becameVisible && !isTestAdapter) {
      lastFocusRefreshAt = now
      consecutiveIdlePolls = 0
      enqueueCoalescedRefresh({ track: 'fast' })
    } else if (!isTestAdapter) {
      scheduleNextPoll()
    }
    return { ok: true }
  })

  orca.panels.handle('card.complete', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    if (liveNeedsYouItems.some((item) => item.id === id)) {
      return { ok: false, message: '该事项正在等你拍板，请直接在卡片内选择选项或输入自定义回复' }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    if (session.rawState === 'blocked' || session.rawState === 'waiting') {
      return { ok: false, message: '该对话正在等你拍板处理，请先点「去处理」回复或放行' }
    }
    const now = Date.now()
    const nextStore = markCardDone(cachedStore, session, now)
    const snapshot = await commitUserMutation(nextStore)

    // Record completion into daily worklog and auto-complete any linked dispatched todo.
    await ensureWorklogLoaded()
    const workspaces = await listHostWorkspaces()
    const matchedWs = workspaces.find((w) => w.id === session.worktreeId || w.name === session.workspace)
    const commits = await readRecentGitCommits(matchedWs?.path, now - 6 * 60 * 60 * 1000)
    const wlRes = recordSessionToWorklog(cachedWorklog, session, 'completed', now, commits, matchedWs?.branch ?? null)
    if (wlRes.changed) {
      await persistWorklog(wlRes.store)
      orca.panels.post('worklog.changed', buildWorklogSnapshot(wlRes.store, now, 14))
    }

    await ensureTodosLoaded()
    const linkedTodo = Object.values(cachedTodos.items).find(
      (t) => t.status === 'doing' && t.linkedSessionId && bareSessionId(t.linkedSessionId) === bareSessionId(session.id)
    )
    if (linkedTodo) {
      const tRes = updateTodo(cachedTodos, { id: linkedTodo.id, status: 'done' }, now)
      if (tRes.item) {
        await persistTodos(tRes.store)
        orca.panels.post('todo.changed', await buildTodoSnapshotView())
      }
    }

    return { ok: true, message: '已确认完成', snapshot }
  })

  orca.panels.handle('card.snooze', async ({ id, mode }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    if (liveNeedsYouItems.some((item) => item.id === id)) {
      return { ok: false, message: '该事项正在等你拍板，暂缓前请先完成拍板回复' }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    if (session.rawState === 'blocked' || session.rawState === 'waiting') {
      return { ok: false, message: '该对话正在等你拍板，暂缓前请先处理阻塞项' }
    }
    const settings = await readSettings()
    const effectiveMode = mode ?? settings.defaultSnoozeMode
    const nextStore = snoozeCard(cachedStore, session, effectiveMode, Date.now())
    const snapshot = await commitUserMutation(nextStore)
    return { ok: true, message: '已移入暂缓', snapshot }
  })

  orca.panels.handle('card.unsnooze', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    const nextStore = unsnoozeCard(cachedStore, session, Date.now())
    const snapshot = await commitUserMutation(nextStore)
    return { ok: true, message: '已唤醒回待审', snapshot }
  })

  orca.panels.handle('card.reopen', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    const nextStore = reopenCardToReview(cachedStore, session, Date.now())
    const snapshot = await commitUserMutation(nextStore)
    return { ok: true, message: '已移回待审', snapshot }
  })

  orca.panels.handle('card.archive', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const rec = cachedStore.records[id]
    if (!rec || rec.bucket !== 'done') {
      return { ok: false, message: '仅支持归档已完成的对话' }
    }
    const nextStore = archiveCard(cachedStore, id, Date.now())
    const snapshot = await commitUserMutation(nextStore)
    return { ok: true, message: '已归档', snapshot }
  })

  orca.panels.handle('card.unarchive', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const rec = cachedStore.records[id]
    if (!rec || !rec.archivedAt) {
      return { ok: false, message: '该对话未处于归档状态' }
    }
    const nextStore = unarchiveCard(cachedStore, id, Date.now())
    const snapshot = await commitUserMutation(nextStore)
    return { ok: true, message: '已还原至已完成', snapshot }
  })

  orca.panels.handle('board.clearNonBlocking', async ({ sessionIds }): Promise<ClearNonBlockingResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const now = Date.now()
    const ids = Array.isArray(sessionIds) ? sessionIds : []
    const activeItems = getActiveNeedsYouItems(now)
    const activeItemIds = new Set(activeItems.map((i) => i.id))
    const skippedNeedsYouCount = ids.filter((id) => activeItemIds.has(id)).length
    const outcome = clearNonBlockingCards(cachedStore, liveSessions, ids, now)
    const totalSkippedDecision = outcome.skippedDecisionIds.length + skippedNeedsYouCount
    if (outcome.clearedIds.length === 0) {
      return {
        ok: true,
        clearedCount: 0,
        skippedDecisionCount: totalSkippedDecision,
        message:
          totalSkippedDecision > 0
            ? `已跳过 ${totalSkippedDecision} 条需拍板项，无可清空的非阻塞项`
            : '当前没有可清空的非阻塞待审项',
        snapshot: latestSnapshot ?? (await buildSnapshot(cachedStore))
      }
    }

    const batchId = `undo-${now}-${++undoSeq}`
    const expiresAt = now + UNDO_TTL_MS
    lastUndoEntry = {
      batchId,
      clearedIds: outcome.clearedIds,
      skippedDecisionCount: totalSkippedDecision,
      previousRecords: outcome.previousRecords,
      expiresAt
    }

    const snapshot = await commitUserMutation(outcome.store)
    return {
      ok: true,
      batchId,
      clearedCount: outcome.clearedIds.length,
      skippedDecisionCount: totalSkippedDecision,
      expiresAt,
      snapshot
    }
  })

  orca.panels.handle('board.undoClear', async ({ batchId }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    const now = Date.now()
    if (!lastUndoEntry || lastUndoEntry.batchId !== batchId) {
      return { ok: false, message: '没有可撤销的批量操作记录' }
    }
    if (now > lastUndoEntry.expiresAt) {
      lastUndoEntry = null
      return { ok: false, message: '撤销窗口已过期，可在「已完成」Tab 中逐条移回待审' }
    }
    const restored = undoClearCards(cachedStore, lastUndoEntry.previousRecords)
    lastUndoEntry = null
    const snapshot = await commitUserMutation(restored)
    return { ok: true, message: '已撤销批量清空', snapshot }
  })

  async function markOpenedFocus(session: LiveSession): Promise<BoardSnapshot> {
    focusedSessionId = session.id
    focusedWorkspaceId = session.worktreeId
    focusedWorkspace = session.workspace
    activeArrivalReviewMap.delete(session.id)
    activeArrivalWorkingMap.delete(session.id)
    const snapshot = await buildSnapshot(cachedStore)
    latestSnapshot = snapshot
    const digest = snapshotSemanticDigest(snapshot)
    if (digest !== lastPublishedDigest) {
      lastPublishedDigest = digest
      orca.panels.post('board.changed', snapshot)
    }
    return snapshot
  }

  // Keep `card.open` lock-free so slow UI focus never blocks user mutations.
  orca.panels.handle('card.open', async ({ id }): Promise<ActionResult> => {
    if (refreshedAt === 0 && liveSessions.length === 0 && liveNeedsYouItems.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const needsYouItem = liveNeedsYouItems.find((item) => item.id === id)
    if (needsYouItem) {
      const targetChatId = needsYouItem.chatId || ''
      const matchedSession = targetChatId
        ? liveSessions.find((s) => bareSessionId(s.id) === bareSessionId(targetChatId))
        : liveSessions.find((s) => s.isBotChat && s.botName === needsYouItem.botName && s.isHomeChat) ??
          liveSessions.find((s) => s.isBotChat && s.botName === needsYouItem.botName)
      const openChatId = targetChatId || matchedSession?.id || ''
      if (openChatId) {
        const focused = await cli.focusBotChat(needsYouItem.botName, openChatId)
        if (focused.ok) {
          activeArrivalReviewMap.delete(needsYouItem.id)
          focusedSessionId = matchedSession?.id ?? openChatId
          focusedWorkspace = needsYouItem.botName
          focusedWorkspaceId = matchedSession?.worktreeId ?? `bot:${needsYouItem.botName}`
          const snapshot = await buildSnapshot(cachedStore)
          latestSnapshot = snapshot
          const digest = snapshotSemanticDigest(snapshot)
          if (digest !== lastPublishedDigest) {
            lastPublishedDigest = digest
            orca.panels.post('board.changed', snapshot)
          }
          return { ok: true, snapshot }
        }
        orca.log(`focusBotChat for item #${needsYouItem.number} failed: ${focused.error || 'failed'}`)
      }
      try {
        const listed = await orca.host.call('workspace.list')
        const target = listed.workspaces.find((w) => w.name === needsYouItem.botName)
        if (target) {
          await orca.host.call('workspace.open', { workspaceId: target.id })
          activeArrivalReviewMap.delete(needsYouItem.id)
          focusedWorkspace = needsYouItem.botName
          focusedWorkspaceId = target.id
          const snapshot = await buildSnapshot(cachedStore)
          latestSnapshot = snapshot
          return {
            ok: true,
            message: `已打开 ${needsYouItem.botName}，请查看事项 #${needsYouItem.number}`,
            snapshot
          }
        }
      } catch (err) {
        orca.log(`workspace.open for item #${needsYouItem.number} failed: ${(err as Error).message}`)
      }
      return { ok: false, message: `未能自动打开 ${needsYouItem.botName} 的原对话，请在左侧栏手动切换查看` }
    }

    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }

    // Only real Bot Home chats go through `focusBotChat` (NEVER non-BotHome child worktrees!).
    const isRealBotChat = Boolean(session.isBotChat ?? (session.botName && !session.ownerBotName))
    if (isRealBotChat && session.botName) {
      const botFocused = await cli.focusBotChat(session.botName, session.id)
      if (botFocused.ok) {
        const snapshot = await markOpenedFocus(session)
        return { ok: true, snapshot }
      }
      orca.log(`focusBotChat fallback (${session.botName}/${session.id}): ${botFocused.error || 'failed'}`)
    }
    if (session.kind === 'terminal') {
      const focused = await cli.focusSession(session)
      if (focused.ok) {
        const snapshot = await markOpenedFocus(session)
        return { ...focused, snapshot }
      }
    }
    let openedWorkspace = false
    try {
      const listed = await orca.host.call('workspace.list')
      const target =
        listed.workspaces.find((w) => w.id === session.worktreeId || w.id === `folder:${session.worktreeId}`) ??
        listed.workspaces.find(
          (w) => w.name === session.workspace && Boolean(session.repo) && w.project === session.repo
        ) ??
        listed.workspaces.find((w) => w.name === session.workspace)
      if (target) {
        await orca.host.call('workspace.open', { workspaceId: target.id })
        openedWorkspace = true
      }
    } catch (err) {
      orca.log(`workspace.open failed: ${(err as Error).message}`)
    }

    if (session.kind === 'chat') {
      const candidateTitles = [session.activityTitle, session.title].filter(
        (t, i, arr): t is string => Boolean(t && t.trim()) && arr.indexOf(t) === i
      )
      for (let i = 0; i < candidateTitles.length; i += 1) {
        const candidate = candidateTitles[i]
        const tabFocus = await cli.focusNativeChatTab(
          candidate,
          openedWorkspace && i === 0 ? { initialDelayMs: 180 } : undefined
        )
        if (tabFocus.ok) {
          const snapshot = await markOpenedFocus(session)
          return { ok: true, snapshot }
        }
        orca.log(`focusNativeChatTab fallback (${candidate}): ${tabFocus.error || 'not found'}`)
      }
    }

    if (openedWorkspace) {
      const snapshot = await markOpenedFocus(session)
      return {
        ok: true,
        message: `已切到工作区「${session.workspace}」，点击「${session.title}」即可继续`,
        snapshot
      }
    }
    const fallback = await cli.focusSession(session)
    if (fallback.ok) {
      const snapshot = await markOpenedFocus(session)
      return { ...fallback, snapshot }
    }
    return fallback
  })

  orca.panels.handle('card.reply', async ({ id, text }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return { ok: false, message: '该对话已关闭或不存在' }
    const sent = await cli.sendReply(original, text)
    if (!sent.ok) return sent
    const now = Date.now()
    const nextStore = markCardWorking(cachedStore, original, now)
    liveSessions = liveSessions.map((s) =>
      s.id === id
        ? {
            ...s,
            rawState: 'working',
            updatedAt: now,
            stateStartedAt: now,
            interruption: undefined,
            prompt: text.trim(),
            promptMailType: undefined,
            isAgentLaunchedDelegation: undefined,
            delegatedLaunchTargetSessionId: undefined,
            delegatedReviewerName: undefined
          }
        : s
    )
    consecutiveIdlePolls = 0
    const snapshot = await commitUserMutation(nextStore)
    return { ok: true, message: sent.message, snapshot }
  })

  orca.panels.handle('card.resume', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return { ok: false, message: '该对话已关闭或不存在' }
    const sent = cli.resumeSession
      ? await cli.resumeSession(original)
      : await cli.sendReply(original, '继续')
    if (!sent.ok) {
      return { ok: false, message: sent.message || '发送继续指令失败' }
    }
    const now = Date.now()
    const nextStore = markCardWorking(cachedStore, original, now)
    liveSessions = liveSessions.map((s) =>
      s.id === id
        ? {
            ...s,
            rawState: 'working',
            updatedAt: now,
            stateStartedAt: now,
            interruption: undefined,
            prompt: '继续',
            promptMailType: undefined,
            isAgentLaunchedDelegation: undefined,
            delegatedLaunchTargetSessionId: undefined,
            delegatedReviewerName: undefined
          }
        : s
    )
    consecutiveIdlePolls = 0
    const snapshot = await commitUserMutation(nextStore)
    return { ok: true, message: '已发送继续指令', snapshot }
  })

  orca.panels.handle('item.answer', async ({ id, answer }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveNeedsYouItems.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const item = liveNeedsYouItems.find((entry) => entry.id === id)
    if (!item) return { ok: false, message: '该拍板事项已处理或不存在' }
    const text = (answer || '').trim()
    if (!text) return { ok: false, message: '请输入或选择回答内容' }

    const res = await cli.answerNeedsYouItem(item, text)
    if (!res.ok) {
      return { ok: false, message: res.message || '提交拍板回答失败' }
    }

    const now = Date.now()
    optimisticAnsweredItems.set(item.id, { version: item.version, answeredAt: now })
    activeArrivalReviewMap.delete(item.id)
    consecutiveIdlePolls = 0

    // Also optimistically mark matching Bot session as working if present, so it moves to 进行中 rather than bouncing into 待审.
    let nextStore = cachedStore
    if (item.chatId) {
      const targetBare = bareSessionId(item.chatId)
      const matched = liveSessions.find((s) => bareSessionId(s.id) === targetBare)
      if (matched) {
        nextStore = markCardWorking(cachedStore, matched, now)
        liveSessions = liveSessions.map((s) =>
          bareSessionId(s.id) === targetBare
            ? { ...s, rawState: 'working', updatedAt: now, stateStartedAt: now }
            : s
        )
      }
    }

    const snapshot = await commitUserMutation(nextStore)

    await ensureWorklogLoaded()
    const wlDecision = recordDecisionToWorklog(cachedWorklog, item, text, now)
    if (wlDecision.changed) {
      await persistWorklog(wlDecision.store)
      orca.panels.post('worklog.changed', buildWorklogSnapshot(wlDecision.store, now, 14))
    }

    if (!isTestAdapter && !disposed) {
      if (postAnswerRefreshTimer) clearTimeout(postAnswerRefreshTimer)
      postAnswerRefreshTimer = setTimeout(() => {
        postAnswerRefreshTimer = null
        enqueueCoalescedRefresh({ track: 'fast' })
      }, 4000)
    }
    return {
      ok: true,
      message: res.message || `已将拍板回复发给 ${item.botName}（#${item.number}）`,
      snapshot
    }
  })

  orca.panels.handle('card.detail', async ({ id }): Promise<ReplyDetailResult> => {
    const session = liveSessions.find((s) => s.id === id)
    const replyHash = session ? normalizeReplyHash(session.lastAssistantMessage) : ''
    const cached = getCachedReplyDetail(id, replyHash)
    if (cached !== undefined) {
      return { ok: true, text: cached, cached: true }
    }
    const res = await cli.readLatestReply(id)
    if (res.ok && replyHash) {
      putCachedReplyDetail(id, replyHash, res.text)
    }
    return { ...res, cached: false }
  })

  orca.panels.handle('worklog.get', async (input): Promise<WorklogSnapshot> => {
    const days = input?.days ?? 14
    if (!input?.refresh && !isTestAdapter) {
      await ensureWorklogLoaded()
      const fastSnap = buildWorklogSnapshot(cachedWorklog, Date.now(), days)
      void syncHistoryIntoWorklog(false).catch(() => undefined)
      return fastSnap
    }
    const snap = await syncHistoryIntoWorklog(Boolean(input?.refresh))
    if (days !== 14) {
      return buildWorklogSnapshot(cachedWorklog, Date.now(), days)
    }
    return snap
  })

  orca.panels.handle('worklog.openSession', async ({ entryId }): Promise<ActionResult> => {
    await ensureWorklogLoaded()
    const entry = cachedWorklog.entries[entryId]
    if (!entry) return { ok: false, message: '该工作日志条目不存在' }

    if (entry.sessionId) {
      const liveHit = liveSessions.find((s) => bareSessionId(s.id) === bareSessionId(entry.sessionId))
      if (liveHit) {
        if ((liveHit.isBotChat ?? Boolean(liveHit.botName && !liveHit.ownerBotName)) && liveHit.botName) {
          const focused = await cli.focusBotChat(liveHit.botName, liveHit.id)
          if (focused.ok) return { ok: true }
        }
        const focused = await cli.focusSession(liveHit)
        if (focused.ok) return focused
      }
      if (entry.workspaceId && RESUMABLE_AGENTS.has(entry.agent.toLowerCase())) {
        try {
          await orca.host.call('agent.resume', {
            workspaceId: entry.workspaceId,
            agent: entry.agent.toLowerCase() as never,
            sessionId: bareSessionId(entry.sessionId)
          })
          return { ok: true, message: `已恢复历史会话：${entry.title}` }
        } catch (err) {
          orca.log(`agent.resume failed for ${entry.sessionId}: ${(err as Error).message}`)
        }
      }
    }

    if (entry.workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId: entry.workspaceId })
        return { ok: true, message: `已打开工作区「${entry.workspace}」` }
      } catch (err) {
        return { ok: false, message: `打开工作区失败：${(err as Error).message}` }
      }
    }
    return { ok: false, message: '该日志条目未绑定可跳转的对话或工作区' }
  })

  orca.panels.handle('worklog.exportMarkdown', async (input) => {
    await ensureWorklogLoaded()
    const entries = Object.values(cachedWorklog.entries)
    return {
      ok: true,
      markdown: renderWorklogMarkdown(entries, {
        date: input?.date,
        spanDays: input?.spanDays ?? 1,
        project: input?.project,
        now: Date.now()
      })
    }
  })

  orca.panels.handle('worklog.summarize', async (input) => {
    await ensureWorklogLoaded()
    await ensureTodosLoaded()
    if (lastHistorySyncAt === 0 && !isTestAdapter) {
      await syncHistoryIntoWorklog(false)
    }
    return buildWorklogSummary(Object.values(cachedWorklog.entries), {
      range: input?.range ?? 'today',
      date: input?.date,
      project: input?.project,
      now: Date.now(),
      liveCards: latestSnapshot?.cards ?? [],
      todos: Object.values(cachedTodos.items)
    })
  })

  orca.panels.handle('worklog.aiSummarizeWithAgent', async (input) => {
    await ensureWorklogLoaded()
    await ensureTodosLoaded()
    const report = buildWorklogSummary(Object.values(cachedWorklog.entries), {
      range: input?.range ?? 'today',
      date: input?.date,
      project: input?.project,
      now: Date.now(),
      liveCards: latestSnapshot?.cards ?? [],
      todos: Object.values(cachedTodos.items)
    })
    const workspaces = await listHostWorkspaces()
    const target =
      (focusedWorkspaceId ? workspaces.find((w) => w.id === focusedWorkspaceId) : undefined) ??
      (focusedWorkspace ? workspaces.find((w) => w.name === focusedWorkspace) : undefined) ??
      workspaces[0]
    if (!target) {
      return { ok: false, message: '请先在 Orca 中打开至少一个工作区，再调用本机 Agent 生成深度总结' }
    }
    const agent = (input?.agent || '').trim() || 'antigravity'
    try {
      const launched = await orca.host.call('agent.launch', {
        workspaceId: target.id,
        agent,
        prompt: buildAiSummaryAgentPrompt(report)
      })
      return {
        ok: true,
        terminalId: launched.terminalId,
        message: `已派发给 ${agent} 在「${target.name}」生成【${report.rangeLabel}】深度 AI 总结`
      }
    } catch (err) {
      return { ok: false, message: `调用 Agent 生成总结失败：${(err as Error).message}` }
    }
  })

  orca.panels.handle('todo.get', async (): Promise<TodoSnapshot> => {
    return buildTodoSnapshotView()
  })

  orca.panels.handle('todo.create', async (input): Promise<TodoMutationResult> => {
    await ensureTodosLoaded()
    const now = Date.now()
    try {
      let workspaceName = input.workspaceName ?? null
      let project = input.project ?? null
      if (input.workspaceId && (!workspaceName || !project)) {
        const ws = (await listHostWorkspaces()).find((w) => w.id === input.workspaceId)
        if (ws) {
          workspaceName = workspaceName || ws.name
          project = project || ws.project
        }
      }
      const created = createTodo(cachedTodos, { ...input, workspaceName, project }, now)
      await persistTodos(created.store)
      const snapshot = await buildTodoSnapshotView()
      orca.panels.post('todo.changed', snapshot)
      return { ok: true, item: created.item, snapshot }
    } catch (err) {
      return { ok: false, message: (err as Error).message || '创建待办失败' }
    }
  })

  orca.panels.handle('todo.update', async (input): Promise<TodoMutationResult> => {
    await ensureTodosLoaded()
    const now = Date.now()
    const updated = updateTodo(cachedTodos, input, now)
    if (!updated.item) return { ok: false, message: '该待办不存在' }
    await persistTodos(updated.store)
    if (updated.completedNow) {
      await ensureWorklogLoaded()
      const wl = recordTodoDoneToWorklog(cachedWorklog, updated.item, now)
      if (wl.changed) {
        await persistWorklog(wl.store)
        orca.panels.post('worklog.changed', buildWorklogSnapshot(wl.store, now, 14))
      }
    }
    const snapshot = await buildTodoSnapshotView()
    orca.panels.post('todo.changed', snapshot)
    return { ok: true, item: updated.item, snapshot }
  })

  orca.panels.handle('todo.delete', async ({ id }): Promise<TodoMutationResult> => {
    await ensureTodosLoaded()
    const removed = deleteTodo(cachedTodos, id)
    if (!removed.deleted) return { ok: false, message: '该待办不存在' }
    await persistTodos(removed.store)
    const snapshot = await buildTodoSnapshotView()
    orca.panels.post('todo.changed', snapshot)
    return { ok: true, snapshot }
  })

  orca.panels.handle('todo.dispatch', async ({ id, workspaceId, agent }): Promise<TodoDispatchResult> => {
    await ensureTodosLoaded()
    const target = cachedTodos.items[id]
    if (!target) return { ok: false, message: '该待办不存在' }
    const cleanWs = (workspaceId || '').trim()
    const cleanAgent = (agent || '').trim() || 'antigravity'
    if (!cleanWs) return { ok: false, message: '请先选择目标工作区' }

    const ws = (await listHostWorkspaces()).find((w) => w.id === cleanWs)
    try {
      const launched = await orca.host.call('agent.launch', {
        workspaceId: cleanWs,
        agent: cleanAgent,
        prompt: buildTodoPrompt(target)
      })
      const now = Date.now()
      const next = markTodoDispatched(
        cachedTodos,
        id,
        {
          workspaceId: cleanWs,
          workspaceName: ws?.name ?? target.workspaceName,
          project: ws?.project ?? target.project,
          agent: cleanAgent,
          linkedSessionId: launched.terminalId
        },
        now
      )
      await persistTodos(next.store)
      const snapshot = await buildTodoSnapshotView()
      orca.panels.post('todo.changed', snapshot)
      if (!isTestAdapter) scheduleDebouncedRefresh({ track: 'fast' })
      return {
        ok: true,
        terminalId: launched.terminalId,
        item: next.item ?? undefined,
        snapshot,
        message: `已派发给 ${cleanAgent} 在「${ws?.name || cleanWs}」执行`
      }
    } catch (err) {
      return { ok: false, message: `派发给 Agent 失败：${(err as Error).message}` }
    }
  })

  orca.panels.handle('hub.open', async () => {
    return openHubInEditor()
  })

  orca.panels.handle('room.get', async (input): Promise<CommandRoomSnapshot> => {
    if (input?.refresh || (refreshedAt === 0 && liveSessions.length === 0)) {
      await refreshInternal({ track: 'slow', forceOrchestration: true, push: false })
    }
    return buildCommandRoomView()
  })

  orca.panels.handle('room.openTarget', async (input): Promise<ActionResult> => {
    if (input?.sessionId) {
      const hit = liveSessions.find((s) => bareSessionId(s.id) === bareSessionId(input.sessionId))
      if (hit) {
        if ((hit.isBotChat ?? Boolean(hit.botName && !hit.ownerBotName)) && hit.botName) {
          const focused = await cli.focusBotChat(hit.botName, hit.id)
          if (focused.ok) return { ok: true }
        }
        return cli.focusSession(hit)
      }
    }
    if (input?.botName) {
      const botChat = liveSessions.find((s) => s.isBotChat && (s.botName === input.botName || s.workspace === input.botName))
      if (botChat) {
        const focused = await cli.focusBotChat(input.botName, botChat.id)
        if (focused.ok) return { ok: true }
        return cli.focusSession(botChat)
      }
    }
    if (input?.workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
        return { ok: true }
      } catch (err) {
        return { ok: false, message: `打开工作区失败：${(err as Error).message}` }
      }
    }
    return { ok: false, message: '该节点当前暂无可跳转的活动窗口' }
  })

  orca.panels.handle('title.retitle', async (input) => {
    if (!input?.sessionId) return { ok: false, message: '缺少会话 ID' }
    return retitleSessionById(input.sessionId, input.force !== false)
  })

  orca.commands.register('retitle-active', async () => {
    if (focusedSessionId) {
      const res = await retitleSessionById(focusedSessionId, true)
      return res.ok ? `已生成新标题：${res.title}` : res.message || '未能生成标题'
    }
    return '未检测到当前聚焦对话，请先点击任意对话标签'
  })

  orca.commands.register('open-hub', async () => {
    const res = await openHubInEditor()
    return res.ok ? '已打开 Orca Board Pro 全屏大看板' : res.message || '打开大看板失败'
  })

  orca.commands.register('refresh', async () => {
    const snap = await refreshInternal({ track: 'slow', forceOrchestration: true, push: true })
    return `待审 ${snap.counts.review}，进行中 ${snap.counts.working}，暂缓 ${snap.counts.snoozed}`
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    consecutiveIdlePolls = 0
    scheduleDebouncedRefresh({ track: 'fast' })
    // When a Bot transitions to `working` after the user replies in chat, it typically updates the
    // `Needs you` item to `in-progress` a few seconds later without firing a dedicated item event.
    if (!isTestAdapter && !disposed && getActiveNeedsYouItems().length > 0) {
      if (needsYouFollowupTimer) clearTimeout(needsYouFollowupTimer)
      needsYouFollowupTimer = setTimeout(() => {
        needsYouFollowupTimer = null
        if (!disposed && getActiveNeedsYouItems().length > 0) {
          enqueueCoalescedRefresh({ track: 'fast' })
        }
      }, NEEDS_YOU_FOLLOWUP_MS)
    }
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    reconcileFocusedSession(
      ev.context?.displayName || null,
      ev.context?.workspaceId || null,
      Array.isArray(ev.context?.terminals) ? ev.context.terminals : []
    )
    if (refreshedAt > 0 && latestSnapshot) {
      void buildSnapshot(cachedStore).then((snap) => {
        latestSnapshot = snap
        const digest = snapshotSemanticDigest(snap)
        if (digest !== lastPublishedDigest) {
          lastPublishedDigest = digest
          orca.panels.post('board.changed', snap)
        }
      })
    }
    scheduleDebouncedRefresh({ track: 'fast' })
  })

  const subSettings = orca.settings.onDidChange(() => {
    if (refreshedAt > 0) {
      void buildSnapshot(cachedStore).then(async (snap) => {
        latestSnapshot = snap
        const digest = snapshotSemanticDigest(snap)
        if (digest !== lastPublishedDigest) {
          lastPublishedDigest = digest
          await persistStoreAndViewCache(null, snap)
          orca.panels.post('board.changed', snap)
        }
      })
    }
  })

  if (!isTestAdapter) {
    enqueueCoalescedRefresh({ track: 'slow', forceOrchestration: true })
    void syncHistoryIntoWorklog(false).catch(() => undefined)
  }

  activeStop = () => {
    disposed = true
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearTimeout(pollTimer)
    if (postAnswerRefreshTimer) clearTimeout(postAnswerRefreshTimer)
    if (needsYouFollowupTimer) clearTimeout(needsYouFollowupTimer)
    clearArrivalTimer()
    subAgent.dispose()
    subWs.dispose()
    subSettings.dispose()
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
