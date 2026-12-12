import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import {
  isCurrentCardOpenBlocked,
  renderCardOpenButton,
  renderWorkingCardOpenAttrs,
  resolveCurrentBoardCardId
} from './currentOpenGuard'

function makeCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'chat:s-1',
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
    title: '测试会话',
    replyPreview: '已完成',
    updatedAt: 1_700_000_000_000,
    reviewSinceAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides
  }
}

describe('ui/currentOpenGuard (Item 152)', () => {
  test('resolveCurrentBoardCardId covers active buckets and archived cards while respecting workspace focus & priority', () => {
    const reviewCard = makeCard({ id: 'chat:rev', bucket: 'review', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 100 })
    const workingCard = makeCard({ id: 'chat:wrk', bucket: 'working', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 200 })
    const archivedCard = makeCard({
      id: 'chat:arc',
      bucket: 'done',
      archivedAt: 1_700_000_001_000,
      worktreeId: 'wt-1',
      workspace: 'ws-1',
      updatedAt: 300
    })
    const otherWsCard = makeCard({ id: 'chat:other', bucket: 'done', worktreeId: 'wt-2', workspace: 'ws-2', updatedAt: 400 })

    // 1. Exact host session match on an archived card beats workspace fallback to active cards.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard, workingCard, otherWsCard],
          archivedCards: [archivedCard],
          focusedSessionId: 'orca_session_id:arc',
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        null
      ),
      'chat:arc'
    )

    // 2. Local focused card in current workspace takes priority over stale host focusedSessionId.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard, workingCard],
          archivedCards: [archivedCard],
          focusedSessionId: 'chat:arc',
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        'chat:wrk'
      ),
      'chat:wrk'
    )

    // 3. Stale localFocusedCardId from another workspace is ignored in favor of current workspace focusedSessionId.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard, otherWsCard],
          archivedCards: [archivedCard],
          focusedSessionId: 'chat:arc',
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        'chat:other'
      ),
      'chat:arc'
    )

    // 4. Without exact session id, workspace fallback prefers active cards over archived cards.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard],
          archivedCards: [archivedCard],
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        null
      ),
      'chat:rev'
    )

    // 5. If workspace only has archived cards, falls back cleanly to archived card.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [otherWsCard],
          archivedCards: [archivedCard],
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        null
      ),
      'chat:arc'
    )
  })

  test('isCurrentCardOpenBlocked blocks current session (including normalized prefix) and allows other cards', () => {
    const snap = {
      cards: [
        makeCard({ id: 'chat:cur-1', bucket: 'working', worktreeId: 'wt-1', workspace: 'ws-1' }),
        makeCard({ id: 'chat:oth-2', bucket: 'review', worktreeId: 'wt-1', workspace: 'ws-1' })
      ],
      archivedCards: [makeCard({ id: 'chat:arc-3', bucket: 'done', worktreeId: 'wt-1', workspace: 'ws-1' })],
      focusedSessionId: 'orca_session_id:cur-1',
      focusedWorkspaceId: 'wt-1',
      focusedWorkspace: 'ws-1'
    }

    assert.equal(isCurrentCardOpenBlocked('chat:cur-1', snap, null), true)
    assert.equal(isCurrentCardOpenBlocked('orca_session_id:cur-1', snap, null), true)
    assert.equal(isCurrentCardOpenBlocked('chat:oth-2', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('chat:arc-3', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('chat:cur-1', null, null), false)

    // When local focus moves to archived card, opening that archived card is blocked.
    assert.equal(isCurrentCardOpenBlocked('chat:arc-3', snap, 'chat:arc-3'), true)
    assert.equal(isCurrentCardOpenBlocked('chat:cur-1', snap, 'chat:arc-3'), false)
  })

  test('renderWorkingCardOpenAttrs removes clickable attributes for current card and preserves them otherwise', () => {
    assert.equal(renderWorkingCardOpenAttrs('chat:cur', true), '')
    const nonCurrent = renderWorkingCardOpenAttrs('chat:other', false)
    assert.ok(nonCurrent.includes('data-card-open="chat:other"'))
    assert.ok(nonCurrent.includes('role="button"'))
    assert.ok(nonCurrent.includes('tabindex="0"'))
  })

  test('renderCardOpenButton renders disabled current-window button for active card and interactive button for others', () => {
    const currentReviewBtn = renderCardOpenButton('chat:cur', '查看', {
      isCurrent: true,
      busy: false,
      extraClass: 'btn-soft-accent'
    })
    assert.ok(currentReviewBtn.includes('disabled'))
    assert.ok(currentReviewBtn.includes('aria-disabled="true"'))
    assert.ok(currentReviewBtn.includes('btn-current-window'))
    assert.equal(currentReviewBtn.includes('btn-soft-accent'), false)
    assert.ok(currentReviewBtn.includes('>当前窗口</button>'))

    // Compact/inline layout classes are preserved while visual accent classes are replaced.
    const currentArchivedBtn = renderCardOpenButton('chat:arc', '查看', {
      isCurrent: true,
      busy: false,
      extraClass: 'btn-xs btn-ghost'
    })
    assert.ok(currentArchivedBtn.includes('class="btn btn-xs btn-current-window"'))
    assert.ok(currentArchivedBtn.includes('disabled aria-disabled="true"'))

    const currentInlineActionBtn = renderCardOpenButton('chat:parent', '打开 →', {
      isCurrent: true,
      busy: false,
      extraClass: 'btn-xs btn-nav-chip preview-inline-btn'
    })
    assert.ok(currentInlineActionBtn.includes('class="btn btn-xs preview-inline-btn btn-current-window"'))

    // Non-current buttons stay clickable (unless busy) with their original class and label.
    const otherBtn = renderCardOpenButton('chat:other', '查看', {
      isCurrent: false,
      busy: false,
      extraClass: 'btn-soft-accent'
    })
    assert.ok(otherBtn.includes('class="btn btn-soft-accent"'))
    assert.equal(otherBtn.includes('disabled'), false)
    assert.ok(otherBtn.includes('>查看</button>'))

    const busyOtherBtn = renderCardOpenButton('chat:other', '查看', {
      isCurrent: false,
      busy: true
    })
    assert.ok(busyOtherBtn.includes(' disabled>'))
  })

  test('panel.ts & app.css invariants: all card.open paths guarded, non-open actions preserved, and static current styles applied', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. Every `orca.plugin.request('card.open', ...)` in panel.ts has a matching `isCurrentCardOpenBlocked` guard right before it.
    const openReqCount = (panelSrc.match(/orca\.plugin\.request\('card\.open'/g) ?? []).length
    const guardCallCount = (panelSrc.match(/isCurrentCardOpenBlocked\(/g) ?? []).length
    assert.equal(openReqCount, 3, 'expected exactly 3 card.open call sites (keydown, card click, action=open)')
    assert.equal(guardCallCount, 3, 'every card.open call site must be guarded by isCurrentCardOpenBlocked')

    // 2. Working card only adds `is-clickable` and `data-card-open` when `!isCurrent`.
    assert.ok(panelSrc.includes("const classes = isCurrent ? ['card'] : ['card', 'is-clickable']"))
    assert.ok(panelSrc.includes('${renderWorkingCardOpenAttrs(card.id, isCurrent)}'))
    assert.equal(panelSrc.includes('data-card-open="${esc(card.id)}"'), false)

    // 3. No raw `<button ... data-action="open" ...>查看` remains outside renderCardOpenButton.
    assert.equal(/<button[^>]*data-action="open"[^>]*>查看/.test(panelSrc), false)
    assert.ok(panelSrc.includes('renderArchivedCardsList(filteredArchived, currentId)'))

    // 4. Legitimate actions on current cards stay enabled (only disabled when `busy`, never by `isCurrent`).
    for (const action of ['complete', 'snooze', 'unsnooze', 'reopen', 'archive', 'unarchive', 'open-reply']) {
      const re = new RegExp(`data-action="${action}"[^>]*\\$\\{busy \\? 'disabled' : ''\\}`)
      assert.ok(re.test(panelSrc), `expected action "${action}" to stay clickable on current card`)
    }

    // 5. CSS explicitly sets default cursor for non-clickable current cards and disabled current-window buttons.
    const currentStaticRule = cssSrc.match(/\.card\.is-current:not\(\[data-card-open\]\)\s*\{[\s\S]*?\}/)
    assert.ok(currentStaticRule, 'expected .card.is-current:not([data-card-open]) CSS rule')
    assert.ok(currentStaticRule[0].includes('cursor: default;'))
    assert.equal(cssSrc.includes('.card.is-clickable.is-current:hover'), false)

    const currentBtnRule = cssSrc.match(/\.btn-current-window,\s*\.btn-current-window:disabled\s*\{[\s\S]*?\}/)
    assert.ok(currentBtnRule, 'expected .btn-current-window:disabled CSS rule')
    assert.ok(currentBtnRule[0].includes('cursor: default;'))
  })
})
