import { assert, describe, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem } from './protocol'
import { buildCommandRoomSnapshot } from './commandRoom'

describe('command room (modern reskinned Regia) aggregator', () => {
  test('builds overview bot topology and project office rooms with strict JSON output', () => {
    const now = Date.now()
    const sessions: LiveSession[] = [
      {
        id: 'chat-bot-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-bot-1',
        workspace: '🤖 工程助手',
        repo: 'Bots',
        paneKey: 'p-b1',
        isBotChat: true,
        isHomeChat: true,
        botName: '🤖 工程助手',
        title: '主聊天',
        lastAssistantMessage: '正在并行推进两个开发任务。',
        updatedAt: now
      },
      {
        id: 'worker-1',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        worktreeId: 'wt-w1',
        workspace: 'feat-viral-topics',
        repo: 'acme-board',
        paneKey: 'p-w1',
        ownerBotName: '🤖 工程助手',
        title: '1211 | 开发 | 爆款选题工作台集成',
        lastAssistantMessage: '',
        updatedAt: now,
        stateStartedAt: now - 45_000
      },
      {
        id: 'solo-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-s1',
        workspace: 'main',
        repo: 'orca-triage-inbox',
        paneKey: 'p-s1',
        title: '发布 v0.6.0 校验',
        lastAssistantMessage: '已完成。',
        updatedAt: now - 60_000
      }
    ]

    const items: NeedsYouItem[] = [
      {
        id: 'item:99',
        number: 99,
        uid: 'u99',
        title: '确认上线开关',
        botName: '🤖 工程助手',
        questions: [{ prompt: '开启灰度？', options: [{ label: '开启' }], recommended: 0 }],
        updatedAt: now,
        version: 1
      }
    ]

    const snap = buildCommandRoomSnapshot({
      bots: [
        { id: 'bot-1', name: '🤖 工程助手', agent: 'antigravity' },
        { id: 'bot-2', name: '📈 增长助手', agent: 'antigravity' }
      ],
      sessions,
      needsYouItems: items,
      now
    })

    assert.equal(snap.totals.bots, 2)
    assert.equal(snap.bots[0].displayName, '工程助手')
    assert.equal(snap.bots[0].emoji, '🤖')
    assert.equal(snap.bots[0].status, 'waiting')
    assert.equal(snap.bots[0].waitingCount, 1)
    assert.equal(snap.bots[0].workers.length, 1)
    assert.equal(snap.bots[0].workers[0].title, '爆款选题工作台集成')
    assert.equal(snap.standaloneWorkers.length, 1)

    // Office rooms: 01 Bots Hall + acme-board + orca-triage-inbox
    assert.equal(snap.rooms.length, 3)
    assert.equal(snap.rooms[0].kind, 'bots')
    assert.equal(snap.rooms[0].atDesk.length, 1)
    assert.equal(snap.rooms[0].inLounge.length, 1)

    const assertNoUndefined = (val: unknown): void => {
      assert.notEqual(val, undefined)
      if (Array.isArray(val)) val.forEach(assertNoUndefined)
      else if (val && typeof val === 'object') Object.values(val).forEach(assertNoUndefined)
    }
    assertNoUndefined(snap)
  })
})
