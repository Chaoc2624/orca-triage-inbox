import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import {
  agentLabel,
  cleanCardPrompt,
  compactMarkdownPreview,
  computeTitleTooltipPosition,
  esc,
  formatDayHeading,
  formatDuration,
  formatDynamicTimePrefix,
  formatExecutingToolLabel,
  formatMultiQuestionAnswer,
  formatRelativeTime,
  formatTodoDate,
  formatWorklogOrigin,
  odometerHtml,
  projectColorVar,
  renderRetitlingTitleHtml,
  renderSimpleMarkdown,
  renderSmartTitleHtml,
  resolveCurrentCardId,
  resolveWorkingAnimationPeriodMs,
  resolveWorkingDurationTier,
  stripLegacyTitlePrefix,
  summarizeTaskSteps,
  syncUnreadReviewState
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

  test('renderSimpleMarkdown formats ordered/nested lists, local file link pills without raw paths, safe http links, and recommended badges', () => {
    const sample = [
      '已完成 `topic-analyzer` 源码调研（[调研报告](/Users/demo/Library/Application%20Support/orca/very-long-session-dir/topic-arch-audit-report.md)），参考 [官方文档](https://example.com/docs) 与 [恶意链接](javascript:alert(1))。',
      '',
      '核心事实：',
      '1. `acme-board` 线上已统一为 **TanStack Start** + `better-sqlite3`。',
      '   - 服务端 .env 托管 Key (recommended)',
      '   - 仅浏览器端输入 Key 转发',
      '2. RackNerd VPS 受 512M 内存约束。'
    ].join('\n')

    const html = renderSimpleMarkdown(sample)
    assert.ok(html.includes('<code>topic-analyzer</code>'))
    assert.ok(html.includes('<code>acme-board</code>'))
    assert.ok(html.includes('<strong>TanStack Start</strong>'))
    assert.ok(html.includes('<ol class="md-ol">'))
    assert.ok(html.includes('<ul class="md-ul md-sub-ul">'))
    assert.ok(html.includes('<span class="md-rec-badge">推荐</span>'))
    // Local file link renders readable label button with copy-path attribute, never dumping raw 150-char path into visible text!
    assert.ok(html.includes('class="md-file-link"'))
    assert.ok(html.includes('>调研报告</button>'))
    assert.ok(!html.includes('>[调研报告]'))
    assert.ok(html.includes('data-copy-path="/Users/demo/Library/Application Support/orca/very-long-session-dir/topic-arch-audit-report.md"'))
    // Safe external link allowed; javascript: link stripped to harmless text.
    assert.ok(html.includes('href="https://example.com/docs"'))
    assert.ok(!html.includes('javascript:alert'))
    assert.ok(html.includes('<span class="md-link-text">恶意链接</span>'))

    // Collapsed preview strips raw Markdown link targets and inline code backticks cleanly.
    const collapsed = compactMarkdownPreview(sample, 100)
    assert.ok(collapsed.includes('调研报告'))
    assert.ok(!collapsed.includes('/Users/demo/'))
    assert.ok(!collapsed.includes('[调研报告]'))
    assert.ok(!collapsed.includes('`'))
  })

  test('formatMultiQuestionAnswer combines manual selections with recommended defaults cleanly', () => {
    const questions = [
      { prompt: 'Q1', options: [{ label: '方案 A' }, { label: '方案 B' }], recommended: 0 },
      { prompt: 'Q2', options: [{ label: '暗场体系' }, { label: '暖纸风格' }], recommended: 0 },
      { prompt: 'Q3', options: [{ label: '配额模式' }, { label: '固定按钮' }], recommended: 0 }
    ]
    const answer = formatMultiQuestionAnswer(questions, new Map([[0, 1]]))
    assert.equal(answer, '1. 方案 B\n2. 暗场体系\n3. 配额模式')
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

    // Dynamic frontend time prefix: Today / Yesterday / Day before yesterday / M/D HH:mm + legacy prefix strip
    assert.ok(formatDynamicTimePrefix(now - 60_000, now).startsWith('今天 '))
    assert.ok(formatDynamicTimePrefix(now - 24 * 60 * 60 * 1000, now).startsWith('昨天 '))
    assert.ok(formatDynamicTimePrefix(now - 2 * 24 * 60 * 60 * 1000, now).startsWith('前天 '))
    assert.match(formatDynamicTimePrefix(now - 5 * 24 * 60 * 60 * 1000, now), /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/)
    assert.equal(stripLegacyTitlePrefix('1211 | 探索 | /poteto-mode你看这个'), '/poteto-mode你看这个')
    const smart = renderSmartTitleHtml('1211 | 探索 | 爆款选题工作台集成', now - 60_000, { now })
    assert.ok(smart.includes('class="title-time">今天 '))
    assert.ok(smart.includes('class="title-text">爆款选题工作台集成</span>'))
    assert.equal(formatWorklogOrigin({ project: 'Bots', workspace: '工程助手' }), 'Bot · 工程助手')
    assert.equal(formatWorklogOrigin({ project: 'acme-board', workspace: 'feat-topics' }), 'acme-board / feat-topics')
    assert.equal(formatExecutingToolLabel('run_command'), '执行中 · 命令')
    assert.equal(formatExecutingToolLabel('edit_file'), '执行中 · 改文件')
    assert.equal(formatExecutingToolLabel('read_file'), '执行中 · 查代码')
  })

  test('syncUnreadReviewState lights up off-tab arrivals, distinguishes danger decisions, clears on view, and re-lights on return', () => {
    const seen = new Set<string>()
    const r1 = makeCard({ id: 'rev-1', bucket: 'review', needsDecision: false })
    const r2 = makeCard({ id: 'item:99', kind: 'item', bucket: 'review', needsDecision: true })

    // 1. User is on `working` tab and r1 arrives -> unread amber highlight.
    const s1 = syncUnreadReviewState([r1], seen, false)
    assert.deepEqual(s1, { hasUnread: true, hasUnreadDanger: false, unreadCount: 1 })

    // 2. User switches to `review` tab -> immediately marks r1 seen and clears highlight.
    const s2 = syncUnreadReviewState([r1], seen, true)
    assert.deepEqual(s2, { hasUnread: false, hasUnreadDanger: false, unreadCount: 0 })

    // 3. User switches back to `working` with only old r1 -> stays quiet.
    const s3 = syncUnreadReviewState([r1], seen, false)
    assert.deepEqual(s3, { hasUnread: false, hasUnreadDanger: false, unreadCount: 0 })

    // 4. New blocking item r2 arrives while user is off-tab -> danger unread highlight.
    const s4 = syncUnreadReviewState([r1, r2], seen, false)
    assert.deepEqual(s4, { hasUnread: true, hasUnreadDanger: true, unreadCount: 1 })

    // 5. All review cards cleared -> auto extinguishes and prunes seen set.
    const s5 = syncUnreadReviewState([], seen, false)
    assert.deepEqual(s5, { hasUnread: false, hasUnreadDanger: false, unreadCount: 0 })
    assert.equal(seen.size, 0)

    // 6. r1 later returns to review while user is off-tab -> highlights again!
    const s6 = syncUnreadReviewState([r1], seen, false)
    assert.deepEqual(s6, { hasUnread: true, hasUnreadDanger: false, unreadCount: 1 })
  })

  test('summarizeTaskSteps computes done/total, percent, currentStep, allDone, and hasFailed flags', () => {
    assert.equal(summarizeTaskSteps(undefined), null)
    assert.equal(summarizeTaskSteps([]), null)

    const inProg = summarizeTaskSteps([
      { title: '调研', status: 'done' },
      { title: '开发', status: 'in_progress' },
      { title: '验收', status: 'pending' },
      { title: '可选', status: 'skipped' }
    ])
    assert.equal(inProg?.done, 1)
    assert.equal(inProg?.total, 4)
    assert.equal(inProg?.percent, 25)
    assert.equal(inProg?.allDone, false)
    assert.equal(inProg?.hasFailed, false)
    assert.equal(inProg?.currentStep?.title, '开发')

    const completed = summarizeTaskSteps([
      { title: 'A', status: 'done' },
      { title: 'B', status: 'done' }
    ])
    assert.equal(completed?.percent, 100)
    assert.equal(completed?.allDone, true)
    assert.equal(completed?.currentStep, null)

    const failed = summarizeTaskSteps([
      { title: 'A', status: 'done' },
      { title: 'B', status: 'failed' }
    ])
    assert.equal(failed?.hasFailed, true)
    assert.equal(failed?.allDone, false)
    assert.equal(failed?.currentStep?.title, 'B')
  })

  test('renderRetitlingTitleHtml preserves left dynamic time prefix and replaces only the title text with skeleton', () => {
    const now = new Date('2026-12-12T01:40:00').getTime()
    const withTime = renderRetitlingTitleHtml('1211 | 探索 | 看板子任务展开优化', now - 60_000, { now })
    assert.ok(withTime.includes('<span class="title-time">今天 '))
    assert.ok(withTime.includes('class="title-skeleton"'))
    assert.equal(withTime.includes('看板子任务展开优化'), false)

    const withoutTime = renderRetitlingTitleHtml('子任务标题', now - 60_000, { now, skipTime: true })
    assert.equal(withoutTime.includes('title-time'), false)
    assert.ok(withoutTime.includes('class="title-skeleton"'))

    const homeChat = renderRetitlingTitleHtml('主聊天', now - 60_000, { now })
    assert.equal(homeChat.includes('title-time'), false)
    assert.ok(homeChat.includes('class="title-skeleton"'))
  })

  test('computeTitleTooltipPosition keeps 8px breathing gap and clamps cleanly inside 320px sidebar bounds', () => {
    const above = computeTitleTooltipPosition({
      anchorLeft: 20,
      anchorTop: 140,
      anchorBottom: 158,
      tipWidth: 260,
      tipHeight: 42,
      viewportWidth: 320,
      viewportHeight: 680
    })
    assert.equal(above.placement, 'above')
    assert.equal(above.left, 20)
    assert.equal(above.top, 90) // 140 - 42 - 8

    // Anchor near right edge clamps to viewportWidth - tipWidth - margin (320 - 280 - 8 = 32)
    const clampedRight = computeTitleTooltipPosition({
      anchorLeft: 96,
      anchorTop: 140,
      anchorBottom: 158,
      tipWidth: 280,
      tipHeight: 42,
      viewportWidth: 320,
      viewportHeight: 680
    })
    assert.equal(clampedRight.left, 32)

    // Anchor near top falls back below with 8px gap
    const below = computeTitleTooltipPosition({
      anchorLeft: 4,
      anchorTop: 20,
      anchorBottom: 38,
      tipWidth: 240,
      tipHeight: 42,
      viewportWidth: 320,
      viewportHeight: 680
    })
    assert.equal(below.placement, 'below')
    assert.equal(below.left, 8)
    assert.equal(below.top, 46) // 38 + 8
  })

  test('title tooltip UI invariants: zero native title conflicts on data-full-title / cards and high-contrast inverted styling without left accent bar', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. No legacy "点击切换到该窗口" native title anywhere in panel.ts
    assert.equal(panelSrc.includes('点击切换到该窗口'), false)

    // 2. Every tag carrying data-full-title must NEVER also carry a native title="..." attribute
    const fullTitleTags = panelSrc.match(/<[^>]*data-full-title=[^>]*>/g) ?? []
    assert.ok(fullTitleTags.length >= 3, 'expected card-title, archived-title, and wl-sub-title with data-full-title')
    for (const tag of fullTitleTags) {
      assert.equal(/\stitle="/.test(tag), false, `native title conflict found on tag: ${tag}`)
    }

    // 3. No card <article> container carries a native title="..." attribute
    const articleTags = panelSrc.match(/<article\b[^>]*>/g) ?? []
    assert.ok(articleTags.length >= 4)
    for (const tag of articleTags) {
      assert.equal(/\stitle="/.test(tag), false, `native title conflict found on article: ${tag}`)
    }

    // 4. CSS defines high-contrast inverted tooltip tokens for light & dark themes and clean .title-tooltip box without left accent bar
    assert.ok(cssSrc.includes('--tooltip-bg: #111827;'))
    assert.ok(cssSrc.includes('--tooltip-text: #f8fafc;'))
    assert.ok(cssSrc.includes('--tooltip-bg: #eef2f8;'))
    assert.ok(cssSrc.includes('--tooltip-text: #0f172a;'))
    const tooltipBlockMatch = cssSrc.match(/\.title-tooltip\s*\{[\s\S]*?\}/)
    assert.ok(tooltipBlockMatch, 'expected .title-tooltip CSS rule')
    const tooltipRule = tooltipBlockMatch[0]
    assert.ok(tooltipRule.includes('pointer-events: none;'))
    assert.ok(tooltipRule.includes('z-index: 9999;'))
    assert.ok(tooltipRule.includes('background: var(--tooltip-bg);'))
    assert.ok(tooltipRule.includes('color: var(--tooltip-text);'))
    assert.ok(tooltipRule.includes('padding: 7px 10px;'))
    assert.ok(tooltipRule.includes('border-radius: 8px;'))
    assert.equal(/border-left/.test(tooltipRule), false, 'tooltip must not render a left accent bar')
    assert.equal(/\.title-tooltip::before/.test(cssSrc), false, 'tooltip must not render a ::before left accent bar')
  })

  test('resolveWorkingDurationTier maps elapsed runtime across all 4 heat tier boundaries and guards invalid inputs', () => {
    const MIN = 60_000
    assert.equal(resolveWorkingDurationTier(-10_000), 'normal')
    assert.equal(resolveWorkingDurationTier(-1), 'normal')
    assert.equal(resolveWorkingDurationTier(Number.NaN), 'normal')
    assert.equal(resolveWorkingDurationTier(Number.POSITIVE_INFINITY), 'normal')
    assert.equal(resolveWorkingDurationTier(Number.NEGATIVE_INFINITY), 'normal')
    assert.equal(resolveWorkingDurationTier(0), 'normal')
    assert.equal(resolveWorkingDurationTier(4 * MIN + 59_000), 'normal')
    assert.equal(resolveWorkingDurationTier(5 * MIN - 1), 'normal')
    assert.equal(resolveWorkingDurationTier(5 * MIN), 'warm')
    assert.equal(resolveWorkingDurationTier(11 * MIN + 59_000), 'warm')
    assert.equal(resolveWorkingDurationTier(12 * MIN - 1), 'warm')
    assert.equal(resolveWorkingDurationTier(12 * MIN), 'warn')
    assert.equal(resolveWorkingDurationTier(24 * MIN + 59_000), 'warn')
    assert.equal(resolveWorkingDurationTier(25 * MIN - 1), 'warn')
    assert.equal(resolveWorkingDurationTier(25 * MIN), 'critical')
    assert.equal(resolveWorkingDurationTier(2 * 60 * MIN), 'critical')
  })

  test('resolveWorkingAnimationPeriodMs slows monotonically across all 4 duration tiers for both parent dot pulses and subtask sheens', () => {
    const tiers = ['normal', 'warm', 'warn', 'critical'] as const
    const parentPeriods = tiers.map((tier) => resolveWorkingAnimationPeriodMs(tier, false))
    const subtaskPeriods = tiers.map((tier) => resolveWorkingAnimationPeriodMs(tier, true))

    assert.deepEqual(parentPeriods, [1600, 2200, 2800, 3600])
    assert.deepEqual(subtaskPeriods, [1800, 2800, 4200, 6500])

    for (let i = 1; i < tiers.length; i += 1) {
      assert.ok(parentPeriods[i] > parentPeriods[i - 1], `parent dot pulse period must slow with age: ${tiers[i - 1]} -> ${tiers[i]}`)
      assert.ok(subtaskPeriods[i] > subtaskPeriods[i - 1], `subtask period must slow with age: ${tiers[i - 1]} -> ${tiers[i]}`)
    }

    // Invalid/missing tier falls back safely to normal
    assert.equal(resolveWorkingAnimationPeriodMs(undefined, false), 1600)
    assert.equal(resolveWorkingAnimationPeriodMs(null, true), 1800)
    assert.equal(resolveWorkingAnimationPeriodMs('unknown', false), 1600)
    assert.equal(resolveWorkingAnimationPeriodMs('', true), 1800)
  })

  test('Plan B running heat & subtask shimmer invariants: quiet parent dot/timer heat without orbiting marquee, subtask neutral-border sheen, zero left accent bars', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. Unified heat tiers without thinking/executing color split or parent orbiting border marquee
    assert.equal(panelSrc.includes('phase-thinking'), false)
    assert.equal(panelSrc.includes('phase-executing'), false)
    assert.equal(panelSrc.includes('badge-thinking'), false)
    assert.equal(cssSrc.includes('phase-thinking'), false)
    assert.equal(cssSrc.includes('badge-thinking'), false)
    assert.equal(cssSrc.includes('.card.is-running-beam.is-current::before'), false)
    assert.equal(cssSrc.includes('.card:not(.is-subtask).is-running-beam::before'), false, 'Plan B removes parent orbiting border marquee')
    assert.equal(cssSrc.includes('@keyframes beam-orbit'), false, 'Plan B removes dead beam-orbit keyframes')
    assert.equal(cssSrc.includes('@property --beam-angle'), false, 'Plan B removes dead --beam-angle property')

    // 2. Panel writes initial data-duration-tier, updates dataset.durationTier in-place on live tick, and locks phase via resolveWorkingAnimationPeriodMs
    assert.ok(panelSrc.includes('data-duration-tier="${durationTier}"'))
    assert.ok(panelSrc.includes('beamCard.dataset.durationTier !== nextTier'))
    assert.ok(panelSrc.includes('beamCard.dataset.durationTier = nextTier'))
    assert.ok(panelSrc.includes('resolveWorkingAnimationPeriodMs('))
    assert.ok(panelSrc.includes('syncWorkingBeamPhase(beamCard)'))
    assert.equal(panelSrc.includes('BEAM_CRITICAL_PERIOD_MS'), false)
    assert.equal(panelSrc.includes('SUBTASK_SHEEN_CRITICAL_PERIOD_MS'), false)

    // 3. CSS defines warm / warn / critical heat tiers for light & dark themes without left accent bar
    for (const tier of ['warm', 'warn', 'critical']) {
      assert.ok(cssSrc.includes(`.card.is-running-beam[data-duration-tier='${tier}']`))
      assert.ok(cssSrc.includes(`html.dark .card.is-running-beam[data-duration-tier='${tier}']`))
    }
    const beamSection = cssSrc.slice(cssSrc.indexOf('.card.is-running-beam {'), cssSrc.indexOf('.card.compact'))
    assert.equal(/border-left/.test(beamSection), false, 'running heat styles must not add a left accent bar')

    // 4. CSS --dot-pulse-period and --sheen-period match resolveWorkingAnimationPeriodMs and increase monotonically (slower with age)
    const extractRuleBlock = (selector: string): string => {
      const idx = beamSection.indexOf(`${selector} {`)
      assert.ok(idx >= 0, `expected CSS rule for ${selector}`)
      const end = beamSection.indexOf('}', idx)
      return beamSection.slice(idx, end + 1)
    }
    const extractSecondsMs = (block: string, prop: '--dot-pulse-period' | '--sheen-period'): number => {
      const m = block.match(new RegExp(`${prop}:\\s*([0-9.]+)s;`))
      assert.ok(m, `expected ${prop} in CSS block:\n${block}`)
      return Math.round(Number(m[1]) * 1000)
    }

    const cssTierSelectors = [
      { tier: 'normal' as const, selector: '.card.is-running-beam' },
      { tier: 'warm' as const, selector: ".card.is-running-beam[data-duration-tier='warm']" },
      { tier: 'warn' as const, selector: ".card.is-running-beam[data-duration-tier='warn']" },
      { tier: 'critical' as const, selector: ".card.is-running-beam[data-duration-tier='critical']" }
    ]
    const cssDotPeriods: number[] = []
    const cssSheenPeriods: number[] = []
    for (const { tier, selector } of cssTierSelectors) {
      const block = extractRuleBlock(selector)
      const dotMs = extractSecondsMs(block, '--dot-pulse-period')
      const sheenMs = extractSecondsMs(block, '--sheen-period')
      assert.equal(dotMs, resolveWorkingAnimationPeriodMs(tier, false), `CSS --dot-pulse-period mismatch for ${tier}`)
      assert.equal(sheenMs, resolveWorkingAnimationPeriodMs(tier, true), `CSS --sheen-period mismatch for ${tier}`)
      cssDotPeriods.push(dotMs)
      cssSheenPeriods.push(sheenMs)
    }
    for (let i = 1; i < cssTierSelectors.length; i += 1) {
      assert.ok(cssDotPeriods[i] > cssDotPeriods[i - 1], 'CSS --dot-pulse-period must strictly increase across tiers')
      assert.ok(cssSheenPeriods[i] > cssSheenPeriods[i - 1], 'CSS --sheen-period must strictly increase across tiers')
    }

    // 5. Parent running cards keep quiet pulsing status dot + heat timer; subtask running cards keep GPU heat shimmer sweep with neutral border
    assert.ok(beamSection.includes('.card:not(.is-subtask).is-running-beam .badge-running .dot'))
    assert.ok(beamSection.includes('pulse-dot var(--dot-pulse-period'))
    assert.ok(beamSection.includes('.card.is-subtask.is-running-beam {'))
    assert.ok(beamSection.includes('overflow: hidden;'))
    assert.ok(beamSection.includes('.card.is-subtask.is-running-beam > *'))
    assert.ok(beamSection.includes('.card.is-subtask.is-running-beam::before'))
    assert.ok(beamSection.includes('subtask-sheen-sweep'))
    assert.ok(cssSrc.includes('@keyframes subtask-sheen-sweep'))
    assert.ok(cssSrc.includes('translate3d(-115%, 0, 0)'))
    assert.ok(beamSection.includes('.card.is-subtask.is-running-beam:not(.is-current)'))
    assert.ok(beamSection.includes('border-color: var(--border);'))
  })

  test('unread review tab borderless radial center-burst strobe invariants: zero border/box-shadow/rect fill, feathered transparent ::before glow, 0.40s/0.34s period, elevated text, reduced-motion fallback', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    const flashStart = cssSrc.indexOf('/* --- Unread Review tab:')
    const flashEnd = cssSrc.indexOf('/* --- Scrollable main list --- */')
    assert.ok(flashStart >= 0 && flashEnd > flashStart, 'expected unread review tab flash CSS section')
    const flashSection = cssSrc.slice(flashStart, flashEnd)

    assert.equal(/border-left/.test(flashSection), false, 'unread tab flash must never add a left accent bar')
    assert.equal(/border-color/.test(flashSection), false, 'unread tab flash must never highlight border-color')
    assert.equal(/background-color/.test(flashSection), false, 'unread tab flash must never paint a rectangular background-color fill')
    assert.equal(/inset\s+0\s+0\s+0/.test(flashSection), false, 'unread tab flash must never draw an inset 1px border ring')
    const boxShadowValues = Array.from(flashSection.matchAll(/box-shadow\s*:\s*([^;]+);/g), (m) => m[1].trim())
    assert.ok(boxShadowValues.length > 0, 'expected explicit box-shadow: none resets')
    assert.ok(boxShadowValues.every((v) => v === 'none'), 'unread tab flash must never add rectangular box-shadow outlines')
    assert.ok(flashSection.includes('overflow: visible;'))
    assert.ok(flashSection.includes('background: transparent;'))
    assert.ok(flashSection.includes('border: none;'))
    assert.ok(flashSection.includes('box-shadow: none;'))
    assert.ok(flashSection.includes('position: relative;'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review:not(.active) > *'))
    assert.ok(flashSection.includes('z-index: 1;'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review:not(.active)::before'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review.is-unread-danger:not(.active)::before'))
    assert.ok(flashSection.includes('radial-gradient(\n    ellipse 48% 48% at 50% 50%'))
    assert.ok(flashSection.includes('transparent 88%'))
    assert.ok(flashSection.includes('@keyframes tab-flash-radial-burst'))
    assert.ok(flashSection.includes('scale(1.16)'))
    assert.ok(flashSection.includes('scale(0.50)'))
    assert.ok(flashSection.includes('0.40s'))
    assert.ok(flashSection.includes('0.34s'))
    assert.ok(flashSection.includes('text-shadow:'))
    assert.ok(flashSection.includes('@media (prefers-reduced-motion: reduce)'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review:not(.active)::before {\n    animation: none;'))
  })

  test('interrupted card UI invariants: resume button, warning badge, and zero left accent bars', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    assert.ok(panelSrc.includes('data-action="resume"'))
    assert.ok(panelSrc.includes('继续中…'))
    assert.ok(panelSrc.includes("'card.resume'"))
    assert.ok(panelSrc.includes('⚠ ${esc(info.label)}'))

    const interruptedRule = cssSrc.match(/\.card\.is-interrupted\s*\{[\s\S]*?\}/)
    assert.ok(interruptedRule, 'expected .card.is-interrupted CSS rule')
    assert.equal(/border-left/.test(interruptedRule[0]), false, 'interrupted card must not render a left accent bar')
  })

  test('native desktop user-select invariants: global UI non-selectable with targeted copyable allowlist and button lock', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. Root document shell disables text selection by default (native desktop feel)
    const rootBlock = cssSrc.match(/html,\s*body\s*\{[\s\S]*?\}/)?.[0]
    assert.ok(rootBlock, 'expected html, body CSS rule')
    assert.ok(rootBlock.includes('user-select: none;'))
    assert.ok(rootBlock.includes('-webkit-user-select: none;'))

    // 2. Images and SVGs are neither selectable nor draggable
    const mediaBlock = cssSrc.match(/img,\s*svg\s*\{[\s\S]*?\}/)?.[0]
    assert.ok(mediaBlock, 'expected img, svg CSS rule')
    assert.ok(mediaBlock.includes('user-select: none;'))
    assert.ok(mediaBlock.includes('-webkit-user-select: none;'))
    assert.ok(mediaBlock.includes('-webkit-user-drag: none;'))

    // 3. Targeted allowlist enables text selection only on inputs & full/copyable bodies
    const allowlistMatch = cssSrc.match(/([^{}]+)\{\s*user-select:\s*text;\s*-webkit-user-select:\s*text;\s*\}/)
    assert.ok(allowlistMatch, 'expected user-select: text allowlist rule')
    const selectors = allowlistMatch[1]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const required of [
      'input',
      'textarea',
      "[contenteditable='true']",
      '.preview-full',
      '.md-body',
      '.md-body *',
      '.mode-hub .worklog-item > .preview-text',
      '.tbl-title',
      '.tbl-summary',
      '.commit-chip',
      '.mermaid-code',
      'pre',
      'code'
    ]) {
      assert.ok(selectors.includes(required), `missing selector in user-select allowlist: ${required}`)
    }
    // Collapsed preview summaries must never be globally allowlisted
    assert.equal(selectors.includes('.preview-text'), false)
    assert.equal(selectors.includes('.preview-float-text'), false)
    assert.equal(selectors.includes('.card-prompt'), false)

    // 4. Interactive buttons (including inside .md-body and .preview-actions) stay non-selectable after allowlist
    const buttonLockMatch = cssSrc.match(
      /button,\s*button\s*\*,[\s\S]*?\.preview-actions\s+button[\s\S]*?\{\s*user-select:\s*none;\s*-webkit-user-select:\s*none;\s*\}/
    )
    assert.ok(buttonLockMatch, 'expected button non-selectable override rule')
    assert.ok(
      cssSrc.indexOf(buttonLockMatch[0]) > cssSrc.indexOf(allowlistMatch[0]),
      'button non-selectable rule must follow user-select: text allowlist in cascade order'
    )
  })

  test('bottom-center toast invariants (Item 161): centered floating dock, semantic .toast-dot, elevated dark/light surface, damped entrance, reduced-motion fallback, zero left bars', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    const toastStart = cssSrc.indexOf('/* --- Fixed bottom-center toast dock')
    const toastEnd = cssSrc.indexOf('/* --- Sidebar Worklog & Todo mini views --- */')
    assert.ok(toastStart >= 0 && toastEnd > toastStart, 'expected bottom-center toast CSS section')
    const toastSection = cssSrc.slice(toastStart, toastEnd)

    // 1. Centered bottom dock with 0px layout shift and narrow-sidebar width guard
    const dockRule = toastSection.match(/\.toast-dock\s*\{[\s\S]*?\}/)?.[0]
    assert.ok(dockRule, 'expected .toast-dock rule')
    assert.ok(dockRule.includes('position: fixed;'))
    assert.ok(dockRule.includes('left: 50%;'))
    assert.ok(dockRule.includes('bottom: 14px;'))
    assert.ok(dockRule.includes('transform: translateX(-50%);'))
    assert.ok(dockRule.includes('width: max-content;'))
    assert.ok(dockRule.includes('max-width: calc(100vw - 24px);'))
    assert.ok(dockRule.includes('align-items: center;'))
    assert.ok(dockRule.includes('pointer-events: none;'))
    assert.equal(dockRule.includes('right:'), false, '.toast-dock must be centered rather than pinned to right edge')

    // 2. Elevated floating surface, semantic .toast-dot colors, damped entrance, reduced-motion fallback, zero left bars
    assert.equal(/border-left/.test(toastSection), false, 'toast must never render a left accent bar')
    assert.ok(toastSection.includes('rgba(38, 44, 58, 0.95)'))
    assert.ok(toastSection.includes('backdrop-filter: blur(12px);'))
    assert.ok(toastSection.includes('.toast-dot {'))
    assert.ok(toastSection.includes('#34d399'))
    assert.ok(toastSection.includes('#60a5fa'))
    assert.ok(toastSection.includes('#fbbf24'))
    assert.ok(toastSection.includes('#fb7185'))
    assert.ok(toastSection.includes('@keyframes toast-enter-up'))
    assert.ok(toastSection.includes('190ms cubic-bezier(0.22, 1, 0.36, 1)'))
    assert.ok(toastSection.includes('translateY(8px) scale(0.96)'))
    assert.ok(toastSection.includes('@media (prefers-reduced-motion: reduce)'))

    // 3. panel.ts renders semantic .toast-dot + .toast-text while preserving action & close controls
    const renderBlock = panelSrc.match(/function renderToasts\(\): void \{[\s\S]*?\n\}/)?.[0]
    assert.ok(renderBlock, 'expected renderToasts() in panel.ts')
    assert.ok(renderBlock.includes('<span class="toast-dot" aria-hidden="true"></span>'))
    assert.ok(renderBlock.includes('<span class="toast-text">${esc(t.text)}</span>'))
    assert.ok(renderBlock.includes('data-toast-action='))
    assert.ok(renderBlock.includes('data-toast-close='))
  })

  test('working card subtask UI invariants (Item 162): removes redundant 回上游 → button while keeping parent subtask toggle button', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // 1. No redundant "回上游 →" button anywhere in panel.ts
    assert.equal(panelSrc.includes('回上游 →'), false)

    // 2. renderWorkingCard keeps parent toggle-working-children button and does not render parentSessionId open buttons
    const workingCardStart = panelSrc.indexOf('function renderWorkingCard(')
    const workingCardEnd = panelSrc.indexOf('function renderSnoozedCard(')
    assert.ok(workingCardStart >= 0 && workingCardEnd > workingCardStart, 'expected renderWorkingCard() in panel.ts')
    const workingCardSrc = panelSrc.slice(workingCardStart, workingCardEnd)

    assert.ok(workingCardSrc.includes('if (workingChildCount > 0)'))
    assert.ok(workingCardSrc.includes('data-action="toggle-working-children"'))
    assert.ok(workingCardSrc.includes('btn-nav-chip preview-inline-btn'))
    assert.equal(workingCardSrc.includes('renderCardOpenButton('), false)
    assert.equal(workingCardSrc.includes('parentSessionId'), false)
  })
})
