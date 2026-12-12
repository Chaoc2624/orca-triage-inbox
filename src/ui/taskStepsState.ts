// Pure expansion state helpers for card task-step checklists (Item 159 / Item 165).
import type { ReviewCard } from '../protocol'

/**
 * Returns whether a card's task-step checklist should open by default.
 * All in-progress cards (`bucket === 'working'`, including home chats, parent tasks, and subtasks) default to expanded.
 */
export function isTaskStepsDefaultOpen(card: Pick<ReviewCard, 'bucket'>): boolean {
  return card.bucket === 'working'
}

/**
 * Resolves the effective expanded state for a card's task-step checklist,
 * respecting any explicit user toggle override over the card's default state.
 */
export function resolveTaskStepsExpanded(
  cardId: string,
  defaultOpen: boolean,
  overrides: ReadonlyMap<string, boolean>
): boolean {
  const override = overrides.get(cardId)
  return override !== undefined ? override : defaultOpen
}

/**
 * Toggles a card's task-step checklist from its current effective state and stores
 * the desired state in `overrides` so subsequent snapshot refreshes never reset it.
 */
export function toggleTaskStepsOverride(
  cardId: string,
  defaultOpen: boolean,
  overrides: Map<string, boolean>
): boolean {
  const nextExpanded = !resolveTaskStepsExpanded(cardId, defaultOpen, overrides)
  overrides.set(cardId, nextExpanded)
  return nextExpanded
}
