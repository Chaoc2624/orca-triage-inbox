// Shared UI helpers for Orca Board Pro HTML frames: XSS escaping, Odometer rolling numbers,
// time/date formatting, lightweight Markdown rendering, and current-window focus resolution.
import type { ReviewCard, TodoPriority, TodoStatus } from '../protocol'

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

/** Lightweight sanitized Markdown -> HTML renderer for expanded replies and notes. */
export function renderSimpleMarkdown(md: string): string {
  const escaped = esc(md || '')
  const withCodeBlocks = escaped.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code: string) => `<pre><code>${code}</code></pre>`)
  const blocks = withCodeBlocks.split(/\n{2,}/)
  return blocks
    .map((block) => {
      if (block.startsWith('<pre>')) return block
      const inline = block
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\n/g, '<br />')
      return `<p>${inline}</p>`
    })
    .join('')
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
