// Local Orca CLI adapter for dual-track session collection (fast agent-list + slow worktree-ps + conditional slim --full orchestration),
// authoritative Bot topic titles & Home Chat resolution, native chat tab/bot focus, reply reading, and quick replies.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  LiveSession,
  NeedsYouItem,
  NeedsYouQuestion,
  NeedsYouQuestionOption,
  RawAgentState
} from './protocol'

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
  readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }>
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
  prompt?: string | null
  stateStartedAt?: number | null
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

export type RawBotItemEvent = {
  id?: string | null
  kind?: string | null
  actor?: { kind?: string | null; botId?: string | null; chatId?: string | null } | null
  data?: {
    text?: string | null
    from?: string | null
    to?: string | null
    questions?: RawBotItemQuestion[] | null
  } | null
  at?: number | null
}

function parseQuestionOption(raw: RawBotItemOption): NeedsYouQuestionOption | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const pipeIdx = trimmed.indexOf('|')
    if (pipeIdx > 0) {
      const label = trimmed.slice(0, pipeIdx).trim()
      const detail = trimmed.slice(pipeIdx + 1).trim()
      return label ? (detail ? { label, detail } : { label }) : null
    }
    return { label: trimmed }
  }
  if (!raw || typeof raw !== 'object') return null
  const label = (raw.label || raw.text || '').trim()
  if (!label) return null
  const detail = (raw.detail || raw.hint || '').trim()
  return detail ? { label, detail } : { label }
}

function parseSingleQuestion(raw: RawBotItemQuestion | null | undefined): NeedsYouQuestion | null {
  if (!raw || typeof raw !== 'object') return null
  const prompt = (raw.prompt || raw.ask || raw.text || raw.question || '').trim()
  const options = Array.isArray(raw.options)
    ? raw.options.map(parseQuestionOption).filter((o): o is NeedsYouQuestionOption => Boolean(o))
    : []
  if (!prompt && options.length === 0) return null
  const rawRec = typeof raw.recommended === 'number' && Number.isInteger(raw.recommended) ? raw.recommended : null
  const recommended =
    rawRec !== null && rawRec >= 0 && rawRec < options.length ? rawRec : null
  return {
    prompt: prompt || '请选择处理方案：',
    options,
    ...(recommended !== null ? { recommended } : {}),
    ...(raw.multi ? { multi: true } : {})
  }
}

/**
 * Parses a raw Orca Bot `Needs you` item (and optional `orca bot item show` events) into a structured `NeedsYouItem`.
 * Handles both inline `item.question` shapes and event-log `commented` entries carrying `data.questions`.
 */
export function parseNeedsYouItem(
  raw: RawBotItemRow,
  showEvents?: readonly RawBotItemEvent[],
  fallbackBotName = ''
): NeedsYouItem | null {
  const num = typeof raw.number === 'number' && Number.isFinite(raw.number) ? raw.number : 0
  const uid = (raw.uid || '').trim()
  if (num <= 0 && !uid) return null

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

  // 1. Parse inline `item.question` if provided by `bot item list`.
  if (typeof raw.question === 'string' && raw.question.trim()) {
    questions.push({ prompt: raw.question.trim(), options: [] })
  } else if (raw.question && typeof raw.question === 'object') {
    const qObj = raw.question
    if (typeof qObj.comment === 'string' && qObj.comment.trim()) {
      context = qObj.comment.trim()
    } else if (typeof qObj.context === 'string' && qObj.context.trim()) {
      context = qObj.context.trim()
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

  // 2. Enrich from `orca bot item show` events (most authoritative source for `comment` + `questions[].options/recommended`).
  if (Array.isArray(showEvents) && showEvents.length > 0) {
    // Find latest status transition to `needs_you` to scope relevant comment/questions.
    let latestNeedsYouIdx = -1
    for (let i = showEvents.length - 1; i >= 0; i -= 1) {
      const ev = showEvents[i]
      if (ev.kind === 'status' && (ev.data?.to === 'needs_you' || ev.data?.to === 'needs-you')) {
        latestNeedsYouIdx = i
        break
      }
    }
    const scanStart = latestNeedsYouIdx >= 0 ? latestNeedsYouIdx : showEvents.length - 1
    let eventQuestions: NeedsYouQuestion[] = []
    let eventContext = ''
    for (let i = scanStart; i >= 0; i -= 1) {
      const ev = showEvents[i]
      // Stop if we walk past an earlier owner answer or earlier status transition.
      if (i < scanStart && ev.kind === 'status') break
      if (ev.kind === 'commented' && ev.actor?.kind === 'owner') break
      if (ev.kind === 'commented' && ev.data) {
        if (Array.isArray(ev.data.questions) && ev.data.questions.length > 0 && eventQuestions.length === 0) {
          eventQuestions = ev.data.questions
            .map((q) => parseSingleQuestion(q))
            .filter((q): q is NeedsYouQuestion => Boolean(q))
        }
        if (typeof ev.data.text === 'string' && ev.data.text.trim() && !eventContext) {
          eventContext = ev.data.text.trim()
        }
        if (eventQuestions.length > 0 && eventContext) break
      }
    }
    if (eventQuestions.length > 0) {
      questions.length = 0
      questions.push(...eventQuestions)
    }
    if (eventContext && !context) {
      context = eventContext
    }
  }

  if (!context && typeof raw.description === 'string' && raw.description.trim()) {
    context = raw.description.trim()
  }

  const questionSummary = questions[0]?.prompt || (typeof raw.question === 'string' ? raw.question.trim() : '') || undefined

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

    return {
      ...s,
      title: resolvedTitle,
      paneKey,
      activeChildCount: directChildren + delegatedDescendants + unreadPending,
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
      ...(parsed?.mailType ? { promptMailType: parsed.mailType } : {}),
      ...(parsed?.fromSessionId ? { promptMailFromSessionId: parsed.fromSessionId } : {}),
      ...(parsed?.fromRunId ? { promptMailFromRunId: parsed.fromRunId } : {}),
      ...(workerPreamble ? { isDispatchedWorkerPrompt: true } : {}),
      ...(outReply ? { lastOutgoingAgentReplyAt: outReply.ts, lastOutgoingAgentReplyToIsBot: outReplyToIsBot } : {}),
      ...(inDeleg ? { lastIncomingDelegationAt: inDeleg.ts } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(parentSessionTitle ? { parentSessionTitle } : {}),
      ...(activeChildSessionIds ? { activeChildSessionIds } : {})
    }
  })
}

export function createOrcaCliAdapter(): OrcaCliAdapter {
  const launchPromptCache = new Map<
    string,
    { updatedAt: number; promptKey: string; parsed: ParsedDelegatedLaunchPrompt | null }
  >()
  const botMetaCache = new Map<string, BotChatsMeta>()
  const itemDetailCache = new Map<string, readonly RawBotItemEvent[]>()
  let cachedBotNames: string[] = []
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
        return applyWorktreeHierarchy(
          sessions,
          cachedWorktrees,
          cachedInbox,
          nowMs,
          cachedWorkers,
          cachedRuns,
          cachedLaunchDelegations,
          botMetaCache
        )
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
        return initialEnriched
      }
      return applyWorktreeHierarchy(
        sessions,
        cachedWorktrees,
        cachedInbox,
        nowMs,
        cachedWorkers,
        cachedRuns,
        launchDelegations,
        botMetaCache
      )
    },

    async listNeedsYouItems(): Promise<NeedsYouItem[]> {
      const nowMs = Date.now()
      try {
        if (cachedBotNames.length === 0 || nowMs - botListFetchedAt >= BOT_LIST_TTL_MS) {
          const botsRes = await runOrcaJson(['bot', 'list', '--json'], 6000)
          if (botsRes.ok) {
            const bots = ((botsRes.result as { bots?: RawBotRow[] } | null)?.bots ?? []) as RawBotRow[]
            cachedBotNames = bots.map((b) => (b.name || '').trim()).filter(Boolean)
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
            if (!res.ok) return [] as { botName: string; raw: RawBotItemRow }[]
            const rows = ((res.result as { items?: RawBotItemRow[] } | null)?.items ?? []) as RawBotItemRow[]
            return rows.map((raw) => ({ botName, raw }))
          })
        )

        const rawEntries = perBot.flat()
        if (rawEntries.length === 0) {
          cachedNeedsYouItems = []
          return []
        }

        const parsed = await Promise.all(
          rawEntries.map(async ({ botName, raw }) => {
            const initial = parseNeedsYouItem(raw, undefined, botName)
            if (!initial) return null
            const hasRichOptions = initial.questions.some((q) => q.options.length > 0)
            const needsShowDetail = initial.number > 0 && (!hasRichOptions || !initial.context)
            if (!needsShowDetail) return initial

            const cacheKey = `${initial.uid || initial.number}:${initial.version}`
            let events = itemDetailCache.get(cacheKey)
            if (!events) {
              const showRes = await runOrcaJson(['bot', 'item', 'show', String(initial.number), '--json'], 6000)
              if (showRes.ok) {
                events = ((showRes.result as { events?: RawBotItemEvent[] } | null)?.events ?? []) as RawBotItemEvent[]
                itemDetailCache.set(cacheKey, events)
                if (itemDetailCache.size > ITEM_DETAIL_CACHE_MAX) {
                  const oldest = itemDetailCache.keys().next().value
                  if (oldest) itemDetailCache.delete(oldest)
                }
              }
            }
            return events ? parseNeedsYouItem(raw, events, botName) : initial
          })
        )

        const items = parsed
          .filter((item): item is NeedsYouItem => Boolean(item))
          .sort((a, b) => b.updatedAt - a.updatedAt)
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
    }
  }
}
