import { assert, describe, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import {
  agentLabel,
  cleanCardPrompt,
  esc,
  formatDayHeading,
  formatDuration,
  formatRelativeTime,
  formatTodoDate,
  odometerHtml,
  projectColorVar,
  renderSimpleMarkdown,
  resolveCurrentCardId
} from './shared'

function makeCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'c-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'app',
    repo: 'app-repo',
    paneKey: 'pane-1',
    title: '测试卡',
    replyPreview: '已完成',
    updatedAt: 1_700_000_000_000,
    reviewSinceAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides
  }
}

describe('ui/shared helpers', () => {
  test('esc sanitizes HTML special chars against XSS', () => {
    assert.equal(esc('<script>"a"&\'b\'</script>'), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;')
  })

  test('odometerHtml renders per-digit tracks and clamps negative values to 0', () => {
    const html = odometerHtml(42, 'review')
    assert.ok(html.includes('data-odo="review"'))
    assert.ok(html.includes('data-value="42"'))
    assert.ok(html.includes('--digit:4'))
    assert.ok(html.includes('--digit:2'))
    assert.ok(odometerHtml(-5).includes('data-value="0"'))
  })

  test('renderSimpleMarkdown escapes HTML while supporting bold, inline code, and fenced blocks', () => {
    const html = renderSimpleMarkdown('**要点** `npm test`\n\n```ts\nconst x = a < b\n```')
    assert.ok(html.includes('<strong>要点</strong>'))
    assert.ok(html.includes('<code>npm test</code>'))
    assert.ok(html.includes('<pre><code>const x = a &lt; b\n</code></pre>'))
    assert.ok(!html.includes('<script'))
  })

  test('resolveCurrentCardId prioritizes exact session match within focused workspace', () => {
    const c1 = makeCard({ id: 'chat:aaa', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 100 })
    const c2 = makeCard({ id: 'chat:bbb', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 200, isHomeChat: true })
    const c3 = makeCard({ id: 'chat:ccc', worktreeId: 'wt-2', workspace: 'ws-2', updatedAt: 300 })

    assert.equal(
      resolveCurrentCardId([c1, c2, c3], {
        focusedSessionId: 'orca_session_id:aaa',
        focusedWorkspaceId: 'wt-1',
        focusedWorkspace: 'ws-1'
      }),
      'chat:aaa'
    )

    // Without exact session id, falls back to Home Chat in the focused workspace.
    assert.equal(
      resolveCurrentCardId([c1, c2, c3], {
        focusedWorkspaceId: 'wt-1',
        focusedWorkspace: 'ws-1'
      }),
      'chat:bbb'
    )
  })

  test('formatting helpers handle relative time, duration, day headings, agent labels and project colors', () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0)
    assert.equal(formatRelativeTime(now - 5_000, now), '刚刚')
    assert.equal(formatRelativeTime(now - 180_000, now), '3分钟前')
    assert.equal(formatDuration(now - 90 * 60_000, now), '1小时30分')
    assert.ok(formatDayHeading('2026-12-11', now).startsWith('今天'))
    assert.ok(formatDayHeading('2026-12-10', now).startsWith('昨天'))
    assert.ok(formatTodoDate(now - 60_000, now).startsWith('今天 '))
    assert.ok(formatTodoDate(now - 24 * 60 * 60 * 1000, now).startsWith('昨天 '))
    assert.match(formatTodoDate(Date.UTC(2026, 11, 5, 4, 30, 0), now), /^12\/5 \d{2}:\d{2}$/)
    assert.equal(agentLabel('antigravity'), 'Antigravity')
    assert.match(projectColorVar('orca-board'), /^var\(--c[0-5]\)$/)
    assert.equal(cleanCardPrompt('You are working inside Orca, a multi-agent IDE.'), '')
    assert.equal(cleanCardPrompt('──── From: BOT (status) ────\n检查构建结果'), '检查构建结果')
  })
})
