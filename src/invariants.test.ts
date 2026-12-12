// Deterministic replay & invariant test suite for local.triage-inbox (Phase 1 samples S1-S5 + core invariants).
import { assert, describe, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import { applyWorktreeHierarchy, type BotChatsMeta } from './orcaCli'
import {
  buildCards,
  clearNonBlockingCards,
  COMPACT_AFTER_MS,
  computeSnoozeUntil,
  emptyStore,
  hashText,
  markCardDone,
  migrateLegacyV1Store,
  normalizeReplyHash,
  PRUNE_AFTER_MS,
  reconcileSessions,
  snoozeCard,
  undoClearCards,
  unsnoozeCard
} from './state'

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'sess-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: '核心工程',
    repo: 'app-repo',
    paneKey: 'pane-1',
    title: '示例任务对话',
    lastAssistantMessage: '已完成初版实现，请审查。',
    updatedAt: 1_700_000_000_000,
    activeChildCount: 0,
    hasLiveParent: false,
    ...overrides
  }
}

describe('triage inbox invariants & Phase 1 replay samples', () => {
  test('monotonic ackCursor invariant: done card NEVER resurrects on working flicker, 45s child timeout, NO_REPLY, restart, or timestamp+prompt jitter', () => {
    const t0 = 1_700_000_000_000
    const sDone = session({
      id: 's-mono',
      updatedAt: t0,
      lastAssistantMessage: '方案已经落地完成，全部测试通过。',
      prompt: '帮我落地这个方案'
    })

    // Bootstrap & mark explicitly done -> writes monotonic ackCursor.
    let store = markCardDone(emptyStore(), sDone, t0 + 1_000)
    const initialCursor = store.records['s-mono'].ackCursor
    assert.ok(initialCursor)
    assert.equal(store.records['s-mono'].bucket, 'done')

    // 1. Timestamp jumps +60s AND prompt text changes, but assistant reply text is unchanged -> MUST stay done!
    const rJitter = reconcileSessions(
      store,
      [{ ...sDone, updatedAt: t0 + 60_000, prompt: '新的提示词但尚未出新回复' }],
      { now: t0 + 61_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rJitter.store.records['s-mono'].bucket, 'done')
    assert.deepEqual(rJitter.store.records['s-mono'].ackCursor, initialCursor)

    // 2. Transient `working` flicker -> enters working transiently, MUST preserve ackCursor!
    const rWorking = reconcileSessions(
      rJitter.store,
      [{ ...sDone, rawState: 'working', updatedAt: t0 + 70_000 }],
      { now: t0 + 70_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rWorking.store.records['s-mono'].bucket, 'working')
    assert.deepEqual(rWorking.store.records['s-mono'].ackCursor, initialCursor)

    // 3. Returns to `done` with same reply text (or NO_REPLY / 200-char trailing ellipsis jitter) -> converges cleanly back to done!
    const rBackSame = reconcileSessions(
      rWorking.store,
      [{ ...sDone, rawState: 'done', updatedAt: t0 + 75_000, lastAssistantMessage: '方案已经落地完成，全部测试通过。…' }],
      { now: t0 + 75_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rBackSame.store.records['s-mono'].bucket, 'done')
    assert.equal(rBackSame.newlyInReview.length, 0)

    // 4. Child worker active -> waitingForChildren -> children clear -> 45s handoff grace expires with NO new reply -> MUST stay done!
    const rWaitChild = reconcileSessions(
      rBackSame.store,
      [{ ...sDone, rawState: 'done', activeChildCount: 1, updatedAt: t0 + 80_000 }],
      { now: t0 + 80_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rWaitChild.store.records['s-mono'].bucket, 'working')
    assert.deepEqual(rWaitChild.store.records['s-mono'].ackCursor, initialCursor)

    const rChildClear = reconcileSessions(
      rWaitChild.store,
      [{ ...sDone, rawState: 'done', activeChildCount: 0, updatedAt: t0 + 85_000 }],
      { now: t0 + 85_000, seedExistingDoneOnFirstRun: true }
    )
    const rAfter45s = reconcileSessions(
      rChildClear.store,
      [{ ...sDone, rawState: 'done', activeChildCount: 0, updatedAt: t0 + 140_000 }],
      { now: t0 + 140_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rAfter45s.store.records['s-mono'].bucket, 'done')
    assert.equal(rAfter45s.newlyInReview.length, 0)

    // 5. Silent NO_REPLY after working -> MUST stay done!
    const rWorkNoReply = reconcileSessions(
      rAfter45s.store,
      [{ ...sDone, rawState: 'working', updatedAt: t0 + 150_000 }],
      { now: t0 + 150_000, seedExistingDoneOnFirstRun: true }
    )
    const rNoReply = reconcileSessions(
      rWorkNoReply.store,
      [{ ...sDone, rawState: 'done', lastAssistantMessage: 'NO_REPLY', updatedAt: t0 + 160_000 }],
      { now: t0 + 160_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rNoReply.store.records['s-mono'].bucket, 'done')

    // 6. Genuine NEW assistant reply with newer timestamp -> MUST wake into review!
    const rGenuineNew = reconcileSessions(
      rNoReply.store,
      [{ ...sDone, rawState: 'done', lastAssistantMessage: '已按你的意见补充了灰度开关和监控指标。', updatedAt: t0 + 200_000 }],
      { now: t0 + 200_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rGenuineNew.store.records['s-mono'].bucket, 'review')
    assert.equal(rGenuineNew.newlyInReview.length, 1)
    assert.ok(rGenuineNew.store.records['s-mono'].ackCursor, 'ackCursor must remain preserved even in review')
  })

  test('blocked/waiting always wakes done or snoozed cards immediately as needsDecision', () => {
    const t0 = 1_700_000_000_000
    const s1 = session({ id: 's-block', updatedAt: t0 })
    const doneStore = markCardDone(emptyStore(), s1, t0 + 1_000)
    const rBlocked = reconcileSessions(doneStore, [{ ...s1, rawState: 'waiting', updatedAt: t0 }], {
      now: t0 + 2_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(rBlocked.store.records['s-block'].bucket, 'review')
    const built = buildCards(rBlocked.store, [{ ...s1, rawState: 'waiting', updatedAt: t0 }], [])
    assert.equal(built.counts.needsDecision, 1)
    assert.equal(built.cards[0].needsDecision, true)
  })

  test('idle zero-write invariant: repeated unchanged polls return dirty === false', () => {
    const t0 = 1_700_000_000_000
    const live = [session({ id: 's-idle', updatedAt: t0 })]
    const first = reconcileSessions(emptyStore(), live, { now: t0 + 1_000, seedExistingDoneOnFirstRun: true })
    assert.equal(first.dirty, true)

    // 5 minutes of quiet polls: dirty MUST remain false on every poll!
    let store = first.store
    for (let min = 1; min <= 10; min += 1) {
      const res = reconcileSessions(store, live, {
        now: t0 + 1_000 + min * 60_000,
        seedExistingDoneOnFirstRun: true
      })
      assert.equal(res.dirty, false, `poll at +${min}m should be clean (dirty=false)`)
      store = res.store
    }

    // After >12h heartbeat interval, a single heartbeat persist is allowed.
    const after13h = reconcileSessions(store, live, {
      now: t0 + 13 * 60 * 60 * 1000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(after13h.dirty, true)
  })

  test('90-day retention and >7-day offline done compaction invariant', () => {
    const t0 = 1_700_000_000_000
    const sOld = session({ id: 's-90d', title: '历史归档任务', updatedAt: t0 })
    const store0 = markCardDone(emptyStore(), sOld, t0)

    // Offline at +8 days: compacted to lightweight anchor, ackCursor intact.
    const r8d = reconcileSessions(store0, [], { now: t0 + COMPACT_AFTER_MS + 86_400_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r8d.dirty, true)
    const compacted = r8d.store.records['s-90d']
    assert.ok(compacted)
    assert.equal(compacted.compacted, true)
    assert.equal(compacted.bucket, 'done')
    assert.equal(compacted.title, '历史归档任务')
    assert.ok(compacted.ackCursor?.replyHash)

    // Offline at +89 days: still anchored (does NOT resurrect when reopened with same reply!).
    const r89d = reconcileSessions(r8d.store, [], {
      now: t0 + PRUNE_AFTER_MS - 86_400_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.ok(r89d.store.records['s-90d'])
    const reopenSame = reconcileSessions(r89d.store, [sOld], {
      now: t0 + PRUNE_AFTER_MS - 80_000_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(reopenSame.store.records['s-90d'].bucket, 'done')

    // Offline past 90 days: pruned cleanly.
    const r91d = reconcileSessions(r8d.store, [], {
      now: t0 + PRUNE_AFTER_MS + 86_400_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r91d.store.records['s-90d'], undefined)
  })

  test('Snooze invariants: until_new_reply & until_time auto-wake, remove from review count, survive working flicker', () => {
    const t0 = 1_700_000_000_000
    const s1 = session({ id: 's-snz-reply', updatedAt: t0, lastAssistantMessage: '第一轮答复' })
    const s2 = session({ id: 's-snz-time', updatedAt: t0, lastAssistantMessage: '2小时后复查' })

    let store = snoozeCard(emptyStore(), s1, 'until_new_reply', t0 + 1_000)
    store = snoozeCard(store, s2, '2h', t0 + 1_000)

    const built = buildCards(store, [s1, s2], [])
    assert.equal(built.counts.review, 0)
    assert.equal(built.counts.snoozed, 2)

    // Working flicker on s1 with NO new reply returns to snoozed!
    const flicker = reconcileSessions(store, [{ ...s1, rawState: 'working' }, s2], {
      now: t0 + 30_000,
      seedExistingDoneOnFirstRun: true
    })
    const back = reconcileSessions(flicker.store, [s1, s2], {
      now: t0 + 40_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(back.store.records['s-snz-reply'].bucket, 'snoozed')
    assert.equal(back.store.records['s-snz-time'].bucket, 'snoozed')

    // 2h timer expires on s2 -> wakes into review automatically!
    const expired = reconcileSessions(back.store, [s1, s2], {
      now: t0 + 1_000 + 2 * 60 * 60 * 1000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(expired.store.records['s-snz-time'].bucket, 'review')
    assert.equal(expired.store.records['s-snz-reply'].bucket, 'snoozed')

    // Genuine new reply arrives on s1 -> wakes into review automatically!
    const newReply = reconcileSessions(
      expired.store,
      [{ ...s1, lastAssistantMessage: '第二轮全新方案已就绪。', updatedAt: t0 + 3 * 60 * 60 * 1000 }, s2],
      { now: t0 + 3 * 60 * 60 * 1000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(newReply.store.records['s-snz-reply'].bucket, 'review')
    assert.equal(newReply.store.records['s-snz-reply'].snooze, null)

    // Manual unsnooze & tomorrow_9am calculation sanity.
    const tomorrow = computeSnoozeUntil('tomorrow_9am', Date.UTC(2026, 11, 11, 15, 30, 0))
    assert.equal(tomorrow.mode, 'until_time')
    assert.ok(tomorrow.untilAt && tomorrow.untilAt > Date.UTC(2026, 11, 11, 15, 30, 0))
    const manuallyWoken = unsnoozeCard(store, s1, t0 + 5_000)
    assert.equal(manuallyWoken.records['s-snz-reply'].bucket, 'review')
  })

  test('clearNonBlocking skips needsDecision cards and undoClearCards restores losslessly', () => {
    const t0 = 1_700_000_000_000
    const sDec = session({ id: 's-dec', rawState: 'waiting', updatedAt: t0 })
    const sRev1 = session({ id: 's-rev1', rawState: 'done', updatedAt: t0 })
    const sRev2 = session({ id: 's-rev2', rawState: 'done', updatedAt: t0 })
    const live = [sDec, sRev1, sRev2]

    const init = reconcileSessions(emptyStore(), live, { now: t0 + 1_000, seedExistingDoneOnFirstRun: false }).store
    assert.equal(init.records['s-dec'].bucket, 'review')
    assert.equal(init.records['s-rev1'].bucket, 'review')
    assert.equal(init.records['s-rev2'].bucket, 'review')
    const rev1SinceBefore = init.records['s-rev1'].reviewSinceAt

    const cleared = clearNonBlockingCards(init, live, ['s-dec', 's-rev1', 's-rev2'], t0 + 5_000)
    assert.deepEqual(cleared.clearedIds, ['s-rev1', 's-rev2'])
    assert.deepEqual(cleared.skippedDecisionIds, ['s-dec'])
    assert.equal(cleared.store.records['s-dec'].bucket, 'review')
    assert.equal(cleared.store.records['s-rev1'].bucket, 'done')
    assert.equal(cleared.store.records['s-rev2'].bucket, 'done')
    assert.ok(cleared.store.records['s-rev1'].ackCursor?.replyHash)

    const undone = undoClearCards(cleared.store, cleared.previousRecords)
    assert.equal(undone.records['s-rev1'].bucket, 'review')
    assert.equal(undone.records['s-rev2'].bucket, 'review')
    assert.equal(undone.records['s-rev1'].reviewSinceAt, rev1SinceBefore)
  })

  test('Phase 1 Sample S1 & S5: multi-chat Bot resolves real titles & Home Chat without list[0] misbind, and separates Bot child worktrees', () => {
    const t0 = 1_700_000_000_000
    const oldTopicId = 'b0e889f7-6cd1-4f3c-aead-b3036f291e9d'
    const homeId = '2c6e9d09-790c-4fad-9570-95ff393ca12f'
    const childWtWorkerId = '87a72b05-a780-46c7-bced-fc884d2447af'

    const rawSessions: LiveSession[] = [
      // Ordered with old topic chat at index 0 (exactly what broke original resolveBotHome!)
      session({ id: oldTopicId, workspace: 'Growth Bot', repo: '', title: 'Growth Bot', paneKey: 'p-old', updatedAt: t0 - 48 * 3600_000 }),
      session({ id: homeId, workspace: 'Growth Bot', repo: '', title: 'Growth Bot', paneKey: 'p-home', updatedAt: t0 }),
      session({
        id: childWtWorkerId,
        workspace: 'triage-inbox-refactor',
        repo: 'orca-triage-inbox',
        title: 'Phase 2 重构任务',
        paneKey: 'p-worker',
        rawState: 'working',
        updatedAt: t0
      })
    ]

    const worktrees = [
      {
        repo: 'Bots',
        bot: 'Growth Bot',
        botHome: true,
        displayName: 'Growth Bot',
        agents: [
          { orcaSessionId: oldTopicId, paneKey: 'p-old', state: 'done', activity: { title: '1209｜优化｜没有什么花哨的SEO技巧' } },
          { orcaSessionId: homeId, paneKey: 'p-home', state: 'done', activity: { title: 'Home' } }
        ]
      },
      {
        // S5: Child worktree created by Bot (botHome === false, real repo)
        repo: 'orca-triage-inbox',
        bot: 'Growth Bot',
        botHome: false,
        displayName: 'triage-inbox-refactor',
        agents: [
          {
            orcaSessionId: childWtWorkerId,
            paneKey: 'p-worker',
            state: 'working',
            prompt: '──── From: BOT:Growth Bot (bot:Growth Bot) (handoff) ──── 执行重构',
            activity: { title: 'Phase 2 重构任务' }
          }
        ]
      }
    ]

    const enriched = applyWorktreeHierarchy(rawSessions, worktrees, [], t0)
    const oldTopic = enriched.find((s) => s.id === oldTopicId)!
    const home = enriched.find((s) => s.id === homeId)!
    const worker = enriched.find((s) => s.id === childWtWorkerId)!

    // Real topic titles & Home Chat normalization
    assert.equal(oldTopic.title, '1209｜优化｜没有什么花哨的SEO技巧')
    assert.equal(oldTopic.isBotChat, true)
    assert.equal(oldTopic.isHomeChat, undefined)
    assert.equal(home.title, '主聊天')
    assert.equal(home.isBotChat, true)
    assert.equal(home.isHomeChat, true)

    // S1: Active child count propagates ONLY to real Home Chat (`home`), NOT to `list[0]` (`oldTopic`)!
    assert.equal(oldTopic.activeChildCount, 0)
    assert.equal(home.activeChildCount, 1)

    // S5: Child worktree worker is NOT mislabeled as a Bot Chat!
    assert.equal(worker.isBotChat, undefined)
    assert.equal(worker.botName, undefined)
    assert.equal(worker.ownerBotName, 'Growth Bot')

    // Ambiguous multi-chat Bot with NO Home title and NO botMetaCache MUST NOT fall back to list[0]!
    const ambiguousWorktrees = [
      {
        repo: 'Bots',
        bot: 'Growth Bot',
        botHome: true,
        displayName: 'Growth Bot',
        agents: [
          { orcaSessionId: oldTopicId, paneKey: 'p-old', state: 'done', activity: { title: '旧专题 A' } },
          { orcaSessionId: homeId, paneKey: 'p-home', state: 'done', activity: { title: '旧专题 B' } }
        ]
      },
      worktrees[1]
    ]
    const ambiguousRes = applyWorktreeHierarchy(rawSessions, ambiguousWorktrees, [], t0)
    assert.equal(ambiguousRes.find((s) => s.id === oldTopicId)!.activeChildCount, 0)
    assert.equal(ambiguousRes.find((s) => s.id === homeId)!.activeChildCount, 0)

    // Providing authoritative botMetaCache resolves the exact homeChatId!
    const botMeta = new Map<string, BotChatsMeta>([
      ['Growth Bot', { homeChatId: homeId, titlesById: new Map([[oldTopicId, '旧专题 A']]), fetchedAt: t0 }]
    ])
    const resolvedByMeta = applyWorktreeHierarchy(rawSessions, ambiguousWorktrees, [], t0, [], [], new Map(), botMeta)
    assert.equal(resolvedByMeta.find((s) => s.id === homeId)!.activeChildCount, 1)
    assert.equal(resolvedByMeta.find((s) => s.id === oldTopicId)!.activeChildCount, 0)
  })

  test('Phase 1 Samples S2, S3, S4: legacy v1 read-only migration cleans lag-resurrected & stale cards while protecting recent review & waiting cards', () => {
    const now = Date.UTC(2026, 11, 11, 10, 4, 0)
    const H = 3600_000

    const live: LiveSession[] = [
      session({ id: 'b0e889f7', title: '1209｜优化｜SEO', updatedAt: now - 48.5 * H, lastAssistantMessage: '两件事都处理完毕。' }),
      session({ id: '2e9a3845', title: '1208｜修复｜Disavow', updatedAt: now - 47.6 * H, lastAssistantMessage: '全部6站均已实操落地。' }),
      session({ id: 'bfbca373', title: 'bookmark改名marklo', updatedAt: now - 67.4 * H, lastAssistantMessage: '已全部复审并融合主仓。' }),
      session({ id: '2c6e9d09', title: '主聊天', updatedAt: now - 0.53 * H, lastAssistantMessage: '全部6站模板文档已清零。' }),
      session({ id: 's-wait-old', title: '72小时前拍板卡', rawState: 'waiting', updatedAt: now - 72 * H, lastAssistantMessage: '请确认发布。' }),
      session({ id: 's-done-anchor', title: '已完成锚点', updatedAt: now - 10 * H, lastAssistantMessage: '已完成。' })
    ]

    const legacyV1 = {
      'review-store-v1': {
        version: 1,
        bootstrapped: true,
        records: {
          // S2: lag +10.42h & +9.51h -> M1
          b0e889f7: {
            id: 'b0e889f7',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 48.5 * H,
            lastReplyHash: hashText('两件事都处理完毕。'),
            reviewSinceAt: now - 38.07 * H,
            completedAt: null,
            pendingHumanTurn: false,
            lastSeenAt: now
          },
          '2e9a3845': {
            id: '2e9a3845',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 47.6 * H,
            lastReplyHash: hashText('全部6站均已实操落地。'),
            reviewSinceAt: now - 38.07 * H,
            completedAt: null,
            pendingHumanTurn: true,
            lastSeenAt: now
          },
          // S3: lag +36.64h -> M1
          bfbca373: {
            id: 'bfbca373',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 67.4 * H,
            lastReplyHash: hashText('已全部复审并融合主仓。'),
            reviewSinceAt: now - 30.73 * H,
            completedAt: null,
            pendingHumanTurn: false,
            lastSeenAt: now
          },
          // S4: genuine recent review (0.53h, lag=0) -> KEEP
          '2c6e9d09': {
            id: '2c6e9d09',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 0.53 * H,
            lastReplyHash: hashText('全部6站模板文档已清零。'),
            reviewSinceAt: now - 0.53 * H,
            completedAt: null,
            pendingHumanTurn: true,
            lastSeenAt: now
          },
          // S4: 72h old waiting card -> P1 hard protect -> KEEP
          's-wait-old': {
            id: 's-wait-old',
            bucket: 'review',
            lastRawState: 'waiting',
            lastUpdatedAt: now - 72 * H,
            lastReplyHash: hashText('请确认发布。'),
            reviewSinceAt: now - 72 * H,
            completedAt: null,
            lastSeenAt: now
          },
          // Offline non-human recent review (like fbaf4e7e) -> M3 clean
          fbaf4e7e: {
            id: 'fbaf4e7e',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 0.53 * H,
            lastReplyHash: hashText('子任务回报'),
            reviewSinceAt: now - 0.53 * H,
            completedAt: null,
            pendingHumanTurn: false,
            lastSeenAt: now - 0.53 * H
          },
          // Offline working -> M4 clean
          'off-work-1': {
            id: 'off-work-1',
            bucket: 'working',
            lastRawState: 'working',
            lastUpdatedAt: now - 12 * H,
            lastReplyHash: '',
            reviewSinceAt: null,
            completedAt: null,
            lastSeenAt: now - 12 * H
          },
          // Legacy done anchor -> M5 preserve
          's-done-anchor': {
            id: 's-done-anchor',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: now - 10 * H,
            lastReplyHash: hashText('已完成。'),
            completedAt: now - 9 * H,
            completedTurnAt: now - 10 * H,
            completedReplyHash: hashText('已完成。'),
            lastSeenAt: now
          }
        }
      }
    }

    const { store, stats } = migrateLegacyV1Store(legacyV1, live, now)
    assert.equal(store.migratedFromLegacyV1, true)
    assert.equal(stats.reviewCleanedM1Lag, 3)
    assert.equal(stats.reviewCleanedM3Offline, 1)
    assert.equal(stats.workingOfflineCleanedM4, 1)
    assert.equal(stats.doneAnchorKeptM5, 1)
    assert.equal(stats.protectedNeedsDecision, 1)
    assert.equal(stats.reviewKept, 2)

    assert.equal(store.records.b0e889f7.bucket, 'done')
    assert.equal(store.records['2e9a3845'].bucket, 'done')
    assert.equal(store.records.bfbca373.bucket, 'done')
    assert.equal(store.records.fbaf4e7e.bucket, 'done')
    assert.equal(store.records['off-work-1'].bucket, 'done')
    assert.equal(store.records['2c6e9d09'].bucket, 'review')
    assert.equal(store.records['s-wait-old'].bucket, 'review')
    assert.equal(store.records['s-done-anchor'].bucket, 'done')
    assert.equal(store.records.bfbca373.ackCursor?.replyHash, normalizeReplyHash('已全部复审并融合主仓。'))

    // Subsequent reconcile with unchanged live sessions MUST NOT resurrect any cleaned card!
    const next = reconcileSessions(store, live, { now: now + 60_000, seedExistingDoneOnFirstRun: true })
    assert.equal(next.store.records.b0e889f7.bucket, 'done')
    assert.equal(next.store.records['2e9a3845'].bucket, 'done')
    assert.equal(next.store.records.bfbca373.bucket, 'done')
    assert.equal(next.store.records['2c6e9d09'].bucket, 'review')
    assert.equal(next.store.records['s-wait-old'].bucket, 'review')
    assert.equal(next.newlyInReview.length, 0)
  })
})
