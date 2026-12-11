// Pure To-do & Agent dispatch state management for Orca Board Pro.
import type { TodoItem, TodoPriority, TodoStatus } from './protocol'

export interface PersistedTodoStore {
  version: 1
  seq: number
  items: Record<string, TodoItem>
}

export interface CreateTodoInput {
  title: string
  notes?: string
  status?: TodoStatus
  priority?: TodoPriority
  workspaceId?: string | null
  workspaceName?: string | null
  project?: string | null
  labels?: string[]
}

export interface UpdateTodoInput {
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

const VALID_STATUS: ReadonlySet<TodoStatus> = new Set(['backlog', 'todo', 'doing', 'done'])
const VALID_PRIORITY: ReadonlySet<TodoPriority> = new Set(['low', 'medium', 'high'])
const STATUS_ORDER: Record<TodoStatus, number> = { doing: 0, todo: 1, backlog: 2, done: 3 }
const PRIORITY_ORDER: Record<TodoPriority, number> = { high: 0, medium: 1, low: 2 }

export function emptyTodoStore(): PersistedTodoStore {
  return { version: 1, seq: 0, items: {} }
}

function normalizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, 24)
    if (!clean || seen.has(clean.toLowerCase())) continue
    seen.add(clean.toLowerCase())
    out.push(clean)
  }
  return out.slice(0, 8)
}

export function normalizeTodoStore(raw: unknown): PersistedTodoStore {
  if (!raw || typeof raw !== 'object') return emptyTodoStore()
  const obj = raw as { version?: number; seq?: number; items?: Record<string, unknown> }
  if (obj.version !== 1 || !obj.items || typeof obj.items !== 'object') {
    return emptyTodoStore()
  }
  const items: Record<string, TodoItem> = {}
  let maxSeq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? Math.max(0, Math.floor(obj.seq)) : 0
  for (const [key, val] of Object.entries(obj.items)) {
    if (!val || typeof val !== 'object') continue
    const t = val as Partial<TodoItem>
    const id = typeof t.id === 'string' && t.id ? t.id : key
    const title = typeof t.title === 'string' ? t.title.trim() : ''
    if (!id || !title) continue
    const status: TodoStatus = VALID_STATUS.has(t.status as TodoStatus) ? (t.status as TodoStatus) : 'todo'
    const priority: TodoPriority = VALID_PRIORITY.has(t.priority as TodoPriority)
      ? (t.priority as TodoPriority)
      : 'medium'
    items[id] = {
      id,
      title,
      notes: typeof t.notes === 'string' ? t.notes : '',
      status,
      priority,
      workspaceId: typeof t.workspaceId === 'string' && t.workspaceId ? t.workspaceId : null,
      workspaceName: typeof t.workspaceName === 'string' && t.workspaceName ? t.workspaceName : null,
      project: typeof t.project === 'string' && t.project ? t.project : null,
      labels: normalizeLabels(t.labels),
      linkedSessionId: typeof t.linkedSessionId === 'string' && t.linkedSessionId ? t.linkedSessionId : null,
      linkedAgent: typeof t.linkedAgent === 'string' && t.linkedAgent ? t.linkedAgent : null,
      createdAt: typeof t.createdAt === 'number' && Number.isFinite(t.createdAt) ? t.createdAt : 0,
      updatedAt: typeof t.updatedAt === 'number' && Number.isFinite(t.updatedAt) ? t.updatedAt : 0,
      completedAt: typeof t.completedAt === 'number' && Number.isFinite(t.completedAt) ? t.completedAt : null
    }
    const seqMatch = id.match(/^todo-(\d+)$/)
    if (seqMatch) maxSeq = Math.max(maxSeq, Number(seqMatch[1]))
  }
  return { version: 1, seq: maxSeq, items }
}

export function createTodo(
  prev: PersistedTodoStore,
  input: CreateTodoInput,
  now: number
): { store: PersistedTodoStore; item: TodoItem } {
  const title = (input.title || '').trim()
  if (!title) throw new Error('待办标题不能为空')
  const seq = prev.seq + 1
  const id = `todo-${seq}`
  const status: TodoStatus = VALID_STATUS.has(input.status as TodoStatus) ? (input.status as TodoStatus) : 'todo'
  const priority: TodoPriority = VALID_PRIORITY.has(input.priority as TodoPriority)
    ? (input.priority as TodoPriority)
    : 'medium'
  const item: TodoItem = {
    id,
    title,
    notes: (input.notes || '').trim(),
    status,
    priority,
    workspaceId: input.workspaceId || null,
    workspaceName: input.workspaceName || null,
    project: input.project || null,
    labels: normalizeLabels(input.labels),
    linkedSessionId: null,
    linkedAgent: null,
    createdAt: now,
    updatedAt: now,
    completedAt: status === 'done' ? now : null
  }
  return {
    store: {
      version: 1,
      seq,
      items: { ...prev.items, [id]: item }
    },
    item
  }
}

export function updateTodo(
  prev: PersistedTodoStore,
  input: UpdateTodoInput,
  now: number
): { store: PersistedTodoStore; item: TodoItem | null; completedNow: boolean } {
  const existing = prev.items[input.id]
  if (!existing) return { store: prev, item: null, completedNow: false }

  const nextStatus: TodoStatus =
    input.status !== undefined && VALID_STATUS.has(input.status) ? input.status : existing.status
  const nextPriority: TodoPriority =
    input.priority !== undefined && VALID_PRIORITY.has(input.priority) ? input.priority : existing.priority
  const nextTitle = input.title !== undefined ? input.title.trim() || existing.title : existing.title
  const completedNow = existing.status !== 'done' && nextStatus === 'done'

  const item: TodoItem = {
    ...existing,
    title: nextTitle,
    notes: input.notes !== undefined ? input.notes : existing.notes,
    status: nextStatus,
    priority: nextPriority,
    workspaceId: input.workspaceId !== undefined ? input.workspaceId || null : existing.workspaceId,
    workspaceName: input.workspaceName !== undefined ? input.workspaceName || null : existing.workspaceName,
    project: input.project !== undefined ? input.project || null : existing.project,
    labels: input.labels !== undefined ? normalizeLabels(input.labels) : existing.labels,
    updatedAt: now,
    completedAt: nextStatus === 'done' ? (existing.completedAt ?? now) : null
  }

  return {
    store: {
      ...prev,
      items: { ...prev.items, [item.id]: item }
    },
    item,
    completedNow
  }
}

export function deleteTodo(
  prev: PersistedTodoStore,
  id: string
): { store: PersistedTodoStore; deleted: boolean } {
  if (!prev.items[id]) return { store: prev, deleted: false }
  const nextItems = { ...prev.items }
  delete nextItems[id]
  return {
    store: { ...prev, items: nextItems },
    deleted: true
  }
}

export function markTodoDispatched(
  prev: PersistedTodoStore,
  id: string,
  meta: {
    workspaceId: string
    workspaceName?: string | null
    project?: string | null
    agent: string
    linkedSessionId?: string | null
  },
  now: number
): { store: PersistedTodoStore; item: TodoItem | null } {
  const existing = prev.items[id]
  if (!existing) return { store: prev, item: null }
  const item: TodoItem = {
    ...existing,
    status: 'doing',
    workspaceId: meta.workspaceId,
    workspaceName: meta.workspaceName ?? existing.workspaceName ?? null,
    project: meta.project ?? existing.project ?? null,
    linkedAgent: meta.agent,
    linkedSessionId: meta.linkedSessionId ?? existing.linkedSessionId ?? null,
    updatedAt: now,
    completedAt: null
  }
  return {
    store: {
      ...prev,
      items: { ...prev.items, [item.id]: item }
    },
    item
  }
}

export function buildTodoPrompt(item: TodoItem): string {
  const parts = [item.title]
  if (item.notes.trim()) {
    parts.push('', item.notes.trim())
  }
  return parts.join('\n')
}

export function sortTodos(items: readonly TodoItem[]): TodoItem[] {
  return [...items].sort((a, b) => {
    if (STATUS_ORDER[a.status] !== STATUS_ORDER[b.status]) {
      return STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    }
    if (a.status !== 'done' && PRIORITY_ORDER[a.priority] !== PRIORITY_ORDER[b.priority]) {
      return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]
    }
    return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
  })
}
