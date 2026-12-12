import { assert, describe, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem } from './protocol'
import {
  INTERRUPTION_RECENCY_WINDOW_MS,
  OPEN_DISPATCH_INTERRUPTION_WINDOW_MS,
  applyWorktreeHierarchy,
  detectSessionInterruption,
  extractSessionIdFromPaneKey,
  extractStructuredFromAskText,
  findChatElementInTree,
  findChatElementsInTree,
  formatSessionRef,
  isNeedsYouStatus,
  isWorkerDispatchClosed,
  parseDelegatedLaunchPrompt,
  parseInterAgentPrompt,
  parseNeedsYouItem,
  parsePendingQuestionPayload,
  parseTaskStepsPayload,
  shouldFallbackToNextClickCandidate,
  shouldHideStaleCompletedSteps,
  shouldHideStaleTaskSteps,
  shouldRetryClickWithRestoreWindow,
  syncCachedSessionTitle
} from './orcaCli'
import {
  COMPACT_AFTER_MS,
  archiveCard,
  buildCards,
  cleanPromptPreview,
  compactReply,
  emptyStore,
  markCardDone,
  markCardWorking,
  normalizeStore,
  parseHiddenWorkspaces,
  reconcileSessions,
  snoozeCard,
  reopenCardToReview,
  unarchiveCard
} from './state'

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'sess-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: '后端接口服务',
    repo: 'acme-platform',
    paneKey: 'pane-1',
    title: '登录鉴权中间件重构',
    lastAssistantMessage: '方案已写完，请审查。',
    updatedAt: 1000,
    ...overrides
  }
}

describe('review state machine', () => {
  test('cleanPromptPreview removes inter-agent envelopes and keeps readable subject or body', () => {
    assert.equal(
      cleanPromptPreview(
        '──── From: ORCA_SESSION_ID:11111111-1111-4111-8111-111111111111 ────\nSubject: Re: 登录问题\n请检查登录超时原因。'
      ),
      '请检查登录超时原因。'
    )
    assert.equal(
      cleanPromptPreview('—— From: ORCA_SESSION_ID:11111111 ———— Subject: Re: 请确认发布窗口'),
      '请确认发布窗口'
    )
    assert.equal(
      cleanPromptPreview(
        '---- From: STRUCTWORKER_22222222\nTo: ORCA_SESSION_ID:33333333\nSubject: 汇总接口改动\n\n接口改动已完成，请复核。'
      ),
      '接口改动已完成，请复核。'
    )
    assert.equal(cleanPromptPreview('──── From: ORCA_SESSION_ID:11111111 ────\nSubject: Re: 检查构建产物'), '检查构建产物')
    assert.equal(
      cleanPromptPreview(
        '──── From: ORCA_SESSION_ID:11111111 (worker_done) ────\nSubject: done\nReply with: orca orchestration reply --id msg_123'
      ),
      ''
    )
    assert.equal(cleanPromptPreview('普通用户问题：请解释这段逻辑。'), '普通用户问题：请解释这段逻辑。')
  })

  test('first run seeds historical idle sessions into done while keeping working and waiting active', () => {
    const res = reconcileSessions(
      emptyStore(),
      [
        session({ id: 'old-done', rawState: 'done', updatedAt: 100 }),
        session({ id: 'active-work', rawState: 'working', updatedAt: 200 }),
        session({ id: 'needs-me', rawState: 'waiting', updatedAt: 300 })
      ],
      { now: 500, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(res.store.bootstrapped, true)
    assert.equal(res.store.records['old-done'].bucket, 'done')
    assert.equal(res.store.records['active-work'].bucket, 'working')
    assert.equal(res.store.records['needs-me'].bucket, 'review')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('working -> done automatically enters persistent review state and stays there across refreshes', () => {
    const sWorking = session({ id: 'task-1', rawState: 'working', updatedAt: 1000, lastAssistantMessage: '' })
    const step1 = reconcileSessions(emptyStore(), [sWorking], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(step1.store.records['task-1'].bucket, 'working')

    const sReplied = session({ id: 'task-1', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '已完成初稿' })
    const step2 = reconcileSessions(step1.store, [sReplied], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['task-1'].bucket, 'review')
    assert.equal(step2.newlyInReview.length, 1)

    // Subsequent refreshes never auto-clear review.
    const step3 = reconcileSessions(step2.store, [sReplied], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['task-1'].bucket, 'review')
    assert.equal(step3.newlyInReview.length, 0)
  })

  test('manual done persists until a newer reply arrives or user reopens', () => {
    const s1 = session({ id: 'task-2', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '第一版回复' })
    const seeded = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(seeded.store.records['task-2'].bucket, 'review')

    const doneStore = markCardDone(seeded.store, s1, 3000)
    assert.equal(doneStore.records['task-2'].bucket, 'done')

    // Same reply stays done.
    const stillDone = reconcileSessions(doneStore, [s1], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(stillDone.store.records['task-2'].bucket, 'done')

    // New reply automatically wakes back into review.
    const s2 = session({ id: 'task-2', rawState: 'done', updatedAt: 5000, lastAssistantMessage: '第二版修改已完成' })
    const backToReview = reconcileSessions(stillDone.store, [s2], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(backToReview.store.records['task-2'].bucket, 'review')
    assert.equal(backToReview.newlyInReview.length, 1)

    // Manual complete then manual reopen.
    const doneAgain = markCardDone(backToReview.store, s2, 6000)
    const reopened = reopenCardToReview(doneAgain, s2, 7000)
    assert.equal(reopened.records['task-2'].bucket, 'review')
  })

  test('sending a reply moves card back to working and next done enters review', () => {
    const s1 = session({ id: 'task-3', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '初稿完成' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)
    assert.equal(workingStore.records['task-3'].bucket, 'working')

    const s2 = session({ id: 'task-3', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '按反馈改好了' })
    const back = reconcileSessions(workingStore, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(back.store.records['task-3'].bucket, 'review')
  })

  test('buildCards filters hidden workspaces and prioritizes needs-decision cards', () => {
    const sessions = [
      session({ id: 'a', workspace: '前端改版', rawState: 'done', updatedAt: 5000 }),
      session({ id: 'b', workspace: '前端改版', rawState: 'blocked', updatedAt: 1000 }),
      session({ id: 'c', workspace: '归档项目', rawState: 'done', updatedAt: 9000 })
    ]
    const rec = reconcileSessions(emptyStore(), sessions, { now: 9000, seedExistingDoneOnFirstRun: false })
    const { cards, counts } = buildCards(rec.store, sessions, parseHiddenWorkspaces('归档项目，其他'))
    assert.equal(cards.length, 2)
    assert.equal(cards[0].id, 'b')
    assert.equal(cards[0].needsDecision, true)
    assert.equal(counts.review, 2)
  })

  test('quick-reply grace window prevents premature bounce back to review before Orca flips working', () => {
    const s1 = session({ id: 'task-race', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复内容' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    // 500ms later, Orca CLI still shows old `done` reply -> stays `working`!
    const stalePoll = reconcileSessions(workingStore, [s1], { now: 3500, seedExistingDoneOnFirstRun: true })
    assert.equal(stalePoll.store.records['task-race'].bucket, 'working')
    assert.equal(stalePoll.newlyInReview.length, 0)

    // Once new reply arrives even quickly, immediately moves to `review`.
    const s2 = session({ id: 'task-race', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '新回复内容' })
    const freshPoll = reconcileSessions(stalePoll.store, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(freshPoll.store.records['task-race'].bucket, 'review')
    assert.equal(freshPoll.newlyInReview.length, 1)
  })

  test('empty cold-boot list does not poison bootstrapped state', () => {
    const cold = reconcileSessions(emptyStore(), [], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(cold.store.bootstrapped, false)

    const hydrated = reconcileSessions(cold.store, [session({ id: 'old-1', rawState: 'done', updatedAt: 500 })], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(hydrated.store.bootstrapped, true)
    assert.equal(hydrated.store.records['old-1'].bucket, 'done')
    assert.equal(hydrated.newlyInReview.length, 0)
  })

  test('completed session with missing updatedAt (0) does not resurrect into review', () => {
    const s = session({ id: 'no-ts', rawState: 'done', updatedAt: 0, lastAssistantMessage: '稳定回复' })
    const init = reconcileSessions(emptyStore(), [s], { now: 1000, seedExistingDoneOnFirstRun: false })
    const done = markCardDone(init.store, s, 2000)

    const next = reconcileSessions(done, [s], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(next.store.records['no-ts'].bucket, 'done')
    assert.equal(next.newlyInReview.length, 0)
  })

  test('quick-reply grace expiry restores review quietly without duplicate notification', () => {
    const s1 = session({ id: 'task-exp', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    const afterExpiry = reconcileSessions(workingStore, [s1], { now: 30_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterExpiry.store.records['task-exp'].bucket, 'review')
    assert.equal(afterExpiry.newlyInReview.length, 0)
  })

  test('formatSessionRef normalizes bare and prefixed session ids', () => {
    assert.equal(formatSessionRef('abc-123'), 'orca_session_id:abc-123')
    assert.equal(formatSessionRef('orca_session_id:abc-123'), 'orca_session_id:abc-123')
  })

  test('findChatElementInTree prefers top tab bar sortable and falls back to sidebar outline row without matching panel cards', () => {
    const sampleTree = [
      '69 outline row 完成 · 未读 自动化部署流水线 - 子模块 B 已交卷 model-pro 5m, Text: 自动化部署流水线 - 子模块 B...',
      '257 sortable 未读的代理完成 自动化部署流水线 关闭选项卡 自动化部署流水线',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sampleTree, '自动化部署流水线'), { index: 257, via: 'tab' })

    const sidebarOnlyTree = [
      '69 outline row 完成 自动化部署流水线 - 已交卷',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sidebarOnlyTree, '自动化部署流水线'), { index: 69, via: 'sidebar' })

    const panelCardOnly = '550 text 自动化部署流水线'
    assert.equal(findChatElementInTree(panelCardOnly, '自动化部署流水线'), null)
  })

  test('coordinator with active child workers stays in working during interim progress replies until final synthesis finishes', () => {
    // 1. Coordinator finishes an interim turn while child worker is still running -> stays in working, NOT review!
    const interimCoord = session({
      id: 'coord-1',
      rawState: 'done',
      activeChildCount: 1,
      updatedAt: 2000,
      lastAssistantMessage: '模块 B 已交卷，继续等待模块 A 交卷。'
    })
    const step1 = reconcileSessions(emptyStore(), [interimCoord], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(step1.store.records['coord-1'].bucket, 'working')
    assert.equal(step1.newlyInReview.length, 0)

    // 2. Child just finished (activeChildCount -> 0), before coordinator wakes up -> handoff grace keeps it in working!
    const handoffGap = session({ ...interimCoord, activeChildCount: 0 })
    const step2 = reconcileSessions(step1.store, [handoffGap], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['coord-1'].bucket, 'working')
    assert.equal(step2.newlyInReview.length, 0)

    // 3. Coordinator wakes up (working), then finishes final consolidated summary -> NOW enters review!
    const waking = session({ ...handoffGap, rawState: 'working', updatedAt: 7000 })
    const step3 = reconcileSessions(step2.store, [waking], { now: 7000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['coord-1'].bucket, 'working')

    const finalDone = session({
      ...waking,
      rawState: 'done',
      updatedAt: 9000,
      lastAssistantMessage: '全部模块已完成合并与三方终审，交付汇总如下。'
    })
    const step4 = reconcileSessions(step3.store, [finalDone], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step4.store.records['coord-1'].bucket, 'review')
    assert.equal(step4.newlyInReview.length, 1)
  })

  test('subordinate dispatched worker finishing goes to done while blocked subordinate surfaces in review', () => {
    const workerRunning = session({ id: 'sub-1', rawState: 'working', hasLiveParent: true, updatedAt: 1000 })
    const s1 = reconcileSessions(emptyStore(), [workerRunning], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(s1.store.records['sub-1'].bucket, 'working')

    // Subordinate finishes and hands back to live coordinator -> should NOT spam user review queue.
    const workerDone = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 2000, lastAssistantMessage: '已交卷' })
    const s2 = reconcileSessions(s1.store, [workerDone], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(s2.store.records['sub-1'].bucket, 'done')
    assert.equal(s2.newlyInReview.length, 0)

    // Subordinate hits permission block -> MUST surface in review immediately.
    const workerBlocked = session({ id: 'sub-1', rawState: 'blocked', hasLiveParent: true, updatedAt: 3000 })
    const s3 = reconcileSessions(s2.store, [workerBlocked], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(s3.store.records['sub-1'].bucket, 'review')
    assert.equal(s3.newlyInReview.length, 1)
  })

  test('applyWorktreeHierarchy links orchestrated child workers via parentPaneKey and counts live in-session children', () => {
    const coord = session({ id: 'coord', paneKey: 'pane-coord', rawState: 'done' })
    const child = session({ id: 'child', paneKey: 'pane-child', rawState: 'working' })
    const enriched = applyWorktreeHierarchy(
      [coord, child],
      [
        {
          agents: [
            { orcaSessionId: 'coord', paneKey: 'pane-coord', parentPaneKey: null, state: 'done', children: [] },
            {
              orcaSessionId: 'child',
              paneKey: 'pane-child',
              parentPaneKey: 'pane-coord',
              state: 'working',
              children: [
                { state: 'working', membership: 'live' },
                { state: 'done', membership: 'completed' }
              ]
            }
          ]
        }
      ]
    )
    const eCoord = enriched.find((x) => x.id === 'coord')!
    const eChild = enriched.find((x) => x.id === 'child')!
    assert.equal(eCoord.activeChildCount, 1)
    assert.equal(eCoord.hasLiveParent, false)
    assert.equal(eChild.activeChildCount, 1)
    assert.equal(eChild.hasLiveParent, true)
  })

  test('applyWorktreeHierarchy attaches botName and activityTitle and findChatElementInTree matches bot home tab', () => {
    const botSession = session({ id: 'bot-s1', paneKey: 'pane-bot', workspace: '总控助手', title: '总控助手', rawState: 'done' })
    const enriched = applyWorktreeHierarchy(
      [botSession],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: 'bot-s1',
              paneKey: 'pane-bot',
              state: 'done',
              activity: { title: '日常统筹主聊天' }
            }
          ]
        }
      ]
    )
    assert.equal(enriched[0].botName, '总控助手')
    assert.equal(enriched[0].activityTitle, '日常统筹主聊天')

    const botTabTree = `
      746 sortable 日常统筹主聊天, 主聊天：bot 的主要对话。它的记忆、自动化以及他人的请求都会汇集到这里
    `
    assert.deepEqual(findChatElementInTree(botTabTree, '日常统筹主聊天'), { index: 746, via: 'tab' })
  })

  test('parseInterAgentPrompt extracts sender session id, bot name, and mail type', () => {
    const statusEnv =
      '──── From: ORCA_SESSION_ID:11111111-1111-4111-8111-111111111111 (orca_session_id:11111111-1111-4111-8111-111111111111) (status) ──── Subject: Re: test'
    const p1 = parseInterAgentPrompt(statusEnv)
    assert.equal(p1?.mailType, 'status')
    assert.equal(p1?.fromSessionId, '11111111-1111-4111-8111-111111111111')

    const workerEnv =
      '──── From: STRUCTWORKER_22222222-2222-4222-8222-222222222222 (structworker_22222222-2222-4222-8222-222222222222) (worker_done) ──── Subject: done'
    const p2 = parseInterAgentPrompt(workerEnv)
    assert.equal(p2?.mailType, 'worker_done')
    assert.equal(p2?.fromSessionId, undefined)

    const botEnv = '──── From: 总控助手 (bot:总控助手) (question) ──── Subject: hi'
    const p3 = parseInterAgentPrompt(botEnv)
    assert.equal(p3?.mailType, 'question')
    assert.equal(p3?.fromBotName, '总控助手')

    assert.equal(parseInterAgentPrompt('好的，你执行吧'), null)
  })

  test('bot-delegated chain routes review to the Bot only and keeps Bot working while delegated peers run', () => {
    const botId = '10000001-1111-4111-8111-000000000001'
    const leadId = '10000001-1111-4111-8111-000000000002'
    const siteId = '10000001-1111-4111-8111-000000000003'

    // Step 1: Bot sent question to 架构主控; Bot paused while 架构主控 is actively working on it.
    const step1Sessions = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 1_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'working', updatedAt: 1_005_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', prompt: '帮我统筹架构与官网改版' }]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'working',
              stateStartedAt: 1_001_000,
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 统筹架构`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        }
      ]
    )
    const bot1 = step1Sessions.find((s) => s.id === botId)!
    const lead1 = step1Sessions.find((s) => s.id === leadId)!
    assert.equal(bot1.activeChildCount, 1)
    assert.equal(lead1.delegatedReviewerName, '总控助手')

    const r1 = reconcileSessions(emptyStore(), step1Sessions, { now: 1_005_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[botId].bucket, 'working')
    assert.equal(r1.store.records[leadId].bucket, 'working')

    // Step 2: 架构主控 replied status to 总控助手, handed off to 官网主控, then received status back from 官网主控.
    // 总控助手 woke up, synthesized, and finished for human review.
    const step2Sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 1_100_000,
          lastAssistantMessage: '两路跨工作区主控都已核验完成，汇总如下。'
        }),
        session({
          id: leadId,
          paneKey: 'p-lead',
          workspace: '架构设计',
          title: '架构主控',
          rawState: 'done',
          updatedAt: 1_650_000,
          lastAssistantMessage: '官网主控已经按清单完成合流。'
        }),
        session({
          id: siteId,
          paneKey: 'p-site',
          workspace: '文档站',
          title: '文档站改版盘点',
          rawState: 'done',
          updatedAt: 1_645_000,
          lastAssistantMessage: '已按发布清单完成合流并回传架构主控。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (status) ──── Re: 统筹`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${siteId.toUpperCase()} (orca_session_id:${siteId}) (status) ──── Re: 文档站`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 文档站`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        },
        {
          id: 'm2',
          type: 'status',
          from_handle: `orca_session_id:${leadId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(1_080_000).toISOString()
        },
        {
          id: 'm3',
          type: 'status',
          from_handle: `orca_session_id:${siteId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_644_000).toISOString()
        }
      ]
    )

    const r2 = reconcileSessions(r1.store, step2Sessions, { now: 1_660_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[botId].bucket, 'review')
    assert.equal(r2.store.records[leadId].bucket, 'done')
    assert.equal(r2.store.records[siteId].bucket, 'done')
  })

  test('resident session switches cleanly from Bot-delegated reply to direct human turn', () => {
    const botId = '20000001-1111-4111-8111-000000000001'
    const feId = '20000001-1111-4111-8111-000000000002'

    // 1. 前端主控 completes a task delegated by 总控助手 and sends status back -> stays in done, NOT review.
    const delegatedDone = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'done', updatedAt: 2_005_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 竞品深拆`
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r1 = reconcileSessions(emptyStore(), delegatedDone, { now: 2_006_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[feId].bucket, 'done')

    // 2. Later, user directly types into 前端主控 -> working -> done MUST enter review!
    const humanWorking = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 2_500_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 2_490_000,
              prompt: '我觉得专门的竞品调研应该单独开一个会话来完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r2 = reconcileSessions(r1.store, humanWorking, { now: 2_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[feId].bucket, 'working')

    const humanDone = humanWorking.map((s) =>
      s.id === feId ? { ...s, rawState: 'done' as const, updatedAt: 2_560_000, lastAssistantMessage: '调研会话拆法已定。' } : s
    )
    const r3 = reconcileSessions(r2.store, humanDone, { now: 2_560_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'review')
    assert.equal(r3.newlyInReview.length, 1)
  })

  test('spawned coordinator replying status stays out of review while top-level human coordinator receiving worker_done enters review', () => {
    const leadId = '30000001-1111-4111-8111-000000000001'
    const workerCoordId = '30000001-1111-4111-8111-000000000002'
    const topCoordId = '30000001-1111-4111-8111-000000000003'

    const sessions = applyWorktreeHierarchy(
      [
        session({ id: leadId, paneKey: 'p-lead', title: '架构主控', rawState: 'done', updatedAt: 3_000_000 }),
        session({ id: workerCoordId, paneKey: 'p-wc', title: '路由模块主控', rawState: 'done', updatedAt: 3_084_000 }),
        session({ id: topCoordId, paneKey: 'p-top', title: '自动化部署规划', rawState: 'done', updatedAt: 3_100_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: leadId, paneKey: 'p-lead', state: 'done', prompt: '盘点架构' },
            {
              orcaSessionId: workerCoordId,
              paneKey: 'p-wc',
              state: 'done',
              prompt: '你是路由模块常驻主控，请先读取任务简报...'
            },
            {
              orcaSessionId: topCoordId,
              paneKey: 'p-top',
              state: 'done',
              prompt:
                '──── From: STRUCTWORKER_33333333-3333-4333-8333-333333333333 (structworker_33333333-3333-4333-8333-333333333333) (worker_done) ──── 收口完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-wc',
          type: 'status',
          from_handle: `orca_session_id:${workerCoordId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(3_000_000).toISOString()
        },
        {
          id: 'm-dispatch',
          type: 'answer',
          from_handle: `orca_session_id:${topCoordId}`,
          to_handle: 'dispatch:ctx_sample_answer',
          created_at: new Date(3_050_000).toISOString()
        }
      ]
    )

    const r = reconcileSessions(emptyStore(), sessions, { now: 3_110_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r.store.records[workerCoordId].bucket, 'done')
    assert.equal(r.store.records[topCoordId].bucket, 'review')

    // Manual reopen on a delegated session must stay in review across refreshes.
    const wcSess = sessions.find((s) => s.id === workerCoordId)!
    const reopened = reopenCardToReview(r.store, wcSess, 3_120_000)
    const afterRefresh = reconcileSessions(reopened, sessions, { now: 3_130_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterRefresh.store.records[workerCoordId].bucket, 'review')
  })

  test('compactReply strips markdown syntax, truncated file URLs, angle-bracket paths, and unclosed code fences cleanly', () => {
    const text = '### 结论\n已写入 [报告](file:///tmp/a.md) `ok`\n```ts\nconst x = 1\n```'
    const compact = compactReply(text, 80)
    assert.ok(compact.includes('结论'))
    assert.ok(compact.includes('报告'))
    assert.ok(!compact.includes('file:///'))

    // Truncated mid-URL markdown link from Orca agent list preview cap
    const truncated =
      '文档站主控已经严格按发布清单 [release-checklist.md](file:///workspace/docs/%E5%8F%91%E5%B8%83%E6%B8%85%E5%8D%95...'
    const cleaned = compactReply(truncated, 140)
    assert.ok(cleaned.includes('release-checklist.md'))
    assert.ok(!cleaned.includes('file:///'))
    assert.ok(!cleaned.includes('%E5%8F%91'))

    // Angle-bracket link + unclosed code fence
    const angle = '详见 [模板快照](</workspace/ops/snapshot.json>) ```json\n{"a":1'
    const cleanedAngle = compactReply(angle, 140)
    assert.ok(cleanedAngle.includes('模板快照'))
    assert.ok(!cleanedAngle.includes('/workspace/ops'))
  })

  test('coordinator/Bot answering subordinate question never inverts hierarchy or swallows final report', () => {
    const botId = '40000001-1111-4111-8111-000000000001'
    const workerId = '40000001-1111-4111-8111-000000000002'

    const sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 5_060_000,
          lastAssistantMessage: '全部交付已汇总完毕。'
        }),
        session({
          id: workerId,
          paneKey: 'p-worker',
          workspace: '规则引擎',
          title: '模块A',
          rawState: 'done',
          updatedAt: 5_050_000,
          lastAssistantMessage: '已交卷给总控助手。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${workerId.toUpperCase()} (orca_session_id:${workerId}) (status) ──── Re: 派活`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: workerId,
              paneKey: 'p-worker',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 派活`
            }
          ]
        }
      ],
      [
        // 1. Bot delegates to worker
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_000_000).toISOString()
        },
        // 2. Subordinate asks Bot a mid-task clarification question
        {
          id: 'm2',
          type: 'question',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_010_000).toISOString()
        },
        // 3. Bot answers subordinate's clarification
        {
          id: 'm3',
          type: 'answer',
          thread_id: 'm2',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_015_000).toISOString()
        },
        // 4. Worker finishes and reports status back to Bot
        {
          id: 'm4',
          type: 'status',
          thread_id: 'm1',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_049_000).toISOString()
        }
      ],
      5_065_000
    )

    const bot = sessions.find((s) => s.id === botId)!
    assert.equal(bot.lastOutgoingAgentReplyAt, undefined)
    assert.equal(bot.lastIncomingDelegationAt, undefined)

    const res = reconcileSessions(emptyStore(), sessions, { now: 5_065_000, seedExistingDoneOnFirstRun: false })
    assert.equal(res.store.records[botId].bucket, 'review')
    assert.equal(res.store.records[workerId].bucket, 'done')
  })

  test('interleaved mid-turn Bot injection never swallows an unanswered direct human question', () => {
    const botId = '50000001-1111-4111-8111-000000000001'
    const feId = '50000001-1111-4111-8111-000000000002'

    // 1. User directly starts a human turn on 前端主控
    const s1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 6_010_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 6_005_000,
              prompt: '专门的性能评测应该单独开一个会话并跑对照复核'
            }
          ]
        }
      ]
    )
    const r1 = reconcileSessions(emptyStore(), s1, { now: 6_010_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records[feId].pendingHumanTurn, true)

    // 2. Mid-turn, 总控助手 injects a question via `run:run_fe` overwriting `prompt`, and 前端主控 replies status to 总控助手 while also answering user.
    const s2 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_060_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          updatedAt: 6_055_000,
          lastAssistantMessage: '性能对照结果和总控助手的方案都已就绪。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 落地三项方案`
            }
          ]
        }
      ],
      [
        {
          id: 'm-run',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: 'run:run_fe',
          created_at: new Date(6_020_000).toISOString()
        },
        {
          id: 'm-rep',
          type: 'status',
          thread_id: 'm-run',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_054_000).toISOString()
        }
      ],
      6_065_000
    )
    const fe2 = s2.find((x) => x.id === feId)!
    // `run:run_fe` was inferred from thread_id!
    assert.equal(fe2.lastIncomingDelegationAt, 6_020_000)

    const r2 = reconcileSessions(r1.store, s2, { now: 6_065_000, seedExistingDoneOnFirstRun: true })
    // MUST enter review so user's direct question is NOT swallowed!
    assert.equal(r2.store.records[feId].bucket, 'review')

    // 3. After user clicks 确认完成, a subsequent pure Bot-only turn stays cleanly out of review.
    const afterDone = markCardDone(r2.store, fe2, 6_100_000)
    assert.equal(afterDone.records[feId].pendingHumanTurn, false)

    const s3 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_200_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          updatedAt: 6_210_000,
          lastAssistantMessage: '纯Bot任务已完成并回传。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 纯Bot巡检`
            }
          ]
        }
      ],
      [
        {
          id: 'm-pure-q',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${feId}`,
          created_at: new Date(6_200_000).toISOString()
        },
        {
          id: 'm-pure-s',
          type: 'status',
          thread_id: 'm-pure-q',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_209_000).toISOString()
        }
      ],
      6_215_000
    )
    const r3 = reconcileSessions(afterDone, s3, { now: 6_215_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'done')
  })

  test('multi-hop delegated chain propagates activeChildCount up to Bot and counts unread outgoing questions', () => {
    const botId = '60000001-1111-4111-8111-000000000001'
    const leadId = '60000001-1111-4111-8111-000000000002'
    const siteId = '60000001-1111-4111-8111-000000000003'

    // 2-hop chain: 总控助手 (done) -> 架构主控 (done) -> 文档站改版 (working)
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 7_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'done', updatedAt: 7_010_000 }),
        session({ id: siteId, paneKey: 'p-site', workspace: '文档站', title: '文档站改版', rawState: 'working', updatedAt: 7_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 架构统筹`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'working',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 改版`
            }
          ]
        }
      ],
      [
        // Plus an unread outgoing question from Bot sent 5s ago (target not yet awake)
        {
          id: 'm-unread',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          read: 0,
          created_at: new Date(7_020_000).toISOString()
        }
      ],
      7_025_000
    )

    const bot = enriched.find((s) => s.id === botId)!
    const lead = enriched.find((s) => s.id === leadId)!
    assert.ok((bot.activeChildCount ?? 0) >= 2)
    assert.equal(lead.activeChildCount, 1)
  })

  test('hasLiveParent respects manual reopen, brand-new empty chats stay out of review, and long ellipsized tab titles still match', () => {
    const sub = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 1000 })
    const emptyNew = session({ id: 'empty-1', rawState: 'done', lastAssistantMessage: '', updatedAt: 1000 })
    const r0 = reconcileSessions({ version: 1, bootstrapped: true, records: {} }, [sub, emptyNew], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r0.store.records['sub-1'].bucket, 'done')
    assert.equal(r0.store.records['empty-1'].bucket, 'done')
    assert.equal(r0.newlyInReview.length, 0)

    // Manual reopen on hasLiveParent subordinate persists across refreshes!
    const reopened = reopenCardToReview(r0.store, sub, 3000)
    const r1 = reconcileSessions(reopened, [sub, emptyNew], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records['sub-1'].bucket, 'review')

    // Reopened card sorts to top of review by reviewSinceAt!
    const olderReview = session({ id: 'older-1', rawState: 'done', updatedAt: 2500 })
    const r2 = reconcileSessions(r1.store, [sub, olderReview], { now: 2600, seedExistingDoneOnFirstRun: false })
    const { cards } = buildCards(r2.store, [sub, olderReview], [])
    assert.equal(cards[0].id, 'sub-1')

    // Ellipsized long title in crowded tab bar still matches!
    const longTitle = '04-构建三维场景渲染管线并多轮自动化视觉自查'
    const ellipsizedTree = `
      312 sortable 完成 04-构建三维场景渲染管线… 关闭选项卡 04-构建三维场景渲染管线…
    `
    assert.deepEqual(findChatElementInTree(ellipsizedTree, longTitle), { index: 312, via: 'tab' })
  })

  test('workers answering run:run_* coordinator mail or launched with task preamble stay out of review even after restart/inbox eviction, and stale sleeping chats or 1ms jitter never resurrect', () => {
    const runWorkerId = '70000001-1111-4111-8111-000000000001'
    const preambleWorkerId = '70000001-1111-4111-8111-000000000002'
    const staleSleepingId = 'old-sleep-1'
    const jitterDoneId = 'jitter-done-1'
    const now = 1_800_000_000_000

    const enriched = applyWorktreeHierarchy(
      [
        session({
          id: runWorkerId,
          paneKey: 'p-rw',
          workspace: '前端测试',
          title: '端到端浏览器自动化复验',
          rawState: 'done',
          updatedAt: now - 2000,
          lastAssistantMessage: '测试环境已保留，结果已交给主控。'
        }),
        session({
          id: preambleWorkerId,
          paneKey: 'p-pw',
          workspace: '运维脚本',
          title: '隔离验收工具升级任务',
          rawState: 'done',
          updatedAt: now - 1000,
          lastAssistantMessage: '任务完成。'
        }),
        session({
          id: staleSleepingId,
          paneKey: 'p-stale',
          workspace: '前端测试',
          title: '昨天睡着的旧对话',
          rawState: 'done',
          updatedAt: now - 24 * 60 * 60 * 1000,
          lastAssistantMessage: '昨天写完的旧回复。'
        }),
        session({
          id: jitterDoneId,
          paneKey: 'p-jit',
          workspace: '前端测试',
          title: '已完成但时间戳抖动1毫秒的对话',
          rawState: 'done',
          updatedAt: now - 3600_000,
          lastAssistantMessage: '早已确认完成。'
        })
      ],
      [
        {
          agents: [
            {
              orcaSessionId: runWorkerId,
              paneKey: 'p-rw',
              parentPaneKey: null,
              state: 'done',
              prompt:
                '──── From: RUN:RUN_SAMPLE01 (run:run_sample01) (status) ──── Subject: Re: Question Root cause of login timeout'
            },
            {
              orcaSessionId: preambleWorkerId,
              paneKey: 'p-pw',
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_sample01 === TASK ==='
            },
            {
              orcaSessionId: staleSleepingId,
              paneKey: 'p-stale',
              parentPaneKey: null,
              state: 'done',
              prompt: '昨天的普通提问'
            },
            {
              orcaSessionId: jitterDoneId,
              paneKey: 'p-jit',
              parentPaneKey: null,
              state: 'done',
              prompt: '之前问的问题'
            }
          ]
        }
      ],
      [] // Empty inbox simulating old messages evicted past window!
    )

    const rw = enriched.find((s) => s.id === runWorkerId)!
    const pw = enriched.find((s) => s.id === preambleWorkerId)!
    assert.equal(rw.promptMailFromRunId, 'run_sample01')
    assert.equal(pw.isDispatchedWorkerPrompt, true)

    // Seed jitterDoneId as already done first, then bump updatedAt by +1ms with identical reply.
    const baseStore = reconcileSessions(
      { version: 1, bootstrapped: true, records: {} },
      [enriched.find((s) => s.id === jitterDoneId)!],
      { now, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(baseStore.records[jitterDoneId].bucket, 'done')

    const jittered = enriched.map((s) => (s.id === jitterDoneId ? { ...s, updatedAt: s.updatedAt + 1 } : s))
    const res = reconcileSessions(baseStore, jittered, { now: now + 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(res.store.records[runWorkerId].bucket, 'done')
    assert.equal(res.store.records[preambleWorkerId].bucket, 'done')
    assert.equal(res.store.records[staleSleepingId].bucket, 'done')
    assert.equal(res.store.records[jitterDoneId].bucket, 'done')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('resolves structworker_ and dispatch: handles across multi-layer sub-coordinators even when worker_done overwrites prompt and paneKey suffix rotates', () => {
    const botId = '80000001-1111-4111-8111-000000000001'
    const subCoordId = '80000001-1111-4111-8111-000000000002'
    const leafWorkerId = '80000001-1111-4111-8111-000000000003'
    const subHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000002'
    const leafHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_sub_latest',
        runId: 'run_parent_01',
        workerState: 'succeeded',
        agentTerminalHandle: subHandle,
        resource: {
          terminalHandle: subHandle,
          endpointIncarnation: `structured:${subCoordId}`,
          originDispatchId: 'ctx_sub_origin',
          ownerDispatchId: 'ctx_sub_latest',
          priorOwnerDispatchIds: ['ctx_sub_origin']
        }
      },
      {
        dispatchId: 'ctx_leaf_01',
        runId: 'run_sub_02',
        workerState: 'running',
        agentTerminalHandle: leafHandle,
        resource: {
          terminalHandle: leafHandle,
          endpointIncarnation: `structured:${leafWorkerId}`,
          ownerDispatchId: 'ctx_leaf_01'
        }
      }
    ]
    const runs = [
      {
        id: 'run_sub_02',
        objective: '子模块回归测试与代码审查',
        coordinator_handle: subHandle
      }
    ]

    // Phase 1: Leaf worker is actively running under sub-coordinator's Run while sub-coordinator & Bot wait (parentPaneKey null!).
    const phase1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: `structured-agent-session-${botId}:new-bot`, workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 10_000_000 }),
        session({ id: subCoordId, paneKey: `structured-agent-session-${subCoordId}:new-sub`, workspace: '后端接口服务', title: '多路集成测试协调者', rawState: 'done', updatedAt: 10_010_000 }),
        session({ id: leafWorkerId, paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`, workspace: '后端接口服务', title: '独立代码审查工', rawState: 'working', updatedAt: 10_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: `structured-agent-session-${botId}:new-bot`, state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 阶段回执`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'working',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      [
        {
          id: 'msg_handoff',
          type: 'handoff',
          from_handle: `orca_session_id:${botId}`,
          to_handle: subHandle,
          sender_pane_key: null,
          read: 1,
          created_at: new Date(10_005_000).toISOString()
        }
      ],
      10_025_000,
      workers,
      runs
    )

    const bot1 = phase1.find((s) => s.id === botId)!
    const sub1 = phase1.find((s) => s.id === subCoordId)!
    const leaf1 = phase1.find((s) => s.id === leafWorkerId)!
    assert.equal(leaf1.hasLiveParent, true)
    assert.equal(leaf1.isSupervisedWorker, true)
    assert.equal(sub1.activeChildCount, 1)
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(emptyStore(), phase1, { now: 10_025_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[botId].bucket, 'working')
    assert.equal(r1.store.records[subCoordId].bucket, 'working')
    assert.equal(r1.store.records[leafWorkerId].bucket, 'working')

    // Phase 2: Leaf sends worker_done to run_sub_02 (overwriting sub-coord prompt);
    // sub-coord replies status to 总控助手 with `sender_pane_key: null` (even with empty `workers` using rotated `sender_pane_key`!).
    const phase2Inbox = [
      {
        id: 'msg_old_worker_done',
        type: 'worker_done',
        from_handle: subHandle,
        to_handle: 'run:run_parent_01',
        sender_pane_key: `structured-agent-session-${subCoordId}:old-conv-suffix-before-restart`,
        read: 1,
        created_at: new Date(9_900_000).toISOString()
      },
      {
        id: 'msg_handoff',
        type: 'handoff',
        from_handle: `orca_session_id:${botId}`,
        to_handle: subHandle,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_005_000).toISOString()
      },
      {
        id: 'msg_leaf_done',
        type: 'worker_done',
        from_handle: leafHandle,
        to_handle: 'run:run_sub_02',
        sender_pane_key: `structured-agent-session-${leafWorkerId}:rotated-leaf-suffix`,
        read: 1,
        created_at: new Date(10_060_000).toISOString()
      },
      {
        id: 'msg_sub_status',
        type: 'status',
        thread_id: 'msg_handoff',
        from_handle: subHandle,
        to_handle: `orca_session_id:${botId}`,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_090_000).toISOString()
      }
    ]

    // Verify it resolves cleanly even when `workers` and `runs` are empty (pure inbox fallback with rotated paneKey suffix)!
    const phase2 = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: `structured-agent-session-${botId}:new-bot`,
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 10_120_000,
          lastAssistantMessage: '多路集成测试已全部收口，验收结论如下。'
        }),
        session({
          id: subCoordId,
          paneKey: `structured-agent-session-${subCoordId}:new-sub`,
          workspace: '后端接口服务',
          title: '多路集成测试协调者',
          rawState: 'done',
          updatedAt: 10_100_000,
          lastAssistantMessage: '已向总控助手回传完整结果。'
        }),
        session({
          id: leafWorkerId,
          paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
          workspace: '后端接口服务',
          title: '独立代码审查工',
          rawState: 'done',
          updatedAt: 10_065_000,
          lastAssistantMessage: '终验报告已落盘。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: `structured-agent-session-${botId}:new-bot`,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_SUB (${subHandle}) (status) ──── Re: 集成测试`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 终验完工`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      phase2Inbox,
      10_125_000
    )

    const sub2 = phase2.find((s) => s.id === subCoordId)!
    assert.equal(sub2.lastIncomingDelegationAt, 10_005_000)
    assert.equal(sub2.lastOutgoingAgentReplyAt, 10_090_000)
    assert.equal(sub2.lastOutgoingAgentReplyToIsBot, true)

    // Even if `subCoordId` had previously leaked into `review` in persisted storage, reload cleanly evicts it to `done`!
    const pollutedStore = {
      ...r1.store,
      records: {
        ...r1.store.records,
        [subCoordId]: {
          ...r1.store.records[subCoordId],
          bucket: 'review' as const,
          lastRawState: 'done' as const,
          lastHumanPromptAt: null,
          pendingHumanTurn: false,
          reviewSinceAt: 10_100_500
        }
      }
    }
    const r2 = reconcileSessions(pollutedStore, phase2, { now: 10_125_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[subCoordId].bucket, 'done')
    assert.equal(r2.store.records[leafWorkerId].bucket, 'done')
    assert.equal(r2.store.records[botId].bucket, 'review')

    // Phase 3: If the user later types a brand-new direct human prompt into the kept-open supervised worker, it MUST enter review!
    const phase3 = phase2.map((s) =>
      s.id === subCoordId
        ? {
            ...s,
            isSupervisedWorker: true,
            rawState: 'working' as const,
            stateStartedAt: 10_500_000,
            updatedAt: 10_500_000,
            prompt: '把第三个接口的超时提示再改清晰一点',
            promptMailType: undefined
          }
        : s
    )
    const r3a = reconcileSessions(r2.store, phase3, { now: 10_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3a.store.records[subCoordId].pendingHumanTurn, true)
    const phase3Done = phase3.map((s) =>
      s.id === subCoordId
        ? { ...s, rawState: 'done' as const, updatedAt: 10_540_000, lastAssistantMessage: '超时提示已更新完成。' }
        : s
    )
    const r3b = reconcileSessions(r3a.store, phase3Done, { now: 10_540_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3b.store.records[subCoordId].bucket, 'review')
  })

  test('dispatch: handle resolution preserves coordinator steering direction without inverting top-level human coordinators', () => {
    const humanCoordId = '90000001-1111-4111-8111-000000000001'
    const workerId = '90000001-1111-4111-8111-000000000002'
    const subLeafId = '90000001-1111-4111-8111-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_worker_01',
        runId: 'run_deck_01',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
          endpointIncarnation: `structured:${workerId}`
        }
      },
      {
        dispatchId: 'ctx_sub_leaf',
        runId: 'run_nested',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          endpointIncarnation: `structured:${subLeafId}`
        }
      }
    ]
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: humanCoordId, paneKey: 'p-hc', title: '演示文稿主控', rawState: 'done', updatedAt: 11_100_000 }),
        session({ id: workerId, paneKey: 'p-w', title: '演示文稿子工', rawState: 'done', updatedAt: 11_090_000 }),
        session({ id: subLeafId, paneKey: 'p-leaf', title: '孙子工', rawState: 'done', updatedAt: 11_080_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: humanCoordId, paneKey: 'p-hc', state: 'done', prompt: '做完演示文稿汇总给我' },
            { orcaSessionId: workerId, paneKey: 'p-w', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_1' },
            { orcaSessionId: subLeafId, paneKey: 'p-leaf', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_2' }
          ]
        }
      ],
      [
        // Coordinator steers its supervised worker via `status` -> `dispatch:ctx_worker_01` (MUST NOT mark coordinator as reporting upward!)
        {
          id: 'm-steer',
          type: 'status',
          from_handle: `orca_session_id:${humanCoordId}`,
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_050_000).toISOString()
        },
        // Nested sub-leaf reports `worker_done` to worker's `dispatch:ctx_worker_01` (ALWAYS child -> parent!)
        {
          id: 'm-leaf',
          type: 'worker_done',
          from_handle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_079_000).toISOString()
        }
      ],
      11_110_000,
      workers,
      []
    )

    const hc = enriched.find((s) => s.id === humanCoordId)!
    const leaf = enriched.find((s) => s.id === subLeafId)!
    assert.equal(hc.lastOutgoingAgentReplyAt, undefined)
    assert.equal(leaf.lastOutgoingAgentReplyAt, 11_079_000)

    const res = reconcileSessions(emptyStore(), enriched, { now: 11_110_000, seedExistingDoneOnFirstRun: false })
    assert.equal(res.store.records[humanCoordId].bucket, 'review')
    assert.equal(res.store.records[workerId].bucket, 'done')
    assert.equal(res.store.records[subLeafId].bucket, 'done')
  })

  test('agent launch delegated session clears stale pendingHumanTurn, routes completion to Bot, and still catches subsequent direct human follow-ups', () => {
    const botId = 'a0000001-1111-4111-8111-000000000001'
    const swarmId = 'a0000001-1111-4111-8111-000000000002'
    const plainLaunchId = 'a0000001-1111-4111-8111-000000000003'

    const fullSwarmPrompt = [
      '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。',
      '三、最终交付与回报总控助手',
      '"$ORCA_CLI_COMMAND" orchestration send --to orca_session_id:a0000001-1111-4111-8111-000000000001 --type status --subject "Swarm完工" --body "ok" --json'
    ].join('\n')
    const parsedLaunch = parseDelegatedLaunchPrompt(fullSwarmPrompt)
    assert.deepEqual(parsedLaunch, { targetHandle: `orca_session_id:${botId}` })
    assert.equal(parseDelegatedLaunchPrompt('用户亲自随便问一个问题，没有命令'), null)

    const shortPromptPrefix = '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。'

    // Step 0: Simulate legacy storage where Swarm was already misclassified as `pendingHumanTurn: true`.
    const legacyStore = reconcileSessions(
      emptyStore(),
      [
        session({
          id: swarmId,
          paneKey: 'p-swarm',
          workspace: '后端接口服务',
          title: '多路并行构建与对照测试',
          rawState: 'working',
          stateStartedAt: 12_000_000,
          updatedAt: 12_010_000,
          prompt: shortPromptPrefix
        })
      ],
      { now: 12_010_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(legacyStore.records[swarmId].pendingHumanTurn, true)
    assert.equal(legacyStore.records[swarmId].lastHumanPromptAt, 12_000_000)

    // Step 1: With launch delegation map populated, reload cleans up stale `pendingHumanTurn` while Swarm is still running
    // AND links active child onto 总控助手 while 总控助手 is on the same turn!
    const launchMap = new Map([[swarmId, parsedLaunch!]])
    const step1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_000_500 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_050_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 11_990_000, prompt: '启动第二阶段' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_050_000,
      [],
      [],
      launchMap
    )
    const bot1 = step1.find((s) => s.id === botId)!
    const swarm1 = step1.find((s) => s.id === swarmId)!
    assert.equal(swarm1.isAgentLaunchedDelegation, true)
    assert.equal(swarm1.delegatedReviewerName, '总控助手')
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(legacyStore, step1, { now: 12_050_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records[swarmId].pendingHumanTurn, false)
    assert.equal(r1.store.records[swarmId].lastHumanPromptAt, null)
    assert.ok(r1.store.records[swarmId].agentDelegatedPromptHash)

    // Step 1b: Once the user starts a brand-new direct human turn on 总控助手 later, earlier background Swarm does NOT deadlock 总控助手!
    const step1b = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_300_000 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_300_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 12_250_000, prompt: '排查审查看板问题' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_300_000,
      [],
      [],
      launchMap
    )
    assert.equal(step1b.find((s) => s.id === botId)!.activeChildCount, 0)

    // Step 2: Even an `agent launch` session whose prompt had NO detectable callback text (so `pendingHumanTurn = true`)
    // is cleanly routed to `done` once it sends `status` to 总控助手 with NO mid-turn interleaved delegation!
    const plainWorking = reconcileSessions(
      r1.store,
      [
        session({
          id: plainLaunchId,
          paneKey: 'p-plain',
          workspace: '后端接口服务',
          title: '普通拉起委托任务',
          rawState: 'working',
          stateStartedAt: 12_100_000,
          updatedAt: 12_100_000,
          prompt: '帮我跑完这个实验并写报告'
        })
      ],
      { now: 12_100_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(plainWorking.records[plainLaunchId].pendingHumanTurn, true)

    const plainReported = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_420_000 }),
        session({
          id: plainLaunchId,
          paneKey: 'p-plain',
          workspace: '后端接口服务',
          title: '普通拉起委托任务',
          rawState: 'done',
          updatedAt: 12_410_000,
          lastAssistantMessage: '实验报告已回传总控助手。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        { agents: [{ orcaSessionId: plainLaunchId, paneKey: 'p-plain', state: 'done', prompt: '帮我跑完这个实验并写报告' }] }
      ],
      [
        {
          id: 'm-plain-status',
          type: 'status',
          from_handle: `orca_session_id:${plainLaunchId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(12_405_000).toISOString()
        }
      ],
      12_420_000
    )
    const r2 = reconcileSessions(plainWorking, plainReported, { now: 12_420_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[plainLaunchId].bucket, 'done')

    // Step 3: Later, the user directly types a follow-up question into `plainLaunchId` (no new status sent) -> MUST enter review!
    const humanFollowUp = plainReported.map((s) =>
      s.id === plainLaunchId
        ? {
            ...s,
            rawState: 'done' as const,
            updatedAt: 12_600_000,
            prompt: '把实验里的第三组数据单独列给我看',
            lastAssistantMessage: '第三组数据如下。'
          }
        : s
    )
    const r3 = reconcileSessions(r2.store, humanFollowUp, { now: 12_600_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[plainLaunchId].bucket, 'review')
  })

  test('extractSessionIdFromPaneKey, ellipsis click retry detector, and narrow tab / bare sidebar matching work reliably', () => {
    assert.equal(
      extractSessionIdFromPaneKey('structured-agent-session-80000001-1111-4111-8111-000000000002:old-conv-suffix'),
      '80000001-1111-4111-8111-000000000002'
    )
    assert.equal(
      shouldRetryClickWithRestoreWindow(
        "this button's title ends in an ellipsis, so it most likely opens a dialog or sheet that brings the app to the front; nothing was sent. Ask the user before retrying with --restore-window."
      ),
      true
    )
    assert.equal(shouldRetryClickWithRestoreWindow('element not found'), false)
    assert.equal(shouldFallbackToNextClickCandidate('element 441 has no clickable frame; no click was sent'), true)
    assert.equal(shouldFallbackToNextClickCandidate('permission denied'), false)

    // Priority-ordered multi-candidate matching skips offscreen sidebar rows when a tab candidate exists (or vice versa)
    const multiTree = [
      '441 outline row 工作中 多路并行构建与对照测试 - 正在运行',
      '204 sortable 完成 多路并行构建与对照测试 关闭选项卡 多路并行构建与对照测试'
    ].join('\n')
    assert.deepEqual(findChatElementsInTree(multiTree, '多路并行构建与对照测试'), [
      { index: 204, via: 'tab' },
      { index: 441, via: 'sidebar' }
    ])

    // Narrow 8-char ellipsized tab match
    const narrowTabTree = '204 sortable 完成 多路并行构建与对… 关闭选项卡 多路并行构建与对…'
    assert.deepEqual(findChatElementInTree(narrowTabTree, '多路并行构建与对照测试'), { index: 204, via: 'tab' })

    // Bare sidebar outline row without ` - <preview>` suffix (e.g. brand-new chat with empty reply)
    const bareSidebarTree = '88 outline row 工作中 审查看板插件主控 model-pro 1m'
    assert.deepEqual(findChatElementInTree(bareSidebarTree, '审查看板插件主控'), { index: 88, via: 'sidebar' })

    // Parsed structworker_ and dispatch: handles from mail envelopes
    const swParsed = parseInterAgentPrompt(
      '──── From: STRUCTWORKER_SAMPLE (structworker_80000001-aaaa-4aaa-8aaa-000000000003) (worker_done) ──── ok'
    )
    assert.equal(swParsed?.fromStructWorkerHandle, 'structworker_80000001-aaaa-4aaa-8aaa-000000000003')
    const dispParsed = parseInterAgentPrompt('──── From: DISPATCH (dispatch:ctx_sub_latest) (handoff) ──── hi')
    assert.equal(dispParsed?.fromDispatchHandle, 'dispatch:ctx_sub_latest')
  })

  test('parseNeedsYouItem extracts context, questions, options and recommended index from show events and inline payload', () => {
    const parsedFromEvents = parseNeedsYouItem(
      {
        uid: 'uid-143',
        number: 143,
        title: '审查看板发布确认',
        status: 'needs_you',
        owner: { botId: 'bot-1', name: 'Release Bot' },
        chat: { id: 'chat:orca_session_id:0fbae90d-3b51-4832-b0ab-4373de173e30', title: '1211｜优化｜继续' },
        version: 4,
        updatedAt: 2000
      },
      [
        {
          id: 'e1287',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: {
            text: '全部单测与校验均已通过，请拍板是否立即发布。',
            questions: [
              {
                prompt: '是否立即合入 main 并重装 0.4.0？',
                options: [
                  { label: '立即发布 0.4.0', detail: '合入 main 并重启生效' },
                  '暂缓发布 | 保留隔离分支'
                ],
                recommended: 0
              }
            ]
          },
          at: 2000
        },
        {
          id: 'e1288',
          kind: 'status',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: { from: 'in_progress', to: 'needs_you' },
          at: 2000
        }
      ]
    )

    assert.ok(parsedFromEvents)
    assert.equal(parsedFromEvents!.id, 'item:143')
    assert.equal(parsedFromEvents!.botName, 'Release Bot')
    assert.equal(parsedFromEvents!.chatId, '0fbae90d-3b51-4832-b0ab-4373de173e30')
    assert.equal(parsedFromEvents!.context, '全部单测与校验均已通过，请拍板是否立即发布。')
    assert.equal(parsedFromEvents!.questions.length, 1)
    assert.equal(parsedFromEvents!.questions[0].prompt, '是否立即合入 main 并重装 0.4.0？')
    assert.deepEqual(parsedFromEvents!.questions[0].options, [
      { label: '立即发布 0.4.0', detail: '合入 main 并重启生效' },
      { label: '暂缓发布', detail: '保留隔离分支' }
    ])
    assert.equal(parsedFromEvents!.questions[0].recommended, 0)
  })

  test('buildCards pins Needs you items above regular review cards and deduplicates matching review chat.id', () => {
    const botChat = session({
      id: 'chat:orca_session_id:0fbae90d-3b51-4832-b0ab-4373de173e30',
      workspace: 'Release Bot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'Release Bot',
      title: '1211｜优化｜继续',
      rawState: 'done',
      lastAssistantMessage: '等待你确认发布策略。',
      updatedAt: 5000
    })
    const waitingChat = session({
      id: 'sess-waiting',
      workspace: '前端改版',
      title: '普通等待拍板对话',
      rawState: 'waiting',
      lastAssistantMessage: '请授权。',
      updatedAt: 6000
    })
    const normalReview = session({
      id: 'sess-normal',
      workspace: '后端接口服务',
      title: '普通待审对话',
      rawState: 'done',
      lastAssistantMessage: '接口已实现。',
      updatedAt: 7000
    })
    const item: NeedsYouItem = {
      id: 'item:145',
      number: 145,
      uid: 'uid-145',
      title: '审查看板 v0.4.0 发布确认',
      botName: 'Release Bot',
      chatId: '0fbae90d-3b51-4832-b0ab-4373de173e30',
      chatTitle: '1211｜优化｜继续',
      context: '请拍板发布方案',
      questions: [
        {
          prompt: '是否现在发布？',
          options: [{ label: '发布' }, { label: '暂缓' }],
          recommended: 0
        }
      ],
      questionSummary: '是否现在发布？',
      updatedAt: 4000,
      version: 2
    }

    const rec = reconcileSessions(emptyStore(), [botChat, waitingChat, normalReview], {
      now: 8000,
      seedExistingDoneOnFirstRun: false
    })
    const built = buildCards(rec.store, [botChat, waitingChat, normalReview], [], [item])
    const reviewCards = built.cards.filter((c) => c.bucket === 'review')

    // Deduplicated: botChat shares chatId with item:145 so only 3 review cards remain (item:145, sess-waiting, sess-normal).
    assert.deepEqual(
      reviewCards.map((c) => c.id),
      ['item:145', 'sess-waiting', 'sess-normal']
    )
    assert.equal(reviewCards[0].kind, 'item')
    assert.equal(reviewCards[0].needsDecision, true)
    assert.equal(built.counts.review, 3)
    assert.equal(built.counts.needsDecision, 2)
  })

  test('applyWorktreeHierarchy and buildCards populate bidirectional parentSessionId and childSessionIds for navigation', () => {
    const parent = session({
      id: 'coord-1',
      workspace: 'Release Bot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'Release Bot',
      paneKey: 'structured-agent-session-coord-1:conv-1',
      title: '1211｜优化｜继续',
      rawState: 'done',
      updatedAt: 5000
    })
    const child = session({
      id: 'worker-1',
      workspace: 'triage-v040',
      repo: 'orca-triage-inbox',
      paneKey: 'structured-agent-session-worker-1:conv-2',
      title: '隔离研发子任务',
      rawState: 'working',
      updatedAt: 6000
    })

    const enriched = applyWorktreeHierarchy(
      [parent, child],
      [
        {
          repo: 'Bots',
          bot: 'Release Bot',
          botHome: true,
          agents: [{ orcaSessionId: 'coord-1', paneKey: 'structured-agent-session-coord-1:conv-1', state: 'done' }]
        },
        {
          repo: 'orca-triage-inbox',
          displayName: 'triage-v040',
          agents: [
            {
              orcaSessionId: 'worker-1',
              paneKey: 'structured-agent-session-worker-1:conv-2',
              parentPaneKey: 'structured-agent-session-coord-1:conv-1',
              state: 'working'
            }
          ]
        }
      ],
      [],
      7000
    )

    const enrichedParent = enriched.find((s) => s.id === 'coord-1')!
    const enrichedChild = enriched.find((s) => s.id === 'worker-1')!
    assert.deepEqual(enrichedParent.activeChildSessionIds, ['worker-1'])
    assert.equal(enrichedChild.parentSessionId, 'coord-1')
    assert.equal(enrichedChild.parentSessionTitle, 'Release Bot')

    const rec = reconcileSessions(emptyStore(), enriched, { now: 7000, seedExistingDoneOnFirstRun: false })
    const built = buildCards(rec.store, enriched, [])
    const parentCard = built.cards.find((c) => c.id === 'coord-1')!
    const childCard = built.cards.find((c) => c.id === 'worker-1')!
    assert.deepEqual(parentCard.childSessionIds, ['worker-1'])
    assert.equal(childCard.parentSessionId, 'coord-1')
    assert.equal(childCard.parentSessionTitle, 'Release Bot')
  })

  test('working bucket locks workingSinceAt and groups children directly below parent without flipping on updatedAt ticks', () => {
    const parent = session({
      id: 'coord-top',
      workspace: 'Release Bot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'Release Bot',
      title: '上游母对话',
      rawState: 'done',
      activeChildCount: 1,
      activeChildSessionIds: ['worker-sub'],
      updatedAt: 1000
    })
    const child = session({
      id: 'worker-sub',
      workspace: 'triage-v040',
      repo: 'orca-triage-inbox',
      title: '隔离研发子任务',
      rawState: 'working',
      parentSessionId: 'coord-top',
      parentSessionTitle: 'Release Bot',
      updatedAt: 2000
    })

    // First poll: child has newer updatedAt than parent, yet parent MUST stay directly above child.
    const r1 = reconcileSessions(emptyStore(), [parent, child], { now: 2000, seedExistingDoneOnFirstRun: false })
    const b1 = buildCards(r1.store, [parent, child], [])
    assert.deepEqual(
      b1.cards.filter((c) => c.bucket === 'working').map((c) => c.id),
      ['coord-top', 'worker-sub']
    )
    const lockedParentStart = r1.store.records['coord-top'].workingSinceAt
    const lockedChildStart = r1.store.records['worker-sub'].workingSinceAt
    assert.equal(lockedParentStart, 1000)
    assert.equal(lockedChildStart, 2000)

    // Subsequent poll: updatedAt flips wildly between parent and child; order AND workingSinceAt stay locked with dirty === false!
    const parentTick = { ...parent, updatedAt: 9000 }
    const childTick = { ...child, updatedAt: 3000 }
    const r2 = reconcileSessions(r1.store, [parentTick, childTick], { now: 9000, seedExistingDoneOnFirstRun: false })
    assert.equal(r2.dirty, false)
    assert.equal(r2.store.records['coord-top'].workingSinceAt, lockedParentStart)
    assert.equal(r2.store.records['worker-sub'].workingSinceAt, lockedChildStart)
    const b2 = buildCards(r2.store, [parentTick, childTick], [])
    assert.deepEqual(
      b2.cards.filter((c) => c.bucket === 'working').map((c) => c.id),
      ['coord-top', 'worker-sub']
    )

    // Reverse tick again: child updatedAt overtakes parent; parent STILL stays directly above child!
    const parentTick2 = { ...parent, updatedAt: 9000 }
    const childTick2 = { ...child, updatedAt: 15000 }
    const r3 = reconcileSessions(r2.store, [parentTick2, childTick2], { now: 15000, seedExistingDoneOnFirstRun: false })
    const b3 = buildCards(r3.store, [parentTick2, childTick2], [])
    assert.deepEqual(
      b3.cards.filter((c) => c.bucket === 'working').map((c) => c.id),
      ['coord-top', 'worker-sub']
    )
  })

  test('parseNeedsYouItem strictly rejects non-needs-you live status and transitioned showEvents (Item #145 repro)', () => {
    assert.equal(isNeedsYouStatus('needs_you'), true)
    assert.equal(isNeedsYouStatus('needs-you'), true)
    assert.equal(isNeedsYouStatus('in_progress'), false)
    assert.equal(isNeedsYouStatus('done'), false)
    assert.equal(isNeedsYouStatus('canceled'), false)
    assert.equal(isNeedsYouStatus('waiting'), false)

    // 1. Direct non-needs_you status on raw item must return null immediately.
    for (const status of ['in_progress', 'in-progress', 'done', 'canceled', 'waiting']) {
      const res = parseNeedsYouItem({
        uid: 'uid-145',
        number: 145,
        title: 'acme-board 集成爆款选题工作台',
        status,
        owner: { botId: 'bot-1', name: 'Release Bot' },
        version: 8,
        updatedAt: 5000
      })
      assert.equal(res, null, `status=${status} must be rejected`)
    }

    // 2. Even if raw.status is omitted/stale, a newer status transition out of needs_you in showEvents must reject it.
    const transitioned = parseNeedsYouItem(
      {
        uid: 'uid-145',
        number: 145,
        title: 'acme-board 集成爆款选题工作台',
        owner: { botId: 'bot-1', name: 'Release Bot' },
        version: 8,
        updatedAt: 5000
      },
      [
        {
          id: 'e1306',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: {
            ask: {
              context: '调研完成',
              questions: [{ prompt: '选哪个方案？', options: [{ label: '方案 A' }], recommended: 0 }]
            }
          },
          at: 3000
        },
        { id: 'e1307', kind: 'status', actor: { kind: 'bot' }, data: { from: 'in_progress', to: 'needs_you' }, at: 3000 },
        { id: 'e1308', kind: 'commented', actor: { kind: 'bot' }, data: { text: 'You said in chat: 2, 1, 1' }, at: 4000 },
        { id: 'e1309', kind: 'status', actor: { kind: 'bot' }, data: { from: 'needs_you', to: 'in_progress' }, at: 4000 }
      ]
    )
    assert.equal(transitioned, null)
  })

  test('parseNeedsYouItem extracts real ev.data.ask.{context, questions} with preserved newlines and falls back to plain multi-line ask text', () => {
    const contextMd = [
      '已完成 `topic-analyzer` 源码调研（[调研报告](/Users/demo/Library/Application%20Support/orca/report.md)）。',
      '',
      '核心事实：',
      '1. `acme-board` 线上已统一为 TanStack Start + `better-sqlite3`。',
      '2. 现有 `LlmRouter` 原生支持 `jsonMode` 容灾。'
    ].join('\n')

    const parsedAsk = parseNeedsYouItem(
      {
        uid: 'uid-145',
        number: 145,
        title: 'acme-board 集成爆款选题工作台',
        status: 'needs_you',
        owner: { botId: 'bot-1', name: 'Release Bot' },
        chat: { id: 'a9ee14ec-37e6-439c-9bac-27e8b40f1642', title: '1211｜探索' },
        // Simulate Orca list returning flattened raw string in `question`
        question: '已完成调研 1. Monid API Key 怎么选？ - 方案 A - 方案 B',
        version: 6,
        updatedAt: 3000
      },
      [
        {
          id: 'e1306',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: {
            text: `${contextMd}\n\n1. Monid API Key 怎么选？\n   - 服务端托管 (recommended)\n   - 浏览器端转发`,
            ask: {
              context: contextMd,
              questions: [
                {
                  prompt: 'Monid API Key 托管方式怎么选？',
                  options: [{ label: '服务端 .env 托管 Key' }, { label: '仅浏览器端输入 Key 转发' }],
                  recommended: 0
                },
                {
                  prompt: '/topics 页面视觉风格选哪套？',
                  options: [{ label: '沿用 Raycast 暗场视觉体系' }, { label: '单独保留浅色暖纸风格' }],
                  recommended: 0
                },
                {
                  prompt: '底部一键转生产按钮怎么定？',
                  options: [{ label: '按「这次要出」配额生成初稿' }, { label: '固定 4 按钮' }],
                  recommended: 0
                }
              ]
            }
          },
          at: 3000
        },
        { id: 'e1307', kind: 'status', actor: { kind: 'bot' }, data: { from: 'in_progress', to: 'needs_you' }, at: 3000 }
      ]
    )

    assert.ok(parsedAsk)
    assert.equal(parsedAsk!.context, contextMd)
    assert.ok(parsedAsk!.context!.includes('\n\n核心事实：\n1.'))
    assert.equal(parsedAsk!.questions.length, 3)
    assert.equal(parsedAsk!.questions[0].prompt, 'Monid API Key 托管方式怎么选？')
    assert.equal(parsedAsk!.questions[0].recommended, 0)
    assert.equal(parsedAsk!.questions[1].options.length, 2)
    assert.equal(parsedAsk!.questions[2].options[0].label, '按「这次要出」配额生成初稿')

    // Fallback: plain multi-line text without `ask` object still separates context facts from numbered option questions.
    const plainText = [
      contextMd,
      '',
      '1. Monid API Key 怎么选？',
      '   - 服务端 .env 托管 (recommended)',
      '   - 仅浏览器端转发',
      '',
      '2. 视觉风格选哪套？',
      '   - 暗场体系',
      '   - 暖纸风格 (recommended)'
    ].join('\n')
    const split = extractStructuredFromAskText(plainText)
    assert.ok(split)
    assert.equal(split!.context, contextMd)
    assert.equal(split!.questions.length, 2)
    assert.equal(split!.questions[0].recommended, 0)
    assert.equal(split!.questions[0].options[0].label, '服务端 .env 托管')
    assert.equal(split!.questions[1].recommended, 1)
    assert.equal(split!.questions[1].options[1].label, '暖纸风格')
  })

  test('parsePendingQuestionPayload extracts unresolved ask_question prompts/options and buildCards forwards them without undefined keys', () => {
    const multiPayload = JSON.stringify({
      body: {
        questions: [
          {
            id: 'q1',
            question: '后台 AI 自动改标题默认走哪种模型通道？',
            multiSelect: false,
            options: [
              { id: 'o1', label: '(Recommended) 本机轻量 CLI 优先（claude haiku / codex）', description: '零 API Key' },
              { id: 'o2', label: '自定义 OpenAI 兼容 API' }
            ]
          },
          {
            id: 'q2',
            question: '旧的标题前缀插件要顺手禁用吗？',
            multiSelect: true,
            options: [
              { id: 'o3', label: '顺手禁用旧插件（推荐）' },
              { id: 'o4', label: '暂时保留' }
            ]
          }
        ]
      }
    })

    const parsed = parsePendingQuestionPayload(multiPayload)
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0].prompt, '后台 AI 自动改标题默认走哪种模型通道？')
    assert.equal(parsed[0].recommended, 0)
    assert.equal(parsed[0].options[0].label, '本机轻量 CLI 优先（claude haiku / codex）')
    assert.equal(parsed[0].options[0].detail, '零 API Key')
    assert.equal(parsed[0].options[1].label, '自定义 OpenAI 兼容 API')
    assert.equal(parsed[1].multi, true)
    assert.equal(parsed[1].recommended, 0)

    // Resolved payload returns empty list
    const resolvedPayload = JSON.stringify({
      body: {
        resolution: { state: 'resolved' },
        questions: [{ question: '已完成？', options: [{ label: '是' }] }]
      }
    })
    assert.deepEqual(parsePendingQuestionPayload(resolvedPayload), [])

    // Single-question fallback payload
    const singlePayload = { body: { question: '是否继续部署？', options: ['继续', '取消'] } }
    const singleParsed = parsePendingQuestionPayload(singlePayload)
    assert.equal(singleParsed.length, 1)
    assert.equal(singleParsed[0].prompt, '是否继续部署？')
    assert.equal(singleParsed[0].options.length, 2)

    // buildCards forwards pendingQuestions cleanly for waiting sessions with zero undefined keys
    const waitingSession = session({
      id: 'ask-q-1',
      rawState: 'waiting',
      updatedAt: 9000,
      lastAssistantMessage: '动手前请拍板下面两个小偏好。',
      pendingQuestions: parsed
    })
    const rec = reconcileSessions(emptyStore(), [waitingSession], { now: 9000, seedExistingDoneOnFirstRun: false })
    const { cards } = buildCards(rec.store, [waitingSession], [])
    assert.equal(cards.length, 1)
    assert.equal(cards[0].needsDecision, true)
    assert.equal(cards[0].pendingQuestions?.length, 2)
    const serialized = JSON.stringify(cards[0])
    assert.ok(serialized.includes('后台 AI 自动改标题默认走哪种模型通道？'))
    for (const [k, v] of Object.entries(cards[0])) {
      assert.notEqual(v, undefined, `card.${k} should not be explicit undefined`)
    }
  })

  test('human-taken-over subordinate worker stays visible in done after markCardDone while untouched worker stays hidden', () => {
    const t0 = 1_797_000_000_000
    const takenOverWorker = session({
      id: '3f0cb9d5-2348-45b7-a7e2-aa055f0f6e3a',
      workspace: 'triage-v040-needs-you-icon',
      title: '1211｜修复｜应该都变成一个在这个插件窗口底部',
      rawState: 'working',
      prompt: '把这个按钮改成在插件窗口底部统一显示',
      isSupervisedWorker: true,
      hasLiveParent: true,
      stateStartedAt: t0 + 1_000,
      updatedAt: t0 + 1_000
    })
    const pureBgWorker = session({
      id: 'pure-bg-worker',
      workspace: 'sub-worker-bg',
      title: '后台自动化子任务',
      rawState: 'done',
      prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_bg_1',
      isDispatchedWorkerPrompt: true,
      isSupervisedWorker: true,
      hasLiveParent: true,
      updatedAt: t0 + 1_000
    })

    // 1. Human directly prompts takenOverWorker while running -> lastHumanPromptAt is captured.
    const r1 = reconcileSessions(emptyStore(), [takenOverWorker, pureBgWorker], {
      now: t0 + 2_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.ok(r1.store.records[takenOverWorker.id]?.lastHumanPromptAt)
    assert.equal(r1.store.records[pureBgWorker.id]?.lastHumanPromptAt, null)

    // 2. takenOverWorker finishes turn -> enters review; user clicks Done (`markCardDone`) -> pendingHumanTurn becomes false, lastHumanPromptAt preserved.
    const finishedTakenOver = {
      ...takenOverWorker,
      rawState: 'done' as const,
      lastAssistantMessage: '已改成统一底部显示并验收通过。',
      updatedAt: t0 + 5_000
    }
    const r2 = reconcileSessions(r1.store, [finishedTakenOver, pureBgWorker], {
      now: t0 + 6_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r2.store.records[takenOverWorker.id].bucket, 'review')

    const afterDone = markCardDone(r2.store, finishedTakenOver, t0 + 10_000)
    assert.equal(afterDone.records[takenOverWorker.id].bucket, 'done')
    assert.equal(afterDone.records[takenOverWorker.id].pendingHumanTurn, false)
    assert.ok((afterDone.records[takenOverWorker.id].lastHumanPromptAt ?? 0) > 0)

    // 3. Subsequent poll keeps takenOverWorker visible in `done` while pureBgWorker remains hidden.
    const r3 = reconcileSessions(afterDone, [finishedTakenOver, pureBgWorker], {
      now: t0 + 20_000,
      seedExistingDoneOnFirstRun: true
    })
    const built = buildCards(r3.store, [finishedTakenOver, pureBgWorker], [])
    assert.equal(built.counts.done, 1)
    assert.ok(built.cards.some((c) => c.id === takenOverWorker.id && c.bucket === 'done'))
    assert.equal(built.cards.some((c) => c.id === pureBgWorker.id), false)
  })

  test('archiveCard & unarchiveCard move done cards out/in cleanly, preserve across compaction/idle polls, and auto-clear on genuine new activity', () => {
    const t0 = 1_797_000_000_000
    const s1 = session({ id: 'arch-1', title: '临时调试对话', updatedAt: t0, lastAssistantMessage: '第一轮答复' })
    const s2 = session({ id: 'arch-2', title: '保留的已完成对话', updatedAt: t0 + 500, lastAssistantMessage: '另一条答复' })

    let store = markCardDone(emptyStore(), s1, t0 + 1_000)
    store = markCardDone(store, s2, t0 + 1_500)

    // Archive s1 -> removed from `cards` and `counts.done`, present in `archivedCards`.
    const archivedStore = archiveCard(store, s1.id, t0 + 2_000)
    assert.equal(archivedStore.records[s1.id].archivedAt, t0 + 2_000)
    const builtArchived = buildCards(archivedStore, [s1, s2], [])
    assert.equal(builtArchived.counts.done, 1)
    assert.deepEqual(builtArchived.cards.map((c) => c.id), [s2.id])
    assert.deepEqual(builtArchived.archivedCards.map((c) => c.id), [s1.id])
    assert.equal(builtArchived.archivedCards[0].archivedAt, t0 + 2_000)

    // Serialization round-trip + idle poll keeps `archivedAt` intact with dirty === false (zero idle disk writes).
    const roundTripped = normalizeStore(JSON.parse(JSON.stringify(archivedStore)))
    assert.equal(roundTripped.records[s1.id].archivedAt, t0 + 2_000)
    const idlePoll = reconcileSessions(roundTripped, [s1, s2], {
      now: t0 + 120_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(idlePoll.dirty, false)
    assert.equal(idlePoll.store.records[s1.id].archivedAt, t0 + 2_000)

    // >7d offline compaction preserves `archivedAt` so archived records do not unexpectedly reappear.
    const compacted = reconcileSessions(roundTripped, [], {
      now: t0 + COMPACT_AFTER_MS + 86_400_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(compacted.store.records[s1.id].compacted, true)
    assert.equal(compacted.store.records[s1.id].archivedAt, t0 + 2_000)

    // Unarchive restores s1 back into `cards` and `counts.done`.
    const restoredStore = unarchiveCard(archivedStore, s1.id, t0 + 3_000)
    assert.equal(restoredStore.records[s1.id].archivedAt, null)
    const builtRestored = buildCards(restoredStore, [s1, s2], [])
    assert.equal(builtRestored.counts.done, 2)
    assert.equal(builtRestored.archivedCards.length, 0)

    // Transient working flicker with unchanged prompt & reply preserves `archivedAt` when converging back to done.
    const flickerWorking = reconcileSessions(
      archivedStore,
      [{ ...s1, rawState: 'working', updatedAt: t0 + 5_000 }, s2],
      { now: t0 + 5_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(flickerWorking.store.records[s1.id].bucket, 'working')
    const flickerBack = reconcileSessions(
      flickerWorking.store,
      [{ ...s1, rawState: 'done', updatedAt: t0 + 8_000 }, s2],
      { now: t0 + 8_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(flickerBack.store.records[s1.id].bucket, 'done')
    assert.equal(flickerBack.store.records[s1.id].archivedAt, t0 + 2_000)

    // Genuine new human message clears `archivedAt` immediately on entering `working`.
    const newHumanTurn = reconcileSessions(
      archivedStore,
      [{ ...s1, rawState: 'working', prompt: '我又想到一个新需求要继续做', stateStartedAt: t0 + 10_000, updatedAt: t0 + 10_000 }, s2],
      { now: t0 + 10_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(newHumanTurn.store.records[s1.id].bucket, 'working')
    assert.equal(newHumanTurn.store.records[s1.id].archivedAt, null)

    // Genuine new assistant reply directly on an archived done session clears `archivedAt` and wakes to `review`.
    const newReply = reconcileSessions(
      archivedStore,
      [{ ...s1, rawState: 'done', lastAssistantMessage: '已按新要求补充了归档恢复方案。', updatedAt: t0 + 20_000 }, s2],
      { now: t0 + 20_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(newReply.store.records[s1.id].bucket, 'review')
    assert.equal(newReply.store.records[s1.id].archivedAt, null)
  })

  test('syncCachedSessionTitle updates botMetaCache and cachedWorktrees in place so hierarchy never reverts to old title', () => {
    const sid = 'd9da38f1-65dd-4aee-8519-98f4e7fd9ca0'
    const botMetaCache = new Map([
      [
        'Release Bot',
        {
          homeChatId: 'home-1',
          titlesById: new Map([[sid, '1211｜探索｜旧标题']]),
          fetchedAt: 1_000
        }
      ]
    ])
    const worktrees = [
      {
        repo: 'Bots',
        bot: 'Release Bot',
        botHome: true,
        displayName: 'Release Bot',
        agents: [
          {
            orcaSessionId: sid,
            paneKey: `structured-agent-session-${sid}:pane`,
            state: 'done',
            activity: { title: '1211｜探索｜旧标题' }
          }
        ]
      }
    ]
    const nextTitle = '收口迁移改动并升级 Shiponce SDK'
    syncCachedSessionTitle(botMetaCache, worktrees, sid, nextTitle, 'Release Bot')

    assert.equal(botMetaCache.get('Release Bot')?.titlesById.get(sid), nextTitle)
    assert.equal(worktrees[0].agents[0].activity?.title, nextTitle)

    const enriched = applyWorktreeHierarchy(
      [
        session({
          id: sid,
          workspace: 'Release Bot',
          repo: 'Bots',
          paneKey: `structured-agent-session-${sid}:pane`,
          title: '旧列表标题',
          isBotChat: true,
          botName: 'Release Bot'
        })
      ],
      worktrees,
      [],
      2_000,
      [],
      [],
      new Map(),
      botMetaCache
    )
    assert.equal(enriched[0].title, nextTitle)
  })

  test('parseTaskStepsPayload supports update_steps, TodoWrite, update_plan and rejects invalid/unrelated payloads', () => {
    const agyRaw = JSON.stringify({
      body: {
        kind: 'tool-call',
        name: 'update_steps',
        input: {
          steps: [
            { title: '调研代码结构', status: 'done' },
            { title: '实现步骤清单 UI', status: 'in_progress' },
            { title: '跳过旧迁移', status: 'cancelled' },
            { title: '真机截图验收', status: 'pending' },
            { title: '失败重试项', status: 'error' },
            { title: '   ', status: 'pending' }
          ]
        }
      }
    })
    assert.deepEqual(parseTaskStepsPayload(agyRaw), [
      { title: '调研代码结构', status: 'done' },
      { title: '实现步骤清单 UI', status: 'in_progress' },
      { title: '跳过旧迁移', status: 'skipped' },
      { title: '真机截图验收', status: 'pending' },
      { title: '失败重试项', status: 'failed' }
    ])

    const claudePayload = {
      body: {
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Read schema', status: 'completed' },
            { content: 'Write SQL query', status: 'in_progress' },
            { title: 'Run tests', status: 'pending' }
          ]
        }
      }
    }
    assert.deepEqual(parseTaskStepsPayload(claudePayload), [
      { title: 'Read schema', status: 'done' },
      { title: 'Write SQL query', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' }
    ])

    const codexPayload = {
      name: 'update_plan',
      input: {
        plan: [
          { step: 'Inspect protocol', status: 'completed' },
          { step: 'Add panel styles', status: 'in-progress' }
        ]
      }
    }
    assert.deepEqual(parseTaskStepsPayload(codexPayload), [
      { title: 'Inspect protocol', status: 'done' },
      { title: 'Add panel styles', status: 'in_progress' }
    ])

    assert.deepEqual(parseTaskStepsPayload('not-valid-json{'), [])
    assert.deepEqual(parseTaskStepsPayload(null), [])
    assert.deepEqual(parseTaskStepsPayload({ body: { name: 'read_file', input: { steps: [{ title: 'x', status: 'done' }] } } }), [])
    assert.deepEqual(parseTaskStepsPayload({ body: { name: 'update_steps', input: { steps: [] } } }), [])
  })

  test('shouldHideStaleTaskSteps & shouldHideStaleCompletedSteps filter older-turn checklists without hurting active turns (Item 165)', () => {
    const allDone = [
      { title: '安装 FilterRule 服务', status: 'done' as const },
      { title: '更新 VPS 设备知识库', status: 'skipped' as const }
    ]
    const inFlight = [
      { title: '启动探针与样本抓取', status: 'in_progress' as const },
      { title: '汇总阶段一结论', status: 'pending' as const }
    ]

    // 1. Previous-turn 100%-settled checklist (e.g. Ops Bot 主聊天 FilterRule 4/4) is ALWAYS hidden once a newer turn exists,
    //    even when rawState is 'done' (waiting on child worker) and derivedTurnItemId is null.
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'working', 'turn-1', 'turn-2'), true)
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'done', 'turn-1', null, 'turn-2'), true)
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'waiting', 'turn-1', null, 'turn-2'), true)

    // 2. Current-turn checklist (matching derivedTurnItemId or latestTurnItemId) is preserved.
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'working', 'turn-2', 'turn-2'), false)
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'done', 'turn-2', null, 'turn-2'), false)
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: inFlight,
        stepTurnItemId: 'turn-2',
        derivedTurnItemId: 'turn-2',
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 70, ordinal: 30, rowId: 100 },
        latestTurnPos: { sequence: 3, ordinal: 2, rowId: 50 },
        latestUserPromptPos: { sequence: 2, ordinal: 1, rowId: 49 }
      }),
      false
    )

    // 3. Multi-turn home chat where an older unfinished checklist was followed by a brand-new real human prompt -> hidden.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: inFlight,
        stepTurnItemId: 'turn-1',
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 434, ordinal: 100, rowId: 500 },
        latestTurnPos: { sequence: 612, ordinal: 150, rowId: 700 },
        latestUserPromptPos: { sequence: 611, ordinal: 149, rowId: 699 }
      }),
      true
    )

    // 4. Even before the new `kind='turn'` row is materialized, a newer real user prompt hides the previous turn's steps immediately.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: allDone,
        stepTurnItemId: 'turn-1',
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-1',
        stepPos: { sequence: 2436, ordinal: 866, rowId: 84913 },
        latestTurnPos: { sequence: 2400, ordinal: 850, rowId: 84800 },
        latestUserPromptPos: { sequence: 2986, ordinal: 1023, rowId: 96795 }
      }),
      true
    )

    // 5. Active coordinator subtask woken up by a child worker's Agent Mail (new turn created, NO newer human prompt) keeps its in-flight checklist.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: inFlight,
        stepTurnItemId: 'turn-1',
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 70, ordinal: 30, rowId: 96904 },
        latestTurnPos: { sequence: 125, ordinal: 52, rowId: 97000 },
        latestUserPromptPos: null
      }),
      false
    )

    // 6. Fallback when turn_item_id is absent: compare sequence/ordinal/rowId against latest turn.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: allDone,
        stepTurnItemId: null,
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 100, ordinal: 20, rowId: 300 },
        latestTurnPos: { sequence: 200, ordinal: 40, rowId: 400 },
        latestUserPromptPos: null
      }),
      true
    )
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: allDone,
        stepTurnItemId: null,
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 250, ordinal: 50, rowId: 450 },
        latestTurnPos: { sequence: 200, ordinal: 40, rowId: 400 },
        latestUserPromptPos: { sequence: 199, ordinal: 39, rowId: 399 }
      }),
      false
    )
  })

  test('buildCards forwards non-empty taskSteps across all buckets & item cards while omitting empty arrays', () => {
    const t0 = 1_797_000_000_000
    const steps = [
      { title: '步骤一', status: 'done' as const },
      { title: '步骤二', status: 'in_progress' as const }
    ]
    const sWorking = session({ id: 'w-steps', rawState: 'working', updatedAt: t0, taskSteps: steps })
    const sReview = session({ id: 'r-steps', rawState: 'done', updatedAt: t0, taskSteps: steps })
    const sSnoozed = session({ id: 'sn-steps', rawState: 'done', updatedAt: t0, taskSteps: steps })
    const sDone = session({ id: 'd-steps', rawState: 'done', updatedAt: t0, taskSteps: steps })
    const sEmpty = session({ id: 'no-steps', rawState: 'working', updatedAt: t0, taskSteps: [] })
    const sBot = session({
      id: 'bot-chat-1',
      rawState: 'waiting',
      isBotChat: true,
      botName: '工程助手',
      repo: 'Bots',
      workspace: '工程助手',
      updatedAt: t0,
      taskSteps: steps
    })
    const nyItem: NeedsYouItem = {
      id: 'item:150',
      number: 150,
      uid: 'uid-150',
      title: '拍板任务步骤卡片',
      botName: '工程助手',
      chatId: 'bot-chat-1',
      questions: [{ prompt: '确认上线吗？', options: [{ label: '上线' }] }],
      updatedAt: t0,
      version: 1
    }

    let store = reconcileSessions(emptyStore(), [sWorking, sReview, sSnoozed, sDone, sEmpty, sBot], {
      now: t0 + 1000,
      seedExistingDoneOnFirstRun: false
    }).store
    store = snoozeCard(store, sSnoozed, 'until_new_reply', t0 + 2000)
    store = markCardDone(store, sDone, t0 + 3000)

    const { cards } = buildCards(store, [sWorking, sReview, sSnoozed, sDone, sEmpty, sBot], [], [nyItem])
    const byId = new Map(cards.map((c) => [c.id, c]))

    assert.deepEqual(byId.get('w-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('r-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('sn-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('d-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('item:150')?.taskSteps, steps)
    assert.equal('taskSteps' in (byId.get('no-steps') ?? {}), false)
  })

  test('detectSessionInterruption classifies quota/network/cancelled/failed/stalled accurately with zero false positives', () => {
    // 1. Quota reached (including prioritizing quota over generic failure)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure',
        lastAssistantMessage: 'Individual quota reached. Please try again later.'
      })?.kind,
      'quota'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Error 429: rate limit exceeded'
      })?.label,
      '配额不足'
    )

    // 2. Network / restart / timeout
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure',
        lastAssistantMessage: 'There was a network issue. Please try again.'
      })?.kind,
      'network'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Connection reset due to server restart'
      })?.label,
      '网络中断'
    )

    // 3. Cancelled / interrupted (worktree ps interrupted, DB outcome=cancellation, DB state=interrupted, stopped without reporting)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        interrupted: true,
        lastAssistantMessage: ''
      })?.kind,
      'cancelled'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        lastAssistantMessage: '部分输出'
      })?.label,
      '意外中止'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnState: 'interrupted'
      })?.kind,
      'cancelled'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Worker stopped without reporting.'
      })?.kind,
      'cancelled'
    )

    // 4. Generic execution failure
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure',
        lastAssistantMessage: 'Unexpected tool crash'
      })?.kind,
      'failed'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure'
      })?.label,
      '执行失败'
    )

    // 5. Stalled checklist steps (ONLY when no explicit success outcome and within 12h recency window)
    const now = 1_797_000_000_000
    const stalled = detectSessionInterruption({
      rawState: 'done',
      lastAssistantMessage: '正在处理中',
      updatedAt: now - 30 * 60 * 1000,
      now,
      taskSteps: [
        { title: '读取代码', status: 'done' },
        { title: '写入接口改动', status: 'in_progress' }
      ]
    })
    assert.equal(stalled?.kind, 'stalled')
    assert.equal(stalled?.label, '步骤中断')
    assert.equal(stalled?.detail, '写入接口改动')

    // 5b. Explicit success outcome (`turnOutcome`/`mainAgentOutcome`/`dbTurnOutcome === 'success'`) NEVER triggers stalled even with leftover `in_progress` steps
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'success',
        lastAssistantMessage: '已完成全部配置与校验。',
        updatedAt: now - 10 * 60 * 1000,
        now,
        taskSteps: [
          { title: '安装工具', status: 'done' },
          { title: '验证连接状态与权限开关', status: 'in_progress' }
        ]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        mainAgentOutcome: 'success',
        lastAssistantMessage: '已完成全部配置与校验。',
        updatedAt: now - 10 * 60 * 1000,
        now,
        taskSteps: [{ title: '收尾步骤', status: 'in_progress' }]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        dbTurnOutcome: 'success',
        lastAssistantMessage: '已完成全部配置与校验。',
        updatedAt: now - 10 * 60 * 1000,
        now,
        taskSteps: [{ title: '收尾步骤', status: 'in_progress' }]
      }),
      undefined
    )
    // Strong quota/network system errors still surface even when outcome says success (within 12h)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        dbTurnOutcome: 'success',
        lastAssistantMessage: 'Individual quota reached. Please try again later.',
        updatedAt: now - 10 * 60 * 1000,
        now
      })?.kind,
      'quota'
    )

    // 5c. 12-hour recency guardrail: stale sessions >12h NEVER report interruption (e.g., 11-day-old cancelled session)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        interrupted: true,
        turnOutcome: 'cancellation',
        lastAssistantMessage: 'Individual quota reached',
        updatedAt: now - INTERRUPTION_RECENCY_WINDOW_MS - 1,
        now
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        updatedAt: now - 11 * 24 * 60 * 60 * 1000,
        now
      }),
      undefined
    )
    // Within 12h still triggers normally
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        updatedAt: now - INTERRUPTION_RECENCY_WINDOW_MS + 60_000,
        now
      })?.kind,
      'cancelled'
    )
    // Exception: active unclosed openDispatchId preserves interruption detection within 24h cap, then expires
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        openDispatchId: 'ctx_active_worker',
        updatedAt: now - INTERRUPTION_RECENCY_WINDOW_MS - 2 * 60 * 60 * 1000,
        now
      })?.kind,
      'cancelled'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        openDispatchId: 'ctx_ancient_worker',
        updatedAt: now - OPEN_DISPATCH_INTERRUPTION_WINDOW_MS - 1,
        now
      }),
      undefined
    )

    // 6. Zero false positives: working, active children, waiting/blocked, normal done, or long technical reply mentioning rate limit / network error
    assert.equal(
      detectSessionInterruption({
        rawState: 'working',
        interrupted: true,
        turnOutcome: 'failure',
        lastAssistantMessage: 'Individual quota reached'
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        activeChildCount: 1,
        interrupted: true
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'waiting',
        taskSteps: [{ title: '等待确认', status: 'in_progress' }]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'blocked',
        taskSteps: [{ title: '等待审批', status: 'in_progress' }]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'success',
        lastAssistantMessage: '已完成全部修改，所有单测全绿。',
        taskSteps: [
          { title: '实现功能', status: 'done' },
          { title: '运行单测', status: 'done' }
        ]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'success',
        lastAssistantMessage:
          '已完成重试中间件重构，现在可以优雅处理 network error、connection reset 和 rate limit 场景：\n```ts\nretry({ onError: "network error" })\n```\n已验证所有单元测试通过。'
      }),
      undefined
    )
  })

  test('applyWorktreeHierarchy populates interruption from worktree ps and openDispatchId only for unclosed workers', () => {
    const sOpen = session({
      id: 'chat:orca_session_id:11111111-1111-4111-8111-111111111111',
      rawState: 'done',
      paneKey: 'pane-open',
      lastAssistantMessage: 'Individual quota reached'
    })
    const sClosed = session({
      id: 'chat:orca_session_id:22222222-2222-4222-8222-222222222222',
      rawState: 'done',
      paneKey: 'pane-closed',
      lastAssistantMessage: '全部完成。'
    })

    const enriched = applyWorktreeHierarchy(
      [sOpen, sClosed],
      [
        {
          repo: 'orca-triage-inbox',
          agents: [
            {
              orcaSessionId: sOpen.id,
              paneKey: 'pane-open',
              state: 'done',
              interrupted: true,
              mainAgent: { state: 'interrupted', outcome: 'failure' }
            },
            {
              orcaSessionId: sClosed.id,
              paneKey: 'pane-closed',
              state: 'done',
              interrupted: false,
              mainAgent: { state: 'completed', outcome: 'success' }
            }
          ]
        }
      ],
      [],
      10_000,
      [
        {
          dispatchId: 'ctx_open_123',
          dispatchStatus: 'open',
          workerState: 'interrupted',
          resource: { endpointIncarnation: 'structured:11111111-1111-4111-8111-111111111111' }
        },
        {
          dispatchId: 'ctx_closed_456',
          dispatchStatus: 'closed',
          workerState: 'settled',
          resource: { endpointIncarnation: 'structured:22222222-2222-4222-8222-222222222222' }
        }
      ]
    )

    const openHit = enriched.find((s) => s.paneKey === 'pane-open')
    const closedHit = enriched.find((s) => s.paneKey === 'pane-closed')
    assert.equal(openHit?.interruption?.kind, 'quota')
    assert.equal(openHit?.interruption?.label, '配额不足')
    assert.equal(openHit?.openDispatchId, 'ctx_open_123')
    assert.equal(closedHit?.interruption, undefined)
    assert.equal(closedHit?.openDispatchId, undefined)
    assert.equal(isWorkerDispatchClosed({ dispatchStatus: 'closed' }), true)
    assert.equal(isWorkerDispatchClosed({ dispatchStatus: 'open', workerState: 'running' }), false)
  })

  test('interrupted subordinate worker surfaces in review instead of hiding, stays done after manual complete, and wakes on new interruption', () => {
    const t0 = 1_798_000_000_000
    const workerRunning = session({
      id: 'worker-int-1',
      rawState: 'working',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hasLiveParent: true,
      lastAssistantMessage: '',
      updatedAt: t0
    })
    const step1 = reconcileSessions(emptyStore(), [workerRunning], { now: t0, seedExistingDoneOnFirstRun: true })
    assert.equal(step1.store.records['worker-int-1'].bucket, 'working')

    // Worker hits quota/restart interruption with empty reply -> MUST NOT hide via Rule C or !normHash; surfaces in review!
    const workerInterrupted: LiveSession = {
      ...workerRunning,
      rawState: 'done',
      updatedAt: t0 + 5_000,
      lastAssistantMessage: '',
      interruption: { kind: 'cancelled', label: '意外中止' }
    }
    const step2 = reconcileSessions(step1.store, [workerInterrupted], {
      now: t0 + 5_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(step2.store.records['worker-int-1'].bucket, 'review')
    assert.equal(step2.newlyInReview.length, 1)

    const builtReview = buildCards(step2.store, [workerInterrupted], [])
    assert.equal(builtReview.counts.review, 1)
    assert.equal(builtReview.cards[0]?.id, 'worker-int-1')
    assert.equal(builtReview.cards[0]?.interruption?.kind, 'cancelled')

    // User manually clicks Complete to dismiss this interruption -> moves to done and MUST NOT resurrect on subsequent polls!
    const doneStore = markCardDone(step2.store, workerInterrupted, t0 + 10_000)
    assert.equal(doneStore.records['worker-int-1'].bucket, 'done')

    const pollSame = reconcileSessions(doneStore, [workerInterrupted], {
      now: t0 + 20_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(pollSame.store.records['worker-int-1'].bucket, 'done')
    assert.equal(pollSame.newlyInReview.length, 0)
    assert.equal(pollSame.dirty, false)

    // Subsequent brand-new interruption on the same session resurfaces cleanly in review.
    const workerNewFailure: LiveSession = {
      ...workerInterrupted,
      updatedAt: t0 + 30_000,
      lastAssistantMessage: 'Individual quota reached',
      interruption: { kind: 'quota', label: '配额不足', detail: 'Individual quota reached' }
    }
    const pollNewInt = reconcileSessions(pollSame.store, [workerNewFailure], {
      now: t0 + 30_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(pollNewInt.store.records['worker-int-1'].bucket, 'review')
    assert.equal(pollNewInt.newlyInReview.length, 1)
  })

  test('reconcileSessions auto-cleans stale >12h historical review records resurrected by v0.6.5 while preserving genuine review and manual reopen', () => {
    const H = 60 * 60 * 1000
    const now = 1_797_014_800_000
    const elevenDaysAgo = now - 11 * 24 * H

    // 1. Reproduce 894ca137: was done 11 days ago, pushed into `review` by v0.6.5 false interruption with ackCursor intact & completedAt=null
    const staleSess = session({
      id: '894ca137-9374-44d0-9915-0e034f767cec',
      rawState: 'done',
      updatedAt: elevenDaysAgo,
      lastAssistantMessage: '检测到这是 Shiponce 派生项目。'
    })
    const v065FalseReviewStore = reconcileSessions(
      markCardDone(emptyStore(), staleSess, elevenDaysAgo + 5_000),
      [{ ...staleSess, interruption: { kind: 'cancelled', label: '意外中止' } }],
      { now: now - 60_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(v065FalseReviewStore.records[staleSess.id].bucket, 'review')
    assert.equal(v065FalseReviewStore.records[staleSess.id].completedAt, null)
    assert.equal(v065FalseReviewStore.records[staleSess.id].manualReopenAt, null)

    // Upgrading to v0.6.6: interruption is no longer detected -> reconcileSessions cleanly converges it back to `done`!
    const cleaned = reconcileSessions(v065FalseReviewStore, [staleSess], {
      now,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(cleaned.store.records[staleSess.id].bucket, 'done')
    assert.ok(cleaned.store.records[staleSess.id].completedAt)
    assert.equal(cleaned.newlyInReview.length, 0)

    // 2. Genuine overnight unreviewed card (>12h old, never acked, entered review right when finished) MUST stay in review!
    const overnightSess = session({
      id: 'overnight-real-review',
      rawState: 'done',
      updatedAt: now - 14 * H,
      lastAssistantMessage: '昨晚已写完方案，等你早上审查。'
    })
    const overnightWorking = reconcileSessions(
      emptyStore(),
      [{ ...overnightSess, rawState: 'working', lastAssistantMessage: '' }],
      { now: now - 14 * H - 60_000, seedExistingDoneOnFirstRun: true }
    ).store
    const overnightReview = reconcileSessions(overnightWorking, [overnightSess], {
      now: now - 14 * H,
      seedExistingDoneOnFirstRun: true
    }).store
    assert.equal(overnightReview.records[overnightSess.id].bucket, 'review')

    const afterMorningPoll = reconcileSessions(overnightReview, [overnightSess], {
      now,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(afterMorningPoll.store.records[overnightSess.id].bucket, 'review')

    // 3. Manually reopened >12h historical session (`manualReopenAt != null`) MUST stay in review!
    const reopenedStore = reopenCardToReview(cleaned.store, staleSess, now - 10_000)
    const afterReopenPoll = reconcileSessions(reopenedStore, [staleSess], {
      now,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(afterReopenPoll.store.records[staleSess.id].bucket, 'review')
  })
})
