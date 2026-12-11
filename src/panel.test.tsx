import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import * as panelModule from './panel'
import {
  ARRIVAL_HIGHLIGHT_TTL_MS,
  detailPresentation,
  detectBucketArrivals,
  pruneArrivalHighlights,
  resolveCurrentCardId
} from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function sampleSnapshot(): BoardSnapshot {
  const now = 1796400100000
  return {
    cards: [
      {
        id: 'c-decision',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'waiting',
        bucket: 'review',
        needsDecision: true,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-1',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-0',
        title: '导航方案二选一确认',
        replyPreview: '请拍板选择方案 A 还是方案 B。',
        promptPreview: '对比两版导航信息密度',
        updatedAt: now - 10_000,
        reviewSinceAt: now - 10_000,
        completedAt: null,
        snooze: null
      },
      {
        id: 'c-review',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-1',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-1',
        title: '首页导航改版',
        replyPreview: '首屏方案已经改好，等你确认。',
        promptPreview: '优化首屏布局',
        updatedAt: now - 60_000,
        reviewSinceAt: now - 60_000,
        completedAt: null,
        snooze: null
      },
      {
        id: 'c-working',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        bucket: 'working',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-2',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-2',
        title: '自动化部署流水线重构',
        promptPreview: '梳理构建缓存并缩短 CI 耗时',
        replyPreview: '',
        updatedAt: now,
        reviewSinceAt: null,
        completedAt: null,
        snooze: null
      },
      {
        id: 'c-snoozed',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'snoozed',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-3',
        workspace: '运维助手',
        repo: 'Bots',
        paneKey: 'p-3',
        isBotChat: true,
        botName: '运维助手',
        title: '路由策略周末复核',
        replyPreview: '已同步最新节点。',
        updatedAt: now - 120_000,
        reviewSinceAt: now - 120_000,
        completedAt: null,
        snooze: { mode: 'until_new_reply', snoozedAt: now - 30_000, untilAt: null }
      },
      {
        id: 'c-done',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        bucket: 'done',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-4',
        workspace: '运维脚本',
        repo: 'infra-ops',
        paneKey: 'p-4',
        title: '日志采集与告警复测',
        replyPreview: '已完成。',
        updatedAt: now - 3600_000,
        reviewSinceAt: null,
        completedAt: now - 1800_000,
        snooze: null
      }
    ],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 2, workingCount: 0, snoozedCount: 0 },
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 0, workingCount: 1, snoozedCount: 0 },
      { name: '运维助手', repo: 'Bots', reviewCount: 0, workingCount: 0, snoozedCount: 1 }
    ],
    focusedWorkspace: '前端改版',
    focusedWorkspaceId: 'wt-1',
    focusedSessionId: 'c-review',
    recentArrivals: null,
    settings: {
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 2, needsDecision: 1, working: 1, snoozed: 1, done: 1 },
    revision: 1,
    refreshedAt: now,
    error: null
  }
}

test('hydrates instantly from storage view cache, switches 4 native Tabs, and toggles compact/standard density', async () => {
  const snap = sampleSnapshot()
  const host = mockHost({
    storage: { 'board-view-cache-v1': snap as unknown as never },
    requests: {
      'board.get': () => snap,
      'card.detail': ({ id }: { id: string }) => ({ ok: true, text: `全文：${id}` })
    }
  })

  panel = await mount(panelModule, { host })

  // Default tab is 待审 (review) in standard density: omits redundant heading, shows promptPreview context, asymmetric single-row actions, and current badge.
  assert.equal(panel.find({ text: '审查看板' }), null)
  assert.ok(panel.find({ text: /导航方案二选一确认/ }))
  assert.ok(panel.find({ text: /请拍板选择方案 A 还是方案 B/ }))
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /首屏方案已经改好，等你确认/ }))
  assert.ok(panel.find({ text: '当前' }))
  assert.ok(panel.find({ role: 'button', text: '完成' }))
  assert.ok(panel.find({ role: 'button', text: '回复' }))
  assert.ok(panel.find({ role: 'button', text: '查看' }))
  assert.ok(panel.find({ label: '暂缓' }))
  const buttonOrder = panel.findAll({ role: 'button' }).map((item) => item.text)
  const decisionIndex = buttonOrder.indexOf('去处理')
  assert.deepEqual(buttonOrder.slice(decisionIndex, decisionIndex + 3), ['去处理', '查看', '回复'])
  const completeIndex = buttonOrder.indexOf('完成')
  assert.deepEqual(buttonOrder.slice(completeIndex, completeIndex + 3), ['完成', '查看', '回复'])
  assert.equal(panel.find({ role: 'button', text: '展开全文' }), null)
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)
  assert.ok(panel.find({ text: /对比两版导航信息密度/ }))

  // Switch density from 标准 -> 紧凑 hides promptPreview context.
  await panel.press({ role: 'button', text: '标准' })
  assert.ok(panel.find({ role: 'button', text: '紧凑' }))
  assert.equal(panel.find({ text: /对比两版导航信息密度/ }), null)

  // Switch across native Tabs: 进行中 -> 暂缓 -> 已完成.
  await panel.select({ label: '审查分栏' }, 'working')
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  assert.ok(panel.find({ role: 'button', text: '查看进度' }))

  await panel.select({ label: '审查分栏' }, 'snoozed')
  assert.ok(panel.find({ text: /路由策略周末复核/ }))
  assert.ok(panel.find({ text: /等新回复/ }))
  assert.ok(panel.find({ role: 'button', text: '恢复待审' }))

  await panel.select({ label: '审查分栏' }, 'done')
  assert.ok(panel.find({ text: /日志采集与告警复测/ }))
  assert.ok(panel.find({ label: '移回待审' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})


test('supports batch clearNonBlocking with top Undo Callout and snooze/complete actions', async () => {
  const snap = sampleSnapshot()
  let clearedSnap: BoardSnapshot | null = null
  let undoneCalled: string | null = null

  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'board.clearNonBlocking': () => {
        clearedSnap = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === 'c-review' ? { ...c, bucket: 'done', completedAt: 1796400200000 } : c)),
          counts: { ...snap.counts, review: 1, done: 2 }
        }
        return {
          ok: true,
          batchId: 'undo-batch-1',
          clearedCount: 1,
          skippedDecisionCount: 1,
          expiresAt: Date.now() + 60_000,
          snapshot: clearedSnap
        }
      },
      'board.undoClear': (input: unknown) => {
        const { batchId } = input as { batchId: string }
        undoneCalled = batchId
        return { ok: true, message: '已撤销', snapshot: snap }
      },
      'card.detail': ({ id }: { id: string }) => ({ ok: true, text: `全文：${id}` })
    }
  })

  panel = await mount(panelModule, { host })

  await panel.press({ role: 'button', text: /清空非阻塞 \(1\)/ })
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.ok(panel.find({ text: /导航方案二选一确认/ }))
  assert.ok(panel.find({ text: /已归档 1 条/ }))
  assert.ok(panel.find({ text: /跳过 1 拍板/ }))

  await panel.press({ role: 'button', text: '撤销' })
  assert.equal(undoneCalled, 'undo-batch-1')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /已归档 1 条/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})


test('filters by workspace select and search input, and sends multiline quick reply via Textarea', async () => {
  const snap = sampleSnapshot()
  let repliedPayload: { id: string; text: string } | null = null
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.reply': (input: unknown) => {
        repliedPayload = input as { id: string; text: string }
        return {
          ok: true,
          snapshot: {
            ...snap,
            cards: snap.cards.map((c) => (c.id === 'c-review' ? { ...c, bucket: 'working', rawState: 'working' } : c)),
            counts: { ...snap.counts, review: 1, working: 2 }
          }
        }
      },
      'card.detail': () => ({ ok: true, text: '首屏方案已经改好。\n\n完整方案包含导航结构、信息密度和移动端适配。' })
    }
  })

  panel = await mount(panelModule, { host })

  await panel.type({ label: '搜索对话' }, '首页导航')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /导航方案二选一确认/ }), null)

  await panel.press({ role: 'button', text: '回复' })
  await panel.settled()
  assert.ok(panel.find({ text: /完整方案包含导航结构、信息密度和移动端适配/ }))
  assert.equal(panel.find({ role: 'button', text: '收起全文' }), null)
  assert.equal(panel.find({ role: 'button', text: '收起' }), null)
  await panel.type({ label: '快捷回复' }, '第一行意见\n第二行补充')
  await panel.press({ role: 'button', text: '发送' })
  assert.deepEqual(repliedPayload, { id: 'c-review', text: '第一行意见\n第二行补充' })
  assert.equal(panel.find({ text: /完整方案包含导航结构、信息密度和移动端适配/ }), null)
  assert.equal(panel.find({ label: '快捷回复' }), null)

  await panel.type({ label: '搜索对话' }, '', { replace: true })
  await panel.select({ label: '筛选工作区' }, '后端接口服务')
  assert.ok(panel.find({ role: 'button', text: /查看全部工作区（1）/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})


test('long messages prewarm cache, retain summary during loading without height collapse, and invalidate on cursor change', async () => {
  const snap = sampleSnapshot()
  const longReviewCard = {
    ...snap.cards.find((card) => card.id === 'c-review')!,
    replyPreview: '这是一段很长的回复摘要内容，用于在加载全文时原位保持高度不塌陷。'.repeat(5),
    replyHash: 'long-hash-1'
  }
  const longSnoozedCard = {
    ...snap.cards.find((card) => card.id === 'c-snoozed')!,
    replyPreview: '暂缓卡长摘要在加载期间必须原位保留不塌陷。'.repeat(6),
    replyHash: 'snoozed-hash-1'
  }
  const customSnap: BoardSnapshot = {
    ...snap,
    cards: [longReviewCard, longSnoozedCard],
    counts: { ...snap.counts, review: 1, needsDecision: 0, snoozed: 1, working: 0, done: 0 }
  }
  let reviewDetailLoads = 0
  let holdSnoozedDetail: ((res: { ok: boolean; text: string }) => void) | null = null
  const host = mockHost({
    requests: {
      'board.get': () => customSnap,
      'card.detail': ({ id }: { id: string }) => {
        if (id === 'c-snoozed') {
          return new Promise((resolve) => {
            holdSnoozedDetail = resolve
          })
        }
        reviewDetailLoads += 1
        return { ok: true, text: '这是完整的 Agent 消息正文。' }
      }
    }
  })

  panel = await mount(panelModule, { host })
  await panel.settled()
  assert.equal(reviewDetailLoads, 1, 'the visible review card is prewarmed')

  // Cache hit opens instantly with 0 additional requests.
  assert.ok(panel.find({ role: 'button', text: '展开全文' }))
  await panel.press({ role: 'button', text: '回复' })
  assert.equal(reviewDetailLoads, 1)
  assert.ok(panel.find({ text: /这是完整的 Agent 消息正文/ }))
  assert.equal(panel.find({ role: 'button', text: '收起全文' }), null)

  // Cancelling reply collapses auto-expanded detail cleanly.
  await panel.press({ role: 'button', text: '取消' })
  assert.equal(panel.find({ text: /这是完整的 Agent 消息正文/ }), null)
  assert.ok(panel.find({ role: 'button', text: '展开全文' }))

  // Updated reply cursor invalidates cache and triggers a fresh detail prewarm.
  const updated: BoardSnapshot = {
    ...customSnap,
    cards: [
      {
        ...longReviewCard,
        updatedAt: longReviewCard.updatedAt + 1000,
        replyHash: 'long-hash-2'
      },
      longSnoozedCard
    ]
  }
  await panel.post('board.changed', updated)
  await panel.settled()
  assert.equal(reviewDetailLoads, 2, 'cursor change invalidates old detail cache')

  // Uncached card (snoozed tab) retains original summary in place while loading (zero height collapse).
  await panel.select({ label: '审查分栏' }, 'snoozed')
  const pressPromise = panel.press({ role: 'button', text: '展开全文' })
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(holdSnoozedDetail, 'detail request should be in flight')
  assert.ok(panel.find({ text: /暂缓卡长摘要在加载期间必须原位保留不塌陷/ }))
  assert.ok(panel.find({ role: 'button', text: '展开中…' }))

  holdSnoozedDetail!({ ok: true, text: '暂缓卡完整正文已无缝展开。' })
  await pressPromise
  assert.ok(panel.find({ text: /暂缓卡完整正文已无缝展开/ }))
  assert.ok(panel.find({ role: 'button', text: '收起全文' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})


test('retains the summary presentation during detail loading', () => {
  assert.deepEqual(detailPresentation('仍在原位的摘要', '完整正文', true), {
    mode: 'preview',
    text: '仍在原位的摘要'
  })
  assert.deepEqual(detailPresentation('仍在原位的摘要', '完整正文', false), {
    mode: 'full',
    text: '完整正文'
  })
})

test('resolveCurrentCardId prioritizes exact session match, then workspace unique/home/recent fallback', () => {
  const snap = sampleSnapshot()
  // Exact session match within focused workspace
  assert.equal(
    resolveCurrentCardId(snap.cards, {
      focusedSessionId: 'c-review',
      focusedWorkspaceId: 'wt-1',
      focusedWorkspace: '前端改版'
    }),
    'c-review'
  )

  // Local opened card overrides within same workspace, but is ignored when host moved to another workspace
  assert.equal(
    resolveCurrentCardId(snap.cards, {
      localFocusedCardId: 'c-decision',
      focusedWorkspaceId: 'wt-1',
      focusedWorkspace: '前端改版'
    }),
    'c-decision'
  )
  assert.equal(
    resolveCurrentCardId(snap.cards, {
      localFocusedCardId: 'c-decision',
      focusedWorkspaceId: 'wt-2',
      focusedWorkspace: '后端接口服务'
    }),
    'c-working'
  )

  // Multi-card workspace without explicit sessionId prefers newest updatedAt (or isHomeChat)
  assert.equal(
    resolveCurrentCardId(snap.cards, {
      focusedWorkspaceId: 'wt-1',
      focusedWorkspace: '前端改版'
    }),
    'c-decision'
  )
})

test('detectBucketArrivals establishes zero-false-positive baseline, detects new arrivals, and expires cleanly', () => {
  const t0 = 1_700_000_000_000
  const initialCards = [
    { id: 'r1', bucket: 'review' as const },
    { id: 'w1', bucket: 'working' as const }
  ]

  // 1. Cold-start baseline MUST NEVER emit false positives.
  const step1 = detectBucketArrivals(
    null,
    { reviewNewIds: {}, workingNewIds: {}, reviewDelta: 0, workingDelta: 0, bannerExpiresAt: 0 },
    initialCards,
    t0
  )
  assert.equal(step1.state.reviewDelta, 0)
  assert.equal(step1.state.workingDelta, 0)
  assert.deepEqual(step1.state.reviewNewIds, {})
  assert.deepEqual(step1.state.workingNewIds, {})

  // 2. Post-baseline new review + working cards trigger delta & per-card TTL highlights.
  const step2 = detectBucketArrivals(
    step1.baseline,
    step1.state,
    [...initialCards, { id: 'r2', bucket: 'review' }, { id: 'w2', bucket: 'working' }],
    t0 + 1_000
  )
  assert.equal(step2.state.reviewDelta, 1)
  assert.equal(step2.state.workingDelta, 1)
  assert.equal(step2.state.reviewNewIds['r2'], t0 + 1_000 + ARRIVAL_HIGHLIGHT_TTL_MS)
  assert.equal(step2.state.workingNewIds['w2'], t0 + 1_000 + ARRIVAL_HIGHLIGHT_TTL_MS)
  assert.equal(step2.state.reviewNewIds['r1'], undefined)

  // 3. Same arrival reported simultaneously by worker (`serverArrivals`) and panel diff MUST deduplicate to +1 (never +2!).
  const step3 = detectBucketArrivals(
    step1.baseline,
    step1.state,
    [...initialCards, { id: 'r2', bucket: 'review' }],
    t0 + 2_000,
    {
      serverArrivals: {
        reviewIds: ['r2'],
        workingIds: [],
        reviewDelta: 1,
        workingDelta: 0,
        expiresAt: t0 + 2_000 + ARRIVAL_HIGHLIGHT_TTL_MS
      }
    }
  )
  assert.equal(step3.state.reviewDelta, 1)

  // 4. After TTL expires, highlights and deltas disappear automatically.
  const expired = pruneArrivalHighlights(step2.state, t0 + 1_000 + ARRIVAL_HIGHLIGHT_TTL_MS + 1)
  assert.equal(expired.reviewDelta, 0)
  assert.equal(expired.workingDelta, 0)
  assert.deepEqual(expired.reviewNewIds, {})
  assert.deepEqual(expired.workingNewIds, {})
})

test('panel shows zero-shift header & tab arrival indicator across tabs and updates current highlight on open/workspace switch', async () => {
  const snap = sampleSnapshot()
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.open': ({ id }: { id: string }) => ({
        ok: true,
        snapshot: { ...snap, focusedSessionId: id, focusedWorkspace: '后端接口服务', focusedWorkspaceId: 'wt-2' }
      }),
      'card.detail': ({ id }: { id: string }) => ({ ok: true, text: `全文：${id}` })
    }
  })

  panel = await mount(panelModule, { host })
  await panel.settled()

  // Initial load must NOT show any false-positive arrival indicator or "新" badge.
  assert.equal(panel.find({ text: /\+\d+ 待审/ }), null)
  assert.equal(panel.find({ text: '新' }), null)

  // Switch to 已完成 tab, then push a brand-new review card via `board.changed`.
  await panel.select({ label: '审查分栏' }, 'done')
  const withNewReview: BoardSnapshot = {
    ...snap,
    cards: [
      ...snap.cards,
      {
        id: 'c-brand-new',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-new',
        workspace: '新需求工作区',
        repo: 'new-repo',
        paneKey: 'p-new',
        title: '刚完成的新待审议题',
        replyPreview: '已输出完整评审意见。',
        updatedAt: snap.refreshedAt + 5000,
        reviewSinceAt: snap.refreshedAt + 5000,
        completedAt: null,
        snooze: null
      }
    ],
    counts: { ...snap.counts, review: 3 }
  }
  await panel.post('board.changed', withNewReview)
  await panel.settled()

  // Zero-shift clean count display: no redundant "+1" text noise in header or tabs; card keeps its own "新" badge.
  assert.equal(panel.find({ text: '新增' }), null)
  assert.equal(panel.find({ text: /\+\d+/ }), null)
  await panel.select({ label: '审查分栏' }, 'review')
  assert.ok(panel.find({ text: /刚完成的新待审议题/ }))
  assert.ok(panel.find({ text: '新' }))

  // Clicking "查看" on a card updates current highlight and dismisses its "新" badge.
  await panel.select({ label: '审查分栏' }, 'working')
  await panel.press({ role: 'button', text: '查看进度' })
  assert.ok(panel.find({ text: '当前' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})


test('renders pinned Needs you decision card with preset options, recommended mark, custom reply, and open chat action', async () => {
  const base = sampleSnapshot()
  const needsYouCard = {
    id: 'item:145',
    kind: 'item' as const,
    agent: 'antigravity',
    rawState: 'waiting' as const,
    bucket: 'review' as const,
    needsDecision: true,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'folder:bot-eng',
    workspace: '工程助手',
    repo: 'Bots',
    paneKey: 'p-item',
    isBotChat: true,
    botName: '工程助手',
    title: '审查看板 v0.4.0 发布策略确认',
    replyPreview: '是否现在发布 0.4.0？',
    itemNumber: 145,
    itemUid: 'uid-145',
    itemChatId: 'chat-bot-1',
    itemChatTitle: '1211｜优化｜继续',
    itemContext: '已完成全部图标资产质检与全站 Needs you 拍板卡片开发，单测全绿，等待最终拍板。'.repeat(5),
    itemQuestions: [
      {
        prompt: '是否现在合入 main 并重装 0.4.0？',
        options: [
          { label: '立即发布 0.4.0', detail: '合入 main 并重装生效' },
          { label: '稍后再说' }
        ],
        recommended: 0
      }
    ],
    itemVersion: 3,
    updatedAt: base.refreshedAt,
    reviewSinceAt: base.refreshedAt,
    completedAt: null,
    snooze: null
  }
  const snapWithItem: BoardSnapshot = {
    ...base,
    cards: [needsYouCard, ...base.cards],
    counts: { ...base.counts, review: 3, needsDecision: 2 }
  }
  const answeredCalls: { id: string; answer: string }[] = []
  const openedIds: string[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snapWithItem,
      'card.open': ({ id }: { id: string }) => {
        openedIds.push(id)
        return { ok: true, snapshot: snapWithItem }
      },
      'item.answer': (input: unknown) => {
        const payload = input as { id: string; answer: string }
        answeredCalls.push(payload)
        return {
          ok: true,
          message: '已将拍板回复发给 工程助手（#145）',
          snapshot: base
        }
      },
      'card.detail': ({ id }: { id: string }) => ({ ok: true, text: `全文：${id}` })
    }
  })

  panel = await mount(panelModule, { host })
  await panel.settled()

  assert.ok(panel.find({ text: '需你拍板' }))
  assert.ok(panel.find({ text: '#145' }))
  assert.ok(panel.find({ text: /是否现在合入 main 并重装 0.4.0/ }))
  assert.ok(panel.find({ role: 'button', text: '立即发布 0.4.0（推荐）' }))
  assert.ok(panel.find({ role: 'button', text: '稍后再说' }))

  // Expand & collapse item context inline without any RPC.
  await panel.press({ role: 'button', text: '展开背景' })
  assert.ok(panel.find({ role: 'button', text: '收起背景' }))
  await panel.press({ role: 'button', text: '收起背景' })

  // Custom reply flow works inline.
  await panel.press({ role: 'button', text: '自定义回复' })
  await panel.type({ label: '自定义拍板回复' }, '先合入 main，顺便跑一遍 320px 截图')
  await panel.press({ role: 'button', text: '提交回答' })
  assert.deepEqual(answeredCalls, [{ id: 'item:145', answer: '先合入 main，顺便跑一遍 320px 截图' }])
  assert.equal(panel.find({ text: '#145' }), null)

  // Re-post snapshot with item:145 to verify preset option click & open button.
  await panel.post('board.changed', snapWithItem)
  await panel.settled()
  await panel.press({ role: 'button', text: '查看' })
  assert.equal(openedIds[0], 'item:145')
  await panel.press({ role: 'button', text: '立即发布 0.4.0（推荐）' })
  assert.deepEqual(answeredCalls[1], { id: 'item:145', answer: '立即发布 0.4.0' })

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('working tab renders bidirectional jump buttons (看子任务 / 回上游) and opens linked target sessions', async () => {
  const base = sampleSnapshot()
  const parentWorking = {
    id: 'w-parent',
    kind: 'chat' as const,
    agent: 'antigravity',
    rawState: 'done' as const,
    bucket: 'working' as const,
    needsDecision: false,
    activeChildCount: 2,
    waitingForChildren: true,
    childSessionIds: ['w-child-new', 'w-child-old'],
    worktreeId: 'folder:bot-eng',
    workspace: '工程助手',
    repo: 'Bots',
    paneKey: 'p-parent',
    isBotChat: true,
    botName: '工程助手',
    title: '上游派发母对话',
    replyPreview: '正在等待 2 个子任务回报。',
    updatedAt: base.refreshedAt,
    reviewSinceAt: null,
    completedAt: null,
    snooze: null
  }
  const childWorking = {
    id: 'w-child-new',
    kind: 'chat' as const,
    agent: 'codex',
    rawState: 'working' as const,
    bucket: 'working' as const,
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    delegatedReviewerName: '工程助手',
    parentSessionId: 'w-parent',
    parentSessionTitle: '工程助手',
    worktreeId: 'wt-child',
    workspace: 'triage-v040',
    repo: 'orca-triage-inbox',
    paneKey: 'p-child',
    title: '隔离研发子任务',
    replyPreview: '正在补齐单测。',
    updatedAt: base.refreshedAt + 1000,
    reviewSinceAt: null,
    completedAt: null,
    snooze: null
  }
  const snap: BoardSnapshot = {
    ...base,
    cards: [parentWorking, childWorking],
    counts: { review: 0, needsDecision: 0, working: 2, snoozed: 0, done: 0 },
    focusedWorkspace: 'triage-v040',
    focusedWorkspaceId: 'wt-child',
    focusedSessionId: 'w-child-new'
  }
  const openedIds: string[] = []
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.open': ({ id }: { id: string }) => {
        openedIds.push(id)
        return { ok: true, snapshot: snap }
      }
    }
  })

  panel = await mount(panelModule, { host })
  await panel.settled()
  await panel.select({ label: '审查分栏' }, 'working')

  // Parent card exposes 看子任务 (2) pointing to the newest child (`w-child-new`).
  assert.ok(panel.find({ role: 'button', text: '看子任务 (2)' }))
  // Child card (currently focused) exposes tree connector `└`, clear `子任务` badge, and 当前窗口 + 回上游 pointing to `w-parent`.
  assert.ok(panel.find({ text: '└' }))
  assert.ok(panel.find({ text: '子任务' }))
  assert.ok(panel.find({ role: 'button', text: '当前窗口' }))
  assert.ok(panel.find({ role: 'button', text: '回上游' }))

  await panel.press({ role: 'button', text: '看子任务 (2)' })
  await panel.press({ role: 'button', text: '回上游' })
  assert.deepEqual(openedIds, ['w-child-new', 'w-parent'])

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})
