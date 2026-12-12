// Shared UI helpers for Orca Board Pro HTML frames: XSS escaping, Odometer rolling numbers,
// time/date formatting, lightweight Markdown rendering, and current-window focus resolution.
import type { NeedsYouQuestion, ReviewCard, TaskStepItem, TodoPriority, TodoStatus } from '../protocol'

export interface FocusContext {
  focusedSessionId?: string | null
  focusedWorkspaceId?: string | null
  focusedWorkspace?: string | null
  localFocusedCardId?: string | null
}

export function esc(raw: string | number | null | undefined): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function normalizeId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

function normalizeWorkspaceId(id: string | null | undefined): string {
  return (id || '').replace(/^folder:/i, '').trim().toLowerCase()
}

export function cardMatchesWorkspace(
  card: Pick<ReviewCard, 'worktreeId' | 'workspace'>,
  workspaceId: string | null | undefined,
  workspaceName: string | null | undefined
): boolean {
  if (workspaceId) {
    const target = normalizeWorkspaceId(workspaceId)
    const cur = normalizeWorkspaceId(card.worktreeId)
    if (target && cur && target === cur) return true
  }
  if (workspaceName && card.workspace === workspaceName) return true
  return false
}

export function resolveCurrentCardId(cards: readonly ReviewCard[], focus: FocusContext): string | null {
  if (cards.length === 0) return null
  const hasWsFocus = Boolean(focus.focusedWorkspaceId || focus.focusedWorkspace)

  const matchBySession = (rawId: string | null | undefined): ReviewCard | undefined => {
    const target = normalizeId(rawId)
    if (!target) return undefined
    const found = cards.find((c) => normalizeId(c.id) === target || normalizeId(c.itemChatId) === target)
    if (!found) return undefined
    if (hasWsFocus && !cardMatchesWorkspace(found, focus.focusedWorkspaceId, focus.focusedWorkspace)) {
      return undefined
    }
    return found
  }

  const exactLocal = matchBySession(focus.localFocusedCardId)
  if (exactLocal) return exactLocal.id

  const exactHost = matchBySession(focus.focusedSessionId)
  if (exactHost) return exactHost.id

  if (!hasWsFocus) return null

  const wsCards = cards.filter((c) => cardMatchesWorkspace(c, focus.focusedWorkspaceId, focus.focusedWorkspace))
  if (wsCards.length === 0) return null
  if (wsCards.length === 1) return wsCards[0].id

  const home = wsCards.find((c) => c.isHomeChat)
  if (home) return home.id

  const sorted = [...wsCards].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return sorted[0]?.id ?? null
}

export function agentLabel(agent: string): string {
  const map: Record<string, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    cursor: 'Cursor',
    manual: '手动'
  }
  return map[(agent || '').toLowerCase()] || agent || 'Agent'
}

export function cardSourceLabel(card: Pick<ReviewCard, 'isBotChat' | 'botName' | 'workspace'>): string {
  if (card.isBotChat && card.botName) return card.botName
  return card.workspace
}

export function compactSnippet(text: string, maxLen = 84): string {
  const s = (text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, maxLen).trimEnd()}…` : s
}

export function cleanCardPrompt(prompt: string | undefined): string {
  const raw = (prompt || '').trim()
  if (!raw) return ''
  const stripped = raw.replace(/^[-─—–━\s]*From:.*$/gim, '').trim()
  if (!stripped || /^You are working inside Orca/i.test(stripped)) return ''
  return stripped
}

export function formatRelativeTime(ms: number, now = Date.now()): string {
  if (!ms || ms <= 0) return ''
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000))
  if (diffSec < 15) return '刚刚'
  if (diffSec < 60) return `${diffSec}秒前`
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}分钟前`
  const hrs = Math.floor(min / 60)
  if (hrs < 24) return `${hrs}小时前`
  const days = Math.floor(hrs / 24)
  return `${days}天前`
}

export function formatDuration(sinceMs: number, now = Date.now()): string {
  if (!sinceMs || sinceMs <= 0) return ''
  const diffSec = Math.max(0, Math.floor((now - sinceMs) / 1000))
  if (diffSec < 60) return `${diffSec}秒`
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}分钟`
  const hrs = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hrs}小时${remMin}分` : `${hrs}小时`
}

export type WorkingDurationTier = 'normal' | 'warm' | 'warn' | 'critical'

const WORKING_DOT_PULSE_PERIOD_MS: Record<WorkingDurationTier, number> = {
  normal: 1600,
  warm: 2200,
  warn: 2800,
  critical: 3600
}

const WORKING_SHEEN_PERIOD_MS: Record<WorkingDurationTier, number> = {
  normal: 1800,
  warm: 2800,
  warn: 4200,
  critical: 6500
}

/** Classifies a working card's elapsed runtime into 4 heat tiers for the status dot, timer, and subtask sheen. */
export function resolveWorkingDurationTier(elapsedMs: number): WorkingDurationTier {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 300_000) return 'normal'
  if (elapsedMs < 720_000) return 'warm'
  if (elapsedMs < 1_500_000) return 'warn'
  return 'critical'
}

/**
 * Resolves the animation period (ms) for a running working card so motion slows monotonically with age:
 * normal (<5m) -> warm (5-12m) -> warn (12-25m) -> critical (>=25m).
 * Matches CSS `--dot-pulse-period` (quiet Plan B parent status dot pulse) and `--sheen-period` (subtask shimmer sweep).
 */
export function resolveWorkingAnimationPeriodMs(
  tier: WorkingDurationTier | string | null | undefined,
  isSubtask: boolean
): number {
  const normalized: WorkingDurationTier =
    tier === 'warm' || tier === 'warn' || tier === 'critical' ? tier : 'normal'
  return isSubtask ? WORKING_SHEEN_PERIOD_MS[normalized] : WORKING_DOT_PULSE_PERIOD_MS[normalized]
}

export function formatClock(ms: number): string {
  if (!ms || ms <= 0) return '--:--'
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function formatTodoDate(ms: number, now = Date.now()): string {
  if (!ms || ms <= 0) return ''
  const dayStr = formatLocalDayString(ms)
  const today = formatLocalDayString(now)
  const yest = formatLocalDayString(now - 24 * 60 * 60 * 1000)
  const clock = formatClock(ms)
  if (dayStr === today) return `今天 ${clock}`
  if (dayStr === yest) return `昨天 ${clock}`
  const d = new Date(ms)
  const nowDate = new Date(now)
  if (d.getFullYear() === nowDate.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()} ${clock}`
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

const LEGACY_TITLE_PREFIX_RE =
  /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/
const LEGACY_DATE_PREFIX_RE = /^\d{4}\s*[|｜]\s*/

/** Strips legacy ChatStamp prefixes (`1211 | 探索 | `) for clean display. */
export function stripLegacyTitlePrefix(raw: string): string {
  let s = (raw || '').trim()
  if (!s) return ''
  s = s.replace(LEGACY_TITLE_PREFIX_RE, '').trim()
  s = s.replace(LEGACY_DATE_PREFIX_RE, '').trim()
  return s
}

/**
 * Dynamic frontend-only relative date+time prefix for chat titles:
 * Today -> `今天 HH:mm`, Yesterday -> `昨天 HH:mm`, 2 days ago -> `前天 HH:mm`, older -> `M/D HH:mm`.
 */
export function formatDynamicTimePrefix(ms: number, now = Date.now()): string {
  if (!ms || ms <= 0) return ''
  const dayStr = formatLocalDayString(ms)
  const today = formatLocalDayString(now)
  const yest = formatLocalDayString(now - 24 * 60 * 60 * 1000)
  const beforeYest = formatLocalDayString(now - 2 * 24 * 60 * 60 * 1000)
  const clock = formatClock(ms)
  if (dayStr === today) return `今天 ${clock}`
  if (dayStr === yest) return `昨天 ${clock}`
  if (dayStr === beforeYest) return `前天 ${clock}`
  const d = new Date(ms)
  const nowDate = new Date(now)
  if (d.getFullYear() === nowDate.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()} ${clock}`
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${clock}`
}

/** Resolves the subtle dynamic frontend time prefix for a card title, or empty string when omitted. */
export function resolveSmartTitlePrefix(
  title: string,
  timestampMs: number,
  opts?: { skipTime?: boolean; now?: number }
): string {
  const clean = stripLegacyTitlePrefix(title) || title || '未命名对话'
  const isSpecial = /^(?:主聊天|Home)$/i.test(clean)
  if (opts?.skipTime || isSpecial || !timestampMs || timestampMs <= 0) {
    return ''
  }
  return formatDynamicTimePrefix(timestampMs, opts?.now)
}

/** Renders a card title with a subtle dynamic frontend time prefix + clean AI/semantic topic text. */
export function renderSmartTitleHtml(title: string, timestampMs: number, opts?: { skipTime?: boolean; now?: number }): string {
  const clean = stripLegacyTitlePrefix(title) || title || '未命名对话'
  const prefix = resolveSmartTitlePrefix(title, timestampMs, opts)
  if (!prefix) return `<span class="title-text">${esc(clean)}</span>`
  return `<span class="title-time">${esc(prefix)}</span><span class="title-text">${esc(clean)}</span>`
}

/** Renders the retitling skeleton state while preserving the left dynamic time prefix unchanged. */
export function renderRetitlingTitleHtml(
  title: string,
  timestampMs: number,
  opts?: { skipTime?: boolean; now?: number }
): string {
  const prefix = resolveSmartTitlePrefix(title, timestampMs, opts)
  const timeHtml = prefix ? `<span class="title-time">${esc(prefix)}</span>` : ''
  return `${timeHtml}<span class="title-skeleton" role="status" aria-label="正在提炼标题"></span>`
}

export interface TaskStepsSummary {
  total: number
  done: number
  inProgress: number
  failed: number
  skipped: number
  pending: number
  percent: number
  allDone: boolean
  hasFailed: boolean
  currentStep: TaskStepItem | null
}

/** Computes progress counters, completion/failure flags, and the active step summary for a checklist. */
export function summarizeTaskSteps(steps: readonly TaskStepItem[] | undefined): TaskStepsSummary | null {
  if (!steps || steps.length === 0) return null
  let done = 0
  let inProgress = 0
  let failed = 0
  let skipped = 0
  let pending = 0
  let firstInProgress: TaskStepItem | null = null
  let firstFailed: TaskStepItem | null = null

  for (const step of steps) {
    if (step.status === 'done') {
      done += 1
    } else if (step.status === 'in_progress') {
      inProgress += 1
      if (!firstInProgress) firstInProgress = step
    } else if (step.status === 'failed') {
      failed += 1
      if (!firstFailed) firstFailed = step
    } else if (step.status === 'skipped') {
      skipped += 1
    } else {
      pending += 1
    }
  }

  const total = steps.length
  const percent = Math.max(0, Math.min(100, Math.round((done / total) * 100)))
  const allDone = failed === 0 && inProgress === 0 && pending === 0 && done > 0
  const hasFailed = failed > 0
  const currentStep = firstInProgress ?? firstFailed

  return {
    total,
    done,
    inProgress,
    failed,
    skipped,
    pending,
    percent,
    allDone,
    hasFailed,
    currentStep
  }
}

/** Formats a clear origin label for worklog entries so Bots always name the specific Bot and projects show workspace. */
export function formatWorklogOrigin(entry: { project: string; workspace?: string | null }): string {
  const proj = (entry.project || '').trim()
  const ws = (entry.workspace || '').trim()
  const hasWs = Boolean(ws && ws !== '未分组工作区' && ws !== '未分组项目' && ws !== proj)
  if (proj === 'Bots') {
    return hasWs ? `Bot · ${ws}` : 'Bots'
  }
  if (hasWs) {
    return `${proj} / ${ws}`
  }
  return proj || ws || '独立会话'
}

/** Maps a raw tool name from Orca worktree ps into a compact Chinese execution hint. */
export function formatExecutingToolLabel(toolName?: string): string {
  const t = (toolName || '').toLowerCase()
  if (!t) return '执行中'
  if (/bash|command|terminal|shell|exec|run_/.test(t)) return '执行中 · 命令'
  if (/edit|write|patch|apply|replace/.test(t)) return '执行中 · 改文件'
  if (/read|grep|search|find|glob|list|view|outline/.test(t)) return '执行中 · 查代码'
  if (/browser|web|fetch|curl|shot/.test(t)) return '执行中 · 网页'
  return '执行中'
}

export function formatLocalDayString(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export function formatDayHeading(dateStr: string, now = Date.now()): string {
  const today = formatLocalDayString(now)
  const yest = formatLocalDayString(now - 24 * 60 * 60 * 1000)
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(y, (m || 1) - 1, d || 1)
  const wd = WEEKDAYS[dt.getDay()] || ''
  if (dateStr === today) return `今天 · ${m}/${d} ${wd}`
  if (dateStr === yest) return `昨天 · ${m}/${d} ${wd}`
  return `${m}月${d}日 · ${wd}`
}

export function formatShortDay(dateStr: string, now = Date.now()): { top: string; num: string } {
  const today = formatLocalDayString(now)
  const yest = formatLocalDayString(now - 24 * 60 * 60 * 1000)
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(y, (m || 1) - 1, d || 1)
  const top = dateStr === today ? '今天' : dateStr === yest ? '昨天' : WEEKDAYS[dt.getDay()] || ''
  return { top, num: String(d || 1) }
}

/**
 * Tracks unread `review` card arrivals for the Review tab highlight & sheen sweep.
 * - While viewing the Review tab, marks all current review cards as seen (no highlight).
 * - Prunes cards that left `review` so a card returning to `review` later highlights again.
 * - While on any other tab/mode, highlights whenever any review card is not yet in `seenReviewIds`.
 */
export function syncUnreadReviewState(
  reviewCards: readonly Pick<ReviewCard, 'id' | 'kind' | 'needsDecision'>[],
  seenReviewIds: Set<string>,
  isViewingReviewTab: boolean
): { hasUnread: boolean; hasUnreadDanger: boolean; unreadCount: number } {
  const liveIds = new Set(reviewCards.map((c) => c.id))
  for (const id of [...seenReviewIds]) {
    if (!liveIds.has(id)) seenReviewIds.delete(id)
  }
  if (isViewingReviewTab) {
    for (const id of liveIds) seenReviewIds.add(id)
    return { hasUnread: false, hasUnreadDanger: false, unreadCount: 0 }
  }
  let unreadCount = 0
  let hasUnreadDanger = false
  for (const card of reviewCards) {
    if (seenReviewIds.has(card.id)) continue
    unreadCount += 1
    if (card.needsDecision || card.kind === 'item') hasUnreadDanger = true
  }
  return {
    hasUnread: unreadCount > 0,
    hasUnreadDanger,
    unreadCount
  }
}

export function projectColorVar(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i += 1) {
    h = (h * 31 + name.charCodeAt(i)) >>> 0
  }
  return `var(--c${h % 6})`
}

export function todoStatusLabel(status: TodoStatus): string {
  const map: Record<TodoStatus, string> = {
    backlog: '待规划',
    todo: '待执行',
    doing: '执行中',
    done: '已完成'
  }
  return map[status]
}

export function todoPriorityLabel(priority: TodoPriority): string {
  const map: Record<TodoPriority, string> = { high: '高优', medium: '普通', low: '低优' }
  return map[priority]
}

/** Clean single/multi-line preview text stripped of raw Markdown syntax and long link targets/paths. */
export function compactMarkdownPreview(md: string, maxLen = 140): string {
  const cleaned = (md || '')
    .replace(/```[\s\S]*?```/g, ' [代码段] ')
    .replace(/```[\s\S]*$/g, ' [代码段] ')
    .replace(/\[([^\]]+)\]\(<[^>\n]+>\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}…` : cleaned
}

function safeDecodeTarget(target: string): string {
  try {
    return decodeURIComponent(target)
  } catch {
    return target
  }
}

function isLocalPathTarget(target: string): boolean {
  return (
    target.startsWith('/') ||
    target.startsWith('~/') ||
    target.startsWith('./') ||
    target.startsWith('../') ||
    /^file:\/\//i.test(target) ||
    /^[a-zA-Z]:[\\/]/.test(target)
  )
}

/** Sanitizes and renders inline Markdown (code spans, safe links / local path pills, bold, recommended badges). */
export function renderInlineMarkdown(raw: string): string {
  if (!raw) return ''
  const tokens: string[] = []
  const stash = (html: string): string => {
    const idx = tokens.push(html) - 1
    return `\u0000MDTOK${idx}\u0000`
  }

  // 1. Protect inline code first so brackets/asterisks inside code are never parsed as links/bold.
  let work = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${esc(code)}</code>`))

  // 2. Render Markdown links `[label](target)` cleanly without dumping long file paths into prose.
  work = work.replace(
    /\[([^\]\n]+)\]\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)/g,
    (_m, rawLabel: string, rawTarget: string) => {
      const label = rawLabel.trim()
      const target = rawTarget.trim().replace(/^<|>$/g, '')
      if (!label) return ''
      if (/^https?:\/\//i.test(target)) {
        return stash(
          `<a class="md-link" href="${esc(target)}" target="_blank" rel="noopener noreferrer" title="${esc(target)}">${esc(label)}</a>`
        )
      }
      if (isLocalPathTarget(target)) {
        const displayPath = safeDecodeTarget(target.replace(/^file:\/\//i, ''))
        return stash(
          `<button type="button" class="md-file-link" data-copy-path="${esc(displayPath)}" title="点击复制路径：${esc(displayPath)}">${esc(label)}</button>`
        )
      }
      return stash(`<span class="md-link-text">${esc(label)}</span>`)
    }
  )

  // 3. Escape all remaining raw text against XSS, then apply bold & `(recommended)` badge.
  let html = esc(work)
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/(?:^|\s)(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)(?=$|\s|[.,，。;；!！?？])/gi, (m) => {
    const leading = m.startsWith(' ') ? ' ' : ''
    return `${leading}<span class="md-rec-badge">推荐</span>`
  })

  return html.replace(/\u0000MDTOK(\d+)\u0000/g, (_m, idxStr: string) => tokens[Number(idxStr)] ?? '')
}

/** Lightweight sanitized Markdown -> HTML renderer supporting paragraphs, headings, quotes, ordered/unordered/nested lists, inline code, links, bold, and fenced code blocks. */
export function renderSimpleMarkdown(md: string): string {
  const normalized = (md || '').replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''

  const codeBlocks: string[] = []
  const withPlaceholders = normalized.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code: string) => {
    const idx = codeBlocks.push(`<pre><code>${esc(code)}</code></pre>`) - 1
    return `\n\n\u0000MDBLK${idx}\u0000\n\n`
  })

  const lines = withPlaceholders.split('\n')
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i += 1
      continue
    }

    const blkMatch = trimmed.match(/^\u0000MDBLK(\d+)\u0000$/)
    if (blkMatch) {
      out.push(codeBlocks[Number(blkMatch[1])] ?? '')
      i += 1
      continue
    }

    // Heading (`# `, `## `, `### `)
    const headingMatch = trimmed.match(/^#{1,3}\s+(.+)$/)
    if (headingMatch) {
      out.push(`<div class="md-h">${renderInlineMarkdown(headingMatch[1])}</div>`)
      i += 1
      continue
    }

    // Blockquote (`> ...`)
    if (/^>\s?/.test(trimmed)) {
      const qLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i += 1
      }
      out.push(`<blockquote class="md-quote">${qLines.map((l) => renderInlineMarkdown(l)).join('<br />')}</blockquote>`)
      continue
    }

    // Ordered list (`1. ...`) with optional nested bullet sub-items (`   - ...`).
    if (/^\s*\d+[.、)]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length) {
        const cur = lines[i]
        const m = cur.match(/^\s*\d+[.、)]\s+(.+)$/)
        if (!m) break
        const itemLines = [renderInlineMarkdown(m[1].trim())]
        const subItems: string[] = []
        i += 1
        while (i < lines.length) {
          const next = lines[i]
          if (!next.trim()) {
            // Allow a blank line between numbered list items if the next non-blank line continues the list.
            let peek = i + 1
            while (peek < lines.length && !lines[peek].trim()) peek += 1
            if (peek < lines.length && /^\s*\d+[.、)]\s+/.test(lines[peek])) {
              i = peek
            }
            break
          }
          const subMatch = next.match(/^\s+[-*•]\s+(.+)$/)
          if (subMatch) {
            subItems.push(`<li>${renderInlineMarkdown(subMatch[1].trim())}</li>`)
            i += 1
            continue
          }
          if (/^\s*\d+[.、)]\s+/.test(next) || /^\s*[-*•]\s+/.test(next) || /^#{1,3}\s+/.test(next.trim())) {
            break
          }
          if (/^\s{2,}\S/.test(next)) {
            itemLines.push(renderInlineMarkdown(next.trim()))
            i += 1
            continue
          }
          break
        }
        const subHtml = subItems.length > 0 ? `<ul class="md-ul md-sub-ul">${subItems.join('')}</ul>` : ''
        items.push(`<li>${itemLines.join('<br />')}${subHtml}</li>`)
      }
      out.push(`<ol class="md-ol">${items.join('')}</ol>`)
      continue
    }

    // Unordered list (`- ...`, `* ...`, `• ...`)
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length) {
        const m = lines[i].match(/^\s*[-*•]\s+(.+)$/)
        if (!m) break
        items.push(`<li>${renderInlineMarkdown(m[1].trim())}</li>`)
        i += 1
      }
      out.push(`<ul class="md-ul">${items.join('')}</ul>`)
      continue
    }

    // Paragraph (consecutive plain lines until blank line or block starter)
    const paraLines: string[] = []
    while (i < lines.length) {
      const cur = lines[i]
      const t = cur.trim()
      if (!t) break
      if (
        /^\u0000MDBLK\d+\u0000$/.test(t) ||
        /^#{1,3}\s+/.test(t) ||
        /^>\s?/.test(t) ||
        /^\s*\d+[.、)]\s+/.test(cur) ||
        /^\s*[-*•]\s+/.test(cur)
      ) {
        break
      }
      paraLines.push(renderInlineMarkdown(cur.trim()))
      i += 1
    }
    if (paraLines.length > 0) {
      out.push(`<p>${paraLines.join('<br />')}</p>`)
    }
  }

  return out.join('')
}

/** Formats multi-question selections into a concise, unambiguous answer string for the owning Bot. */
export function formatMultiQuestionAnswer(
  questions: readonly NeedsYouQuestion[],
  selections: ReadonlyMap<number, number>
): string {
  const lines: string[] = []
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]
    const chosenIdx = selections.has(i) ? selections.get(i)! : typeof q.recommended === 'number' ? q.recommended : -1
    const opt = chosenIdx >= 0 ? q.options[chosenIdx] : undefined
    if (!opt) continue
    lines.push(`${i + 1}. ${opt.label}`)
  }
  return lines.join('\n')
}

/** Renders static Odometer HTML markup for a non-negative integer. */
export function odometerHtml(value: number, idAttr?: string): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0))
  const digits = String(safe).split('')
  const tracks = digits
    .map(
      (d) =>
        `<span class="odo-digit"><span class="odo-track" style="--digit:${d}"><span>0</span><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span><span>9</span></span></span>`
    )
    .join('')
  return `<span class="odometer"${idAttr ? ` data-odo="${esc(idAttr)}"` : ''} data-value="${safe}">${tracks}</span>`
}

/**
 * Smoothly rolls an existing `.odometer` DOM element to `nextValue` via CSS `translateY`.
 * Adds/removes digit columns cleanly without resetting unchanged columns.
 */
export function updateOdometerEl(el: HTMLElement | null, nextValue: number): void {
  if (!el) return
  const safe = Math.max(0, Math.floor(Number.isFinite(nextValue) ? nextValue : 0))
  const prevStr = el.getAttribute('data-value')
  const nextStr = String(safe)
  if (prevStr === nextStr && el.children.length === nextStr.length) return
  el.setAttribute('data-value', nextStr)

  const digits = nextStr.split('')
  while (el.children.length < digits.length) {
    const col = document.createElement('span')
    col.className = 'odo-digit'
    col.innerHTML =
      '<span class="odo-track" style="--digit:0"><span>0</span><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span><span>9</span></span>'
    el.insertBefore(col, el.firstChild)
  }
  while (el.children.length > digits.length) {
    el.removeChild(el.firstChild!)
  }

  requestAnimationFrame(() => {
    digits.forEach((d, idx) => {
      const track = el.children[idx]?.querySelector<HTMLElement>('.odo-track')
      if (track) track.style.setProperty('--digit', d)
    })
  })
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below.
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export interface TooltipPositionInput {
  anchorLeft: number
  anchorTop: number
  anchorBottom: number
  tipWidth: number
  tipHeight: number
  viewportWidth: number
  viewportHeight: number
  margin?: number
  gap?: number
}

/** Computes viewport-clamped fixed coordinates for a floating title tooltip with breathing gap. */
export function computeTitleTooltipPosition(input: TooltipPositionInput): { left: number; top: number; placement: 'above' | 'below' } {
  const margin = input.margin ?? 8
  const gap = input.gap ?? 8
  const maxLeft = Math.max(margin, input.viewportWidth - input.tipWidth - margin)
  const left = Math.round(Math.max(margin, Math.min(input.anchorLeft, maxLeft)))
  const spaceAbove = input.anchorTop - margin
  if (spaceAbove >= input.tipHeight + gap) {
    return {
      left,
      top: Math.round(Math.max(margin, input.anchorTop - input.tipHeight - gap)),
      placement: 'above'
    }
  }
  const maxTop = Math.max(margin, input.viewportHeight - input.tipHeight - margin)
  return {
    left,
    top: Math.round(Math.max(margin, Math.min(maxTop, input.anchorBottom + gap))),
    placement: 'below'
  }
}
