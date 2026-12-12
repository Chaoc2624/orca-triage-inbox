import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem } from './protocol'
import type { FocusNativeChatOptions, ListSessionsOptions, OrcaCliAdapter } from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
})

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  needsYouRef: { list: NeedsYouItem[] } = { list: [] }
): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  answeredItems: { id: string; number: number; botName: string; answer: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
  readDetailCalls: string[]
  listCalls: (ListSessionsOptions | undefined)[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const answeredItems: { id: string; number: number; botName: string; answer: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const readDetailCalls: string[] = []
  const listCalls: (ListSessionsOptions | undefined)[] = []
  return {
    sentReplies,
    answeredItems,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    readDetailCalls,
    listCalls,
    async listSessions(opts) {
      listCalls.push(opts)
      return [...sessionsRef.list]
    },
    async listNeedsYouItems() {
      return [...needsYouRef.list]
    },
    async answerNeedsYouItem(item, answer) {
      answeredItems.push({ id: item.id, number: item.number, botName: item.botName, answer })
      return { ok: true, via: 'handoff', message: `已将拍板回复发给 ${item.botName}（#${item.number}）` }
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(id) {
      readDetailCalls.push(id)
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions(opts) {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessions(opts)
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes real Bot chats to focusBotChat and skips focusBotChat for Bot child worktrees', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '主聊天',
        isBotChat: true,
        isHomeChat: true,
        botName: '总控助手',
        activityTitle: 'Home',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      },
      {
        id: 'child-wt-202',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-child',
        workspace: 'triage-inbox-refactor',
        repo: 'orca-triage-inbox',
        paneKey: 'p-child',
        title: 'Phase 2 实现',
        ownerBotName: '总控助手',
        lastAssistantMessage: '已完成实现。',
        updatedAt: 6000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'wt-child', kind: 'worktree', name: 'triage-inbox-refactor', project: 'orca-triage-inbox', path: '/tmp/wt', branch: 'feat', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  const botRes = await worker.request('card.open', { id: 'bot-101' })
  assert.equal(botRes.ok, true)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])

  // Child worktree owned by Bot MUST skip focusBotChat and go directly to workspace.open + focusNativeChatTab!
  const childRes = await worker.request('card.open', { id: 'child-wt-202' })
  assert.equal(childRes.ok, true)
  assert.equal(cli.focusedBots.length, 1)
  assert.deepEqual(cli.focusedTabs, ['Phase 2 实现'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Fencing Token drops stale background poll when user mutates state mid-flight', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-race',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '研发区',
        repo: 'app',
        paneKey: 'p-race',
        title: '防竞态测试',
        lastAssistantMessage: '已修复边界条件，请验收。',
        updatedAt: now
      }
    ]
  }
  let releaseSlowPoll: (() => void) | null = null
  let blockNext = false
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions(opts) {
      if (blockNext) {
        blockNext = false
        await new Promise<void>((resolve) => {
          releaseSlowPoll = resolve
        })
      }
      return baseCli.listSessions(opts)
    }
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  const initSnap = await worker.request('board.get', { refresh: true })
  assert.equal(initSnap.counts.review, 1)

  // Start a slow poll that stays in-flight while the user clicks Complete!
  blockNext = true
  const slowPollPromise = worker.request('board.get', { refresh: true })
  await new Promise((r) => setTimeout(r, 10))

  // User clicks complete concurrently (must NOT be blocked by in-flight CLI poll!)
  const completeRes = await worker.request('card.complete', { id: 's-race' })
  assert.equal(completeRes.ok, true)
  assert.equal(completeRes.snapshot?.counts.review, 0)
  assert.equal(completeRes.snapshot?.counts.done, 1)

  // Now release the stale slow poll -> Fencing Token MUST drop it without overwriting user's `done`!
  releaseSlowPoll!()
  const staleResult = await slowPollPromise
  assert.equal(staleResult.counts.review, 0)
  assert.equal(staleResult.counts.done, 1)

  const latest = await worker.request('board.get', {})
  assert.equal(latest.counts.review, 0)
  assert.equal(latest.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('zero idle disk writes & zero redundant panel posts across repeated unchanged polls', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-quiet',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '安静工作区',
        repo: 'app',
        paneKey: 'p-quiet',
        title: '静默测试',
        lastAssistantMessage: '一切稳定。',
        updatedAt: now - 3600_000
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const host = mockHost()
  const worker = await mountWorker(workerModule, { host })

  // Initial bootstrap writes once.
  await worker.request('board.get', { refresh: true })
  const setsAfterInit = host.callsOf('storage.set').length
  const postsAfterInit = worker.posts.length
  assert.ok(setsAfterInit >= 1)

  // 5 consecutive unchanged polls: MUST emit ZERO storage.set calls and ZERO panels.post!
  for (let i = 0; i < 5; i += 1) {
    await worker.request('board.get', { refresh: true })
  }
  assert.equal(host.callsOf('storage.set').length, setsAfterInit)
  assert.equal(worker.posts.length, postsAfterInit)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Snooze, batch clearNonBlocking + Undo, and (sessionId, replyHash) detail caching', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-wait',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'waiting',
        worktreeId: 'wt-1',
        workspace: '项目A',
        repo: 'a',
        paneKey: 'p1',
        title: '需拍板项',
        lastAssistantMessage: '请授权。',
        updatedAt: now
      },
      {
        id: 's-rev1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '项目A',
        repo: 'a',
        paneKey: 'p2',
        title: '待审项 1',
        lastAssistantMessage: '完整回复版本一',
        updatedAt: now
      },
      {
        id: 's-rev2',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '项目A',
        repo: 'a',
        paneKey: 'p3',
        title: '待审项 2',
        lastAssistantMessage: '待审二号内容',
        updatedAt: now
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  // Full reply detail cache by (sessionId, replyHash)
  const d1 = await worker.request('card.detail', { id: 's-rev1' })
  assert.equal(d1.ok, true)
  assert.equal(d1.cached, false)
  assert.equal(d1.text, '完整回复版本一')
  const d2 = await worker.request('card.detail', { id: 's-rev1' })
  assert.equal(d2.ok, true)
  assert.equal(d2.cached, true)
  assert.equal(cli.readDetailCalls.length, 1)

  // Snooze & unsnooze
  const snz = await worker.request('card.snooze', { id: 's-rev2' })
  assert.equal(snz.ok, true)
  assert.equal(snz.snapshot?.counts.snoozed, 1)
  assert.equal(snz.snapshot?.counts.review, 2)
  const unsnz = await worker.request('card.unsnooze', { id: 's-rev2' })
  assert.equal(unsnz.ok, true)
  assert.equal(unsnz.snapshot?.counts.review, 3)

  // Batch clearNonBlocking skips s-wait and returns batchId for Undo
  const cleared = await worker.request('board.clearNonBlocking', { sessionIds: ['s-wait', 's-rev1', 's-rev2'] })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.clearedCount, 2)
  assert.equal(cleared.skippedDecisionCount, 1)
  assert.ok(cleared.batchId)
  assert.equal(cleared.snapshot?.counts.review, 1)
  assert.equal(cleared.snapshot?.counts.done, 2)

  // Undo restores both cleared cards losslessly
  const undone = await worker.request('board.undoClear', { batchId: cleared.batchId! })
  assert.equal(undone.ok, true)
  assert.equal(undone.snapshot?.counts.review, 3)
  assert.equal(undone.snapshot?.counts.done, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('one-time read-only migration from legacy storage.json preserves source file SHA-256 byte-for-byte', async () => {
  const tmpLegacy = mkdtempSync(path.join(tmpdir(), 'legacy-rb-test-'))
  try {
    const now = Date.now()
    const H = 3600_000
    const legacyStoragePath = path.join(tmpLegacy, 'storage.json')
    const legacySettingsPath = path.join(tmpLegacy, 'settings.json')
    writeFileSync(
      legacyStoragePath,
      JSON.stringify({
        'review-store-v1': {
          version: 1,
          bootstrapped: true,
          records: {
            'old-resurrected': {
              id: 'old-resurrected',
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: now - 48 * H,
              lastReplyHash: '5:abc',
              reviewSinceAt: now - 38 * H,
              completedAt: null,
              lastSeenAt: now
            },
            'fresh-review': {
              id: 'fresh-review',
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: now - 0.5 * H,
              lastReplyHash: '5:def',
              reviewSinceAt: now - 0.5 * H,
              completedAt: null,
              pendingHumanTurn: true,
              lastSeenAt: now
            }
          }
        }
      })
    )
    writeFileSync(legacySettingsPath, JSON.stringify({ notifyOnReviewReady: true }))
    const beforeHash = createHash('sha256').update(readFileSync(legacyStoragePath)).digest('hex')

    const sessionsRef: { list: LiveSession[] } = {
      list: [
        {
          id: 'old-resurrected',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'wt-1',
          workspace: 'Growth Bot',
          repo: 'Bots',
          paneKey: 'p1',
          title: '旧误复活卡',
          lastAssistantMessage: '两天前的回复',
          updatedAt: now - 48 * H
        },
        {
          id: 'fresh-review',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'wt-1',
          workspace: 'Growth Bot',
          repo: 'Bots',
          paneKey: 'p2',
          title: '主聊天',
          lastAssistantMessage: '半小时前的真实回复',
          updatedAt: now - 0.5 * H
        }
      ]
    }
    workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
    workerModule.__setLegacyDataDirForTests(tmpLegacy)

    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    const snap = await worker.request('board.get', { refresh: true })

    assert.equal(snap.counts.review, 1)
    assert.equal(snap.counts.done, 1)
    assert.equal(snap.cards.find((c) => c.id === 'fresh-review')?.bucket, 'review')
    assert.equal(snap.cards.find((c) => c.id === 'old-resurrected')?.bucket, 'done')
    assert.equal(host.data().settings.notifyOnReviewReady, true)

    const afterHash = createHash('sha256').update(readFileSync(legacyStoragePath)).digest('hex')
    assert.equal(afterHash, beforeHash)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmpLegacy, { recursive: true, force: true })
  }
})

test('tracks focusedWorkspaceId/focusedSessionId across workspace.changed and card.open, and reports post-baseline arrivals in snapshot & status bar', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-alpha',
        workspace: 'Alpha',
        repo: 'repo-a',
        paneKey: 'p-1',
        title: '初始任务',
        lastAssistantMessage: '已完成初版。',
        updatedAt: now - 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.readContext': { workspaceId: 'wt-alpha', branch: 'main', displayName: 'Alpha', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-alpha', kind: 'worktree', name: 'Alpha', project: 'repo-a', path: '/tmp/a', branch: 'main', hostId: 'local' },
          { id: 'wt-beta', kind: 'worktree', name: 'Beta', project: 'repo-b', path: '/tmp/b', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  // 1. First poll establishes baseline: no false-positive recentArrivals, resolves unique session in Alpha.
  const initSnap = await worker.request('board.get', { refresh: true })
  assert.equal(initSnap.focusedWorkspace, 'Alpha')
  assert.equal(initSnap.focusedWorkspaceId, 'wt-alpha')
  assert.equal(initSnap.focusedSessionId, 's-1')
  assert.equal(initSnap.recentArrivals, null)

  // 2. Post-baseline new review card arrives: snapshot.recentArrivals & statusBar reflect +1.
  sessionsRef.list = [
    ...sessionsRef.list,
    {
      id: 's-2',
      kind: 'chat',
      agent: 'codex',
      rawState: 'working',
      worktreeId: 'wt-beta',
      workspace: 'Beta',
      repo: 'repo-b',
      paneKey: 'p-2',
      title: '新启动任务',
      lastAssistantMessage: '',
      updatedAt: now
    }
  ]
  const snapWithWorking = await worker.request('board.get', { refresh: true })
  assert.equal(snapWithWorking.recentArrivals?.workingDelta, 1)
  assert.deepEqual(snapWithWorking.recentArrivals?.workingIds, ['s-2'])
  const statusCalls = host.callsOf('statusBar.update')
  const lastStatusText = (statusCalls[statusCalls.length - 1] as { text?: string } | undefined)?.text || ''
  assert.equal(lastStatusText, '待审查 1 / 进行中 1')

  // 3. Opening s-2 via card.open immediately updates focusedSessionId to s-2 and clears its arrival highlight.
  const openRes = await worker.request('card.open', { id: 's-2' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.snapshot?.focusedSessionId, 's-2')
  assert.equal(openRes.snapshot?.focusedWorkspace, 'Beta')

  // 4. Switching workspace via workspace.changed event updates focusedWorkspaceId and drops stale session focus.
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'wt-alpha', branch: 'main', displayName: 'Alpha', terminals: [] }
  })
  const afterWs = await worker.request('board.get', {})
  assert.equal(afterWs.focusedWorkspace, 'Alpha')
  assert.equal(afterWs.focusedWorkspaceId, 'wt-alpha')
  assert.equal(afterWs.focusedSessionId, 's-1')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('merges cross-Bot Needs you items, protects them from clearNonBlocking, highlights post-baseline arrivals, and handles item.answer', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat-bot-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-eng',
        workspace: 'Release Bot',
        repo: 'Bots',
        paneKey: 'p-bot-1',
        isBotChat: true,
        botName: 'Release Bot',
        title: '1211｜优化｜继续',
        lastAssistantMessage: '等待你拍板。',
        updatedAt: now - 5000
      },
      {
        id: 's-regular',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-app',
        workspace: '业务仓库',
        repo: 'app',
        paneKey: 'p-app',
        title: '普通待审任务',
        lastAssistantMessage: '单测全绿。',
        updatedAt: now - 3000
      }
    ]
  }
  const needsYouRef: { list: NeedsYouItem[] } = { list: [] }
  const cli = makeMockCli(sessionsRef, needsYouRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  // 1. Baseline poll with no Needs you items yet.
  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.review, 2)
  assert.equal(snap1.counts.needsDecision, 0)
  assert.equal(snap1.recentArrivals, null)

  // 2. Post-baseline: a new Needs you item arrives on chat-bot-1 -> pins to top, deduplicates chat-bot-1, triggers arrival highlight & layers status icon!
  needsYouRef.list = [
    {
      id: 'item:145',
      number: 145,
      uid: 'uid-145',
      title: '审查看板 v0.4.0 发布拍板',
      botName: 'Release Bot',
      chatId: 'chat-bot-1',
      chatTitle: '1211｜优化｜继续',
      context: '图标与拍板卡片均已就绪。',
      questions: [
        {
          prompt: '是否立即发布 0.4.0？',
          options: [{ label: '立即发布' }, { label: '稍后再说' }],
          recommended: 0
        }
      ],
      questionSummary: '是否立即发布 0.4.0？',
      updatedAt: now,
      version: 3
    }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 2)
  assert.equal(snap2.counts.needsDecision, 1)
  assert.equal(snap2.cards[0].id, 'item:145')
  assert.equal(snap2.cards[0].kind, 'item')
  assert.ok(snap2.recentArrivals?.reviewIds.includes('item:145'))
  const statusCalls = host.callsOf('statusBar.update')
  const latestStatus = statusCalls[statusCalls.length - 1] as { icon?: string; tone?: string } | undefined
  assert.equal(latestStatus?.icon, 'layers')
  assert.equal(latestStatus?.tone, 'danger')

  // 3. clearNonBlocking MUST NOT clear item:145 and counts it in skippedDecisionCount!
  const clearRes = await worker.request('board.clearNonBlocking', { sessionIds: ['item:145', 's-regular'] })
  assert.equal(clearRes.ok, true)
  assert.equal(clearRes.clearedCount, 1)
  assert.equal(clearRes.skippedDecisionCount, 1)
  assert.equal(clearRes.snapshot?.counts.review, 1)
  assert.equal(clearRes.snapshot?.cards.find((c) => c.id === 'item:145')?.bucket, 'review')

  // 4. card.open on item:145 focuses the owning Bot chat.
  const openRes = await worker.request('card.open', { id: 'item:145' })
  assert.equal(openRes.ok, true)
  assert.deepEqual(cli.focusedBots, [{ botName: 'Release Bot', sessionId: 'chat-bot-1' }])

  // 5. item.answer routes decision to Bot, optimistically removes item:145 from review, and moves linked chat to working!
  const answerRes = await worker.request('item.answer', { id: 'item:145', answer: '立即发布' })
  assert.equal(answerRes.ok, true)
  assert.deepEqual(cli.answeredItems, [
    { id: 'item:145', number: 145, botName: 'Release Bot', answer: '立即发布' }
  ])
  assert.equal(answerRes.snapshot?.counts.review, 0)
  assert.equal(answerRes.snapshot?.counts.working, 1)
  assert.equal(answerRes.snapshot?.cards.find((c) => c.id === 'item:145'), undefined)

  // Subsequent poll while backend still returns same item version keeps it optimistically hidden!
  const snap3 = await worker.request('board.get', { refresh: true })
  assert.equal(snap3.cards.find((c) => c.id === 'item:145'), undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worklog auto-captures completions, backfills history, exports markdown, and todo.dispatch launches agent & opens hub', async () => {
  const now = Date.now()
  const tmpWs = mkdtempSync(path.join(tmpdir(), 'orca-board-hub-'))
  try {
    const sessionsRef: { list: LiveSession[] } = {
      list: [
        {
          id: 's-finish',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'wt-main',
          workspace: 'orca-board',
          repo: 'orca-triage-inbox',
          paneKey: 'p-1',
          title: '实现三合一工作日志',
          lastAssistantMessage: '按天日志与待办派单已完成并通过单测。',
          updatedAt: now
        }
      ]
    }
    const cli = makeMockCli(sessionsRef)
    workerModule.__setCliAdapterForTests(cli)

    const host = mockHost({
      settings: { seedExistingDoneOnFirstRun: false },
      results: {
        'workspace.readContext': { workspaceId: 'wt-main', branch: 'main', displayName: 'orca-board', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'wt-main', kind: 'worktree', name: 'orca-board', project: 'orca-triage-inbox', path: tmpWs, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'hist-1',
              agent: 'codex',
              title: '昨日历史性能优化',
              workspaceId: 'wt-main',
              hostId: 'local',
              branch: 'main',
              createdAt: now - 25 * 3600_000,
              updatedAt: now - 24 * 3600_000,
              messageCount: 12,
              totalTokens: 8400,
              running: false
            }
          ],
          truncated: false
        },
        'agent.launch': { terminalId: 'term-dispatched-1' },
        'editor.open': { opened: true }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    // 1. Completing a review card writes it into today's worklog automatically.
    const doneRes = await worker.request('card.complete', { id: 's-finish' })
    assert.equal(doneRes.ok, true)

    // 2. worklog.get merges history backfill with today's completed item.
    const wl = await worker.request('worklog.get', { days: 7, refresh: true })
    assert.ok(wl.entries.some((e) => e.sessionId === 's-finish' && e.source === 'completed'))
    assert.ok(wl.entries.some((e) => e.sessionId === 'hist-1' && e.source === 'history'))

    const md = await worker.request('worklog.exportMarkdown', { spanDays: 7 })
    assert.equal(md.ok, true)
    assert.ok(md.markdown.includes('实现三合一工作日志'))
    assert.ok(md.markdown.includes('昨日历史性能优化'))

    // 3. Todo create -> dispatch via agent.launch -> mark done -> auto-records in worklog.
    const created = await worker.request('todo.create', {
      title: '给大看板增加快捷键',
      notes: '支持左右方向键切天',
      priority: 'high',
      workspaceId: 'wt-main'
    })
    assert.equal(created.ok, true)
    assert.equal(created.item?.status, 'todo')

    const dispatched = await worker.request('todo.dispatch', {
      id: created.item!.id,
      workspaceId: 'wt-main',
      agent: 'codex'
    })
    assert.equal(dispatched.ok, true)
    assert.equal(dispatched.terminalId, 'term-dispatched-1')
    assert.equal(dispatched.item?.status, 'doing')
    assert.equal(host.callsOf('agent.launch').length, 1)

    const completedTodo = await worker.request('todo.update', { id: created.item!.id, status: 'done' })
    assert.equal(completedTodo.ok, true)
    const wlAfterTodo = await worker.request('worklog.get', { days: 7 })
    assert.ok(wlAfterTodo.entries.some((e) => e.kind === 'todo' && e.title === '给大看板增加快捷键'))

    // 4. hub.open creates the hidden placeholder file and invokes editor.open.
    const hubRes = await worker.request('hub.open', {})
    assert.equal(hubRes.ok, true)
    assert.equal(host.callsOf('editor.open').length, 1)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmpWs, { recursive: true, force: true })
  }
})

test('Needs you item leaving needs-you (e.g. answered in chat -> in_progress) immediately leaves review on focus refresh and moves chat to working', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat-145',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-eng',
        workspace: 'Release Bot',
        repo: 'Bots',
        paneKey: 'p-145',
        isBotChat: true,
        botName: 'Release Bot',
        title: '1211｜探索｜/poteto-mode你看这个',
        lastAssistantMessage: '待你确认以下 3 项产品偏好。',
        updatedAt: now - 5000
      }
    ]
  }
  const needsYouRef: { list: NeedsYouItem[] } = {
    list: [
      {
        id: 'item:145',
        number: 145,
        uid: 'uid-145',
        title: 'acme-board 集成爆款选题工作台',
        botName: 'Release Bot',
        chatId: 'chat-145',
        chatTitle: '1211｜探索｜/poteto-mode你看这个',
        context: '调研完成',
        questions: [
          { prompt: 'Q1?', options: [{ label: 'A' }, { label: 'B' }], recommended: 0 }
        ],
        questionSummary: 'Q1?',
        updatedAt: now - 4000,
        version: 6
      }
    ]
  }

  const cli = makeMockCli(sessionsRef, needsYouRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  // 1. Initial load: Item #145 is in review as needsDecision.
  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.review, 1)
  assert.equal(snap1.counts.needsDecision, 1)
  assert.equal(snap1.counts.working, 0)
  assert.equal(snap1.cards[0].id, 'item:145')

  // 2. User answers in native chat directly: Orca transitions item #145 -> in_progress (no longer in needs-you list)
  //    and Bot session transitions -> working.
  needsYouRef.list = []
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      rawState: 'working',
      updatedAt: now,
      stateStartedAt: now
    }
  ]

  // 3. Panel regains focus -> `panel.visibility({ visible: true, forceRefresh: true })` triggers immediate sync & push!
  const postsBeforeFocus = worker.posts.length
  await worker.request('panel.visibility', { visible: true, forceRefresh: true })

  const boardPosts = worker.posts
    .slice(postsBeforeFocus)
    .filter((p) => p.event === 'board.changed')
  assert.ok(boardPosts.length >= 1, 'focus refresh must push updated board.changed snapshot')
  const latest = boardPosts[boardPosts.length - 1].payload as {
    counts: { review: number; needsDecision: number; working: number }
    cards: Array<{ id: string; bucket: string }>
  }
  assert.equal(latest.counts.review, 0)
  assert.equal(latest.counts.needsDecision, 0)
  assert.equal(latest.counts.working, 1)
  assert.equal(latest.cards.find((c) => c.id === 'item:145'), undefined)
  assert.equal(latest.cards.find((c) => c.id === 'chat-145')?.bucket, 'working')

  // 4. Subsequent memory/cache read also reflects the cleared review state with zero stale item #145.
  const snapAfter = await worker.request('board.get', {})
  assert.equal(snapAfter.counts.review, 0)
  assert.equal(snapAfter.counts.working, 1)
  assert.equal(snapAfter.cards.find((c) => c.id === 'item:145'), undefined)

  // 5. Polling cadence helper never backs off to 60s while any active Needs you item exists.
  assert.equal(
    workerModule.computePollIntervalMs({ panelVisible: true, consecutiveIdlePolls: 10, hasActiveNeedsYou: true }),
    4_000
  )
  assert.equal(
    workerModule.computePollIntervalMs({ panelVisible: false, consecutiveIdlePolls: 10, hasActiveNeedsYou: true }),
    10_000
  )
  assert.equal(
    workerModule.computePollIntervalMs({ panelVisible: true, consecutiveIdlePolls: 5, hasActiveNeedsYou: false }),
    60_000
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.archive / card.unarchive update counts & archivedCards cleanly with zero idle disk writes', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'done-a',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'ws-alpha',
        repo: 'alpha',
        paneKey: 'p-1',
        title: '历史任务 A',
        lastAssistantMessage: '任务 A 已完成',
        updatedAt: now - 20 * 60_000
      },
      {
        id: 'done-b',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'ws-alpha',
        repo: 'alpha',
        paneKey: 'p-2',
        title: '历史任务 B',
        lastAssistantMessage: '任务 B 已完成',
        updatedAt: now - 15 * 60_000
      }
    ]
  }

  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  const snap0 = await worker.request('board.get', { refresh: true })
  assert.equal(snap0.counts.done, 2)
  assert.equal(snap0.archivedCards?.length ?? 0, 0)

  // Archive done-a -> moves from done to archivedCards.
  const archRes = await worker.request('card.archive', { id: 'done-a' })
  assert.equal(archRes.ok, true)
  assert.equal(archRes.snapshot?.counts.done, 1)
  assert.deepEqual(archRes.snapshot?.cards.map((c) => c.id), ['done-b'])
  assert.deepEqual(archRes.snapshot?.archivedCards?.map((c) => c.id), ['done-a'])

  // Subsequent unchanged poll writes 0 times to storage (zero idle disk writes) and keeps done-a archived.
  const writesBeforeIdle = host.callsOf('storage.set').length
  const idleSnap = await worker.request('board.get', { refresh: true })
  assert.equal(idleSnap.counts.done, 1)
  assert.deepEqual(idleSnap.archivedCards?.map((c) => c.id), ['done-a'])
  assert.equal(host.callsOf('storage.set').length, writesBeforeIdle)

  // Unarchive restores done-a back to done.
  const unarchRes = await worker.request('card.unarchive', { id: 'done-a' })
  assert.equal(unarchRes.ok, true)
  assert.equal(unarchRes.snapshot?.counts.done, 2)
  assert.equal(unarchRes.snapshot?.archivedCards?.length ?? 0, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('title.retitle allows force-retitling human-taken-over worker, updates snapshot immediately, and never drops card from done', async () => {
  const now = Date.now()
  const sid = 'd9da38f1-65dd-4aee-8519-98f4e7fd9ca0'
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: sid,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-bot',
        workspace: 'Release Bot',
        repo: 'Bots',
        paneKey: `structured-agent-session-${sid}:pane`,
        isBotChat: true,
        botName: 'Release Bot',
        activityTitle: '1211｜探索｜旧标题',
        title: '1211｜探索｜旧标题',
        lastAssistantMessage: '已完成迁移改动并升级 SDK v0.1.10。',
        updatedAt: now - 30 * 60_000
      },
      {
        id: 'human-worker-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-child',
        workspace: 'triage-v040-needs-you-icon',
        repo: 'orca-triage-inbox',
        paneKey: 'p-hw-1',
        title: '1211｜修复｜应该都变成一个在这个插件窗口底部',
        prompt: '帮我把按钮统一放到窗口底部',
        isSupervisedWorker: true,
        hasLiveParent: true,
        stateStartedAt: now - 10_000,
        lastAssistantMessage: '旧进度',
        updatedAt: now - 10_000
      }
    ]
  }

  const renamedCalls: Array<{ id: string; title: string }> = []
  const cli: OrcaCliAdapter = {
    ...makeMockCli(sessionsRef),
    async readSessionTranscript(targetId) {
      return [
        { role: 'user', text: `请帮我处理会话 ${targetId} 的迁移改动并升级 Shiponce SDK v0.1.10` },
        { role: 'assistant', text: '已完成迁移改动与版本升级。' }
      ]
    },
    async renameSessionTitle(session, nextTitle) {
      renamedCalls.push({ id: session.id, title: nextTitle })
      sessionsRef.list = sessionsRef.list.map((s) =>
        s.id === session.id ? { ...s, title: nextTitle, activityTitle: nextTitle } : s
      )
      return true
    }
  }
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setTitleGeneratorForTests(async () => '收口迁移改动并升级 Shiponce SDK')

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  const snap0 = await worker.request('board.get', { refresh: true })
  assert.equal(snap0.counts.done, 1)
  assert.equal(snap0.counts.working, 1)

  // Retitle done Bot topic chat -> snapshot immediately shows new title & stays in done (count unchanged).
  const retRes = await worker.request('title.retitle', { sessionId: sid, force: true })
  assert.equal(retRes.ok, true)
  assert.equal(retRes.title, '收口迁移改动并升级 Shiponce SDK')
  assert.equal(retRes.snapshot?.counts.done, 1)
  assert.equal(retRes.snapshot?.counts.review, 0)
  assert.equal(retRes.snapshot?.cards.find((c) => c.id === sid)?.title, '收口迁移改动并升级 Shiponce SDK')
  assert.equal(renamedCalls[0]?.id, sid)

  // Subsequent poll with timestamp jitter must keep the new title and NEVER bounce done -> review.
  sessionsRef.list = sessionsRef.list.map((s) => (s.id === sid ? { ...s, updatedAt: now } : s))
  const snapAfterPoll = await worker.request('board.get', { refresh: true, track: 'fast' })
  assert.equal(snapAfterPoll.counts.done, 1)
  assert.equal(snapAfterPoll.counts.review, 0)
  assert.equal(snapAfterPoll.cards.find((c) => c.id === sid)?.title, '收口迁移改动并升级 Shiponce SDK')

  // Manual force retitle on a human-taken-over supervised worker is allowed.
  workerModule.__setTitleGeneratorForTests(async () => '统一底部按钮布局')
  const hwRetRes = await worker.request('title.retitle', { sessionId: 'human-worker-1', force: true })
  assert.equal(hwRetRes.ok, true)
  assert.equal(hwRetRes.title, '统一底部按钮布局')
  assert.equal(hwRetRes.snapshot?.cards.find((c) => c.id === 'human-worker-1')?.title, '统一底部按钮布局')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('working card taskSteps progress updates stay zero-disk-write while updating snapshot cleanly', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'w-live-steps',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-steps',
        workspace: 'feat-card-task-steps',
        repo: 'orca-triage-inbox',
        paneKey: 'p-steps',
        title: '卡片步骤清单实现',
        lastAssistantMessage: '正在执行步骤 1',
        updatedAt: now - 5_000,
        stateStartedAt: now - 5_000,
        taskSteps: [
          { title: '调研代码', status: 'in_progress' },
          { title: '实现 UI', status: 'pending' },
          { title: '真机验收', status: 'pending' }
        ]
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.cards[0]?.taskSteps?.length, 3)
  assert.equal(snap1.cards[0]?.taskSteps?.[0]?.status, 'in_progress')

  const writesBefore = host.calls.filter((c) => c.method === 'storage.set' || c.method === 'storage.setMany').length

  // Step 1 finishes, Step 2 starts while card stays `working`.
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      updatedAt: now,
      taskSteps: [
        { title: '调研代码', status: 'done' },
        { title: '实现 UI', status: 'in_progress' },
        { title: '真机验收', status: 'pending' }
      ]
    }
  ]

  const snap2 = await worker.request('board.get', { refresh: true, track: 'fast' })
  assert.equal(snap2.cards[0]?.taskSteps?.[0]?.status, 'done')
  assert.equal(snap2.cards[0]?.taskSteps?.[1]?.status, 'in_progress')

  // Zero-idle-write invariant: working step churn MUST NOT trigger disk storage writes!
  const writesAfter = host.calls.filter((c) => c.method === 'storage.set' || c.method === 'storage.setMany').length
  assert.equal(writesAfter, writesBefore)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.resume resumes normal interrupted sessions via sendReply and wakes open-dispatch workers via resumeSession', async () => {
  const now = Date.now()
  const resumedViaDispatch: { id: string; openDispatchId?: string }[] = []
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'normal-int-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-main',
        workspace: 'feat-resume',
        repo: 'orca-triage-inbox',
        paneKey: 'p-normal',
        title: '配额中断对话',
        lastAssistantMessage: 'Individual quota reached. Please try again later.',
        updatedAt: now - 2_000,
        interruption: { kind: 'quota', label: '配额不足', detail: 'Individual quota reached. Please try again later.' }
      },
      {
        id: 'worker-int-2',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-worker',
        workspace: 'worker-branch',
        repo: 'orca-triage-inbox',
        paneKey: 'p-worker',
        title: '中断子 Worker',
        lastAssistantMessage: 'There was a network issue.',
        updatedAt: now - 1_000,
        isSupervisedWorker: true,
        isDispatchedWorkerPrompt: true,
        openDispatchId: 'ctx_worker_999',
        interruption: { kind: 'network', label: '网络中断', detail: 'There was a network issue.' }
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async resumeSession(s) {
      if (s.openDispatchId) {
        resumedViaDispatch.push({ id: s.id, openDispatchId: s.openDispatchId })
        return { ok: true, via: 'dispatch', message: '已发送继续指令' }
      }
      const sent = await baseCli.sendReply(s, '继续')
      return { ok: sent.ok, via: 'agent_send', message: '已发送继续指令' }
    }
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.review, 2)
  const normalCard = snap1.cards.find((c) => c.id === 'normal-int-1')
  const workerCard = snap1.cards.find((c) => c.id === 'worker-int-2')
  assert.equal(normalCard?.interruption?.kind, 'quota')
  assert.equal(workerCard?.interruption?.kind, 'network')

  // 1. Resume normal interrupted session -> falls back to sendReply('继续') and optimistically enters working without interruption.
  const resNormal = await worker.request('card.resume', { id: 'normal-int-1' })
  assert.equal(resNormal.ok, true)
  assert.equal(resNormal.message, '已发送继续指令')
  assert.deepEqual(baseCli.sentReplies, [{ id: 'normal-int-1', text: '继续' }])
  const normalWorking = resNormal.snapshot?.cards.find((c) => c.id === 'normal-int-1')
  assert.equal(normalWorking?.bucket, 'working')
  assert.equal(normalWorking?.interruption, undefined)

  // 2. Resume open-dispatch worker -> prefers dispatch handoff and optimistically enters working without interruption.
  const resWorker = await worker.request('card.resume', { id: 'worker-int-2' })
  assert.equal(resWorker.ok, true)
  assert.equal(resWorker.message, '已发送继续指令')
  assert.deepEqual(resumedViaDispatch, [{ id: 'worker-int-2', openDispatchId: 'ctx_worker_999' }])
  const workerWorking = resWorker.snapshot?.cards.find((c) => c.id === 'worker-int-2')
  assert.equal(workerWorking?.bucket, 'working')
  assert.equal(workerWorking?.interruption, undefined)

  // 3. Fallback when adapter doesn't implement resumeSession -> calls sendReply(session, '继续').
  const fallbackCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(fallbackCli)
  const worker2 = await mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
  await worker2.request('board.get', { refresh: true })
  const resFallback = await worker2.request('card.resume', { id: 'worker-int-2' })
  assert.equal(resFallback.ok, true)
  assert.equal(resFallback.message, '已发送继续指令')
  assert.deepEqual(fallbackCli.sentReplies, [{ id: 'worker-int-2', text: '继续' }])

  assert.deepEqual(worker.refusals, [])
  assert.deepEqual(worker2.refusals, [])
  await worker.deactivate()
  await worker2.deactivate()
})

test('automatic AI titling publishes titlingSessionIds during generation and clears it on success or failure', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'auto-title-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-auto',
        workspace: 'orca-triage-inbox',
        repo: 'orca-triage-inbox',
        paneKey: 'p-auto',
        title: '1211 | 探索 | 帮我看看这个页面为什么打不开',
        lastAssistantMessage: '',
        updatedAt: now
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  let renamedTo = ''
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async readSessionTranscript() {
      return [
        { role: 'user', text: '排查商品详情页在 Safari 下首屏白屏并修复路由预加载问题' },
        { role: 'assistant', text: '已定位到路由预加载脚本在 Safari 下触发了未捕获异常，准备修复。' }
      ]
    },
    async renameSessionTitle(_s, nextTitle) {
      renamedTo = nextTitle
      sessionsRef.list = sessionsRef.list.map((s) => (s.id === _s.id ? { ...s, title: nextTitle } : s))
      return true
    }
  })

  let resolveTitle: ((v: string | null) => void) | null = null
  let generatorStarted!: () => void
  const startedPromise = new Promise<void>((resolve) => {
    generatorStarted = resolve
  })
  workerModule.__setTitleGeneratorForTests(
    () =>
      new Promise<string | null>((resolve) => {
        resolveTitle = resolve
        generatorStarted()
      })
  )

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: true } })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  // Start retitling and wait until generator is invoked -> snapshot must include titlingSessionIds
  const pendingReq = worker.request('title.retitle', { sessionId: 'auto-title-1', force: false })
  await startedPromise
  const midSnap = await worker.request('board.get', { refresh: false })
  assert.deepEqual(midSnap.titlingSessionIds, ['auto-title-1'])

  // Complete generation -> titlingSessionIds disappears and new title is published
  resolveTitle!('修复 Safari 详情页白屏与预加载异常')
  const doneRes = await pendingReq
  assert.equal(doneRes.ok, true)
  assert.equal(renamedTo, '修复 Safari 详情页白屏与预加载异常')
  assert.equal(doneRes.snapshot?.titlingSessionIds, undefined)
  assert.equal(doneRes.snapshot?.cards.find((c) => c.id === 'auto-title-1')?.title, '修复 Safari 详情页白屏与预加载异常')

  // Failure path must also clean up titlingSessionIds (never stuck in skeleton state)
  workerModule.__setTitleGeneratorForTests(async () => null)
  const failRes = await worker.request('title.retitle', { sessionId: 'auto-title-1', force: true })
  assert.equal(failRes.ok, false)
  const afterFail = await worker.request('board.get', { refresh: false })
  assert.equal(afterFail.titlingSessionIds, undefined)

  workerModule.__setTitleGeneratorForTests(null)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
