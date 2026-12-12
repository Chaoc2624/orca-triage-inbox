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
  compactMarkdownPreview,
  compactSnippet,
  computeTitleTooltipPosition,
  copyTextToClipboard,
  esc,
  formatClock,
  formatDayHeading,
  formatDuration,
  formatLocalDayString,
  formatMultiQuestionAnswer,
  formatRelativeTime,
  formatTodoDate,
  formatWorklogOrigin,
  odometerHtml,
  projectColorVar,
  renderInlineMarkdown,
  renderRetitlingTitleHtml,
  renderSimpleMarkdown,
  renderSmartTitleHtml,
  resolveWorkingAnimationPeriodMs,
  resolveWorkingDurationTier,
  stripLegacyTitlePrefix,
  summarizeTaskSteps,
  syncUnreadReviewState,
  todoPriorityLabel,
  todoStatusLabel,
  updateOdometerEl
} from './shared'
import {
  isCurrentCardOpenBlocked,
  renderCardOpenButton,
  renderWorkingCardOpenAttrs,
  resolveCurrentBoardCardId
} from './currentOpenGuard'
import {
  countReviewAndWorking,
  isReviewConsumingAction,
  shouldAutoSwitchFromEmptyReview
} from './reviewTabAutoSwitch'
import {
  isTaskStepsDefaultOpen,
  resolveTaskStepsExpanded,
  toggleTaskStepsOverride
} from './taskStepsState'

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
let showingArchivedDone = false
let localFocusedCardId: string | null = null

let board: BoardSnapshot | null = null
let worklog: WorklogSnapshot | null = null
let todos: TodoSnapshot | null = null

let worklogRange: WorklogRange = 'today'
let busyIds = new Set<string>()
let resumingIds = new Set<string>()
let retitlingIds = new Set<string>()
let seenReviewIds = new Set<string>()
let expandedDetailIds = new Set<string>()
let taskStepsOpenOverride = new Map<string, boolean>()
let collapsedContextIds = new Set<string>()
let expandedWlChildrenIds = new Set<string>()
let collapsedWorkingParentIds = new Set<string>()
let lastWorkingRenderSig = ''
let userPickedTabManually = false
let lastReviewCount: number | null = null
let lastReviewCountScopeKey: string | null = null
let pendingReviewConsume = false
let detailCache = new Map<string, { hash: string; text: string; loading?: boolean }>()
let openReplyCardId: string | null = null
let replyDrafts = new Map<string, string>()
let itemMultiSelections = new Map<string, Map<number, number>>()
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

// --- Toast Manager (fixed bottom-center, 0px layout shift) ---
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
        <span class="toast-dot" aria-hidden="true"></span>
        <span class="toast-text">${esc(t.text)}</span>
        ${
          t.actionLabel
            ? `<button class="btn btn-xs btn-solid-accent toast-action" type="button" data-toast-action="${esc(t.id)}">${esc(t.actionLabel)}</button>`
            : ''
        }
        <button class="btn btn-xs btn-ghost toast-close" type="button" data-toast-close="${esc(t.id)}" aria-label="关闭">×</button>
      </div>`
    )
    .join('')
}

// --- Filtering & Counts ---
function matchesCardFilter(c: ReviewCard, q: string): boolean {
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
    c.interruption?.label,
    c.interruption?.detail,
    c.itemContext,
    ...(c.itemQuestions?.map((iq) => iq.prompt) || [])
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return hay.includes(q)
}

function getFilteredCards(): ReviewCard[] {
  if (!board) return []
  const q = searchQuery.trim().toLowerCase()
  return board.cards.filter((c) => matchesCardFilter(c, q))
}

function getFilteredArchivedCards(): ReviewCard[] {
  if (!board?.archivedCards?.length) return []
  const q = searchQuery.trim().toLowerCase()
  return board.archivedCards.filter((c) => matchesCardFilter(c, q))
}

function syncObservedReviewCount(filtered: readonly ReviewCard[]): void {
  const { reviewCount } = countReviewAndWorking(filtered)
  lastReviewCount = reviewCount
  lastReviewCountScopeKey = workspaceFilter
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
  const reviewCards: ReviewCard[] = []
  let hasDecision = false
  for (const c of filtered) {
    counts[c.bucket] += 1
    if (c.bucket === 'review') {
      reviewCards.push(c)
      if (c.needsDecision || c.kind === 'item') hasDecision = true
    }
  }
  for (const key of ['review', 'working', 'snoozed', 'done'] as ReviewBucket[]) {
    const odoEl = odoContainers[key].querySelector<HTMLElement>('.odometer')
    updateOdometerEl(odoEl, counts[key])
  }
  odoContainers.review.classList.toggle('has-danger', hasDecision)

  const reviewTabBtn = document.querySelector<HTMLButtonElement>('.tab-btn[data-tab="review"]')
  const isViewingReviewTab = activeMode === 'review' && activeTab === 'review'
  const unread = syncUnreadReviewState(reviewCards, seenReviewIds, isViewingReviewTab)
  if (reviewTabBtn) {
    reviewTabBtn.classList.toggle('is-unread-review', unread.hasUnread)
    reviewTabBtn.classList.toggle('is-unread-danger', unread.hasUnread && unread.hasUnreadDanger)
  }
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

function getItemOptionSelection(card: ReviewCard, qIdx: number): number {
  const saved = itemMultiSelections.get(card.id)?.get(qIdx)
  if (typeof saved === 'number') return saved
  const q = card.itemQuestions?.[qIdx]
  if (q && typeof q.recommended === 'number' && q.recommended >= 0 && q.recommended < q.options.length) {
    return q.recommended
  }
  return -1
}

function renderNeedsYouCard(card: ReviewCard, currentId: string | null): string {
  const isCurrent = currentId === card.id
  const isNew = isRecentNew(card.id, 'review')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const ctxExpanded = !collapsedContextIds.has(card.id)
  const questions = card.itemQuestions ?? []
  const showReply = openReplyCardId === card.id

  const classes = ['card', 'is-danger']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')
  else if (isNew) classes.push('is-new')

  const rawContext = (card.itemContext || '').trim()
  const needsCtxToggle =
    rawContext.length > 72 || rawContext.includes('\n') || /\[[^\]]+\]\([^)]+\)|`[^`]+`/.test(rawContext)
  const contextBlock = rawContext
    ? `<div class="preview-box">
         ${
           ctxExpanded || !needsCtxToggle
             ? `<div class="preview-full md-body">${renderSimpleMarkdown(rawContext)}</div>`
             : `<div class="preview-text clamp">${esc(compactMarkdownPreview(rawContext, 130))}</div>`
         }
         ${
           needsCtxToggle
             ? `<div class="preview-actions">
                  <button class="btn btn-xs btn-ghost" type="button" data-action="toggle-ctx" data-id="${esc(card.id)}">
                    ${ctxExpanded ? '收起背景' : '展开背景'}
                  </button>
                </div>`
             : ''
         }
       </div>`
    : ''

  let questionsHtml = ''
  if (questions.length === 1) {
    const q = questions[0]
    const optionsHtml =
      q.options.length > 0
        ? `<div class="option-list">
            ${q.options
              .map((opt, idx) => {
                const isRec = q.recommended === idx
                return `
                  <button
                    class="btn option-btn${isRec ? ' is-recommended' : ''}"
                    type="button"
                    data-action="answer-option"
                    data-id="${esc(card.id)}"
                    data-answer="${esc(opt.label)}"
                    ${busy ? 'disabled' : ''}
                  >
                    <span class="option-btn-text">${renderInlineMarkdown(opt.label)}</span>
                    ${isRec ? '<span class="md-rec-badge">推荐</span>' : ''}
                  </button>
                  ${opt.detail ? `<div class="option-detail">${renderInlineMarkdown(opt.detail)}</div>` : ''}`
              })
              .join('')}
          </div>`
        : ''
    questionsHtml = `
      <div class="question-block">
        <div class="question-prompt md-body">${renderSimpleMarkdown(q.prompt)}</div>
        ${optionsHtml}
      </div>`
  } else if (questions.length > 1) {
    let answeredCount = 0
    const blocksHtml = questions
      .map((q, qIdx) => {
        const selectedIdx = getItemOptionSelection(card, qIdx)
        if (selectedIdx >= 0 && q.options[selectedIdx]) answeredCount += 1
        const optsHtml =
          q.options.length > 0
            ? `<div class="option-list">
                ${q.options
                  .map((opt, oIdx) => {
                    const isRec = q.recommended === oIdx
                    const isSel = selectedIdx === oIdx
                    return `
                      <button
                        class="option-choice${isSel ? ' is-selected' : ''}${isRec ? ' is-recommended' : ''}"
                        type="button"
                        data-action="select-item-option"
                        data-id="${esc(card.id)}"
                        data-q-idx="${qIdx}"
                        data-o-idx="${oIdx}"
                        ${busy ? 'disabled' : ''}
                      >
                        <span class="option-radio" aria-hidden="true"></span>
                        <span class="option-choice-body">
                          <span class="option-choice-label">${renderInlineMarkdown(opt.label)}</span>
                          ${opt.detail ? `<span class="option-choice-detail">${renderInlineMarkdown(opt.detail)}</span>` : ''}
                        </span>
                        ${isRec ? '<span class="md-rec-badge">推荐</span>' : ''}
                      </button>`
                  })
                  .join('')}
              </div>`
            : ''
        return `
          <div class="question-block">
            <div class="question-block-head">
              <span class="question-num">${qIdx + 1}</span>
              <div class="question-prompt md-body">${renderSimpleMarkdown(q.prompt)}</div>
            </div>
            ${optsHtml}
          </div>`
      })
      .join('')
    const hasAnyOptions = questions.some((q) => q.options.length > 0)
    const submitBar = hasAnyOptions
      ? `<div class="multi-submit-row">
           <button
             class="btn btn-solid-success"
             style="width:100%;"
             type="button"
             data-action="submit-item-selections"
             data-id="${esc(card.id)}"
             ${busy || answeredCount === 0 ? 'disabled' : ''}
           >${busy ? '提交中…' : `确认拍板（已选 ${answeredCount}/${questions.length} 项）`}</button>
         </div>`
      : ''
    questionsHtml = `<div class="question-stack">${blocksHtml}${submitBar}</div>`
  }

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}">
      <div class="card-head">
        <div class="card-title wrap" aria-label="${esc(card.title)}">${esc(card.title)}</div>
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
      ${renderTaskStepsBlock(card)}
      ${contextBlock}
      ${questionsHtml}
      ${
        showReply
          ? renderReplyComposer(card.id, '输入你的拍板决定或补充要求…', 'submit-item-answer', '提交拍板')
          : `<div class="btn-row">
              <div class="btn-grid cols-2">
                <button class="btn" type="button" data-action="open-reply" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>自定义回复</button>
                ${renderCardOpenButton(card.id, '查看对话', { isCurrent, busy })}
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
      : `<div class="preview-full md-body">${renderSimpleMarkdown(detailEntry?.text || card.replyPreview)}</div>`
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

function renderChevronSvg(expanded: boolean, extraClass = ''): string {
  const cls = `chevron-icon${expanded ? ' is-expanded' : ''}${extraClass ? ` ${extraClass}` : ''}`
  return `<svg class="${cls}" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.25 5.25 7 9l3.75-3.75" /></svg>`
}

function renderTaskStepStatusIcon(status: string): string {
  if (status === 'done') {
    return `<svg class="task-step-ico is-done" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.2 7.3 5.8 9.9 10.8 4.4" /></svg>`
  }
  if (status === 'in_progress') {
    return `<svg class="task-step-ico is-in_progress" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="4.6" class="ring" /><circle cx="7" cy="7" r="2.1" class="core" /></svg>`
  }
  if (status === 'failed') {
    return `<svg class="task-step-ico is-failed" viewBox="0 0 14 14" aria-hidden="true"><path d="M4.2 4.2 9.8 9.8M9.8 4.2 4.2 9.8" /></svg>`
  }
  if (status === 'skipped') {
    return `<svg class="task-step-ico is-skipped" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.8 7h6.4" /></svg>`
  }
  return `<svg class="task-step-ico is-pending" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="4.3" /></svg>`
}

function renderTaskStepsBlock(card: ReviewCard): string {
  const steps = card.taskSteps
  const summary = summarizeTaskSteps(steps)
  if (!summary || !steps) return ''

  const defaultOpen = isTaskStepsDefaultOpen(card)
  const isExpanded = resolveTaskStepsExpanded(card.id, defaultOpen, taskStepsOpenOverride)
  const stateClass = summary.hasFailed ? ' is-has-failed' : summary.allDone ? ' is-all-done' : ''
  const currentTitleHtml = summary.currentStep
    ? `<span class="task-steps-current">${esc(summary.currentStep.title)}</span>`
    : ''
  const trackClass = summary.currentStep ? 'task-steps-track is-compact' : 'task-steps-track'

  const listHtml = isExpanded
    ? `<ul class="task-steps-list" role="list">
        ${steps
          .map(
            (st) =>
              `<li class="task-step-row is-${esc(st.status)}">${renderTaskStepStatusIcon(st.status)}<span class="task-step-title">${esc(st.title)}</span></li>`
          )
          .join('')}
      </ul>`
    : ''

  return `
    <div class="task-steps-box${stateClass}${isExpanded ? ' is-expanded' : ''}">
      <button
        class="task-steps-toggle"
        type="button"
        data-action="toggle-steps"
        data-id="${esc(card.id)}"
        data-default-open="${defaultOpen ? 'true' : 'false'}"
        aria-expanded="${isExpanded}"
      >
        <span class="task-steps-head">
          <svg class="task-steps-ico" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.2 4.2h1.6M5.5 4.2h6.3M2.2 7h1.6M5.5 7h6.3M2.2 9.8h1.6M5.5 9.8h6.3" /></svg>
          <span class="task-steps-count">任务 <span class="task-steps-num">${summary.done}/${summary.total}</span></span>
        </span>
        ${currentTitleHtml}
        <span class="task-steps-right">
          <span class="${trackClass}" aria-hidden="true"><span class="task-steps-fill" style="width:${summary.percent}%"></span></span>
          ${renderChevronSvg(isExpanded, 'task-steps-chevron')}
        </span>
      </button>
      ${listHtml}
    </div>`
}

function renderCardTitleEl(
  card: ReviewCard,
  timestampMs: number,
  opts?: { skipTime?: boolean }
): string {
  if (retitlingIds.has(card.id)) {
    return `<div class="card-title is-retitling" aria-label="正在提炼标题">${renderRetitlingTitleHtml(card.title, timestampMs, opts)}</div>`
  }
  const fullTitle = stripLegacyTitlePrefix(card.title) || card.title || '未命名对话'
  return `<div class="card-title" data-full-title="${esc(fullTitle)}" aria-label="${esc(fullTitle)}">${renderSmartTitleHtml(card.title, timestampMs, opts)}</div>`
}

function renderRetitleBtn(card: ReviewCard, busy: boolean): string {
  if (card.kind === 'item' || card.isHomeChat || /^(?:主聊天|Home)$/i.test(card.title || '')) return ''
  const isRetitling = retitlingIds.has(card.id)
  const label = isRetitling ? '正在提炼标题…' : '用 AI 重新生成标题'
  return `<button class="icon-btn${isRetitling ? ' is-retitling' : ''}" style="width:20px;height:20px;" type="button" data-action="retitle" data-id="${esc(card.id)}" title="${esc(label)}" aria-label="${esc(label)}" ${busy || isRetitling ? 'disabled' : ''}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 9.1 5.6 12.5 6.7 9.1 7.8 8 11.2 6.9 7.8 3.5 6.7 6.9 5.6Z" /><path d="M12.5 10.5l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5Z" /></svg></button>`
}

function renderPendingQuestionsBlock(card: ReviewCard, compact: boolean, isCurrent: boolean): string {
  const qs = card.pendingQuestions
  if (!card.needsDecision || !qs || qs.length === 0) return ''

  if (compact) {
    const first = qs[0]
    const extra = qs.length > 1 ? `（共 ${qs.length} 题）` : ''
    if (isCurrent) {
      return `<div class="pending-q-compact is-current-static">待选：${esc(compactSnippet(first.prompt, 54))}${extra}</div>`
    }
    return `<div class="pending-q-compact" data-action="open" data-id="${esc(card.id)}" role="button" tabindex="0">待选：${esc(compactSnippet(first.prompt, 54))}${extra}</div>`
  }

  const blocks = qs
    .map((q, qIdx) => {
      const optsHtml =
        q.options.length > 0
          ? `<div class="pending-q-opts">
              ${q.options
                .map((opt, oIdx) => {
                  const isRec = q.recommended === oIdx
                  return `
                    <button
                      class="pending-q-opt${isRec ? ' is-rec' : ''}"
                      type="button"
                      data-action="open"
                      data-id="${esc(card.id)}"
                      ${isCurrent ? 'disabled aria-disabled="true"' : 'title="点击前往原对话窗口选择"'}
                    >
                      <span class="pending-q-opt-num">${oIdx + 1}</span>
                      <span class="pending-q-opt-body">
                        <span class="pending-q-opt-label">${renderInlineMarkdown(opt.label)}</span>
                        ${opt.detail ? `<span class="pending-q-opt-detail">${renderInlineMarkdown(opt.detail)}</span>` : ''}
                      </span>
                      ${isRec ? '<span class="md-rec-badge">推荐</span>' : ''}
                    </button>`
                })
                .join('')}
            </div>`
          : ''

      const head =
        qs.length > 1
          ? `<div class="question-block-head">
               <span class="question-num">${qIdx + 1}</span>
               <div class="question-prompt md-body">${renderSimpleMarkdown(q.prompt)}</div>
             </div>`
          : `<div class="question-prompt md-body">${renderSimpleMarkdown(q.prompt)}</div>`

      return `<div class="question-block pending-q-block">${head}${optsHtml}</div>`
    })
    .join('')

  return `
    <div class="question-stack pending-q-stack">
      ${blocks}
      <div class="pending-q-hint">${isCurrent ? '已在当前窗口，请直接在对话弹窗中点击提交' : '对话弹窗需在原窗口点击提交，点任意项可直达'}</div>
    </div>`
}

function renderInterruptionBadge(card: ReviewCard): string {
  const info = card.interruption
  if (!info || card.bucket === 'working') return ''
  const toneClass = info.kind === 'quota' || info.kind === 'failed' ? 'badge-danger' : 'badge-warning'
  const tipAttr = info.detail ? ` title="${esc(info.detail)}"` : ''
  return `<span class="badge ${toneClass}"${tipAttr}>⚠ ${esc(info.label)}</span>`
}

function renderResumeButton(card: ReviewCard, busy: boolean): string {
  const isResuming = resumingIds.has(card.id)
  return `<button class="btn btn-solid-resume" type="button" data-action="resume" data-id="${esc(card.id)}" ${busy || isResuming ? 'disabled' : ''}>${
    isResuming
      ? '继续中…'
      : `<svg class="resume-ico" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 2.2 9.6 6 3 9.8Z" /></svg>继续`
  }</button>`
}

function renderReviewCard(card: ReviewCard, currentId: string | null): string {
  if (card.kind === 'item') return renderNeedsYouCard(card, currentId)

  const isCurrent = currentId === card.id
  const isNew = isRecentNew(card.id, 'review')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const showReply = openReplyCardId === card.id
  const promptText = cleanCardPrompt(card.promptPreview)
  const hasPendingQuestions = Boolean(card.needsDecision && card.pendingQuestions && card.pendingQuestions.length > 0)
  const hasInterruption = Boolean(card.interruption && !card.needsDecision)

  const classes = ['card']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')
  else if (card.needsDecision) classes.push('is-danger')
  else if (hasInterruption) {
    classes.push(
      card.interruption!.kind === 'quota' || card.interruption!.kind === 'failed' ? 'is-danger' : 'is-interrupted'
    )
  } else if (isNew) classes.push('is-new')

  const pendingQuestionsBlock = hasPendingQuestions ? renderPendingQuestionsBlock(card, compact, isCurrent) : ''
  const previewBlock = hasPendingQuestions ? '' : renderReplyPreviewBlock(card, compact)

  const actionsHtml = hasPendingQuestions
    ? `<div class="btn-row">
         <div class="btn-grid cols-1">
           ${renderCardOpenButton(card.id, '去对话选择回答 →', { isCurrent, busy, extraClass: 'btn-solid-danger' })}
         </div>
       </div>`
    : card.needsDecision
      ? `<div class="btn-row">
           <div class="btn-grid cols-2">
             ${renderCardOpenButton(card.id, '去处理', { isCurrent, busy, extraClass: 'btn-solid-danger' })}
             <button class="btn" type="button" data-action="open-reply" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>快速回复</button>
           </div>
         </div>`
      : hasInterruption
        ? `<div class="btn-row">
             <div class="btn-grid cols-3">
               ${renderResumeButton(card, busy)}
               ${renderCardOpenButton(card.id, '查看', { isCurrent, busy, extraClass: 'btn-soft-accent' })}
               <button class="btn" type="button" data-action="complete" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>✓ 完成</button>
             </div>
             <button class="icon-btn" type="button" data-action="open-reply" data-id="${esc(card.id)}" title="回复" aria-label="回复" ${busy ? 'disabled' : ''}>
               <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h10a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.8L3.5 14v-2.3H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" /></svg>
             </button>
           </div>`
        : `<div class="btn-row">
             <div class="btn-grid cols-3">
               <button class="btn btn-solid-success" type="button" data-action="complete" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>✓ 完成</button>
               ${renderCardOpenButton(card.id, '查看', { isCurrent, busy, extraClass: 'btn-soft-accent' })}
               <button class="btn" type="button" data-action="open-reply" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>回复</button>
             </div>
             <button class="icon-btn" type="button" data-action="snooze" data-id="${esc(card.id)}" title="暂缓" aria-label="暂缓" ${busy ? 'disabled' : ''}>
               <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4v8M10 4v8" /></svg>
             </button>
           </div>`

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}">
      <div class="card-head">
        ${renderCardTitleEl(card, card.reviewSinceAt || card.updatedAt)}
        <div class="card-tags">
          ${card.needsDecision ? `<span class="badge badge-danger"><i class="dot"></i>待你拍板</span>` : renderInterruptionBadge(card)}
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          ${isNew ? `<span class="badge badge-warning">新</span>` : ''}
          ${renderRetitleBtn(card, busy)}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time">${esc(formatRelativeTime(card.reviewSinceAt || card.updatedAt))}</span>
      </div>
      ${renderTaskStepsBlock(card)}
      ${!compact && !hasPendingQuestions && promptText ? `<div class="card-prompt">问：${esc(compactSnippet(promptText, 76))}</div>` : ''}
      ${pendingQuestionsBlock}
      ${previewBlock}
      ${showReply && !hasPendingQuestions ? renderReplyComposer(card.id, '直接向该对话发送追问或指令…', 'submit-reply', '发送') : actionsHtml}
    </article>`
}

function pickSmartReviewTab(cards: readonly ReviewCard[]): ReviewBucket {
  let review = 0
  let working = 0
  let done = 0
  for (const c of cards) {
    if (c.bucket === 'review') review += 1
    else if (c.bucket === 'working') working += 1
    else if (c.bucket === 'done') done += 1
  }
  if (review > 0) return 'review'
  if (working > 0) return 'working'
  if (done > 0) return 'done'
  return 'review'
}

function renderWorkingCard(
  card: ReviewCard,
  currentId: string | null,
  subtaskGlyph: '├' | '└' | null,
  workingChildCount: number
): string {
  const isCurrent = currentId === card.id
  const isNew = isRecentNew(card.id, 'working')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const isSubtask = Boolean(subtaskGlyph)
  const promptText = cleanCardPrompt(card.promptPreview)
  const sinceMs = card.workingSinceAt || card.updatedAt
  const isWaitingOnly = card.workingPhase === 'waiting_children' || (card.waitingForChildren && card.rawState !== 'working')
  const isActuallyRunning = card.rawState === 'working' && !isWaitingOnly
  const durationTier = isActuallyRunning
    ? resolveWorkingDurationTier(sinceMs > 0 ? Math.max(0, Date.now() - sinceMs) : 0)
    : null

  const classes = isCurrent ? ['card'] : ['card', 'is-clickable']
  if (compact) classes.push('compact')
  if (isSubtask) classes.push('is-subtask')
  if (isCurrent) classes.push('is-current')
  else if (isNew) classes.push('is-new')
  if (isActuallyRunning) {
    classes.push('is-running-beam')
  }
  if (busy) classes.push('is-busy')

  const livePhaseTag = isWaitingOnly
    ? `<span class="badge badge-warning"><i class="dot"></i>等 ${Math.max(1, card.activeChildCount)} 子任务</span>`
    : `<span class="badge badge-running"><i class="dot"></i>运行中</span>`

  const statusTag = isSubtask
    ? `<span class="badge badge-neutral">子任务</span>${livePhaseTag}`
    : card.delegatedReviewerName && !isActuallyRunning
      ? `<span class="badge badge-neutral">交上游审</span>`
      : livePhaseTag

  let navBtnHtml = ''
  let navInlineBtnHtml = ''
  if (workingChildCount > 0) {
    const isCollapsed = collapsedWorkingParentIds.has(card.id)
    const countSuffix = workingChildCount > 1 ? ` (${workingChildCount})` : ''
    const chevron = renderChevronSvg(!isCollapsed)
    const label = isCollapsed ? '展开子任务' : '收起子任务'
    navBtnHtml = `<button class="btn btn-xs btn-nav-chip" type="button" data-action="toggle-working-children" data-id="${esc(card.id)}" aria-expanded="${!isCollapsed}" aria-label="${label}"><span>子任务${countSuffix}</span>${chevron}</button>`
    navInlineBtnHtml = `<button class="btn btn-xs btn-nav-chip preview-inline-btn" type="button" data-action="toggle-working-children" data-id="${esc(card.id)}" aria-expanded="${!isCollapsed}" aria-label="${label}"><span>子任务${countSuffix}</span>${chevron}</button>`
  }

  let promptAndNavHtml = ''
  if (promptText) {
    if (compact) {
      promptAndNavHtml = navBtnHtml
        ? `<div class="card-prompt-row"><div class="card-prompt">任务：${esc(compactSnippet(promptText, 84))}</div>${navBtnHtml}</div>`
        : `<div class="card-prompt">任务：${esc(compactSnippet(promptText, 84))}</div>`
    } else if (navInlineBtnHtml) {
      promptAndNavHtml = `
        <div class="preview-box has-inline-action">
          <div class="preview-float-wrap">
            <div class="preview-float-text">${navInlineBtnHtml}任务：${esc(compactSnippet(promptText, 180))}</div>
          </div>
        </div>`
    } else {
      promptAndNavHtml = `<div class="preview-box"><div class="preview-text clamp-3">任务：${esc(compactSnippet(promptText, 180))}</div></div>`
    }
  } else if (navBtnHtml) {
    promptAndNavHtml = `<div class="btn-row" style="justify-content: flex-end;">${navBtnHtml}</div>`
  }

  const cardHtml = `
    <article class="${classes.join(' ')}"${durationTier ? ` data-duration-tier="${durationTier}"` : ''} data-card-id="${esc(card.id)}"${renderWorkingCardOpenAttrs(card.id, isCurrent)}>
      <div class="card-head">
        ${renderCardTitleEl(card, sinceMs, { skipTime: isSubtask })}
        <div class="card-tags">
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          ${statusTag}
          ${!isSubtask ? renderRetitleBtn(card, busy) : ''}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time" data-live-since="${sinceMs}"></span>
      </div>
      ${renderTaskStepsBlock(card)}
      ${promptAndNavHtml}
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
        ${renderCardTitleEl(card, card.updatedAt)}
        <div class="card-tags">
          ${renderInterruptionBadge(card)}
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          <span class="badge badge-neutral">暂缓</span>
          ${renderRetitleBtn(card, busy)}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time">${esc(snoozeDesc)}</span>
      </div>
      ${renderTaskStepsBlock(card)}
      ${!compact && promptText ? `<div class="card-prompt">问：${esc(compactSnippet(promptText, 76))}</div>` : ''}
      ${previewBlock}
      <div class="btn-row">
        <div class="btn-grid ${card.interruption ? 'cols-3' : 'cols-2'}">
          ${card.interruption ? renderResumeButton(card, busy) : ''}
          <button class="btn" type="button" data-action="unsnooze" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>唤醒</button>
          ${renderCardOpenButton(card.id, '查看', { isCurrent, busy })}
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
        ${renderCardTitleEl(card, card.completedAt || card.updatedAt)}
        <div class="card-tags">
          ${renderInterruptionBadge(card)}
          ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
          ${renderRetitleBtn(card, busy)}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        <span class="card-time">${esc(formatRelativeTime(card.completedAt || card.updatedAt))}</span>
      </div>
      ${renderTaskStepsBlock(card)}
      ${!compact && promptText ? `<div class="card-prompt">问：${esc(compactSnippet(promptText, 76))}</div>` : ''}
      ${previewBlock}
      <div class="btn-row">
        <div class="btn-grid ${card.interruption ? 'cols-3' : 'cols-2'}">
          ${card.interruption ? renderResumeButton(card, busy) : ''}
          ${renderCardOpenButton(card.id, '查看', { isCurrent, busy })}
          <button class="btn" type="button" data-action="reopen" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>${card.interruption ? '回待审' : '移回待审'}</button>
        </div>
        <button class="btn btn-ghost btn-archive" type="button" data-action="archive" data-id="${esc(card.id)}" title="归档清理，有新消息时自动恢复" ${busy ? 'disabled' : ''}>归档</button>
      </div>
    </article>`
}

function renderArchivedCardsList(archivedCards: readonly ReviewCard[], currentId: string | null): string {
  if (archivedCards.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-title">暂无已归档对话</div>
        <div class="empty-desc">在已完成卡片上点击「归档」，可将旧对话收纳到这里；随时可还原。</div>
        <button class="btn btn-xs" type="button" data-action="toggle-archived" style="margin-top:8px;">返回已完成</button>
      </div>`
  }
  return `<div class="archived-list">
    ${archivedCards
      .map((card) => {
        const isCurrent = currentId === card.id
        const busy = busyIds.has(card.id)
        const cleanTitle = stripLegacyTitlePrefix(card.title) || card.title || '未命名对话'
        const timeText = formatRelativeTime(card.archivedAt || card.completedAt || card.updatedAt)
        return `
          <article class="archived-item${isCurrent ? ' is-current' : ''}" data-card-id="${esc(card.id)}">
            <div class="archived-item-head">
              <div class="archived-title" data-full-title="${esc(cleanTitle)}" aria-label="${esc(cleanTitle)}">${esc(cleanTitle)}</div>
              ${isCurrent ? `<span class="badge badge-success"><i class="dot"></i>当前</span>` : ''}
              <span class="card-time">${esc(timeText)}</span>
            </div>
            ${renderTaskStepsBlock(card)}
            <div class="archived-item-foot">
              <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
              <div class="archived-item-actions">
                <button class="btn btn-xs btn-ghost" type="button" data-action="unarchive" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>还原</button>
                ${renderCardOpenButton(card.id, '查看', { isCurrent, busy, extraClass: 'btn-xs btn-ghost' })}
              </div>
            </div>
          </article>`
      })
      .join('')}
  </div>`
}

function syncWorkingBeamPhase(el: HTMLElement, nowPerf = performance.now()): void {
  const period = resolveWorkingAnimationPeriodMs(el.dataset.durationTier, el.classList.contains('is-subtask'))
  el.style.setProperty('--beam-delay', `${(-(nowPerf % period)).toFixed(1)}ms`)
}

function refreshLiveWorkingDurations(): void {
  const now = Date.now()
  reviewListEl.querySelectorAll<HTMLElement>('[data-live-since]').forEach((el) => {
    const since = Number(el.dataset.liveSince)
    if (Number.isFinite(since) && since > 0) {
      const nextText = `已运行 ${formatDuration(since, now)}`
      if (el.textContent !== nextText) {
        el.textContent = nextText
      }
      const beamCard = el.closest<HTMLElement>('.card.is-running-beam')
      if (beamCard) {
        const nextTier = resolveWorkingDurationTier(Math.max(0, now - since))
        if (beamCard.dataset.durationTier !== nextTier) {
          beamCard.dataset.durationTier = nextTier
          syncWorkingBeamPhase(beamCard)
        }
      }
    }
  })
}

function renderReviewView(): void {
  if (!board) {
    lastWorkingRenderSig = ''
    reviewListEl.innerHTML = `<div class="empty-state"><div class="empty-title">正在同步工作区会话…</div></div>`
    return
  }

  syncWorkspaceSelect()
  const filtered = getFilteredCards()
  const { reviewCount, workingCount } = countReviewAndWorking(filtered)
  const workspaceFilterChanged = lastReviewCountScopeKey !== null && lastReviewCountScopeKey !== workspaceFilter
  const consumedReviewAction = pendingReviewConsume
  pendingReviewConsume = false
  if (
    shouldAutoSwitchFromEmptyReview({
      activeMode,
      activeTab,
      searchQuery,
      prevReviewCount: workspaceFilterChanged ? null : lastReviewCount,
      nextReviewCount: reviewCount,
      workingCount,
      justConsumedReviewAction: consumedReviewAction,
      workspaceFilterChanged
    })
  ) {
    activeTab = 'working'
  }
  lastReviewCount = reviewCount
  lastReviewCountScopeKey = workspaceFilter
  updateTabOdometers(filtered)

  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    const isAct = btn.dataset.tab === activeTab
    btn.classList.toggle('active', isAct)
    btn.setAttribute('aria-selected', String(isAct))
  })

  const currentId = resolveCurrentBoardCardId(board, localFocusedCardId)

  const bucketCards = filtered.filter((c) => c.bucket === activeTab)
  const filteredArchived = activeTab === 'done' ? getFilteredArchivedCards() : []
  if (activeTab !== 'done' && bucketCards.length === 0) {
    const emptyMap: Record<ReviewBucket, { title: string; desc: string }> = {
      review: { title: '当前没有待审事项', desc: 'Agent 回复完毕或出现 Needs you 拍板事项时会自动置顶显示。' },
      working: { title: '暂无运行中的对话', desc: '正在执行的任务或等待子任务收尾的对话会实时显示在这里。' },
      snoozed: { title: '暂无暂缓对话', desc: '被暂缓的对话会在有新回复或到达提醒时间时自动回到待审。' },
      done: { title: '暂无已完成记录', desc: '审查确认完成的对话会归档于此，也可随时移回待审。' }
    }
    const info = emptyMap[activeTab]
    lastWorkingRenderSig = ''
    reviewListEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">${info.title}</div>
        <div class="empty-desc">${info.desc}</div>
      </div>`
    return
  }

  if (activeTab === 'review') {
    lastWorkingRenderSig = ''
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
    const workingIds = new Set(bucketCards.map((c) => c.id))
    const childCountByParent = new Map<string, number>()
    for (const c of bucketCards) {
      if (c.parentSessionId && workingIds.has(c.parentSessionId)) {
        childCountByParent.set(c.parentSessionId, (childCountByParent.get(c.parentSessionId) ?? 0) + 1)
      }
    }
    const hasCoop = childCountByParent.size > 0 || bucketCards.some((c) => c.waitingForChildren)
    const subbar = `
      <div class="subbar">
        <span>共 ${bucketCards.length} 条正在执行</span>
        ${hasCoop ? '<span>含子任务协作</span>' : ''}
      </div>`

    const visibleWorking = bucketCards.filter(
      (c) => !(c.parentSessionId && workingIds.has(c.parentSessionId) && collapsedWorkingParentIds.has(c.parentSessionId))
    )

    const cardsHtml = visibleWorking
      .map((card, idx) => {
        const isChildInWorking = Boolean(card.parentSessionId && workingIds.has(card.parentSessionId))
        let glyph: '├' | '└' | null = null
        if (isChildInWorking) {
          const nextCard = visibleWorking[idx + 1]
          const nextSameParent = Boolean(nextCard && nextCard.parentSessionId === card.parentSessionId)
          glyph = nextSameParent ? '├' : '└'
        }
        return renderWorkingCard(card, currentId, glyph, childCountByParent.get(card.id) ?? 0)
      })
      .join('')
    const nextWorkingHtml = subbar + cardsHtml
    if (nextWorkingHtml !== lastWorkingRenderSig) {
      lastWorkingRenderSig = nextWorkingHtml
      reviewListEl.innerHTML = nextWorkingHtml
      // Lock active parent dot pulses & subtask sheen sweeps to the monotonic wall clock so DOM rebuilds stay phase-continuous.
      const nowPerf = performance.now()
      reviewListEl.querySelectorAll<HTMLElement>('.card.is-running-beam').forEach((el) => {
        syncWorkingBeamPhase(el, nowPerf)
      })
    }
    refreshLiveWorkingDurations()
    return
  }

  if (activeTab === 'snoozed') {
    lastWorkingRenderSig = ''
    const subbar = `<div class="subbar"><span>共 ${bucketCards.length} 条已暂缓</span></div>`
    reviewListEl.innerHTML = subbar + bucketCards.map((c) => renderSnoozedCard(c, currentId)).join('')
    return
  }

  lastWorkingRenderSig = ''
  const archivedCount = filteredArchived.length
  const archiveIcon = `<svg class="subbar-toggle-ico" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 3.2h10v2.2H2zM3 5.4v5.6a.8.8 0 0 0 .8.8h6.4a.8.8 0 0 0 .8-.8V5.4M5.6 7.8h2.8" /></svg>`
  const archivedToggleBtn = showingArchivedDone
    ? `<button class="subbar-toggle is-active" type="button" data-action="toggle-archived" aria-pressed="true" title="点击返回已完成列表">${archiveIcon}<span>已归档 <span class="subbar-toggle-num">${archivedCount}</span></span></button>`
    : `<button class="subbar-toggle${archivedCount === 0 ? ' is-muted' : ''}" type="button" data-action="toggle-archived" aria-pressed="false" title="查看已归档对话">${archiveIcon}<span>已归档 <span class="subbar-toggle-num">${archivedCount}</span></span></button>`

  if (showingArchivedDone) {
    const subbar = `
      <div class="subbar">
        <span>共 ${archivedCount} 条已归档</span>
        ${archivedToggleBtn}
      </div>`
    reviewListEl.innerHTML = subbar + renderArchivedCardsList(filteredArchived, currentId)
    return
  }

  const subbar = `
    <div class="subbar">
      <span>共 ${bucketCards.length} 条已完成</span>
      ${archivedToggleBtn}
    </div>`
  if (bucketCards.length === 0) {
    const desc =
      archivedCount > 0
        ? `当前已完成列表已清空，可在右上角点击「已归档 ${archivedCount}」查看或还原。`
        : '审查确认完成的对话会归档于此，也可随时移回待审。'
    reviewListEl.innerHTML =
      subbar +
      `<div class="empty-state">
        <div class="empty-title">暂无已完成记录</div>
        <div class="empty-desc">${desc}</div>
      </div>`
    return
  }
  const visibleDone = bucketCards.slice(0, doneLimit)
  const hasMore = bucketCards.length > visibleDone.length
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
          const children = e.children || []
          const subExpanded = expandedWlChildrenIds.has(e.id)
          const subAgents = [...new Set(children.map((c) => agentLabel(c.agent)))].slice(0, 2).join(' / ')
          const subBlockHtml =
            children.length > 0
              ? `
                <div class="wl-sub-block">
                  <button class="wl-sub-toggle" type="button" data-action="wl-toggle-children" data-id="${esc(e.id)}">
                    <span>↳ 含 ${children.length} 条子任务${subAgents ? ` · ${esc(subAgents)}` : ''}</span>
                    <span>${subExpanded ? '收起 ▴' : '展开 ▾'}</span>
                  </button>
                  ${
                    subExpanded
                      ? `<div class="wl-sub-list">
                          ${children
                            .map((ch, idx) => {
                              const glyph = idx === children.length - 1 ? '└' : '├'
                              return `
                                <div class="wl-sub-item">
                                  <span class="wl-sub-glyph">${glyph}</span>
                                  <div class="wl-sub-body">
                                    <div class="wl-sub-head">
                                      <span>${esc(formatClock(ch.at))} · ${esc(agentLabel(ch.agent))}${ch.branch && ch.branch !== 'HEAD' ? ` · ${esc(ch.branch)}` : ''}</span>
                                      <button class="btn btn-xs btn-ghost" style="height:18px;padding:0 4px;" type="button" data-action="wl-open" data-id="${esc(ch.id)}">打开</button>
                                    </div>
                                    <div class="wl-sub-title" data-full-title="${esc(ch.title)}" aria-label="${esc(ch.title)}">${esc(ch.title)}</div>
                                  </div>
                                </div>`
                            })
                            .join('')}
                        </div>`
                      : ''
                  }
                </div>`
              : ''
          return `
            <div class="wl-row">
              <div class="wl-rail">
                <span class="wl-time">${esc(formatClock(e.at))}</span>
                <span class="wl-node" style="background:${color}"></span>
              </div>
              <div class="wl-card-wrap">
                <article class="worklog-item">
                  <div class="card-head">
                    <span class="proj-pill">${esc(formatWorklogOrigin(e))}</span>
                    ${kindBadge}
                  </div>
                  <div class="card-title wrap">${esc(stripLegacyTitlePrefix(e.title) || e.title)}</div>
                  ${e.summary ? `<div class="preview-text clamp">${esc(e.summary)}</div>` : ''}
                  ${commitsHtml}
                  ${subBlockHtml}
                  <div class="btn-row" style="justify-content: flex-end;">
                    <button class="btn btn-xs btn-ghost" type="button" data-action="wl-open" data-id="${esc(e.id)}">打开会话 →</button>
                  </div>
                </article>
              </div>
            </div>`
        })
        .join('')
      return `
        <section class="wl-day-group">
          <div class="wl-day-sticky">
            <span>${esc(formatDayHeading(date))}</span>
            <span class="wl-day-sticky-count">${list.length} 条</span>
          </div>
          <div class="wl-group">${itemsHtml}</div>
        </section>`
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
async function openHub(preferredView: 'worklog' | 'summary' | 'todos', summaryRange?: string): Promise<void> {
  try {
    await orca.storage.set(HUB_VIEW_PREF_KEY, preferredView)
    if (summaryRange) {
      await orca.storage.set('hub-preferred-summary-range-v1', summaryRange)
    }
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
  successToast?: string,
  options?: { consumeReviewAction?: boolean }
): Promise<void> {
  if (busyIds.has(cardId)) return
  const startedOnReviewTab = activeMode === 'review' && activeTab === 'review'
  busyIds.add(cardId)
  renderReviewView()
  try {
    const res = await fn()
    if (res.snapshot) board = res.snapshot
    if (res.ok && startedOnReviewTab && options?.consumeReviewAction) {
      pendingReviewConsume = true
    }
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

async function handleResumeCard(cardId: string): Promise<void> {
  if (busyIds.has(cardId) || resumingIds.has(cardId)) return
  const startedOnReviewTab = activeMode === 'review' && activeTab === 'review'
  busyIds.add(cardId)
  resumingIds.add(cardId)
  renderReviewView()
  try {
    const res = await orca.plugin.request('card.resume', { id: cardId })
    if (res.snapshot) board = res.snapshot
    if (!res.ok) {
      pushToast(res.message || '发送继续指令失败', { tone: 'danger' })
    } else {
      if (startedOnReviewTab && isReviewConsumingAction('resume')) {
        pendingReviewConsume = true
      }
      if (openReplyCardId === cardId) openReplyCardId = null
      pushToast(res.message || '已发送继续指令', { tone: 'success' })
    }
  } catch (err) {
    pushToast((err as Error).message || '请求异常', { tone: 'danger' })
  } finally {
    busyIds.delete(cardId)
    resumingIds.delete(cardId)
    renderReviewView()
  }
}

async function handleRetitleCard(cardId: string): Promise<void> {
  if (retitlingIds.has(cardId)) return
  retitlingIds.add(cardId)
  renderReviewView()
  try {
    const res = await orca.plugin.request('title.retitle', { sessionId: cardId, force: true })
    if (res.snapshot) {
      board = res.snapshot
    } else if (res.ok && res.title && board) {
      board = {
        ...board,
        cards: board.cards.map((c) => (c.id === cardId ? { ...c, title: res.title! } : c)),
        archivedCards: board.archivedCards?.map((c) => (c.id === cardId ? { ...c, title: res.title! } : c))
      }
    }
    if (!res.ok) {
      pushToast(res.message || '提炼标题失败', { tone: 'danger' })
    }
  } catch (err) {
    pushToast((err as Error).message || '提炼标题请求异常', { tone: 'danger' })
  } finally {
    retitlingIds.delete(cardId)
    renderReviewView()
  }
}

async function handleArchiveCard(cardId: string): Promise<void> {
  if (busyIds.has(cardId)) return
  busyIds.add(cardId)
  renderReviewView()
  try {
    const res = await orca.plugin.request('card.archive', { id: cardId })
    if (res.snapshot) board = res.snapshot
    if (!res.ok) {
      pushToast(res.message || '归档失败', { tone: 'danger' })
      return
    }
    pushToast('已归档', {
      tone: 'neutral',
      ttlMs: 8000,
      replaceId: 'undo-archive',
      actionLabel: '撤销',
      onAction: async () => {
        dismissToast('undo-archive')
        const undoRes = await orca.plugin.request('card.unarchive', { id: cardId })
        if (undoRes.snapshot) board = undoRes.snapshot
        renderReviewView()
        pushToast(undoRes.ok ? '已撤销归档' : undoRes.message || '撤销失败', {
          tone: undoRes.ok ? 'success' : 'danger',
          ttlMs: 2400
        })
      }
    })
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

  const startedOnReviewTab = activeMode === 'review' && activeTab === 'review'
  const res = await orca.plugin.request('board.clearNonBlocking', { sessionIds: clearable })
  if (res.snapshot) board = res.snapshot
  if (res.ok && startedOnReviewTab && isReviewConsumingAction('clear-non-blocking')) {
    pendingReviewConsume = true
  }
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
    if (next === 'review' && board) {
      const filtered = getFilteredCards()
      const currentBucketCount = filtered.filter((c) => c.bucket === activeTab).length
      if (currentBucketCount === 0 || activeTab === 'review') {
        activeTab = pickSmartReviewTab(filtered)
      }
    }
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
  pendingReviewConsume = false
  renderReviewView()
})

document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.tab as ReviewBucket
    if (!next || next === activeTab) return
    userPickedTabManually = true
    pendingReviewConsume = false
    activeTab = next
    showingArchivedDone = false
    doneLimit = DONE_PAGE_SIZE
    renderReviewView()
  })
})

// Worklog pills & AI Summary jump
document.getElementById('wl-range-pills')?.addEventListener('click', async (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLButtonElement>('button')
  if (!target) return
  if (target.id === 'wl-summary-btn') {
    const mapped = worklogRange === 'yesterday' ? 'yesterday' : worklogRange === 'week' ? '7d' : 'today'
    await openHub('summary', mapped)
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
  if (ev.key === 'Enter' || ev.key === ' ') {
    const cardEl = ev.target as HTMLElement
    const openId = cardEl?.dataset?.cardOpen
    if (openId) {
      if (isCurrentCardOpenBlocked(openId, board, localFocusedCardId)) return
      ev.preventDefault()
      localFocusedCardId = openId
      renderReviewView()
      void runCardAction(openId, () => orca.plugin.request('card.open', { id: openId }), '')
      return
    }
  }
  if (!(ev.metaKey || ev.ctrlKey) || ev.key !== 'Enter') return
  const ta = (ev.target as HTMLElement).closest<HTMLTextAreaElement>('[data-reply-input]')
  const id = ta?.dataset.replyInput
  if (!id) return
  ev.preventDefault()
  const card = board?.cards.find((c) => c.id === id)
  const text = (replyDrafts.get(id) || '').trim()
  if (!text) return
  if (card?.kind === 'item') {
    void runCardAction(
      id,
      async () => {
        const res = await orca.plugin.request('item.answer', { id, answer: text })
        if (res.ok) {
          replyDrafts.delete(id)
          openReplyCardId = null
        }
        return res
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction('submit-item-answer') }
    )
  } else {
    void runCardAction(
      id,
      async () => {
        const res = await orca.plugin.request('card.reply', { id, text })
        if (res.ok) {
          replyDrafts.delete(id)
          openReplyCardId = null
        }
        return res
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction('submit-reply') }
    )
  }
})

reviewListEl.addEventListener('click', (ev) => {
  const copyLink = (ev.target as HTMLElement).closest<HTMLElement>('[data-copy-path]')
  if (copyLink?.dataset.copyPath) {
    ev.stopPropagation()
    const targetPath = copyLink.dataset.copyPath
    const baseName = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath
    void copyTextToClipboard(targetPath).then((ok) => {
      pushToast(ok ? `已复制路径：${baseName}` : '复制路径失败', {
        tone: ok ? 'success' : 'warning',
        ttlMs: 2200,
        replaceId: 'copy-path'
      })
    })
    return
  }

  const extLink = (ev.target as HTMLElement).closest<HTMLAnchorElement>('a.md-link')
  if (extLink) {
    ev.stopPropagation()
    return
  }

  if ((ev.target as HTMLElement).closest('.is-retitling')) {
    return
  }

  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (!btn) {
    if ((ev.target as HTMLElement).closest('.task-steps-box')) {
      return
    }
    const cardEl = (ev.target as HTMLElement).closest<HTMLElement>('[data-card-open]')
    const openId = cardEl?.dataset.cardOpen
    if (openId && !window.getSelection()?.toString()) {
      if (isCurrentCardOpenBlocked(openId, board, localFocusedCardId)) return
      localFocusedCardId = openId
      renderReviewView()
      void runCardAction(openId, () => orca.plugin.request('card.open', { id: openId }), '')
    }
    return
  }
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
  if (action === 'toggle-archived') {
    showingArchivedDone = !showingArchivedDone
    renderReviewView()
    return
  }
  if (!id) return

  if (action === 'toggle-steps') {
    const defaultOpen = btn.dataset.defaultOpen === 'true'
    toggleTaskStepsOverride(id, defaultOpen, taskStepsOpenOverride)
    renderReviewView()
    return
  }
  if (action === 'toggle-working-children') {
    if (collapsedWorkingParentIds.has(id)) collapsedWorkingParentIds.delete(id)
    else collapsedWorkingParentIds.add(id)
    renderReviewView()
    return
  }
  if (action === 'complete') {
    void runCardAction(id, () => orca.plugin.request('card.complete', { id }), undefined, {
      consumeReviewAction: isReviewConsumingAction(action)
    })
  } else if (action === 'resume') {
    void handleResumeCard(id)
  } else if (action === 'snooze') {
    void runCardAction(id, () => orca.plugin.request('card.snooze', { id }), undefined, {
      consumeReviewAction: isReviewConsumingAction(action)
    })
  } else if (action === 'unsnooze') {
    void runCardAction(id, () => orca.plugin.request('card.unsnooze', { id }))
  } else if (action === 'reopen') {
    void runCardAction(id, () => orca.plugin.request('card.reopen', { id }))
  } else if (action === 'archive') {
    void handleArchiveCard(id)
  } else if (action === 'unarchive') {
    void runCardAction(id, () => orca.plugin.request('card.unarchive', { id }), '已还原至已完成')
  } else if (action === 'retitle') {
    void handleRetitleCard(id)
  } else if (action === 'open') {
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || isCurrentCardOpenBlocked(id, board, localFocusedCardId)) {
      return
    }
    localFocusedCardId = id
    renderReviewView()
    void runCardAction(id, () => orca.plugin.request('card.open', { id }), '')
  } else if (action === 'toggle-detail') {
    void toggleDetail(id)
  } else if (action === 'toggle-ctx') {
    if (collapsedContextIds.has(id)) collapsedContextIds.delete(id)
    else collapsedContextIds.add(id)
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
    void runCardAction(
      id,
      async () => {
        const res = await orca.plugin.request('card.reply', { id, text })
        if (res.ok) {
          replyDrafts.delete(id)
          openReplyCardId = null
        }
        return res
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction(action) }
    )
  } else if (action === 'answer-option') {
    const answer = btn.dataset.answer || ''
    if (!answer) return
    void runCardAction(id, () => orca.plugin.request('item.answer', { id, answer }), undefined, {
      consumeReviewAction: isReviewConsumingAction(action)
    })
  } else if (action === 'select-item-option') {
    const qIdx = Number(btn.dataset.qIdx)
    const oIdx = Number(btn.dataset.oIdx)
    if (!Number.isInteger(qIdx) || !Number.isInteger(oIdx)) return
    let map = itemMultiSelections.get(id)
    if (!map) {
      map = new Map<number, number>()
      itemMultiSelections.set(id, map)
    }
    map.set(qIdx, oIdx)
    renderReviewView()
  } else if (action === 'submit-item-selections') {
    const card = board?.cards.find((c) => c.id === id)
    if (!card?.itemQuestions?.length) return
    const selMap = itemMultiSelections.get(id) ?? new Map<number, number>()
    const answer = formatMultiQuestionAnswer(card.itemQuestions, selMap)
    if (!answer) {
      pushToast('请先为问题选择选项', { tone: 'warning' })
      return
    }
    void runCardAction(
      id,
      async () => {
        const res = await orca.plugin.request('item.answer', { id, answer })
        if (res.ok) itemMultiSelections.delete(id)
        return res
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction(action) }
    )
  } else if (action === 'submit-item-answer') {
    const text = (replyDrafts.get(id) || '').trim()
    if (!text) {
      pushToast('请先输入拍板内容', { tone: 'warning' })
      return
    }
    void runCardAction(
      id,
      async () => {
        const res = await orca.plugin.request('item.answer', { id, answer: text })
        if (res.ok) {
          replyDrafts.delete(id)
          openReplyCardId = null
        }
        return res
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction(action) }
    )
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
  if (btn.dataset.action === 'wl-toggle-children' && btn.dataset.id) {
    if (expandedWlChildrenIds.has(btn.dataset.id)) expandedWlChildrenIds.delete(btn.dataset.id)
    else expandedWlChildrenIds.add(btn.dataset.id)
    renderWorklogView()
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

// --- Instant Floating Tooltip for Truncated Card Titles (320px boundary-aware, 0px layout shift) ---
const titleTooltipEl = document.createElement('div')
titleTooltipEl.className = 'title-tooltip'
titleTooltipEl.setAttribute('role', 'tooltip')
titleTooltipEl.setAttribute('aria-hidden', 'true')
document.body.appendChild(titleTooltipEl)

let tooltipTimer: number | null = null
let tooltipAnchorEl: HTMLElement | null = null

function hideTitleTooltip(): void {
  if (tooltipTimer !== null) {
    window.clearTimeout(tooltipTimer)
    tooltipTimer = null
  }
  tooltipAnchorEl = null
  titleTooltipEl.classList.remove('is-visible')
  titleTooltipEl.setAttribute('aria-hidden', 'true')
}

function isTitleElementTruncated(el: HTMLElement): boolean {
  const textEl = el.querySelector<HTMLElement>('.title-text') ?? el
  return textEl.scrollWidth > textEl.clientWidth + 1 || textEl.scrollHeight > textEl.clientHeight + 1
}

function showTitleTooltipFor(el: HTMLElement): void {
  const full = (el.dataset.fullTitle || '').trim()
  if (!full || el.classList.contains('is-retitling')) return
  if (!isTitleElementTruncated(el)) return

  tooltipAnchorEl = el
  titleTooltipEl.textContent = full
  titleTooltipEl.style.left = '-9999px'
  titleTooltipEl.style.top = '-9999px'
  titleTooltipEl.classList.add('is-visible')
  titleTooltipEl.setAttribute('aria-hidden', 'false')

  const anchorRect = el.getBoundingClientRect()
  const tipRect = titleTooltipEl.getBoundingClientRect()
  const pos = computeTitleTooltipPosition({
    anchorLeft: anchorRect.left,
    anchorTop: anchorRect.top,
    anchorBottom: anchorRect.bottom,
    tipWidth: tipRect.width,
    tipHeight: tipRect.height,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    margin: 8,
    gap: 8
  })
  titleTooltipEl.style.left = `${pos.left}px`
  titleTooltipEl.style.top = `${pos.top}px`
}

document.addEventListener('pointerover', (ev) => {
  const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-full-title]')
  if (!target || target.classList.contains('is-retitling')) {
    if (tooltipAnchorEl) hideTitleTooltip()
    return
  }
  if (target === tooltipAnchorEl) return
  hideTitleTooltip()
  tooltipTimer = window.setTimeout(() => {
    tooltipTimer = null
    if (!document.contains(target) || target.classList.contains('is-retitling')) return
    showTitleTooltipFor(target)
  }, 200)
})

document.addEventListener('pointerout', (ev) => {
  const from = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-full-title]')
  if (!from) return
  const related = (ev.relatedTarget as HTMLElement | null)?.closest<HTMLElement>('[data-full-title]')
  if (related === from) return
  hideTitleTooltip()
})

document.addEventListener('pointerdown', hideTitleTooltip, true)
document.addEventListener('scroll', hideTitleTooltip, true)
window.addEventListener('blur', hideTitleTooltip)

// Live 1s duration tick for working cards without re-rendering the entire DOM.
window.setInterval(() => {
  if (activeMode !== 'review' || activeTab !== 'working' || document.hidden) return
  refreshLiveWorkingDurations()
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
      if (!userPickedTabManually) {
        activeTab = pickSmartReviewTab(getFilteredCards())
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
    if (activeMode === 'review') {
      renderReviewView()
    } else {
      const filtered = getFilteredCards()
      syncObservedReviewCount(filtered)
      updateTabOdometers(filtered)
    }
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
    void orca.plugin.request('panel.visibility', { visible: !document.hidden, forceRefresh: !document.hidden }).catch(() => undefined)
  })

  window.addEventListener('focus', () => {
    if (!document.hidden) {
      void orca.plugin.request('panel.visibility', { visible: true, forceRefresh: true }).catch(() => undefined)
    }
  })

  // 3. Initial live fetch.
  try {
    const snap = await orca.plugin.request('board.get', { refresh: false })
    board = snap
    if (snap.settings.workspaceScope === 'focused' && snap.focusedWorkspace && workspaceFilter === '__all__') {
      workspaceFilter = snap.focusedWorkspace
    }
    if (!userPickedTabManually) {
      activeTab = pickSmartReviewTab(getFilteredCards())
    }
    renderActiveMode()
  } catch (err) {
    pushToast(`初始化失败：${(err as Error).message}`, { tone: 'danger' })
  }

  void orca.plugin.request('panel.visibility', { visible: !document.hidden }).catch(() => undefined)
}

void boot()
