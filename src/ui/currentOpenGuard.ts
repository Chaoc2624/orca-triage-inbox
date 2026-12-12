// Guard and rendering helpers preventing redundant `card.open` switches on the active session.
import type { BoardSnapshot, ReviewCard } from '../protocol'
import { cardMatchesWorkspace, esc, normalizeId, resolveCurrentCardId } from './shared'

type CurrentBoardSlice = Pick<
  BoardSnapshot,
  'cards' | 'archivedCards' | 'focusedSessionId' | 'focusedWorkspaceId' | 'focusedWorkspace'
>

export interface CardOpenButtonOptions {
  isCurrent: boolean
  busy: boolean
  extraClass?: string
  currentLabel?: string
}

export function resolveCurrentBoardCardId(
  snapshot: CurrentBoardSlice | null | undefined,
  localFocusedCardId: string | null | undefined
): string | null {
  if (!snapshot) return null
  const focus = {
    focusedSessionId: snapshot.focusedSessionId,
    focusedWorkspaceId: snapshot.focusedWorkspaceId,
    focusedWorkspace: snapshot.focusedWorkspace,
    localFocusedCardId
  }
  const archived = snapshot.archivedCards ?? []
  if (archived.length === 0) {
    return resolveCurrentCardId(snapshot.cards, focus)
  }

  const hasWsFocus = Boolean(focus.focusedWorkspaceId || focus.focusedWorkspace)
  const allCards: readonly ReviewCard[] = [...snapshot.cards, ...archived]
  const scopedCards = hasWsFocus
    ? allCards.filter((c) => cardMatchesWorkspace(c, focus.focusedWorkspaceId, focus.focusedWorkspace))
    : allCards
  const exactId = resolveCurrentCardId(scopedCards, {
    localFocusedCardId: focus.localFocusedCardId,
    focusedSessionId: focus.focusedSessionId
  })
  if (exactId) return exactId

  return resolveCurrentCardId(snapshot.cards, focus) ?? resolveCurrentCardId(archived, focus)
}

export function isCurrentCardOpenBlocked(
  targetId: string | null | undefined,
  snapshot: CurrentBoardSlice | null | undefined,
  localFocusedCardId: string | null | undefined
): boolean {
  if (!targetId) return false
  const currentId = resolveCurrentBoardCardId(snapshot, localFocusedCardId)
  if (!currentId) return false
  if (targetId === currentId) return true
  const normTarget = normalizeId(targetId)
  return Boolean(normTarget && normTarget === normalizeId(currentId))
}

export function renderWorkingCardOpenAttrs(cardId: string, isCurrent: boolean): string {
  if (isCurrent) return ''
  return ` data-card-open="${esc(cardId)}" role="button" tabindex="0"`
}

export function renderCardOpenButton(targetId: string, label: string, opts: CardOpenButtonOptions): string {
  const { isCurrent, busy, extraClass = '', currentLabel = '当前窗口' } = opts
  if (isCurrent) {
    const layoutClasses = extraClass
      .split(/\s+/)
      .filter((c) => c === 'btn-xs' || c === 'preview-inline-btn')
      .join(' ')
    const cls = ['btn', layoutClasses, 'btn-current-window'].filter(Boolean).join(' ')
    return `<button class="${cls}" type="button" data-action="open" data-id="${esc(targetId)}" disabled aria-disabled="true">${esc(currentLabel)}</button>`
  }
  const cls = ['btn', extraClass].filter(Boolean).join(' ')
  return `<button class="${cls}" type="button" data-action="open" data-id="${esc(targetId)}" ${busy ? 'disabled' : ''}>${esc(label)}</button>`
}
