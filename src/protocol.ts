// Panel <-> Worker typed RPC and push-event contract for local.triage-inbox.
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type WorkingPhase = 'thinking' | 'executing' | 'waiting_children'
export type ReviewBucket = 'review' | 'working' | 'snoozed' | 'done'
export type WorkspaceScopeSetting = 'all' | 'focused'
export type DensityMode = 'compact' | 'standard'
export type SnoozeModeSetting = 'until_new_reply' | '2h' | 'tomorrow_9am'
export type TitleProviderSetting = 'auto' | 'claude' | 'codex' | 'openai-compatible'

export type TaskStepStatus = 'done' | 'in_progress' | 'pending' | 'skipped' | 'failed'

export interface TaskStepItem {
  title: string
  status: TaskStepStatus
}

export type InterruptionKind = 'quota' | 'network' | 'cancelled' | 'failed' | 'stalled'

export interface SessionInterruption {
  kind: InterruptionKind
  label: string
  detail?: string
}

export interface SnoozeInfo {
  mode: 'until_new_reply' | 'until_time'
  snoozedAt: number
  untilAt: number | null
}

export interface NeedsYouQuestionOption {
  label: string
  detail?: string
}

export interface NeedsYouQuestion {
  prompt: string
  options: NeedsYouQuestionOption[]
  /** 0-based index of the recommended option, if any. */
  recommended?: number | null
  multi?: boolean
}

export interface NeedsYouItem {
  /** Synthetic unique id (`item:<number>` or `item:<uid>`). */
  id: string
  number: number
  uid: string
  title: string
  botName: string
  botId?: string
  chatId?: string
  chatTitle?: string
  /** Optional context/comment accompanying the Needs you decision request. */
  context?: string
  questions: NeedsYouQuestion[]
  questionSummary?: string
  updatedAt: number
  version: number
}

export interface LiveSession {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  lastAssistantMessage: string
  updatedAt: number
  /** Number of live running subagents, background commands, or orchestrated child workers under this session. */
  activeChildCount?: number
  /** True when this session is a dispatched subordinate worker whose coordinator session is still live. */
  hasLiveParent?: boolean
  /** True ONLY when this session is an actual Bot Home chat (wt.botHome || wt.repo === 'Bots'). */
  isBotChat?: boolean
  /** True when this Bot Home chat is the Bot's authoritative Home Chat. */
  isHomeChat?: boolean
  /** Bot name when `isBotChat === true` (never set on non-BotHome child worktrees). */
  botName?: string
  /** Owning Bot name for a non-BotHome child worktree created/managed by a Bot. */
  ownerBotName?: string
  /** Activity/tab title reported by Orca worktree ps (real topic title on multi-chat Bots). */
  activityTitle?: string
  /** Latest prompt text that triggered this session's current/last turn (from worktree ps). */
  prompt?: string
  /** Epoch ms when the current rawState began (from worktree ps `stateStartedAt`). */
  stateStartedAt?: number
  /** Active tool currently being executed when rawState === 'working' (from worktree ps `toolName`). */
  activeToolName?: string
  /** Structured pending interactive `ask_question` prompts when rawState is `waiting`/`blocked`. */
  pendingQuestions?: NeedsYouQuestion[]
  /** Latest real-time task checklist steps (from update_steps / TodoWrite / update_plan), omitted when empty. */
  taskSteps?: TaskStepItem[]
  /** Parsed Orca inter-agent mail type when `prompt` starts with `──── From: ... (<type>) ────`. */
  promptMailType?: string
  /** Sender session id parsed from inter-agent mail envelope, if any. */
  promptMailFromSessionId?: string
  /** Supervising Run id parsed from `From: RUN:RUN_... (run:run_...)` mail envelope (only sent to workers). */
  promptMailFromRunId?: string
  /** True when `prompt` starts with Orca's official supervised worker preamble (`Your task ID is: task_...`). */
  isDispatchedWorkerPrompt?: boolean
  /** True when this session is registered as a supervised worker in `orca orchestration worker-list`. */
  isSupervisedWorker?: boolean
  /** True when this session's current turn prompt contains an explicit agent-delegated launch callback/handoff directive. */
  isAgentLaunchedDelegation?: boolean
  /** Target reviewer session id resolved from an agent-launched delegation prompt, if any. */
  delegatedLaunchTargetSessionId?: string
  /** Latest epoch ms when this session sent status/worker_done/answer/merge_ready to another live session or Bot. */
  lastOutgoingAgentReplyAt?: number
  /** True when the latest outgoing agent reply was addressed to a Bot session. */
  lastOutgoingAgentReplyToIsBot?: boolean
  /** Latest epoch ms when another live session or Bot sent question/handoff/directive/dispatch to this session. */
  lastIncomingDelegationAt?: number
  /** Display name of the live Bot or upstream coordinator reviewing this session's delegated turn. */
  delegatedReviewerName?: string
  /** Resolved live upstream coordinator / parent session id, if this session is a child or delegated worker. */
  parentSessionId?: string
  /** Human-readable label of the upstream coordinator / parent session. */
  parentSessionTitle?: string
  /** Live active child / delegated subordinate session ids (newest first). */
  activeChildSessionIds?: string[]
  /** Detected abnormal interruption (quota/network/cancelled/failed/stalled) when non-working. */
  interruption?: SessionInterruption
  /** Active open orchestration dispatch id for waking interrupted supervised workers. */
  openDispatchId?: string
}

export interface ReviewCard {
  id: string
  kind: 'chat' | 'terminal' | 'item'
  agent: string
  rawState: RawAgentState
  bucket: ReviewBucket
  needsDecision: boolean
  activeChildCount: number
  waitingForChildren: boolean
  /** Fine-grained live activity phase for `working` cards: thinking vs tool executing vs waiting on child workers. */
  workingPhase?: WorkingPhase
  activeToolName?: string
  delegatedReviewerName?: string
  parentSessionId?: string
  parentSessionTitle?: string
  childSessionIds?: string[]
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  isBotChat?: boolean
  isHomeChat?: boolean
  botName?: string
  title: string
  replyPreview: string
  promptPreview?: string
  replyHash?: string
  /** Populated when a chat session is blocked on an interactive `ask_question` tool prompt. */
  pendingQuestions?: NeedsYouQuestion[]
  /** Real-time task checklist steps (update_steps / TodoWrite / update_plan), omitted when empty. */
  taskSteps?: TaskStepItem[]
  /** Detected abnormal interruption when the card is stopped in a non-working state. */
  interruption?: SessionInterruption
  /** Populated when `kind === 'item'` (Orca Bot `Needs you` decision item). */
  itemNumber?: number
  itemUid?: string
  itemChatId?: string
  itemChatTitle?: string
  itemContext?: string
  itemQuestions?: NeedsYouQuestion[]
  itemVersion?: number
  updatedAt: number
  /** Stable timestamp locked when entering `working` so concurrent running cards never reorder on `updatedAt` ticks. */
  workingSinceAt?: number | null
  reviewSinceAt: number | null
  completedAt: number | null
  archivedAt?: number | null
  snooze?: SnoozeInfo | null
}

export interface WorkspaceOption {
  name: string
  repo: string
  reviewCount: number
  workingCount: number
  snoozedCount: number
}

export interface BoardSettingsView {
  workspaceScope: WorkspaceScopeSetting
  defaultDensity: DensityMode
  defaultSnoozeMode: SnoozeModeSetting
  showLastReply: boolean
  notifyOnReviewReady: boolean
  hiddenWorkspaces: string[]
  autoTitleEnabled?: boolean
  titleProvider?: TitleProviderSetting
  titleModel?: string
}

export interface RecentArrivalsView {
  reviewIds: string[]
  workingIds: string[]
  reviewDelta: number
  workingDelta: number
  expiresAt: number
}

export interface BoardSnapshot {
  cards: ReviewCard[]
  archivedCards?: ReviewCard[]
  workspaces: WorkspaceOption[]
  focusedWorkspace: string | null
  focusedWorkspaceId?: string | null
  focusedSessionId?: string | null
  recentArrivals?: RecentArrivalsView | null
  /** Live session IDs currently generating semantic AI titles in the background (shows title skeleton). */
  titlingSessionIds?: string[]
  settings: BoardSettingsView
  counts: {
    review: number
    needsDecision: number
    working: number
    snoozed: number
    done: number
  }
  revision: number
  refreshedAt: number
  error: string | null
}

export interface ActionResult {
  ok: boolean
  message?: string
  snapshot?: BoardSnapshot
}

export interface ClearNonBlockingResult extends ActionResult {
  batchId?: string
  clearedCount?: number
  skippedDecisionCount?: number
  expiresAt?: number
}

export interface ReplyDetailResult {
  ok: boolean
  text: string
  cached?: boolean
  error?: string
}

export type WorklogKind = 'session' | 'decision' | 'todo'
export type WorklogSource = 'live' | 'completed' | 'history'

export interface WorklogCommit {
  sha: string
  subject: string
  at: number
}

export interface WorklogEntry {
  id: string
  /** Local calendar date YYYY-MM-DD. */
  date: string
  at: number
  project: string
  workspace: string
  workspaceId?: string
  branch?: string | null
  agent: string
  sessionId?: string
  title: string
  summary: string
  kind: WorklogKind
  source: WorklogSource
  parentSessionId?: string
  ownerBotName?: string
  isSubtask?: boolean
  children?: WorklogEntry[]
  commits?: WorklogCommit[]
  messageCount?: number
  totalTokens?: number
}

export interface WorklogDaySummary {
  date: string
  count: number
  projects: string[]
}

export interface WorklogSnapshot {
  entries: WorklogEntry[]
  days: WorklogDaySummary[]
  projects: string[]
  agents: string[]
  refreshedAt: number
}

export type WorklogSummaryRange = 'today' | '24h' | 'yesterday' | '3d' | '7d' | 'date'

export interface WorklogSummaryStateNode {
  id: 'intake' | 'active' | 'decision' | 'done'
  label: string
  count: number
  subLabel: string
  tone: 'neutral' | 'accent' | 'danger' | 'success'
}

export interface WorklogSummaryRow {
  entryId: string
  project: string
  workspace: string
  title: string
  summary: string
  status: 'done' | 'active' | 'decision' | 'todo'
  statusLabel: string
  agent: string
  subtaskCount: number
  commitCount: number
  messageCount: number
  totalTokens: number
  at: number
}

export interface WorklogSummaryProjectStat {
  project: string
  total: number
  done: number
  active: number
  decision: number
  subtasks: number
  commits: number
  highlights: string[]
}

export interface WorklogSummaryReport {
  range: WorklogSummaryRange
  rangeLabel: string
  date?: string
  generatedAt: number
  totals: {
    entries: number
    subtasks: number
    projects: number
    commits: number
    decisions: number
    todosDone: number
    totalTokens: number
  }
  statechart: {
    nodes: WorklogSummaryStateNode[]
    transitions: Array<{ from: WorklogSummaryStateNode['id']; to: WorklogSummaryStateNode['id']; count: number; label: string }>
    mermaid: string
  }
  byProject: WorklogSummaryProjectStat[]
  rows: WorklogSummaryRow[]
  markdown: string
}

export type TodoStatus = 'backlog' | 'todo' | 'doing' | 'done'
export type TodoPriority = 'low' | 'medium' | 'high'

export interface TodoItem {
  id: string
  title: string
  notes: string
  status: TodoStatus
  priority: TodoPriority
  workspaceId?: string | null
  workspaceName?: string | null
  project?: string | null
  labels: string[]
  linkedSessionId?: string | null
  linkedAgent?: string | null
  createdAt: number
  updatedAt: number
  completedAt?: number | null
}

export interface TodoWorkspaceOption {
  id: string
  name: string
  project: string
  kind: string
}

export interface TodoSnapshot {
  items: TodoItem[]
  workspaces: TodoWorkspaceOption[]
  agents: string[]
  updatedAt: number
}

export interface TodoMutationResult {
  ok: boolean
  message?: string
  item?: TodoItem
  snapshot?: TodoSnapshot
}

export interface TodoDispatchResult extends TodoMutationResult {
  terminalId?: string
}

export type CommandAgentStatus = 'waiting' | 'working' | 'idle' | 'done' | 'paused'

export interface CommandRoomWorkerNode {
  id: string
  sessionId: string
  title: string
  agent: string
  status: CommandAgentStatus
  workspace: string
  project: string
  worktreeId: string
  ownerBotName?: string
  waitingReason?: string
  sinceAt?: number
  updatedAt: number
}

export interface CommandRoomBotNode {
  id: string
  name: string
  displayName: string
  emoji?: string
  agent: string
  status: CommandAgentStatus
  paused: boolean
  waitingCount: number
  workingCount: number
  chatCount: number
  homeSessionId?: string
  latestActivityAt: number
  latestSummary?: string
  workers: CommandRoomWorkerNode[]
}

export interface CommandRoomDesk {
  id: string
  name: string
  role: 'bot' | 'worker' | 'session'
  emoji?: string
  agent: string
  status: CommandAgentStatus
  title: string
  subtitle?: string
  waitingCount: number
  sinceAt?: number
  updatedAt: number
  sessionId?: string
  botName?: string
  workspaceId?: string
}

export interface CommandRoomRoom {
  id: string
  indexLabel: string
  name: string
  kind: 'bots' | 'project'
  totalCount: number
  workingCount: number
  waitingCount: number
  atDesk: CommandRoomDesk[]
  inLounge: CommandRoomDesk[]
}

export interface CommandRoomSnapshot {
  generatedAt: number
  totals: {
    bots: number
    agents: number
    working: number
    waiting: number
    idle: number
  }
  bots: CommandRoomBotNode[]
  standaloneWorkers: CommandRoomWorkerNode[]
  rooms: CommandRoomRoom[]
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': {
      input: { refresh?: boolean; track?: 'fast' | 'slow' }
      output: BoardSnapshot
    }
    'panel.visibility': {
      input: { visible: boolean; forceRefresh?: boolean }
      output: { ok: boolean }
    }
    'card.complete': {
      input: { id: string }
      output: ActionResult
    }
    'card.reopen': {
      input: { id: string }
      output: ActionResult
    }
    'card.archive': {
      input: { id: string }
      output: ActionResult
    }
    'card.unarchive': {
      input: { id: string }
      output: ActionResult
    }
    'card.snooze': {
      input: { id: string; mode?: SnoozeModeSetting }
      output: ActionResult
    }
    'card.unsnooze': {
      input: { id: string }
      output: ActionResult
    }
    'card.open': {
      input: { id: string }
      output: ActionResult
    }
    'card.reply': {
      input: { id: string; text: string }
      output: ActionResult
    }
    'card.resume': {
      input: { id: string }
      output: ActionResult
    }
    'item.answer': {
      input: { id: string; answer: string }
      output: ActionResult
    }
    'card.detail': {
      input: { id: string }
      output: ReplyDetailResult
    }
    'board.clearNonBlocking': {
      input: { sessionIds: string[] }
      output: ClearNonBlockingResult
    }
    'board.undoClear': {
      input: { batchId: string }
      output: ActionResult
    }
    'worklog.get': {
      input: { days?: number; refresh?: boolean }
      output: WorklogSnapshot
    }
    'worklog.openSession': {
      input: { entryId: string }
      output: ActionResult
    }
    'worklog.exportMarkdown': {
      input: { date?: string; spanDays?: number; project?: string }
      output: { ok: boolean; markdown: string }
    }
    'worklog.summarize': {
      input: { range: WorklogSummaryRange; date?: string; project?: string }
      output: WorklogSummaryReport
    }
    'worklog.aiSummarizeWithAgent': {
      input: { range: WorklogSummaryRange; date?: string; project?: string; agent?: string }
      output: { ok: boolean; message?: string; terminalId?: string }
    }
    'todo.get': {
      input: { refresh?: boolean }
      output: TodoSnapshot
    }
    'todo.create': {
      input: {
        title: string
        notes?: string
        priority?: TodoPriority
        status?: TodoStatus
        workspaceId?: string | null
        workspaceName?: string | null
        project?: string | null
        labels?: string[]
      }
      output: TodoMutationResult
    }
    'todo.update': {
      input: {
        id: string
        title?: string
        notes?: string
        status?: TodoStatus
        priority?: TodoPriority
        workspaceId?: string | null
        workspaceName?: string | null
        project?: string | null
        labels?: string[]
      }
      output: TodoMutationResult
    }
    'todo.delete': {
      input: { id: string }
      output: TodoMutationResult
    }
    'todo.dispatch': {
      input: { id: string; workspaceId: string; agent: string }
      output: TodoDispatchResult
    }
    'hub.open': {
      input: { view?: 'room' | 'worklog' | 'summary' | 'todos' | 'board' }
      output: { ok: boolean; message?: string }
    }
    'room.get': {
      input: { refresh?: boolean }
      output: CommandRoomSnapshot
    }
    'room.openTarget': {
      input: { sessionId?: string; botName?: string; workspaceId?: string }
      output: ActionResult
    }
    'title.retitle': {
      input: { sessionId: string; force?: boolean }
      output: { ok: boolean; title?: string; message?: string; snapshot?: BoardSnapshot }
    }
  }
  interface PluginPanelEvents {
    'board.changed': BoardSnapshot
    'worklog.changed': WorklogSnapshot
    'todo.changed': TodoSnapshot
    'room.changed': CommandRoomSnapshot
  }
}
