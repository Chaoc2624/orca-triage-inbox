import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  countReviewAndWorking,
  isReviewConsumingAction,
  shouldAutoSwitchFromEmptyReview
} from './reviewTabAutoSwitch'

describe('ui/reviewTabAutoSwitch (Item 158)', () => {
  test('switches back to working when review transitions from >0 to 0 while working tasks exist', () => {
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 1
      }),
      true
    )

    // Batch clear (e.g. 3 -> 0) with whitespace-only search still switches cleanly.
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '   ',
        prevReviewCount: 3,
        nextReviewCount: 0,
        workingCount: 2
      }),
      true
    )
  })

  test('stays on review empty state when workingCount is 0 even after review becomes empty', () => {
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 0
      }),
      false
    )

    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 0,
        justConsumedReviewAction: true
      }),
      false
    )
  })

  test('never bounces user away when manually visiting an already-empty review tab (0 -> 0 or null -> 0)', () => {
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 0,
        nextReviewCount: 0,
        workingCount: 3
      }),
      false
    )

    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: null,
        nextReviewCount: 0,
        workingCount: 2
      }),
      false
    )
  })

  test('does not switch when search query is non-empty, review is not empty, or workspace filter just changed', () => {
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: 'deploy',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 2
      }),
      false
    )

    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: ' deploy ',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 2,
        justConsumedReviewAction: true
      }),
      false
    )

    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 2,
        nextReviewCount: 1,
        workingCount: 2,
        justConsumedReviewAction: true
      }),
      false
    )

    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 2,
        nextReviewCount: 0,
        workingCount: 2,
        workspaceFilterChanged: true
      }),
      false
    )
  })

  test('does not switch when outside review mode or on another review bucket tab', () => {
    for (const activeTab of ['working', 'snoozed', 'done'] as const) {
      assert.equal(
        shouldAutoSwitchFromEmptyReview({
          activeMode: 'review',
          activeTab,
          searchQuery: '',
          prevReviewCount: 1,
          nextReviewCount: 0,
          workingCount: 2,
          justConsumedReviewAction: true
        }),
        false
      )
    }

    for (const activeMode of ['worklog', 'todos'] as const) {
      assert.equal(
        shouldAutoSwitchFromEmptyReview({
          activeMode,
          activeTab: 'review',
          searchQuery: '',
          prevReviewCount: 1,
          nextReviewCount: 0,
          workingCount: 2,
          justConsumedReviewAction: true
        }),
        false
      )
    }
  })

  test('switches back to working immediately after a consuming review action empties review', () => {
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: null,
        nextReviewCount: 0,
        workingCount: 1,
        justConsumedReviewAction: true
      }),
      true
    )

    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 0,
        nextReviewCount: 0,
        workingCount: 1,
        justConsumedReviewAction: true
      }),
      true
    )
  })

  test('isReviewConsumingAction classifies consuming vs non-consuming actions accurately', () => {
    for (const action of [
      'answer-item',
      'answer-option',
      'submit-item-selections',
      'submit-item-answer',
      'submit-reply',
      'complete',
      'snooze',
      'clear-non-blocking',
      'resume'
    ]) {
      assert.equal(isReviewConsumingAction(action), true, `expected ${action} to be consuming`)
    }

    for (const action of ['open', 'retitle', 'toggle-detail', 'unsnooze', 'reopen', 'archive', 'unarchive', '', null, undefined]) {
      assert.equal(isReviewConsumingAction(action), false, `expected ${String(action)} not to be consuming`)
    }
  })

  test('countReviewAndWorking counts only review and working buckets', () => {
    assert.deepEqual(
      countReviewAndWorking([
        { bucket: 'review' },
        { bucket: 'working' },
        { bucket: 'working' },
        { bucket: 'snoozed' },
        { bucket: 'done' }
      ]),
      { reviewCount: 1, workingCount: 2 }
    )
    assert.deepEqual(countReviewAndWorking([]), { reviewCount: 0, workingCount: 0 })
  })

  test('panel.ts wiring invariants: evaluates auto-switch before tab highlights and marks consuming review actions', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    const autoSwitchIdx = panelSrc.indexOf('shouldAutoSwitchFromEmptyReview({')
    const odometerIdx = panelSrc.indexOf('updateTabOdometers(filtered)', autoSwitchIdx)
    assert.ok(autoSwitchIdx > 0, 'expected panel.ts to call shouldAutoSwitchFromEmptyReview')
    assert.ok(odometerIdx > autoSwitchIdx, 'expected shouldAutoSwitchFromEmptyReview to run before updateTabOdometers in renderReviewView')

    // Consuming action sites are wired cleanly.
    assert.ok(panelSrc.includes("isReviewConsumingAction('clear-non-blocking')"))
    assert.ok(panelSrc.includes("isReviewConsumingAction('submit-item-answer')"))
    assert.ok(panelSrc.includes("isReviewConsumingAction('submit-reply')"))
    assert.ok(panelSrc.includes('consumeReviewAction: isReviewConsumingAction(action)'))

    // Manual tab selection still sets userPickedTabManually without being overwritten.
    assert.ok(panelSrc.includes('userPickedTabManually = true'))
  })
})
