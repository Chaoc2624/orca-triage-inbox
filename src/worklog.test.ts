import { assert, describe, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem } from './protocol'
import {
  buildWorklogSnapshot,
  emptyWorklogStore,
  formatLocalDate,
  mergeHistorySessions,
  normalizeWorklogStore,
  recordDecisionToWorklog,
  recordSessionToWorklog,
  recordTodoDoneToWorklog,
  renderWorklogMarkdown,
  type WorkspaceMeta
} from './worklog'

describe('daily worklog engine', () => {
  test('merges live/completed sessions and history backfill without overwriting rich summaries', () => {
    const now = new Date(2026, 11, 11, 18, 30, 0).getTime()
    const yesterday = new Date(2026, 11, 10, 14, 0, 0).getTime()
    const todayStr = formatLocalDate(now)
    const yestStr = formatLocalDate(yesterday)

    const liveSess: LiveSession = {
      id: 'sess-a1',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'wt-1',
      workspace: 'orca-board',
      repo: 'orca-triage-inbox',
      paneKey: 'p1',
      title: '完成按天工作日志模块',
      lastAssistantMessage: '已实现按天聚合与 Markdown 日报导出，全部单测通过。',
      updatedAt: now
    }

    const r1 = recordSessionToWorklog(
      emptyWorklogStore(),
      liveSess,
      'completed',
      now,
      [{ sha: 'a1b2c3d', subject: 'feat: 新增按天工作日志引擎', at: now }],
      'main'
    )
    assert.equal(r1.changed, true)

    const wsMap = new Map<string, WorkspaceMeta>([
      ['wt-1', { id: 'wt-1', name: 'orca-board', project: 'orca-triage-inbox', branch: 'main' }],
      ['wt-2', { id: 'wt-2', name: 'web-app', project: 'web-app', branch: 'feat/ui' }]
    ])

    const r2 = mergeHistorySessions(
      r1.store,
      [
        {
          sessionId: 'sess-a1',
          agent: 'antigravity',
          title: '泛化的历史标题',
          workspaceId: 'wt-1',
          branch: 'main',
          createdAt: now - 3600_000,
          updatedAt: now,
          messageCount: 18,
          totalTokens: 12000,
          running: false
        },
        {
          sessionId: 'sess-y1',
          agent: 'codex',
          title: '昨天修复登录重定向循环',
          workspaceId: 'wt-2',
          branch: 'feat/ui',
          createdAt: yesterday - 1800_000,
          updatedAt: yesterday,
          messageCount: 9,
          totalTokens: 5400,
          running: false
        }
      ],
      wsMap,
      now,
      7
    )

    assert.equal(r2.changed, true)
    const snap = buildWorklogSnapshot(r2.store, now, 7)
    assert.equal(snap.days.length, 7)
    assert.equal(snap.days[0].date, todayStr)
    assert.equal(snap.days[0].count, 1)
    assert.equal(snap.days[1].date, yestStr)
    assert.equal(snap.days[1].count, 1)

    // Completed summary & title stay preserved while history metadata (`messageCount`, `totalTokens`) enriches it.
    const todayEntry = snap.entries.find((e) => e.sessionId === 'sess-a1')!
    assert.equal(todayEntry.title, '完成按天工作日志模块')
    assert.ok(todayEntry.summary.includes('已实现按天聚合'))
    assert.equal(todayEntry.messageCount, 18)
    assert.equal(todayEntry.totalTokens, 12000)
    assert.equal(todayEntry.commits?.[0].sha, 'a1b2c3d')

    // Roundtrip normalization keeps entries intact.
    const restored = normalizeWorklogStore(JSON.parse(JSON.stringify(r2.store)))
    assert.equal(Object.keys(restored.entries).length, 2)
  })

  test('records Needs you decisions and completed todos and renders clean Markdown digest', () => {
    const now = new Date(2026, 11, 11, 20, 15, 0).getTime()
    const item: NeedsYouItem = {
      id: 'item:150',
      number: 150,
      uid: 'uid-150',
      title: '确认 v0.5.0 发布策略',
      botName: '工程助手',
      chatId: 'chat-bot-1',
      questions: [{ prompt: '立即发布？', options: [{ label: '发布' }], recommended: 0 }],
      updatedAt: now,
      version: 2
    }

    const r1 = recordDecisionToWorklog(emptyWorklogStore(), item, '立即发布', now)
    const r2 = recordTodoDoneToWorklog(
      r1.store,
      {
        id: 'todo-1',
        title: '补齐 60fps 数字滚轮动效',
        notes: '支持待审与进行中平滑滚动',
        project: 'orca-triage-inbox',
        workspaceName: 'orca-board',
        linkedAgent: 'antigravity'
      },
      now + 1000
    )

    const snap = buildWorklogSnapshot(r2.store, now + 1000, 7)
    assert.equal(snap.entries.length, 2)
    const md = renderWorklogMarkdown(snap.entries, { date: formatLocalDate(now), now })
    assert.ok(md.includes('确认 v0.5.0 发布策略'))
    assert.ok(md.includes('已回复：立即发布'))
    assert.ok(md.includes('补齐 60fps 数字滚轮动效'))
  })
})
