// Pure decision helpers for automatically returning from an emptied Review tab to Working.
import type { ReviewBucket, ReviewCard } from '../protocol'

export type ReviewSidebarMode = 'review' | 'worklog' | 'todos'

/** Actions performed on the Review tab that consume or dismiss pending review items. */
export const REVIEW_CONSUMING_ACTIONS = new Set<string>([
  'answer-item',
  'answer-option',
  'submit-item-selections',
  'submit-item-answer',
  'submit-reply',
  'complete',
  'snooze',
  'clear-non-blocking',
  'resume'
])

export function isReviewConsumingAction(action: string | null | undefined): boolean {
  return Boolean(action && REVIEW_CONSUMING_ACTIONS.has(action))
}

export interface AutoSwitchFromEmptyReviewInput {
  activeMode: ReviewSidebarMode | string
  activeTab: ReviewBucket
  searchQuery: string
  prevReviewCount: number | null
  nextReviewCount: number
  workingCount: number
  justConsumedReviewAction?: boolean
  /** True when the active workspace filter changed in this render cycle (do not auto-jump on filter switch). */
  workspaceFilterChanged?: boolean
}

/**
 * Returns true when the sidebar should silently switch from the emptied Review tab
 * back to the Working tab without overriding manual visits to an already-empty Review tab.
 */
export function shouldAutoSwitchFromEmptyReview(input: AutoSwitchFromEmptyReviewInput): boolean {
  if (input.activeMode !== 'review' || input.activeTab !== 'review') return false
  if (input.searchQuery.trim() !== '') return false
  if (input.workspaceFilterChanged) return false
  if (input.nextReviewCount !== 0 || input.workingCount <= 0) return false

  const becameEmpty = typeof input.prevReviewCount === 'number' && input.prevReviewCount > 0
  return becameEmpty || Boolean(input.justConsumedReviewAction)
}

export function countReviewAndWorking(cards: readonly Pick<ReviewCard, 'bucket'>[]): {
  reviewCount: number
  workingCount: number
} {
  let reviewCount = 0
  let workingCount = 0
  for (const card of cards) {
    if (card.bucket === 'review') reviewCount += 1
    else if (card.bucket === 'working') workingCount += 1
  }
  return { reviewCount, workingCount }
}
