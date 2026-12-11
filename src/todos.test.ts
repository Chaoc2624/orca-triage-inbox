import { assert, describe, test } from 'orca/testing'
import {
  buildTodoPrompt,
  createTodo,
  deleteTodo,
  emptyTodoStore,
  markTodoDispatched,
  normalizeTodoStore,
  sortTodos,
  updateTodo
} from './todos'

describe('todo & agent dispatch state', () => {
  test('creates, updates, sorts by status/priority, dispatches, and deletes todos', () => {
    const t0 = 1_796_900_000_000
    const c1 = createTodo(emptyTodoStore(), { title: '低优先级整理文档', priority: 'low', status: 'backlog' }, t0)
    const c2 = createTodo(
      c1.store,
      { title: '修复支付回调重试', notes: '增加幂等键并补单测', priority: 'high', status: 'todo', labels: ['bug', 'backend'] },
      t0 + 1000
    )
    const c3 = createTodo(c2.store, { title: '补充暗黑模式对比度', priority: 'medium', status: 'todo' }, t0 + 2000)

    const sorted1 = sortTodos(Object.values(c3.store.items))
    assert.deepEqual(
      sorted1.map((i) => i.id),
      ['todo-2', 'todo-3', 'todo-1']
    )

    const prompt = buildTodoPrompt(c2.item)
    assert.ok(prompt.includes('修复支付回调重试'))
    assert.ok(prompt.includes('增加幂等键并补单测'))

    const disp = markTodoDispatched(
      c3.store,
      'todo-2',
      { workspaceId: 'wt-pay', workspaceName: 'billing', project: 'billing', agent: 'codex', linkedSessionId: 'term-99' },
      t0 + 3000
    )
    assert.equal(disp.item?.status, 'doing')
    assert.equal(disp.item?.linkedSessionId, 'term-99')
    assert.equal(disp.item?.linkedAgent, 'codex')

    const doneRes = updateTodo(disp.store, { id: 'todo-2', status: 'done' }, t0 + 4000)
    assert.equal(doneRes.completedNow, true)
    assert.equal(doneRes.item?.completedAt, t0 + 4000)

    const restored = normalizeTodoStore(JSON.parse(JSON.stringify(doneRes.store)))
    assert.equal(restored.seq, 3)
    assert.equal(restored.items['todo-2'].status, 'done')

    const del = deleteTodo(restored, 'todo-1')
    assert.equal(del.deleted, true)
    assert.equal(Object.keys(del.store.items).length, 2)
  })
})
