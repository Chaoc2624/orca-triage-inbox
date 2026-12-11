// Orca Board Pro v0.5.0 — Full-width custom editor Hub (Daily/Weekly Worklog + 4-column Todo Kanban).
import type { OrcaFrameApi } from 'orca/frame'
import type {
  BoardSnapshot,
  TodoItem,
  TodoPriority,
  TodoSnapshot,
  TodoStatus,
  WorklogEntry,
  WorklogSnapshot
} from '../protocol'

declare const orca: OrcaFrameApi
import {
  agentLabel,
  compactSnippet,
  copyTextToClipboard,
  esc,
  formatClock,
  formatDayHeading,
  formatLocalDayString,
  formatShortDay,
  formatTodoDate,
  odometerHtml,
  projectColorVar,
  todoPriorityLabel,
  todoStatusLabel,
  updateOdometerEl
} from './shared'

type HubView = 'worklog' | 'todos'

interface ToastItem {
  id: string
  tone: 'neutral' | 'success' | 'warning' | 'danger' | 'accent'
  text: string
  timer?: number
}

const HUB_VIEW_PREF_KEY = 'hub-preferred-view-v1'
const KANBAN_COLS: TodoStatus[] = ['backlog', 'todo', 'doing', 'done']

// --- State ---
let activeView: HubView = 'worklog'
let board: BoardSnapshot | null = null
let worklog: WorklogSnapshot | null = null
let todos: TodoSnapshot | null = null

let selectedDate = formatLocalDayString(Date.now())
let spanDays: 1 | 3 | 7 = 1
let projectFilter = '__all__'
let agentFilter = '__all__'

let todoSearch = ''
let todoProjectFilter = '__all__'
let openDispatchId: string | null = null
let dispatchSelections = new Map<string, { workspaceId: string; agent: string }>()
let busyIds = new Set<string>()
let toasts: ToastItem[] = []
let toastSeq = 0

// --- DOM refs ---
const hubWorklogSec = document.getElementById('hub-worklog') as HTMLElement
const hubTodosSec = document.getElementById('hub-todos') as HTMLElement
const hubRefreshBtn = document.getElementById('hub-refresh-btn') as HTMLButtonElement
const hubOdoReviewHost = document.getElementById('hub-odo-review') as HTMLElement
const hubOdoWorkingHost = document.getElementById('hub-odo-working') as HTMLElement
const weekStripEl = document.getElementById('week-strip') as HTMLElement
const wlProjectSel = document.getElementById('wl-project-filter') as HTMLSelectElement
const wlAgentSel = document.getElementById('wl-agent-filter') as HTMLSelectElement
const hubExportMdBtn = document.getElementById('hub-export-md') as HTMLButtonElement
const hubWorklogBodyEl = document.getElementById('hub-worklog-body') as HTMLElement

const createTodoForm = document.getElementById('hub-create-todo-form') as HTMLFormElement
const todoTitleInput = document.getElementById('hub-todo-title') as HTMLInputElement
const todoNotesInput = document.getElementById('hub-todo-notes') as HTMLInputElement
const todoPrioritySel = document.getElementById('hub-todo-priority') as HTMLSelectElement
const todoWorkspaceSel = document.getElementById('hub-todo-workspace') as HTMLSelectElement
const todoSearchInput = document.getElementById('hub-todo-search') as HTMLInputElement
const todoProjectSel = document.getElementById('hub-todo-project-filter') as HTMLSelectElement
const todoSummaryEl = document.getElementById('hub-todo-summary') as HTMLElement
const kanbanGridEl = document.getElementById('kanban-grid') as HTMLElement
const toastDockEl = document.getElementById('toast-dock') as HTMLElement

// Persistent odometer shells in header badges.
hubOdoReviewHost.innerHTML = odometerHtml(0, 'hub-review')
hubOdoWorkingHost.innerHTML = odometerHtml(0, 'hub-working')

// --- Toast ---
function dismissToast(id: string): void {
  const idx = toasts.findIndex((t) => t.id === id)
  if (idx === -1) return
  const [removed] = toasts.splice(idx, 1)
  if (removed.timer) window.clearTimeout(removed.timer)
  renderToasts()
}

function pushToast(text: string, tone: ToastItem['tone'] = 'neutral', ttlMs = 3200): void {
  const id = `ht-${++toastSeq}`
  const item: ToastItem = { id, tone, text }
  item.timer = window.setTimeout(() => dismissToast(id), ttlMs)
  toasts.push(item)
  if (toasts.length > 3) {
    const oldest = toasts.shift()
    if (oldest?.timer) window.clearTimeout(oldest.timer)
  }
  renderToasts()
}

function renderToasts(): void {
  toastDockEl.innerHTML = toasts
    .map(
      (t) => `
      <div class="toast toast-${t.tone}">
        <span>${esc(t.text)}</span>
        <button class="btn btn-xs btn-ghost" type="button" data-toast-close="${esc(t.id)}" aria-label="关闭">×</button>
      </div>`
    )
    .join('')
}

function updateHeaderStats(): void {
  if (!board) return
  updateOdometerEl(hubOdoReviewHost.querySelector('.odometer'), board.counts.review)
  updateOdometerEl(hubOdoWorkingHost.querySelector('.odometer'), board.counts.working)
}

function syncViewTabs(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-hub-view]').forEach((btn) => {
    const isAct = btn.dataset.hubView === activeView
    btn.classList.toggle('active', isAct)
    btn.setAttribute('aria-selected', String(isAct))
  })
  hubWorklogSec.hidden = activeView !== 'worklog'
  hubTodosSec.hidden = activeView !== 'todos'
}

// --- Worklog View ---
function collectSpanDates(anchorDate: string, daysCount: number): string[] {
  const [y, m, d] = anchorDate.split('-').map(Number)
  const anchor = new Date(y, (m || 1) - 1, d || 1)
  const out: string[] = []
  for (let i = 0; i < daysCount; i += 1) {
    const dt = new Date(anchor.getTime() - i * 24 * 60 * 60 * 1000)
    out.push(formatLocalDayString(dt.getTime()))
  }
  return out
}

function syncWorklogFilters(): void {
  if (!worklog) return
  const projHtml = [
    `<option value="__all__">全部项目</option>`,
    ...worklog.projects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`)
  ].join('')
  if (wlProjectSel.innerHTML !== projHtml) wlProjectSel.innerHTML = projHtml
  if (projectFilter !== '__all__' && !worklog.projects.includes(projectFilter)) projectFilter = '__all__'
  wlProjectSel.value = projectFilter

  const agentHtml = [
    `<option value="__all__">全部 Agent</option>`,
    ...worklog.agents.map((a) => `<option value="${esc(a)}">${esc(agentLabel(a))}</option>`)
  ].join('')
  if (wlAgentSel.innerHTML !== agentHtml) wlAgentSel.innerHTML = agentHtml
  if (agentFilter !== '__all__' && !worklog.agents.includes(agentFilter)) agentFilter = '__all__'
  wlAgentSel.value = agentFilter
}

function renderWorklogView(): void {
  document.querySelectorAll<HTMLButtonElement>('#span-switch [data-span]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.span) === spanDays)
  })

  if (!worklog) {
    weekStripEl.innerHTML = ''
    hubWorklogBodyEl.innerHTML = `<div class="empty-state"><div class="empty-title">正在汇总近 14 天工作记录…</div></div>`
    return
  }

  syncWorklogFilters()

  const recent7 = worklog.days.slice(0, 7).reverse()
  const maxDayCount = Math.max(1, ...recent7.map((d) => d.count))
  weekStripEl.innerHTML = recent7
    .map((d) => {
      const { top, num } = formatShortDay(d.date)
      const pct = Math.round((d.count / maxDayCount) * 100)
      const isActive = d.date === selectedDate
      return `
        <button class="week-day${isActive ? ' active' : ''}" type="button" data-select-date="${esc(d.date)}">
          <div class="week-day-top">
            <span>${esc(top)}</span>
            <span>${d.count} 条</span>
          </div>
          <div class="week-day-num">${esc(num)}</div>
          <div class="week-day-bar"><i style="width:${d.count > 0 ? Math.max(12, pct) : 0}%"></i></div>
        </button>`
    })
    .join('')

  const spanDates = new Set(collectSpanDates(selectedDate, spanDays))
  const filtered = worklog.entries.filter((e) => {
    if (!spanDates.has(e.date)) return false
    if (projectFilter !== '__all__' && e.project !== projectFilter) return false
    if (agentFilter !== '__all__' && e.agent !== agentFilter) return false
    return true
  })

  if (filtered.length === 0) {
    hubWorklogBodyEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">该筛选范围内暂无工作日志</div>
        <div class="empty-desc">尝试切换上方日历日期、放宽至「近 7 天」，或继续在 Orca 中使用 Agent 协作，系统会自动归档。</div>
      </div>`
    return
  }

  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of filtered) {
    const arr = byDate.get(e.date) || []
    arr.push(e)
    byDate.set(e.date, arr)
  }

  hubWorklogBodyEl.innerHTML = [...byDate.entries()]
    .map(([date, list]) => {
      const uniqueProjects = [...new Set(list.map((e) => e.project))]
      const rowsHtml = list
        .map((e) => {
          const kindBadge =
            e.kind === 'decision'
              ? `<span class="badge badge-danger">拍板决策</span>`
              : e.kind === 'todo'
                ? `<span class="badge badge-success">待办完成</span>`
                : `<span class="badge badge-accent">${esc(agentLabel(e.agent))}</span>`

          const metaParts: string[] = []
          if (e.branch) metaParts.push(`分支 ${e.branch}`)
          if (e.messageCount) metaParts.push(`${e.messageCount} 轮消息`)
          if (e.totalTokens) metaParts.push(`${Math.round(e.totalTokens / 1000)}k tokens`)

          const commitsHtml = (e.commits || [])
            .slice(0, 4)
            .map((c) => `<div class="commit-chip">${esc(c.sha)} ${esc(c.subject)}</div>`)
            .join('')

          const color = projectColorVar(e.project)
          return `
            <div class="timeline-row">
              <div class="timeline-rail">
                <span class="timeline-time">${esc(formatClock(e.at))}</span>
                <span class="timeline-node" style="background:${color}"></span>
              </div>
              <div class="timeline-card-wrap">
                <article class="worklog-item">
                  <div class="card-head">
                    <div class="card-tags">
                      <span class="proj-pill">${esc(e.project)}</span>
                      ${e.workspace && e.workspace !== e.project ? `<span class="badge badge-neutral">${esc(e.workspace)}</span>` : ''}
                      ${kindBadge}
                    </div>
                    <button class="btn btn-xs" type="button" data-wl-open="${esc(e.id)}">打开 / 恢复会话</button>
                  </div>
                  <div class="card-title wrap" style="font-size:13.5px;">${esc(e.title)}</div>
                  ${e.summary ? `<div class="preview-text">${esc(e.summary)}</div>` : ''}
                  ${commitsHtml}
                  ${metaParts.length > 0 ? `<div class="card-time">${esc(metaParts.join(' · '))}</div>` : ''}
                </article>
              </div>
            </div>`
        })
        .join('')

      return `
        <div class="day-section">
          <div class="day-section-head">
            <span class="day-section-title">${esc(formatDayHeading(date))}</span>
            <span class="card-time">${list.length} 条记录 · 涉及 ${uniqueProjects.length} 个项目</span>
          </div>
          <div class="timeline-list">${rowsHtml}</div>
        </div>`
    })
    .join('')
}

// --- Todo Kanban View ---
function syncTodoSelects(): void {
  if (!todos) return
  const wsHtml = [
    `<option value="">不限工作区</option>`,
    ...todos.workspaces.map((w) => `<option value="${esc(w.id)}">${esc(w.project)} / ${esc(w.name)}</option>`)
  ].join('')
  if (todoWorkspaceSel.innerHTML !== wsHtml) {
    const cur = todoWorkspaceSel.value
    todoWorkspaceSel.innerHTML = wsHtml
    todoWorkspaceSel.value = cur
  }

  const projects = [...new Set(todos.items.map((i) => i.project).filter((p): p is string => Boolean(p)))].sort()
  const projHtml = [
    `<option value="__all__">全部项目</option>`,
    ...projects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`)
  ].join('')
  if (todoProjectSel.innerHTML !== projHtml) todoProjectSel.innerHTML = projHtml
  if (todoProjectFilter !== '__all__' && !projects.includes(todoProjectFilter)) todoProjectFilter = '__all__'
  todoProjectSel.value = todoProjectFilter
}

function renderKanbanCard(item: TodoItem, snap: TodoSnapshot): string {
  const colIdx = KANBAN_COLS.indexOf(item.status)
  const prevStatus = colIdx > 0 ? KANBAN_COLS[colIdx - 1] : null
  const nextStatus = colIdx < KANBAN_COLS.length - 1 ? KANBAN_COLS[colIdx + 1] : null
  const showDispatch = openDispatchId === item.id
  const busy = busyIds.has(item.id)
  const wsList = snap.workspaces || []
  const agentList = snap.agents.length > 0 ? snap.agents : ['antigravity', 'codex', 'claude']
  const savedSel = dispatchSelections.get(item.id) || {
    workspaceId: item.workspaceId || wsList[0]?.id || '',
    agent: item.linkedAgent || agentList[0] || 'antigravity'
  }

  const dispatchPanel = showDispatch
    ? `
      <div class="dispatch-inline">
        <select class="select-input" style="width:100%;flex:none;" data-k-ws="${esc(item.id)}">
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
          <select class="select-input" style="flex:1;" data-k-agent="${esc(item.id)}">
            ${agentList
              .map(
                (a) =>
                  `<option value="${esc(a)}"${a === savedSel.agent ? ' selected' : ''}>${esc(agentLabel(a))}</option>`
              )
              .join('')}
          </select>
          <button class="btn btn-xs btn-solid-accent" type="button" data-k-action="dispatch-run" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${busy ? '派发中…' : '启动 Agent'}
          </button>
        </div>
      </div>`
    : ''

  const isHigh = item.priority === 'high'
  const prioBadge = isHigh
    ? `<button class="badge badge-danger" type="button" data-k-action="cycle-prio" data-id="${esc(item.id)}" data-priority="medium" title="点击取消高优"><i class="dot"></i>高优</button>`
    : item.priority === 'low'
      ? `<button class="badge badge-neutral" type="button" data-k-action="cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="点击标为高优">低优</button>`
      : `<button class="icon-btn" style="width:20px;height:20px;" type="button" data-k-action="cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="标为高优" aria-label="标为高优"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m8 2.4 1.7 3.4 3.8.5-2.75 2.7.65 3.8L8 11l-3.4 1.8.65-3.8L2.5 6.3l3.8-.5z" /></svg></button>`

  const locLabel = [item.project, item.workspaceName].filter(Boolean).join(' / ')
  const createdLabel = formatTodoDate(item.createdAt)
  const createdFull = item.createdAt ? `${formatLocalDayString(item.createdAt)} ${formatClock(item.createdAt)}` : ''

  return `
    <article class="todo-card status-${item.status}">
      <div class="card-head">
        <div class="card-title wrap">${esc(item.title)}</div>
        ${prioBadge}
      </div>
      ${item.notes ? `<div class="preview-text clamp">${esc(compactSnippet(item.notes, 110))}</div>` : ''}
      <div class="card-meta">
        <span class="card-meta-left">${esc(locLabel || '未绑定工作区')}${item.linkedAgent ? ` · ${esc(agentLabel(item.linkedAgent))}` : ''}</span>
        ${createdLabel ? `<span class="card-time" title="添加于 ${esc(createdFull)}">${esc(createdLabel)}</span>` : ''}
      </div>
      ${dispatchPanel}
      <div class="btn-row" style="justify-content: space-between;">
        <div class="btn-row">
          ${
            prevStatus
              ? `<button class="btn btn-xs" type="button" data-k-action="move" data-id="${esc(item.id)}" data-status="${prevStatus}" title="移到${todoStatusLabel(prevStatus)}" ${busy ? 'disabled' : ''}>←</button>`
              : ''
          }
          ${
            nextStatus
              ? `<button class="btn btn-xs" type="button" data-k-action="move" data-id="${esc(item.id)}" data-status="${nextStatus}" title="移到${todoStatusLabel(nextStatus)}" ${busy ? 'disabled' : ''}>→ ${esc(todoStatusLabel(nextStatus))}</button>`
              : ''
          }
        </div>
        <div class="btn-row">
          ${
            item.status !== 'done'
              ? `<button class="btn btn-xs" type="button" data-k-action="dispatch-toggle" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>${showDispatch ? '收起' : '派 Agent'}</button>`
              : ''
          }
          <button class="icon-btn" type="button" data-k-action="delete" data-id="${esc(item.id)}" title="删除" aria-label="删除">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" /></svg>
          </button>
        </div>
      </div>
    </article>`
}

function renderTodoKanban(): void {
  if (!todos) {
    kanbanGridEl.innerHTML = `<div class="empty-state"><div class="empty-title">正在加载待办看板…</div></div>`
    return
  }

  syncTodoSelects()
  const q = todoSearch.trim().toLowerCase()
  const filtered = todos.items.filter((item) => {
    if (todoProjectFilter !== '__all__' && item.project !== todoProjectFilter) return false
    if (!q) return true
    return [item.title, item.notes, item.project, item.workspaceName, item.linkedAgent]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q)
  })

  todoSummaryEl.textContent = `共 ${filtered.length} 条待办（执行中 ${filtered.filter((i) => i.status === 'doing').length}，已完成 ${filtered.filter((i) => i.status === 'done').length}）`

  kanbanGridEl.innerHTML = KANBAN_COLS.map((status) => {
    const colItems = filtered.filter((i) => i.status === status)
    return `
      <div class="kanban-col" data-col="${status}">
        <div class="kanban-col-head">
          <span>${esc(todoStatusLabel(status))}</span>
          <span class="badge badge-neutral">${colItems.length}</span>
        </div>
        ${
          colItems.length === 0
            ? `<div class="card-time" style="padding:12px 4px;text-align:center;">空</div>`
            : colItems.map((it) => renderKanbanCard(it, todos!)).join('')
        }
      </div>`
  }).join('')
}

function renderActive(): void {
  syncViewTabs()
  updateHeaderStats()
  if (activeView === 'worklog') renderWorklogView()
  else renderTodoKanban()
}

// --- Event Listeners ---
document.querySelectorAll<HTMLButtonElement>('[data-hub-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.hubView as HubView
    if (!next || next === activeView) return
    activeView = next
    void orca.storage.set(HUB_VIEW_PREF_KEY, next).catch(() => undefined)
    renderActive()
  })
})

hubRefreshBtn.addEventListener('click', async () => {
  hubRefreshBtn.disabled = true
  try {
    const [b, w, t] = await Promise.all([
      orca.plugin.request('board.get', { refresh: false }),
      orca.plugin.request('worklog.get', { days: 14, refresh: true }),
      orca.plugin.request('todo.get', { refresh: true })
    ])
    board = b
    worklog = w
    todos = t
    renderActive()
    pushToast('已刷新全部数据', 'success', 1800)
  } catch (err) {
    pushToast((err as Error).message || '刷新失败', 'danger')
  } finally {
    hubRefreshBtn.disabled = false
  }
})

weekStripEl.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-select-date]')
  if (!btn?.dataset.selectDate) return
  selectedDate = btn.dataset.selectDate
  renderWorklogView()
})

document.getElementById('span-switch')?.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-span]')
  if (!btn?.dataset.span) return
  const n = Number(btn.dataset.span)
  if (n === 1 || n === 3 || n === 7) {
    spanDays = n
    renderWorklogView()
  }
})

wlProjectSel.addEventListener('change', () => {
  projectFilter = wlProjectSel.value || '__all__'
  renderWorklogView()
})

wlAgentSel.addEventListener('change', () => {
  agentFilter = wlAgentSel.value || '__all__'
  renderWorklogView()
})

hubExportMdBtn.addEventListener('click', async () => {
  const res = await orca.plugin.request('worklog.exportMarkdown', {
    date: selectedDate,
    spanDays,
    project: projectFilter === '__all__' ? undefined : projectFilter
  })
  if (res.ok) {
    const ok = await copyTextToClipboard(res.markdown)
    pushToast(ok ? '已复制 Markdown 工作日报到剪贴板' : '复制失败，请检查剪贴板权限', ok ? 'success' : 'warning')
  }
})

hubWorklogBodyEl.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-wl-open]')
  if (!btn?.dataset.wlOpen) return
  const res = await orca.plugin.request('worklog.openSession', { entryId: btn.dataset.wlOpen })
  if (!res.ok) pushToast(res.message || '打开会话失败', 'danger')
  else if (res.message) pushToast(res.message, 'success', 2200)
})

createTodoForm.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const title = todoTitleInput.value.trim()
  if (!title) return
  const notes = todoNotesInput.value.trim()
  const priority = (todoPrioritySel.value || 'medium') as TodoPriority
  const workspaceId = todoWorkspaceSel.value || null
  const ws = todos?.workspaces.find((w) => w.id === workspaceId)

  const res = await orca.plugin.request('todo.create', {
    title,
    notes,
    priority,
    status: 'todo',
    workspaceId,
    workspaceName: ws?.name ?? null,
    project: ws?.project ?? null
  })
  if (res.snapshot) todos = res.snapshot
  if (res.ok) {
    todoTitleInput.value = ''
    todoNotesInput.value = ''
    pushToast('已创建待办', 'success', 2000)
  } else {
    pushToast(res.message || '创建失败', 'danger')
  }
  renderTodoKanban()
})

todoSearchInput.addEventListener('input', () => {
  todoSearch = todoSearchInput.value
  renderTodoKanban()
})

todoProjectSel.addEventListener('change', () => {
  todoProjectFilter = todoProjectSel.value || '__all__'
  renderTodoKanban()
})

kanbanGridEl.addEventListener('change', (ev) => {
  const sel = ev.target as HTMLSelectElement
  if (sel.dataset.kWs) {
    const id = sel.dataset.kWs
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, workspaceId: sel.value })
  } else if (sel.dataset.kAgent) {
    const id = sel.dataset.kAgent
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, agent: sel.value })
  }
})

kanbanGridEl.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-k-action]')
  if (!btn) return
  const action = btn.dataset.kAction
  const id = btn.dataset.id || ''
  if (!id || !todos) return

  if (action === 'cycle-prio') {
    const nextPrio = (btn.dataset.priority || 'medium') as TodoPriority
    const res = await orca.plugin.request('todo.update', { id, priority: nextPrio })
    if (res.snapshot) todos = res.snapshot
    renderTodoKanban()
  } else if (action === 'move') {
    const status = btn.dataset.status as TodoStatus
    busyIds.add(id)
    renderTodoKanban()
    try {
      const res = await orca.plugin.request('todo.update', { id, status })
      if (res.snapshot) todos = res.snapshot
      if (res.ok && status === 'done') pushToast('已完成并自动归档至今日工作日志', 'success')
    } finally {
      busyIds.delete(id)
      renderTodoKanban()
    }
  } else if (action === 'delete') {
    const res = await orca.plugin.request('todo.delete', { id })
    if (res.snapshot) todos = res.snapshot
    renderTodoKanban()
    if (res.ok) pushToast('已删除待办', 'neutral', 1800)
  } else if (action === 'dispatch-toggle') {
    openDispatchId = openDispatchId === id ? null : id
    renderTodoKanban()
  } else if (action === 'dispatch-run') {
    const wsEl = kanbanGridEl.querySelector<HTMLSelectElement>(`[data-k-ws="${CSS.escape(id)}"]`)
    const agEl = kanbanGridEl.querySelector<HTMLSelectElement>(`[data-k-agent="${CSS.escape(id)}"]`)
    const item = todos.items.find((t) => t.id === id)
    const workspaceId = wsEl?.value || item?.workspaceId || todos.workspaces[0]?.id || ''
    const agent = agEl?.value || item?.linkedAgent || todos.agents[0] || 'antigravity'
    if (!workspaceId) {
      pushToast('请先选择目标工作区', 'warning')
      return
    }
    busyIds.add(id)
    renderTodoKanban()
    try {
      const res = await orca.plugin.request('todo.dispatch', { id, workspaceId, agent })
      if (res.snapshot) todos = res.snapshot
      if (res.ok) {
        openDispatchId = null
        pushToast(res.message || '已启动 Agent 执行该待办', 'success')
      } else {
        pushToast(res.message || '派发失败', 'danger')
      }
    } finally {
      busyIds.delete(id)
      renderTodoKanban()
    }
  }
})

toastDockEl.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-toast-close]')
  if (btn?.dataset.toastClose) dismissToast(btn.dataset.toastClose)
})

// --- Bootstrap ---
function applyTheme(scheme: 'light' | 'dark'): void {
  document.documentElement.classList.toggle('dark', scheme === 'dark')
  document.documentElement.classList.toggle('light', scheme === 'light')
}

async function boot(): Promise<void> {
  try {
    const pref = await orca.storage.get(HUB_VIEW_PREF_KEY)
    if (pref === 'worklog' || pref === 'todos') activeView = pref
  } catch {
    // Default to worklog.
  }

  orca.on('theme', ({ colorScheme }) => applyTheme(colorScheme))

  orca.plugin.on('board.changed', (next: BoardSnapshot) => {
    board = next
    updateHeaderStats()
  })

  orca.plugin.on('worklog.changed', (next: WorklogSnapshot) => {
    worklog = next
    if (activeView === 'worklog') renderWorklogView()
  })

  orca.plugin.on('todo.changed', (next: TodoSnapshot) => {
    todos = next
    if (activeView === 'todos') renderTodoKanban()
  })

  // Fetch initial data before completing document handshake so the very first frame renders real content.
  try {
    const [b, w, t] = await Promise.all([
      orca.plugin.request('board.get', { refresh: false }),
      orca.plugin.request('worklog.get', { days: 14, refresh: true }),
      orca.plugin.request('todo.get', { refresh: false })
    ])
    board = b
    worklog = w
    todos = t
    const todayCount = w.entries.filter((e) => e.date === selectedDate).length
    if (todayCount === 0 && w.entries.length > 0) {
      spanDays = 7
    }
  } catch (err) {
    pushToast(`加载失败：${(err as Error).message}`, 'danger')
  }

  renderActive()

  // Handshake with Orca custom editor document host cleanly without dirtying the placeholder file.
  if (orca.document?.session) {
    try {
      await orca.document.session()
    } catch {
      // Safe fallback when opened in standalone preview/test harness.
    }
  }
}

void boot()
