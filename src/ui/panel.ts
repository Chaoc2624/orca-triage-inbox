// Orca Board Pro v0.5.0 — 320px sidebar panel (Review Board + Daily Worklog + Todo Dispatch).
// Uses persistent Odometer counters for 60fps rolling digits and a fixed bottom-right toast dock.
import type { OrcaFrameApi } from 'orca/frame'
import type {
  BoardSnapshot,
  DensityMode,
  ReviewBucket,
  ReviewCard,
  TodoItem,
  TodoSnapshot,
  WorklogEntry,
  WorklogSnapshot
} from '../protocol'

declare const orca: OrcaFrameApi
import {
  agentLabel,
  cardSourceLabel,
  cleanCardPrompt,
  compactSnippet,
  copyTextToClipboard,
  esc,
  formatClock,
  formatDayHeading,
  formatDuration,
  formatLocalDayString,
  formatRelativeTime,
  formatTodoDate,
  odometerHtml,
  projectColorVar,
  renderSimpleMarkdown,
  resolveCurrentCardId,
  todoPriorityLabel,
  todoStatusLabel,
  updateOdometerEl
} from './shared'

type SidebarMode = 'review' | 'worklog' | 'todos'
type WorklogRange = 'today' | 'yesterday' | 'week'

interface ToastItem {
  id: string
  tone: 'neutral' | 'success' | 'warning' | 'danger' | 'accent'
  text: string
  actionLabel?: string
  onAction?: () => void
  timer?: number
}

const VIEW_CACHE_KEY = 'board-view-cache-v1'
const HUB_VIEW_PREF_KEY = 'hub-preferred-view-v1'
const DONE_PAGE_SIZE = 30

// --- Runtime UI State ---
let activeMode: SidebarMode = 'review'
let activeTab: ReviewBucket = 'review'
let densityOverride: DensityMode | null = null
let workspaceFilter = '__all__'
let searchQuery = ''
let doneLimit = DONE_PAGE_SIZE
let localFocusedCardId: string | null = null

let board: BoardSnapshot | null = null
let worklog: WorklogSnapshot | null = null
let todos: TodoSnapshot | null = null

let worklogRange: WorklogRange = 'today'
let busyIds = new Set<string>()
let expandedDetailIds = new Set<string>()
let expandedContextIds = new Set<string>()
let detailCache = new Map<string, { hash: string; text: string; loading?: boolean }>()
let openReplyCardId: string | null = null
let replyDrafts = new Map<string, string>()
let openDispatchTodoId: string | null = null
let dispatchSelections = new Map<string, { workspaceId: string; agent: string }>()
let toasts: ToastItem[] = []
let toastSeq = 0

// --- DOM References ---
const densityBtn = document.getElementById('density-btn') as HTMLButtonElement
const openHubBtn = document.getElementById('open-hub-btn') as HTMLButtonElement
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement
const viewReview = document.getElementById('view-review') as HTMLElement
const viewWorklog = document.getElementById('view-worklog') as HTMLElement
const viewTodos = document.getElementById('view-todos') as HTMLElement
const searchInput = document.getElementById('review-search') as HTMLInputElement
const workspaceSelect = document.getElementById('review-workspace') as HTMLSelectElement
const reviewListEl = document.getElementById('review-list') as HTMLElement
const worklogListEl = document.getElementById('worklog-list') as HTMLElement
const todoListEl = document.getElementById('todo-list') as HTMLElement
const todoQuickForm = document.getElementById('todo-quick-form') as HTMLFormElement
const todoQuickInput = document.getElementById('todo-quick-input') as HTMLInputElement
const toastDockEl = document.getElementById('toast-dock') as HTMLElement

const odoContainers: Record<ReviewBucket, HTMLElement> = {
  review: document.getElementById('odo-review') as HTMLElement,
  working: document.getElementById('odo-working') as HTMLElement,
  snoozed: document.getElementById('odo-snoozed') as HTMLElement,
  done: document.getElementById('odo-done') as HTMLElement
}

// Initialize static odometer DOM shells once so subsequent updates smoothly roll digits.
for (const key of ['review', 'working', 'snoozed', 'done'] as ReviewBucket[]) {
  odoContainers[key].innerHTML = odometerHtml(0, key)
}

function getDensity(): DensityMode {
  return densityOverride ?? board?.settings?.defaultDensity ?? 'standard'
}

// --- Toast Manager (fixed bottom-right, 0px layout shift) ---
function dismissToast(id: string): void {
  const idx = toasts.findIndex((t) => t.id === id)
  if (idx === -1) return
  const [removed] = toasts.splice(idx, 1)
  if (removed.timer) window.clearTimeout(removed.timer)
  renderToasts()
}

function pushToast(
  text: string,
  opts?: {
    tone?: ToastItem['tone']
    ttlMs?: number
    actionLabel?: string
    onAction?: () => void
    replaceId?: string
  }
): string {
  const id = opts?.replaceId || `t-${++toastSeq}`
  dismissToast(id)
  const item: ToastItem = {
    id,
    tone: opts?.tone ?? 'neutral',
    text,
    actionLabel: opts?.actionLabel,
    onAction: opts?.onAction
  }
  const ttl = opts?.ttlMs ?? 3600
  if (ttl > 0) {
    item.timer = window.setTimeout(() => dismissToast(id), ttl)
  }
  toasts.push(item)
  if (toasts.length > 3) {
    const oldest = toasts.shift()
    if (oldest?.timer) window.clearTimeout(oldest.timer)
  }
  renderToasts()
  return id
}

function renderToasts(): void {
  if (toasts.length === 0) {
    toastDockEl.innerHTML = ''
    return
  }
  toastDockEl.innerHTML = toasts
    .map(
      (t) => `
      <div class="toast toast-${t.tone}" data-toast-id="${esc(t.id)}">
        <span>${esc(t.text)}</span>
        ${
          t.actionLabel
            ? `<button class="btn btn-xs btn-solid-accent" type="button" data-toast-action="${esc(t.id)}">${esc(t.actionLabel)}</button>`
            : ''
        }
        <button class="btn btn-xs btn-ghost" type="button" data-toast-close="${esc(t.id)}" aria-label="关闭">×</button>
      </div>`
    )
    .join('')
}

// --- Filtering & Counts ---
function getFilteredCards(): ReviewCard[] {
  if (!board) return []
  const q = searchQuery.trim().toLowerCase()
  return board.cards.filter((c) => {
    if (workspaceFilter !== '__all__' && c.workspace !== workspaceFilter && c.botName !== workspaceFilter) {
      return false
    }
    if (!q) return true
    const hay = [
      c.title,
      c.workspace,
      c.repo,
      c.botName,
      c.agent,
      c.replyPreview,
      c.promptPreview,
      c.itemContext,
      ...(c.itemQuestions?.map((iq) => iq.prompt) || [])
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })
}

function syncWorkspaceSelect(): void {
  if (!board) return
  const opts = board.workspaces || []
  const prev = workspaceFilter
  const desiredValues = new Set(['__all__', ...opts.map((w) => w.name)])
  if (!desiredValues.has(workspaceFilter)) {
    workspaceFilter = '__all__'
  }
  const html = [
    `<option value="__all__">全部工作区</option>`,
    ...opts.map((w) => {
      const count = w.reviewCount + w.workingCount
      const suffix = count > 0 ? ` (${count})` : ''
      return `<option value="${esc(w.name)}">${esc(w.name)}${suffix}</option>`
    })
  ].join('')
  if (workspaceSelect.innerHTML !== html) {
    workspaceSelect.innerHTML = html
  }
  workspaceSelect.value = workspaceFilter === prev ? prev : '__all__'
}

function updateTabOdometers(filtered: ReviewCard[]): void {
  const counts: Record<ReviewBucket, number> = { review: 0, working: 0, snoozed: 0, done: 0 }
  let hasDecision = false
  for (const c of filtered) {
    counts[c.bucket] += 1
    if (c.bucket === 'review' && (c.needsDecision || c.kind === 'item')) {
      hasDecision = true
    }
  }
  for (const key of ['review', 'working', 'snoozed', 'done'] as ReviewBucket[]) {
    const odoEl = odoContainers[key].querySelector<HTMLElement>('.odometer')
    updateOdometerEl(odoEl, counts[key])
  }
  odoContainers.review.classList.toggle('has-danger', hasDecision)
}

function syncHeaderControls(): void {
  const d = getDensity()
  densityBtn.textContent = d === 'compact' ? '紧凑' : '标准'
  densityBtn.hidden = activeMode !== 'review'

  document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
    const isAct = btn.dataset.mode === activeMode
    btn.classList.toggle('active', isAct)
    btn.setAttribute('aria-selected', String(isAct))
  })

  viewReview.hidden = activeMode !== 'review'
  viewWorklog.hidden = activeMode !== 'worklog'
  viewTodos.hidden = activeMode !== 'todos'
}

// --- Card Renderers (Review Mode) ---
function isRecentNew(cardId: string, bucket: 'review' | 'working'): boolean {
  const arr = board?.recentArrivals
  if (!arr || arr.expiresAt <= Date.now()) return false
  return bucket === 'review' ? arr.reviewIds.includes(cardId) : arr.workingIds.includes(cardId)
}

function renderReplyComposer(cardId: string, placeholder: string, submitAction: string, submitLabel: string): string {
  const draft = replyDrafts.get(cardId) || ''
  const busy = busyIds.has(cardId)
  return `
    <div class="reply-box">
      <textarea
        class="textarea-input"
        data-reply-input="${esc(cardId)}"
        placeholder="${esc(placeholder)}"
        ${busy ? 'disabled' : ''}
      >${esc(draft)}</textarea>
      <div class="reply-footer">
        <span>⌘/Ctrl + Enter 发送</span>
        <div class="btn-row">
          <button class="btn btn-xs btn-ghost" type="button" data-action="close-reply" data-id="${esc(cardId)}">取消</button>
          <button
            class="btn btn-xs btn-solid-accent"
            type="button"
            data-action="${esc(submitAction)}"
            data-id="${esc(cardId)}"
            ${busy ? 'disabled' : ''}
          >${busy ? '发送中…' : esc(submitLabel)}</button>
        </div>
      </div>
    </div>`
}

function renderNeedsYouCard(card: ReviewCard, currentId: string | null): string {
  const isCurrent = currentId === card.id
  const isNew = isRecentNew(card.id, 'review')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const ctxExpanded = expandedContextIds.has(card.id)
  const primaryQ = card.itemQuestions?.[0]
  const showReply = openReplyCardId === card.id

  const classes = ['card', 'is-danger']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')
  else if (isNew) classes.push('is-new')

  const contextBlock = card.itemContext
    ? `<div class="preview-box">
         <div class="preview-text${ctxExpanded ? '' : ' clamp'}">${esc(card.itemContext)}</div>
         ${
           card.itemContext.length > 90
             ? `<div class="preview-actions">
                  <button class="btn btn-xs btn-ghost" type="button" data-action="toggle-ctx" data-id="${esc(card.id)}">
                    ${ctxExpanded ? '收起背景' : '展开背景'}
                  </button>
                </div>`
             : ''
         }
       </div>`
    : ''

  const optionsHtml =
    primaryQ && primaryQ.options.length > 0
      ? `<div class="option-list">
          ${primaryQ.options
            .map((opt, idx) => {
              const isRec = primaryQ.recommended === idx
              return `
                <button
                  class="btn option-btn${isRec ? ' btn-solid-success' : ''}"
                  type="button"
                  data-action="answer-option"
                  data-id="${esc(card.id)}"
                  data-answer="${esc(opt.label)}"
                  ${busy ? 'disabled' : ''}
                >${isRec ? '★ 推荐 · ' : ''}${esc(opt.label)}</button>
                ${opt.detail ? `<div class="option-detail">${esc(opt.detail)}</div>` : ''}`
            })
            .join('')}
        </div>`
      : ''

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}">
      <div class="card-head">
        <div class="card-title wrap">${esc(card.title)}</div>
        <div class="card-tags">
          <span class="badge badge-danger"><i class="dot"></i>需你拍板</span>
          ${card.itemNumber ? `<span class="badge badge-neutral">#${card.itemNumber}</span>` : ''}
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          ${isNew ? `<span class="badge badge-warning">新</span>` : ''}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(card.botName || card.workspace)}</span>
        <span class="card-time">${esc(formatRelativeTime(card.updatedAt))}</span>
      </div>
      ${contextBlock}
      ${primaryQ ? `<div class="question-prompt">${esc(primaryQ.prompt)}</div>` : ''}
      ${optionsHtml}
      ${
        showReply
          ? renderReplyComposer(card.id, '输入你的拍板决定或补充要求…', 'submit-item-answer', '提交拍板')
          : `<div class="btn-row">
              <div class="btn-grid cols-2">
                <button class="btn" type="button" data-action="open-reply" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>自定义回复</button>
                <button class="btn" type="button" data-action="open" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>查看对话</button>
              </div>
            </div>`
      }
    </article>`
}

function renderReplyPreviewBlock(card: ReviewCard, compact: boolean): string {
  const showLastReply = board?.settings?.showLastReply !== false
  if (!showLastReply || !card.replyPreview) return ''
  if (compact) {
    return `<div class="card-prompt">${esc(compactSnippet(card.replyPreview, 68))}</div>`
  }
  const isExpanded = expandedDetailIds.has(card.id)
  const detailEntry = detailCache.get(card.id)
  if (isExpanded) {
    const content = detailEntry?.loading
      ? `<div class="preview-text">正在加载完整回复…</div>`
      : `<div class="preview-full">${renderSimpleMarkdown(detailEntry?.text || card.replyPreview)}</div>`
    return `
      <div class="preview-box">
        ${content}
        <div class="preview-actions">
          <button class="btn btn-xs btn-ghost" type="button" data-action="toggle-detail" data-id="${esc(card.id)}">收起</button>
        </div>
      </div>`
  }
  return `
    <div class="preview-box">
      <div class="preview-text clamp">${esc(card.replyPreview)}</div>
      <div class="preview-actions">
        <button class="btn btn-xs btn-ghost" type="button" data-action="toggle-detail" data-id="${esc(card.id)}">展开全文</button>
      </div>
    </div>`
}

function renderReviewCard(card: ReviewCard, currentId: string | null): string {
  if (card.kind === 'item') return renderNeedsYouCard(card, currentId)

  const isCurrent = currentId === card.id
  const isNew = isRecentNew(card.id, 'review')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const showReply = openReplyCardId === card.id
  const promptText = cleanCardPrompt(card.promptPreview)

  const classes = ['card']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')
  else if (card.needsDecision) classes.push('is-danger')
  else if (isNew) classes.push('is-new')

  const previewBlock = renderReplyPreviewBlock(card, compact)

  const actionsHtml = card.needsDecision
    ? `<div class="btn-row">
         <div class="btn-grid cols-2">
           <button class="btn btn-solid-danger" type="button" data-action="open" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>去处理</button>
           <button class="btn" type="button" data-action="open-reply" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>快速回复</button>
         </div>
       </div>`
    : `<div class="btn-row">
         <div class="btn-grid cols-3">
           <button class="btn" type="button" data-action="complete" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>✓ 完成</button>
           <button class="btn" type="button" data-action="open" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>查看</button>
           <button class="btn" type="button" data-action="open-reply" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>回复</button>
         </div>
         <button class="icon-btn" type="button" data-action="snooze" data-id="${esc(card.id)}" title="暂缓" aria-label="暂缓" ${busy ? 'disabled' : ''}>
           <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4v8M10 4v8" /></svg>
         </button>
       </div>`

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}">
      <div class="card-head">
        <div class="card-title">${esc(card.title)}</div>
        <div class="card-tags">
          ${card.needsDecision ? `<span class="badge badge-danger"><i class="dot"></i>待你拍板</span>` : ''}
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          ${isNew ? `<span class="badge badge-warning">新</span>` : ''}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time">${esc(formatRelativeTime(card.reviewSinceAt || card.updatedAt))}</span>
      </div>
      ${!compact && promptText ? `<div class="card-prompt">问：${esc(compactSnippet(promptText, 76))}</div>` : ''}
      ${previewBlock}
      ${showReply ? renderReplyComposer(card.id, '直接向该对话发送追问或指令…', 'submit-reply', '发送') : actionsHtml}
    </article>`
}

function renderWorkingCard(
  card: ReviewCard,
  currentId: string | null,
  allCardsMap: Map<string, ReviewCard>,
  subtaskGlyph: '├' | '└' | null
): string {
  const isCurrent = currentId === card.id
  const isNew = isRecentNew(card.id, 'working')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const isSubtask = Boolean(subtaskGlyph)
  const promptText = cleanCardPrompt(card.promptPreview)
  const sinceMs = card.workingSinceAt || card.updatedAt
  const hasParent = Boolean(card.parentSessionId && allCardsMap.has(card.parentSessionId))
  const validChildren = (card.childSessionIds || []).filter((cid) => allCardsMap.has(cid))

  const classes = ['card']
  if (compact) classes.push('compact')
  if (isSubtask) classes.push('is-subtask')
  if (isCurrent) classes.push('is-current')
  else if (isNew) classes.push('is-new')

  const statusTag = card.waitingForChildren
    ? `<span class="badge badge-warning"><i class="dot"></i>等 ${Math.max(1, card.activeChildCount)} 子任务</span>`
    : isSubtask
      ? `<span class="badge badge-neutral">子任务</span>`
      : card.delegatedReviewerName
        ? `<span class="badge badge-neutral">交上游审</span>`
        : `<span class="badge badge-accent"><i class="dot"></i>执行中</span>`

  const selfBtnLabel = isCurrent ? '当前窗口' : '查看进度'
  let secondBtn = ''
  if (validChildren.length > 0) {
    const label = validChildren.length > 1 ? `看子任务 (${validChildren.length})` : '看子任务'
    secondBtn = `<button class="btn" type="button" data-action="open" data-id="${esc(validChildren[0])}" ${busy ? 'disabled' : ''}>${esc(label)}</button>`
  } else if (hasParent && card.parentSessionId) {
    secondBtn = `<button class="btn" type="button" data-action="open" data-id="${esc(card.parentSessionId)}" ${busy ? 'disabled' : ''}>回上游</button>`
  }

  const cardHtml = `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}">
      <div class="card-head">
        <div class="card-title">${esc(card.title)}</div>
        <div class="card-tags">
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          ${statusTag}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time" data-live-since="${sinceMs}">已运行 ${esc(formatDuration(sinceMs))}</span>
      </div>
      ${
        !compact && promptText
          ? `<div class="preview-box"><div class="preview-text clamp">任务：${esc(compactSnippet(promptText, 120))}</div></div>`
          : ''
      }
      <div class="btn-row">
        <div class="btn-grid ${secondBtn ? 'cols-2' : 'cols-1'}">
          <button class="btn" type="button" data-action="open" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>${selfBtnLabel}</button>
          ${secondBtn}
        </div>
      </div>
    </article>`

  if (!subtaskGlyph) return cardHtml
  return `<div class="subtask-row"><span class="subtask-rail">${subtaskGlyph}</span>${cardHtml}</div>`
}

function renderSnoozedCard(card: ReviewCard, currentId: string | null): string {
  const isCurrent = currentId === card.id
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const promptText = cleanCardPrompt(card.promptPreview)
  const previewBlock = renderReplyPreviewBlock(card, compact)
  const classes = ['card', 'is-snoozed']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')

  const snoozeDesc =
    card.snooze?.mode === 'until_time' && card.snooze.untilAt
      ? `将于 ${formatClock(card.snooze.untilAt)} 唤醒`
      : '有新回复时自动唤醒'

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}">
      <div class="card-head">
        <div class="card-title">${esc(card.title)}</div>
        <div class="card-tags">
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          <span class="badge badge-neutral">暂缓</span>
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time">${esc(snoozeDesc)}</span>
      </div>
      ${!compact && promptText ? `<div class="card-prompt">问：${esc(compactSnippet(promptText, 76))}</div>` : ''}
      ${previewBlock}
      <div class="btn-row">
        <div class="btn-grid cols-2">
          <button class="btn" type="button" data-action="unsnooze" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>唤醒</button>
          <button class="btn" type="button" data-action="open" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>查看</button>
        </div>
      </div>
    </article>`
}

function renderDoneCard(card: ReviewCard, currentId: string | null): string {
  const isCurrent = currentId === card.id
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const promptText = cleanCardPrompt(card.promptPreview)
  const previewBlock = renderReplyPreviewBlock(card, compact)
  const classes = ['card']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')
  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}">
      <div class="card-head">
        <div class="card-title">${esc(card.title)}</div>
        <div class="card-tags">
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time">${esc(formatRelativeTime(card.completedAt || card.updatedAt))}</span>
      </div>
      ${!compact && promptText ? `<div class="card-prompt">问：${esc(compactSnippet(promptText, 76))}</div>` : ''}
      ${previewBlock}
      <div class="btn-row">
        <div class="btn-grid cols-2">
          <button class="btn" type="button" data-action="open" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>查看</button>
          <button class="btn" type="button" data-action="reopen" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>移回待审</button>
        </div>
      </div>
    </article>`
}

function renderReviewView(): void {
  if (!board) {
    reviewListEl.innerHTML = `<div class="empty-state"><div class="empty-title">正在同步工作区会话…</div></div>`
    return
  }

  syncWorkspaceSelect()
  const filtered = getFilteredCards()
  updateTabOdometers(filtered)

  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    const isAct = btn.dataset.tab === activeTab
    btn.classList.toggle('active', isAct)
    btn.setAttribute('aria-selected', String(isAct))
  })

  const currentId = resolveCurrentCardId(board.cards, {
    focusedSessionId: board.focusedSessionId,
    focusedWorkspaceId: board.focusedWorkspaceId,
    focusedWorkspace: board.focusedWorkspace,
    localFocusedCardId
  })

  const bucketCards = filtered.filter((c) => c.bucket === activeTab)
  if (bucketCards.length === 0) {
    const emptyMap: Record<ReviewBucket, { title: string; desc: string }> = {
      review: { title: '当前没有待审事项', desc: 'Agent 回复完毕或出现 Needs you 拍板事项时会自动置顶显示。' },
      working: { title: '暂无运行中的对话', desc: '正在执行的任务或等待子任务收尾的对话会实时显示在这里。' },
      snoozed: { title: '暂无暂缓对话', desc: '被暂缓的对话会在有新回复或到达提醒时间时自动回到待审。' },
      done: { title: '暂无已完成记录', desc: '审查确认完成的对话会归档于此，也可随时移回待审。' }
    }
    const info = emptyMap[activeTab]
    reviewListEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">${info.title}</div>
        <div class="empty-desc">${info.desc}</div>
      </div>`
    return
  }

  if (activeTab === 'review') {
    const clearableIds = bucketCards.filter((c) => c.kind !== 'item' && !c.needsDecision).map((c) => c.id)
    const subbar = `
      <div class="subbar">
        <span>共 ${bucketCards.length} 条待你审查</span>
        ${
          clearableIds.length > 0
            ? `<button class="btn btn-xs" type="button" data-action="clear-non-blocking">✓ 清空非阻塞 (${clearableIds.length})</button>`
            : ''
        }
      </div>`
    reviewListEl.innerHTML = subbar + bucketCards.map((c) => renderReviewCard(c, currentId)).join('')
    return
  }

  if (activeTab === 'working') {
    const allMap = new Map(board.cards.map((c) => [c.id, c]))
    const workingIds = new Set(bucketCards.map((c) => c.id))
    const hasCoop = bucketCards.some((c) => c.waitingForChildren || (c.parentSessionId && workingIds.has(c.parentSessionId)))
    const subbar = `
      <div class="subbar">
        <span>共 ${bucketCards.length} 条正在执行</span>
        ${hasCoop ? '<span>含子任务协作</span>' : ''}
      </div>`

    const cardsHtml = bucketCards
      .map((card, idx) => {
        const isChildInWorking = Boolean(card.parentSessionId && workingIds.has(card.parentSessionId))
        let glyph: '├' | '└' | null = null
        if (isChildInWorking) {
          const nextCard = bucketCards[idx + 1]
          const nextSameParent = Boolean(nextCard && nextCard.parentSessionId === card.parentSessionId)
          glyph = nextSameParent ? '├' : '└'
        }
        return renderWorkingCard(card, currentId, allMap, glyph)
      })
      .join('')
    reviewListEl.innerHTML = subbar + cardsHtml
    return
  }

  if (activeTab === 'snoozed') {
    const subbar = `<div class="subbar"><span>共 ${bucketCards.length} 条已暂缓</span></div>`
    reviewListEl.innerHTML = subbar + bucketCards.map((c) => renderSnoozedCard(c, currentId)).join('')
    return
  }

  const visibleDone = bucketCards.slice(0, doneLimit)
  const hasMore = bucketCards.length > visibleDone.length
  const subbar = `<div class="subbar"><span>共 ${bucketCards.length} 条已完成</span></div>`
  const moreBtn = hasMore
    ? `<button class="btn" type="button" data-action="load-more-done">加载更多（剩余 ${bucketCards.length - visibleDone.length} 条）</button>`
    : ''
  reviewListEl.innerHTML = subbar + visibleDone.map((c) => renderDoneCard(c, currentId)).join('') + moreBtn
}

// --- Worklog Mini View ---
function getWorklogEntriesForRange(wl: WorklogSnapshot): WorklogEntry[] {
  const now = Date.now()
  const today = formatLocalDayString(now)
  const yest = formatLocalDayString(now - 24 * 60 * 60 * 1000)
  if (worklogRange === 'today') return wl.entries.filter((e) => e.date === today)
  if (worklogRange === 'yesterday') return wl.entries.filter((e) => e.date === yest)
  const allowed = new Set(wl.days.slice(0, 7).map((d) => d.date))
  return wl.entries.filter((e) => allowed.has(e.date))
}

function renderWorklogView(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-wl-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.wlRange === worklogRange)
  })

  if (!worklog) {
    worklogListEl.innerHTML = `<div class="empty-state"><div class="empty-title">正在汇总按天工作日志…</div></div>`
    return
  }

  const entries = getWorklogEntriesForRange(worklog)
  if (entries.length === 0) {
    worklogListEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">该时段暂无工作记录</div>
        <div class="empty-desc">完成审查卡片、拍板决策或完成待办后，这里会自动按天归档。</div>
        <button class="btn btn-xs" type="button" data-action="open-hub-worklog" style="margin-top: 6px;">在全屏大看板查看历史</button>
      </div>`
    return
  }

  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of entries) {
    const list = byDate.get(e.date) || []
    list.push(e)
    byDate.set(e.date, list)
  }

  const sectionsHtml = [...byDate.entries()]
    .map(([date, list]) => {
      const itemsHtml = list
        .map((e) => {
          const color = projectColorVar(e.project)
          const kindBadge =
            e.kind === 'decision'
              ? `<span class="badge badge-danger">拍板</span>`
              : e.kind === 'todo'
                ? `<span class="badge badge-success">待办</span>`
                : `<span class="badge badge-neutral">${esc(agentLabel(e.agent))}</span>`
          const commitsHtml = (e.commits || [])
            .slice(0, 2)
            .map((c) => `<div class="commit-chip">${esc(c.sha)} ${esc(c.subject)}</div>`)
            .join('')
          return `
            <div class="wl-row">
              <div class="wl-rail">
                <span class="wl-time">${esc(formatClock(e.at))}</span>
                <span class="wl-node" style="background:${color}"></span>
              </div>
              <div class="wl-card-wrap">
                <article class="worklog-item">
                  <div class="card-head">
                    <span class="proj-pill">${esc(e.project)}</span>
                    ${kindBadge}
                  </div>
                  <div class="card-title wrap">${esc(e.title)}</div>
                  ${e.summary ? `<div class="preview-text clamp">${esc(e.summary)}</div>` : ''}
                  ${commitsHtml}
                  <div class="btn-row" style="justify-content: flex-end;">
                    <button class="btn btn-xs btn-ghost" type="button" data-action="wl-open" data-id="${esc(e.id)}">打开会话 →</button>
                  </div>
                </article>
              </div>
            </div>`
        })
        .join('')
      return `
        <div class="subbar">
          <span>${esc(formatDayHeading(date))}</span>
          <span>${list.length} 条</span>
        </div>
        <div class="wl-group">${itemsHtml}</div>`
    })
    .join('')

  worklogListEl.innerHTML = sectionsHtml
}

// --- Todo Mini View ---
function renderTodoCardMini(item: TodoItem, snap: TodoSnapshot): string {
  const isDone = item.status === 'done'
  const showDispatch = openDispatchTodoId === item.id
  const busy = busyIds.has(item.id)
  const wsList = snap.workspaces || []
  const agentList = snap.agents.length > 0 ? snap.agents : ['antigravity', 'codex', 'claude']
  const savedSel = dispatchSelections.get(item.id) || {
    workspaceId: item.workspaceId || wsList[0]?.id || '',
    agent: item.linkedAgent || agentList[0] || 'antigravity'
  }

  const dispatchHtml = showDispatch
    ? `
      <div class="dispatch-inline">
        <select class="select-input" style="width:100%;flex:none;" data-dispatch-ws="${esc(item.id)}">
          ${
            wsList.length === 0
              ? '<option value="">无可用工作区</option>'
              : wsList
                  .map(
                    (w) =>
                      `<option value="${esc(w.id)}"${w.id === savedSel.workspaceId ? ' selected' : ''}>${esc(w.project)} / ${esc(w.name)}</option>`
                  )
                  .join('')
          }
        </select>
        <div class="btn-row">
          <select class="select-input" style="flex:1;" data-dispatch-agent="${esc(item.id)}">
            ${agentList
              .map(
                (a) =>
                  `<option value="${esc(a)}"${a === savedSel.agent ? ' selected' : ''}>${esc(agentLabel(a))}</option>`
              )
              .join('')}
          </select>
          <button class="btn btn-xs btn-solid-accent" type="button" data-action="todo-dispatch-run" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${busy ? '派发中…' : '立即派发'}
          </button>
        </div>
      </div>`
    : ''

  const isHigh = item.priority === 'high'
  const prioBadge = isHigh
    ? `<button class="badge badge-danger" type="button" data-action="todo-cycle-prio" data-id="${esc(item.id)}" data-priority="medium" title="点击取消高优"><i class="dot"></i>高优</button>`
    : item.priority === 'low'
      ? `<button class="badge badge-neutral" type="button" data-action="todo-cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="点击标为高优">低优</button>`
      : `<button class="icon-btn" style="width:20px;height:20px;" type="button" data-action="todo-cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="标为高优" aria-label="标为高优"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m8 2.4 1.7 3.4 3.8.5-2.75 2.7.65 3.8L8 11l-3.4 1.8.65-3.8L2.5 6.3l3.8-.5z" /></svg></button>`

  const locLabel = [item.project, item.workspaceName].filter(Boolean).join(' / ')
  const createdLabel = formatTodoDate(item.createdAt)
  const createdFull = item.createdAt ? `${formatLocalDayString(item.createdAt)} ${formatClock(item.createdAt)}` : ''

  return `
    <article class="todo-card status-${item.status}" data-todo-id="${esc(item.id)}">
      <div class="card-head">
        <div class="card-title wrap">${esc(item.title)}</div>
        <div class="card-tags">
          <span class="badge ${item.status === 'doing' ? 'badge-accent' : item.status === 'done' ? 'badge-success' : 'badge-neutral'}">${esc(todoStatusLabel(item.status))}</span>
          ${prioBadge}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(locLabel || '未绑定工作区')}${item.linkedAgent ? ` · ${esc(agentLabel(item.linkedAgent))}` : ''}</span>
        ${createdLabel ? `<span class="card-time" title="添加于 ${esc(createdFull)}">${esc(createdLabel)}</span>` : ''}
      </div>
      ${dispatchHtml}
      <div class="btn-row">
        <div class="btn-grid cols-2">
          <button class="btn btn-xs" type="button" data-action="todo-toggle-done" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${isDone ? '重开待办' : '✓ 标记完成'}
          </button>
          <button class="btn btn-xs" type="button" data-action="todo-dispatch-toggle" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${showDispatch ? '收起派单' : '派给 Agent'}
          </button>
        </div>
        <button class="icon-btn" type="button" data-action="todo-delete" data-id="${esc(item.id)}" title="删除待办" aria-label="删除待办">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" /></svg>
        </button>
      </div>
    </article>`
}

function renderTodoView(): void {
  if (!todos) {
    todoListEl.innerHTML = `<div class="empty-state"><div class="empty-title">正在加载待办清单…</div></div>`
    return
  }

  const activeItems = todos.items.filter((t) => t.status !== 'done')
  const doneItems = todos.items.filter((t) => t.status === 'done').slice(0, 12)
  if (todos.items.length === 0) {
    todoListEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">还没有待办事项</div>
        <div class="empty-desc">在上方输入任务回车创建，或直接一键派给任意工作区的 Agent 执行。</div>
      </div>`
    return
  }

  const subbar = `
    <div class="subbar">
      <span>进行/待办 ${activeItems.length} · 已完成 ${todos.items.length - activeItems.length}</span>
      <button class="btn btn-xs btn-ghost" type="button" data-action="open-hub-todos">4 列看板 →</button>
    </div>`

  todoListEl.innerHTML =
    subbar +
    activeItems.map((it) => renderTodoCardMini(it, todos!)).join('') +
    (doneItems.length > 0
      ? `<div class="subbar" style="margin-top:4px;"><span>最近已完成</span></div>` +
        doneItems.map((it) => renderTodoCardMini(it, todos!)).join('')
      : '')
}

function renderActiveMode(): void {
  syncHeaderControls()
  if (activeMode === 'review') renderReviewView()
  else if (activeMode === 'worklog') renderWorklogView()
  else renderTodoView()
}

// --- RPC Operations ---
async function openHub(preferredView: 'worklog' | 'todos'): Promise<void> {
  try {
    await orca.storage.set(HUB_VIEW_PREF_KEY, preferredView)
  } catch {
    // Non-fatal.
  }
  const res = await orca.plugin.request('hub.open', { view: preferredView })
  if (!res.ok) {
    pushToast(res.message || '打开全屏大看板失败', { tone: 'danger' })
  }
}

async function runCardAction(
  cardId: string,
  fn: () => Promise<{ ok: boolean; message?: string; snapshot?: BoardSnapshot }>,
  successToast?: string
): Promise<void> {
  if (busyIds.has(cardId)) return
  busyIds.add(cardId)
  renderReviewView()
  try {
    const res = await fn()
    if (res.snapshot) board = res.snapshot
    if (!res.ok) {
      pushToast(res.message || '操作失败', { tone: 'danger' })
    } else if (successToast || res.message) {
      pushToast(successToast || res.message || '已完成', { tone: 'success' })
    }
  } catch (err) {
    pushToast((err as Error).message || '请求异常', { tone: 'danger' })
  } finally {
    busyIds.delete(cardId)
    renderReviewView()
  }
}

async function toggleDetail(cardId: string): Promise<void> {
  if (expandedDetailIds.has(cardId)) {
    expandedDetailIds.delete(cardId)
    renderReviewView()
    return
  }
  expandedDetailIds.add(cardId)
  const card = board?.cards.find((c) => c.id === cardId)
  const hash = card?.replyHash || ''
  const cached = detailCache.get(cardId)
  if (cached && cached.hash === hash && !cached.loading) {
    renderReviewView()
    return
  }
  detailCache.set(cardId, { hash, text: card?.replyPreview || '', loading: true })
  renderReviewView()
  try {
    const res = await orca.plugin.request('card.detail', { id: cardId })
    detailCache.set(cardId, { hash, text: res.ok && res.text ? res.text : card?.replyPreview || '' })
  } catch {
    detailCache.set(cardId, { hash, text: card?.replyPreview || '' })
  }
  renderReviewView()
}

async function handleClearNonBlocking(): Promise<void> {
  if (!board) return
  const clearable = getFilteredCards()
    .filter((c) => c.bucket === 'review' && c.kind !== 'item' && !c.needsDecision)
    .map((c) => c.id)
  if (clearable.length === 0) return

  const res = await orca.plugin.request('board.clearNonBlocking', { sessionIds: clearable })
  if (res.snapshot) board = res.snapshot
  renderReviewView()

  if (!res.ok) {
    pushToast(res.message || '清空失败', { tone: 'danger' })
    return
  }

  const batchId = res.batchId
  const cleared = res.clearedCount ?? clearable.length
  const skipped = res.skippedDecisionCount ?? 0
  const msg = skipped > 0 ? `已清空 ${cleared} 条（保留 ${skipped} 条拍板项）` : `已清空 ${cleared} 条非阻塞待审`
  pushToast(msg, {
    tone: 'warning',
    ttlMs: 60_000,
    replaceId: 'undo-clear',
    actionLabel: batchId ? '撤销' : undefined,
    onAction: batchId
      ? async () => {
          dismissToast('undo-clear')
          const undoRes = await orca.plugin.request('board.undoClear', { batchId })
          if (undoRes.snapshot) board = undoRes.snapshot
          renderReviewView()
          pushToast(undoRes.ok ? '已撤销清空' : undoRes.message || '撤销失败', {
            tone: undoRes.ok ? 'success' : 'danger'
          })
        }
      : undefined
  })
}

async function loadWorklog(refresh = false): Promise<void> {
  try {
    worklog = await orca.plugin.request('worklog.get', { days: 14, refresh })
    if (activeMode === 'worklog') renderWorklogView()
  } catch (err) {
    pushToast(`加载日志失败：${(err as Error).message}`, { tone: 'danger' })
  }
}

async function loadTodos(refresh = false): Promise<void> {
  try {
    todos = await orca.plugin.request('todo.get', { refresh })
    if (activeMode === 'todos') renderTodoView()
  } catch (err) {
    pushToast(`加载待办失败：${(err as Error).message}`, { tone: 'danger' })
  }
}

// --- Event Listeners ---
document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.mode as SidebarMode
    if (!next || next === activeMode) return
    activeMode = next
    renderActiveMode()
    if (next === 'worklog' && !worklog) void loadWorklog(false)
    if (next === 'todos' && !todos) void loadTodos(false)
  })
})

densityBtn.addEventListener('click', () => {
  densityOverride = getDensity() === 'compact' ? 'standard' : 'compact'
  renderActiveMode()
})

openHubBtn.addEventListener('click', () => {
  void openHub(activeMode === 'todos' ? 'todos' : 'worklog')
})

refreshBtn.addEventListener('click', async () => {
  refreshBtn.disabled = true
  try {
    if (activeMode === 'review') {
      board = await orca.plugin.request('board.get', { refresh: true, track: 'slow' })
      renderReviewView()
    } else if (activeMode === 'worklog') {
      await loadWorklog(true)
    } else {
      await loadTodos(true)
    }
    pushToast('已刷新', { tone: 'success', ttlMs: 1800, replaceId: 'refresh' })
  } catch (err) {
    pushToast((err as Error).message || '刷新失败', { tone: 'danger' })
  } finally {
    refreshBtn.disabled = false
  }
})

searchInput.addEventListener('input', () => {
  searchQuery = searchInput.value
  renderReviewView()
})

workspaceSelect.addEventListener('change', () => {
  workspaceFilter = workspaceSelect.value || '__all__'
  renderReviewView()
})

document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.tab as ReviewBucket
    if (!next || next === activeTab) return
    activeTab = next
    doneLimit = DONE_PAGE_SIZE
    renderReviewView()
  })
})

// Worklog pills & export
document.getElementById('wl-range-pills')?.addEventListener('click', async (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLButtonElement>('button')
  if (!target) return
  if (target.id === 'wl-copy-btn') {
    const now = Date.now()
    const date =
      worklogRange === 'yesterday' ? formatLocalDayString(now - 24 * 60 * 60 * 1000) : formatLocalDayString(now)
    const spanDays = worklogRange === 'week' ? 7 : 1
    const res = await orca.plugin.request('worklog.exportMarkdown', { date, spanDays })
    if (res.ok) {
      const copied = await copyTextToClipboard(res.markdown)
      pushToast(copied ? '已复制 Markdown 日报到剪贴板' : '复制失败，请检查剪贴板权限', {
        tone: copied ? 'success' : 'warning'
      })
    }
    return
  }
  const range = target.dataset.wlRange as WorklogRange | undefined
  if (range) {
    worklogRange = range
    renderWorklogView()
  }
})

// Todo quick create
todoQuickForm.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const title = todoQuickInput.value.trim()
  if (!title) return
  todoQuickInput.disabled = true
  try {
    const focusedWs = todos?.workspaces.find((w) => w.name === board?.focusedWorkspace)
    const res = await orca.plugin.request('todo.create', {
      title,
      workspaceId: focusedWs?.id ?? null,
      workspaceName: focusedWs?.name ?? null,
      project: focusedWs?.project ?? null
    })
    if (res.snapshot) todos = res.snapshot
    if (res.ok) {
      todoQuickInput.value = ''
      pushToast('已创建待办', { tone: 'success', ttlMs: 2000 })
    } else {
      pushToast(res.message || '创建失败', { tone: 'danger' })
    }
  } finally {
    todoQuickInput.disabled = false
    todoQuickInput.focus()
    renderTodoView()
  }
})

// Toast actions
toastDockEl.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-toast-action],[data-toast-close]')
  if (!target) return
  if (target.dataset.toastClose) {
    dismissToast(target.dataset.toastClose)
    return
  }
  const actionId = target.dataset.toastAction
  if (actionId) {
    const item = toasts.find((t) => t.id === actionId)
    item?.onAction?.()
  }
})

// Delegated interactions for Review list
reviewListEl.addEventListener('input', (ev) => {
  const ta = (ev.target as HTMLElement).closest<HTMLTextAreaElement>('[data-reply-input]')
  if (ta?.dataset.replyInput) {
    replyDrafts.set(ta.dataset.replyInput, ta.value)
  }
})

reviewListEl.addEventListener('keydown', (ev) => {
  if (!(ev.metaKey || ev.ctrlKey) || ev.key !== 'Enter') return
  const ta = (ev.target as HTMLElement).closest<HTMLTextAreaElement>('[data-reply-input]')
  const id = ta?.dataset.replyInput
  if (!id) return
  ev.preventDefault()
  const card = board?.cards.find((c) => c.id === id)
  const text = (replyDrafts.get(id) || '').trim()
  if (!text) return
  if (card?.kind === 'item') {
    void runCardAction(id, async () => {
      const res = await orca.plugin.request('item.answer', { id, answer: text })
      if (res.ok) {
        replyDrafts.delete(id)
        openReplyCardId = null
      }
      return res
    })
  } else {
    void runCardAction(id, async () => {
      const res = await orca.plugin.request('card.reply', { id, text })
      if (res.ok) {
        replyDrafts.delete(id)
        openReplyCardId = null
      }
      return res
    })
  }
})

reviewListEl.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (!btn) return
  const action = btn.dataset.action
  const id = btn.dataset.id || ''

  if (action === 'clear-non-blocking') {
    void handleClearNonBlocking()
    return
  }
  if (action === 'load-more-done') {
    doneLimit += DONE_PAGE_SIZE
    renderReviewView()
    return
  }
  if (!id) return

  if (action === 'complete') {
    void runCardAction(id, () => orca.plugin.request('card.complete', { id }))
  } else if (action === 'snooze') {
    void runCardAction(id, () => orca.plugin.request('card.snooze', { id }))
  } else if (action === 'unsnooze') {
    void runCardAction(id, () => orca.plugin.request('card.unsnooze', { id }))
  } else if (action === 'reopen') {
    void runCardAction(id, () => orca.plugin.request('card.reopen', { id }))
  } else if (action === 'open') {
    localFocusedCardId = id
    renderReviewView()
    void runCardAction(id, () => orca.plugin.request('card.open', { id }), '')
  } else if (action === 'toggle-detail') {
    void toggleDetail(id)
  } else if (action === 'toggle-ctx') {
    if (expandedContextIds.has(id)) expandedContextIds.delete(id)
    else expandedContextIds.add(id)
    renderReviewView()
  } else if (action === 'open-reply') {
    openReplyCardId = openReplyCardId === id ? null : id
    renderReviewView()
    const ta = reviewListEl.querySelector<HTMLTextAreaElement>(`[data-reply-input="${CSS.escape(id)}"]`)
    ta?.focus()
  } else if (action === 'close-reply') {
    openReplyCardId = null
    renderReviewView()
  } else if (action === 'submit-reply') {
    const text = (replyDrafts.get(id) || '').trim()
    if (!text) {
      pushToast('请先输入回复内容', { tone: 'warning' })
      return
    }
    void runCardAction(id, async () => {
      const res = await orca.plugin.request('card.reply', { id, text })
      if (res.ok) {
        replyDrafts.delete(id)
        openReplyCardId = null
      }
      return res
    })
  } else if (action === 'answer-option') {
    const answer = btn.dataset.answer || ''
    if (!answer) return
    void runCardAction(id, () => orca.plugin.request('item.answer', { id, answer }))
  } else if (action === 'submit-item-answer') {
    const text = (replyDrafts.get(id) || '').trim()
    if (!text) {
      pushToast('请先输入拍板内容', { tone: 'warning' })
      return
    }
    void runCardAction(id, async () => {
      const res = await orca.plugin.request('item.answer', { id, answer: text })
      if (res.ok) {
        replyDrafts.delete(id)
        openReplyCardId = null
      }
      return res
    })
  }
})

// Delegated interactions for Worklog list
worklogListEl.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (!btn) return
  if (btn.dataset.action === 'open-hub-worklog') {
    await openHub('worklog')
    return
  }
  if (btn.dataset.action === 'wl-open' && btn.dataset.id) {
    const res = await orca.plugin.request('worklog.openSession', { entryId: btn.dataset.id })
    if (!res.ok) pushToast(res.message || '打开会话失败', { tone: 'danger' })
    else if (res.message) pushToast(res.message, { tone: 'success', ttlMs: 2200 })
  }
})

// Delegated interactions for Todo list
todoListEl.addEventListener('change', (ev) => {
  const sel = ev.target as HTMLSelectElement
  if (sel.dataset.dispatchWs) {
    const id = sel.dataset.dispatchWs
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, workspaceId: sel.value })
  } else if (sel.dataset.dispatchAgent) {
    const id = sel.dataset.dispatchAgent
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, agent: sel.value })
  }
})

todoListEl.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (!btn) return
  const action = btn.dataset.action
  const id = btn.dataset.id || ''

  if (action === 'open-hub-todos') {
    await openHub('todos')
    return
  }
  if (!id || !todos) return
  const item = todos.items.find((t) => t.id === id)
  if (!item) return

  if (action === 'todo-cycle-prio') {
    const nextPrio = (btn.dataset.priority || 'medium') as 'high' | 'medium' | 'low'
    const res = await orca.plugin.request('todo.update', { id, priority: nextPrio })
    if (res.snapshot) todos = res.snapshot
    renderTodoView()
  } else if (action === 'todo-toggle-done') {
    busyIds.add(id)
    renderTodoView()
    try {
      const nextStatus = item.status === 'done' ? 'todo' : 'done'
      const res = await orca.plugin.request('todo.update', { id, status: nextStatus })
      if (res.snapshot) todos = res.snapshot
      if (res.ok) pushToast(nextStatus === 'done' ? '已完成并记入今日日志' : '已重新打开待办', { tone: 'success' })
    } finally {
      busyIds.delete(id)
      renderTodoView()
    }
  } else if (action === 'todo-delete') {
    const res = await orca.plugin.request('todo.delete', { id })
    if (res.snapshot) todos = res.snapshot
    renderTodoView()
    if (res.ok) pushToast('已删除待办', { tone: 'neutral', ttlMs: 2000 })
  } else if (action === 'todo-dispatch-toggle') {
    openDispatchTodoId = openDispatchTodoId === id ? null : id
    renderTodoView()
  } else if (action === 'todo-dispatch-run') {
    const wsEl = todoListEl.querySelector<HTMLSelectElement>(`[data-dispatch-ws="${CSS.escape(id)}"]`)
    const agEl = todoListEl.querySelector<HTMLSelectElement>(`[data-dispatch-agent="${CSS.escape(id)}"]`)
    const workspaceId = wsEl?.value || item.workspaceId || todos.workspaces[0]?.id || ''
    const agent = agEl?.value || item.linkedAgent || todos.agents[0] || 'antigravity'
    if (!workspaceId) {
      pushToast('请先选择目标工作区', { tone: 'warning' })
      return
    }
    busyIds.add(id)
    renderTodoView()
    try {
      const res = await orca.plugin.request('todo.dispatch', { id, workspaceId, agent })
      if (res.snapshot) todos = res.snapshot
      if (res.ok) {
        openDispatchTodoId = null
        pushToast(res.message || '已派发给 Agent', { tone: 'success' })
      } else {
        pushToast(res.message || '派发失败', { tone: 'danger' })
      }
    } finally {
      busyIds.delete(id)
      renderTodoView()
    }
  }
})

// Live 1s duration tick for working cards without re-rendering the entire DOM.
window.setInterval(() => {
  if (activeMode !== 'review' || activeTab !== 'working' || document.hidden) return
  const now = Date.now()
  reviewListEl.querySelectorAll<HTMLElement>('[data-live-since]').forEach((el) => {
    const since = Number(el.dataset.liveSince)
    if (Number.isFinite(since) && since > 0) {
      el.textContent = `已运行 ${formatDuration(since, now)}`
    }
  })
}, 1000)

// --- Bootstrap & Subscriptions ---
function applyTheme(scheme: 'light' | 'dark'): void {
  document.documentElement.classList.toggle('dark', scheme === 'dark')
  document.documentElement.classList.toggle('light', scheme === 'light')
}

async function boot(): Promise<void> {
  // 1. Instant hydration from persisted view cache (~0.5ms).
  try {
    const cached = (await orca.storage.get(VIEW_CACHE_KEY)) as BoardSnapshot | null
    if (cached && Array.isArray(cached.cards)) {
      board = cached
      if (cached.settings.workspaceScope === 'focused' && cached.focusedWorkspace) {
        workspaceFilter = cached.focusedWorkspace
      }
      renderActiveMode()
    }
  } catch {
    // Ignore cache read error.
  }

  // 2. Subscribe to live worker pushes & theme changes.
  orca.on('theme', ({ colorScheme }) => applyTheme(colorScheme))

  orca.plugin.on('board.changed', (next: BoardSnapshot) => {
    board = next
    if (next.error) {
      pushToast(next.error, { tone: 'danger', replaceId: 'board-err', ttlMs: 6000 })
    } else {
      dismissToast('board-err')
    }
    if (activeMode === 'review') renderReviewView()
  })

  orca.plugin.on('worklog.changed', (next: WorklogSnapshot) => {
    worklog = next
    if (activeMode === 'worklog') renderWorklogView()
  })

  orca.plugin.on('todo.changed', (next: TodoSnapshot) => {
    todos = next
    if (activeMode === 'todos') renderTodoView()
  })

  document.addEventListener('visibilitychange', () => {
    void orca.plugin.request('panel.visibility', { visible: !document.hidden }).catch(() => undefined)
  })

  // 3. Initial live fetch.
  try {
    const snap = await orca.plugin.request('board.get', { refresh: false })
    board = snap
    if (snap.settings.workspaceScope === 'focused' && snap.focusedWorkspace && workspaceFilter === '__all__') {
      workspaceFilter = snap.focusedWorkspace
    }
    renderActiveMode()
  } catch (err) {
    pushToast(`初始化失败：${(err as Error).message}`, { tone: 'danger' })
  }

  void orca.plugin.request('panel.visibility', { visible: !document.hidden }).catch(() => undefined)
}

void boot()
