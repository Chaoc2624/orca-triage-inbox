// Orca right-sidebar Triage Inbox panel (`local.triage-inbox` v0.4.0).
// - Instant first paint via `persist: 'storage'` view cache hydration + async SWR (`board.get({ refresh: false })`)
// - Pinned cross-Bot `Needs you` decision cards with inline options, recommended highlight, and custom reply
// - 4 refined native Tabs: 待审 / 进行中 / 暂缓 / 已完成
// - Zero-layout-shift arrival indicators integrated in top header + tab labels (0px vertical jump)
// - High-contrast emerald (`success`) highlight for active window/session card across all 4 tabs
import {
  atom,
  Badge,
  Box,
  Button,
  EmptyState,
  IconButton,
  Input,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type PanelContext,
  type ReadonlyAtom
} from 'orca'
import type {
  BoardSnapshot,
  DensityMode,
  RecentArrivalsView,
  ReviewBucket,
  ReviewCard,
  WorkspaceScopeSetting
} from './protocol'

const ALL_WORKSPACES = '__all__'
const FOCUSED_WORKSPACE = '__focused__'
const UNDO_BANNER_AUTO_HIDE_MS = 30_000
const NOTICE_AUTO_HIDE_MS = 5_000
export const ARRIVAL_HIGHLIGHT_TTL_MS = 25_000
const DETAIL_CACHE_MAX = 60
const DONE_INITIAL_LIMIT = 30

interface UndoBannerState {
  batchId: string
  clearedCount: number
  skippedDecisionCount: number
  expiresAt: number
}

export interface FocusContext {
  focusedSessionId?: string | null
  focusedWorkspaceId?: string | null
  focusedWorkspace?: string | null
  localFocusedCardId?: string | null
}

export interface ArrivalBaseline {
  reviewIds: ReadonlySet<string>
  workingIds: ReadonlySet<string>
  reviewCount: number
  workingCount: number
}

export interface ArrivalHighlightState {
  reviewNewIds: Record<string, number>
  workingNewIds: Record<string, number>
  reviewDelta: number
  workingDelta: number
  bannerExpiresAt: number
}

const EMPTY_ARRIVALS: ArrivalHighlightState = {
  reviewNewIds: {},
  workingNewIds: {},
  reviewDelta: 0,
  workingDelta: 0,
  bannerExpiresAt: 0
}

// Read-only `storage:own` view cache hydrates synchronously BEFORE first render (<5ms first paint, zero spinner flash).
// Live updates go to memory-only `liveBoard` so Panel NEVER triggers redundant `storage.set` writes!
const persistedBoard = atom<BoardSnapshot | null>('board-view-cache-v1', null, { persist: 'storage' })
const liveBoard = atom<BoardSnapshot | null>(null)
const loading = atom<boolean>(false)
const activeTab = atom<ReviewBucket>('activeTab', 'review', { persist: 'plugin' })
const densityMode = atom<DensityMode>('densityMode', 'standard', { persist: 'plugin' })
const lastSettingsDensity = atom<DensityMode | null>('lastSettingsDensity', null, { persist: 'plugin' })
const workspaceFilter = atom<string>('workspaceFilter', ALL_WORKSPACES, { persist: 'plugin' })
const lastSettingsScope = atom<WorkspaceScopeSetting | null>('lastSettingsScope', null, { persist: 'plugin' })
const searchQuery = atom<string>('')
const undoBanner = atom<UndoBannerState | null>('undoBanner', null, { persist: 'plugin' })
const notice = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null>(null)
const replyingId = atom<string | null>(null)
const replyDraft = atom<string>('')
const busyIds = atom<Record<string, boolean>>({})
const submittingItemOption = atom<string | null>(null)
const itemContextExpandedIds = atom<Record<string, boolean>>({})
const batchBusy = atom<boolean>(false)
const expandedId = atom<string | null>(null)
const expandedUpdatedAt = atom<number>(0)
const expandedText = atom<string>('')
const loadingDetail = atom<boolean>(false)
const replyAutoExpandedId = atom<string | null>(null)
const localFocusedCardId = atom<string | null>(null)
const arrivalState = atom<ArrivalHighlightState>(EMPTY_ARRIVALS)
const showAllDone = atom<boolean>(false)
const previewReplyId = atom<string | null>('previewReplyId', null, { persist: 'plugin' })
const previewDetailText = atom<string>('previewDetailText', '', { persist: 'plugin' })

let detailSeq = 0
const detailCache = new Map<string, string>()
const detailRequests = new Map<string, Promise<string>>()
const detailPrewarmQueue: ReviewCard[] = []
let activeDetailPrewarms = 0
let undoHideTimer: ReturnType<typeof setTimeout> | null = null
let noticeHideTimer: ReturnType<typeof setTimeout> | null = null
let arrivalExpiryTimer: ReturnType<typeof setTimeout> | null = null
let arrivalBaseline: ArrivalBaseline | null = null
let lastSnapshotFocusKey: string | null = null
let suppressNextArrivalDetection = false
let panelVisibleAtom: ReadonlyAtom<boolean> | null = null
let lastReportedVisible: boolean | null = null

function clearUndoTimer(): void {
  if (undoHideTimer) {
    clearTimeout(undoHideTimer)
    undoHideTimer = null
  }
}

function clearNoticeTimer(): void {
  if (noticeHideTimer) {
    clearTimeout(noticeHideTimer)
    noticeHideTimer = null
  }
}

function showNotice(next: { tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null): void {
  clearNoticeTimer()
  set(notice, next)
  if (next && next.tone !== 'danger') {
    const token = next
    noticeHideTimer = setTimeout(() => {
      noticeHideTimer = null
      if (read(notice) === token) {
        set(notice, null)
      }
    }, NOTICE_AUTO_HIDE_MS)
  }
}

function clearArrivalExpiryTimer(): void {
  if (arrivalExpiryTimer) {
    clearTimeout(arrivalExpiryTimer)
    arrivalExpiryTimer = null
  }
}

function setBusy(id: string, flag: boolean): void {
  update(busyIds, (prev) => {
    const next = { ...prev }
    if (flag) next[id] = true
    else delete next[id]
    return next
  })
}

function normalizeId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

function normalizeWorkspaceId(id: string | null | undefined): string {
  return (id || '').replace(/^folder:/i, '').trim().toLowerCase()
}

function cardMatchesWorkspace(
  card: Pick<ReviewCard, 'worktreeId' | 'workspace'>,
  workspaceId: string | null | undefined,
  workspaceName: string | null | undefined
): boolean {
  if (workspaceId) {
    const target = normalizeWorkspaceId(workspaceId)
    const cur = normalizeWorkspaceId(card.worktreeId)
    if (target && cur && target === cur) return true
  }
  if (workspaceName && card.workspace === workspaceName) return true
  return false
}

/**
 * Deterministically resolves the single best card representing the user's current Orca window/session.
 * Priority:
 * 1. Exact session id match (`localFocusedCardId` or `focusedSessionId`), provided it agrees with the active workspace.
 * 2. Unique card inside the active workspace (`focusedWorkspaceId` or `focusedWorkspace`).
 * 3. For multi-chat workspaces (e.g. Bots), prefer `isHomeChat` or the most recently active card.
 */
export function resolveCurrentCardId(cards: readonly ReviewCard[], focus: FocusContext): string | null {
  if (cards.length === 0) return null
  const hasWsFocus = Boolean(focus.focusedWorkspaceId || focus.focusedWorkspace)

  const matchBySession = (rawId: string | null | undefined): ReviewCard | undefined => {
    const target = normalizeId(rawId)
    if (!target) return undefined
    const found = cards.find((c) => normalizeId(c.id) === target || normalizeId(c.itemChatId) === target)
    if (!found) return undefined
    if (hasWsFocus && !cardMatchesWorkspace(found, focus.focusedWorkspaceId, focus.focusedWorkspace)) {
      return undefined
    }
    return found
  }

  const exactLocal = matchBySession(focus.localFocusedCardId)
  if (exactLocal) return exactLocal.id

  const exactHost = matchBySession(focus.focusedSessionId)
  if (exactHost) return exactHost.id

  if (!hasWsFocus) return null

  const wsCards = cards.filter((c) => cardMatchesWorkspace(c, focus.focusedWorkspaceId, focus.focusedWorkspace))
  if (wsCards.length === 0) return null
  if (wsCards.length === 1) return wsCards[0].id

  const home = wsCards.find((c) => c.isHomeChat)
  if (home) return home.id

  const sorted = [...wsCards].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return sorted[0]?.id ?? null
}

export function pruneArrivalHighlights(
  state: ArrivalHighlightState,
  now: number,
  currentReviewIds?: ReadonlySet<string>,
  currentWorkingIds?: ReadonlySet<string>
): ArrivalHighlightState {
  const reviewNewIds: Record<string, number> = {}
  for (const [id, exp] of Object.entries(state.reviewNewIds)) {
    if (exp > now && (!currentReviewIds || currentReviewIds.has(id))) {
      reviewNewIds[id] = exp
    }
  }
  const workingNewIds: Record<string, number> = {}
  for (const [id, exp] of Object.entries(state.workingNewIds)) {
    if (exp > now && (!currentWorkingIds || currentWorkingIds.has(id))) {
      workingNewIds[id] = exp
    }
  }
  const bannerAlive = state.bannerExpiresAt > now
  const reviewIdCount = Object.keys(reviewNewIds).length
  const workingIdCount = Object.keys(workingNewIds).length
  const maxReview = currentReviewIds ? currentReviewIds.size : Number.MAX_SAFE_INTEGER
  const maxWorking = currentWorkingIds ? currentWorkingIds.size : Number.MAX_SAFE_INTEGER
  const reviewDelta =
    bannerAlive && state.reviewDelta > 0
      ? Math.min(maxReview, reviewIdCount > 0 ? reviewIdCount : state.reviewDelta)
      : 0
  const workingDelta =
    bannerAlive && state.workingDelta > 0
      ? Math.min(maxWorking, workingIdCount > 0 ? workingIdCount : state.workingDelta)
      : 0
  return {
    reviewNewIds,
    workingNewIds,
    reviewDelta,
    workingDelta,
    bannerExpiresAt: bannerAlive && (reviewDelta > 0 || workingDelta > 0) ? state.bannerExpiresAt : 0
  }
}

/**
 * Pure post-baseline arrival detector for `review` and `working` buckets.
 * - First snapshot (`baseline === null`) only establishes baseline and NEVER emits false positives
 *   (unless `serverArrivals` explicitly carries live post-baseline worker arrivals).
 * - Subsequent snapshots detect brand-new card IDs or upward count jumps, merging with active TTL highlights.
 */
export function detectBucketArrivals(
  baseline: ArrivalBaseline | null,
  prevState: ArrivalHighlightState,
  cards: readonly Pick<ReviewCard, 'id' | 'bucket'>[],
  now: number,
  options?: {
    ttlMs?: number
    suppress?: boolean
    serverArrivals?: RecentArrivalsView | null
  }
): { baseline: ArrivalBaseline; state: ArrivalHighlightState } {
  const ttlMs = options?.ttlMs ?? ARRIVAL_HIGHLIGHT_TTL_MS
  const nextReviewIds = new Set(cards.filter((c) => c.bucket === 'review').map((c) => c.id))
  const nextWorkingIds = new Set(cards.filter((c) => c.bucket === 'working').map((c) => c.id))
  const nextBaseline: ArrivalBaseline = {
    reviewIds: nextReviewIds,
    workingIds: nextWorkingIds,
    reviewCount: nextReviewIds.size,
    workingCount: nextWorkingIds.size
  }

  const nextState = pruneArrivalHighlights(prevState, now, nextReviewIds, nextWorkingIds)
  const server = options?.serverArrivals

  // Merge worker-reported live arrivals (valid only when unexpired or pinned with expiresAt === 0 in preview scenarios).
  let serverFallbackReviewDelta = 0
  let serverFallbackWorkingDelta = 0
  if (server && (server.expiresAt === 0 || server.expiresAt > now)) {
    const exp = server.expiresAt === 0 ? Number.MAX_SAFE_INTEGER : server.expiresAt
    for (const id of server.reviewIds) {
      if (nextReviewIds.has(id)) {
        nextState.reviewNewIds[id] = Math.max(nextState.reviewNewIds[id] ?? 0, exp)
        nextState.bannerExpiresAt = Math.max(nextState.bannerExpiresAt, exp)
      }
    }
    for (const id of server.workingIds) {
      if (nextWorkingIds.has(id)) {
        nextState.workingNewIds[id] = Math.max(nextState.workingNewIds[id] ?? 0, exp)
        nextState.bannerExpiresAt = Math.max(nextState.bannerExpiresAt, exp)
      }
    }
    if (server.reviewIds.length === 0 && server.reviewDelta > 0) {
      serverFallbackReviewDelta = Math.min(server.reviewDelta, nextReviewIds.size)
      nextState.bannerExpiresAt = Math.max(nextState.bannerExpiresAt, exp)
    }
    if (server.workingIds.length === 0 && server.workingDelta > 0) {
      serverFallbackWorkingDelta = Math.min(server.workingDelta, nextWorkingIds.size)
      nextState.bannerExpiresAt = Math.max(nextState.bannerExpiresAt, exp)
    }
  }

  if (baseline && !options?.suppress) {
    const addedReview = [...nextReviewIds].filter((id) => !baseline.reviewIds.has(id))
    const addedWorking = [...nextWorkingIds].filter((id) => !baseline.workingIds.has(id))
    const expiresAt = now + ttlMs
    for (const id of addedReview) {
      nextState.reviewNewIds[id] = Math.max(nextState.reviewNewIds[id] ?? 0, expiresAt)
      nextState.bannerExpiresAt = Math.max(nextState.bannerExpiresAt, expiresAt)
    }
    for (const id of addedWorking) {
      nextState.workingNewIds[id] = Math.max(nextState.workingNewIds[id] ?? 0, expiresAt)
      nextState.bannerExpiresAt = Math.max(nextState.bannerExpiresAt, expiresAt)
    }
  }

  // Always derive delta from deduplicated live IDs (never `+=` across worker + panel), clamped to live bucket size.
  const reviewCountFromIds = Object.keys(nextState.reviewNewIds).length
  const workingCountFromIds = Object.keys(nextState.workingNewIds).length
  nextState.reviewDelta = Math.min(
    nextReviewIds.size,
    reviewCountFromIds > 0 ? reviewCountFromIds : serverFallbackReviewDelta
  )
  nextState.workingDelta = Math.min(
    nextWorkingIds.size,
    workingCountFromIds > 0 ? workingCountFromIds : serverFallbackWorkingDelta
  )
  if (nextState.reviewDelta === 0 && nextState.workingDelta === 0) {
    nextState.bannerExpiresAt = 0
  }

  return { baseline: nextBaseline, state: nextState }
}

function scheduleArrivalCleanup(state: ArrivalHighlightState): void {
  clearArrivalExpiryTimer()
  const now = Date.now()
  let nextExp = Infinity
  for (const exp of Object.values(state.reviewNewIds)) {
    if (exp > now && exp < Number.MAX_SAFE_INTEGER) nextExp = Math.min(nextExp, exp)
  }
  for (const exp of Object.values(state.workingNewIds)) {
    if (exp > now && exp < Number.MAX_SAFE_INTEGER) nextExp = Math.min(nextExp, exp)
  }
  if (state.bannerExpiresAt > now && state.bannerExpiresAt < Number.MAX_SAFE_INTEGER) {
    nextExp = Math.min(nextExp, state.bannerExpiresAt)
  }
  if (!Number.isFinite(nextExp)) return
  const delay = Math.max(200, nextExp - now + 40)
  arrivalExpiryTimer = setTimeout(() => {
    arrivalExpiryTimer = null
    const snap = read(liveBoard) ?? read(persistedBoard)
    const revSet = snap ? new Set(snap.cards.filter((c) => c.bucket === 'review').map((c) => c.id)) : undefined
    const wrkSet = snap ? new Set(snap.cards.filter((c) => c.bucket === 'working').map((c) => c.id)) : undefined
    const pruned = pruneArrivalHighlights(read(arrivalState), Date.now(), revSet, wrkSet)
    set(arrivalState, pruned)
    scheduleArrivalCleanup(pruned)
  }, delay)
}

function dismissCardNewHighlight(cardId: string): void {
  const prev = read(arrivalState)
  if (!(cardId in prev.reviewNewIds) && !(cardId in prev.workingNewIds)) return
  const nextReview = { ...prev.reviewNewIds }
  const nextWorking = { ...prev.workingNewIds }
  delete nextReview[cardId]
  delete nextWorking[cardId]
  const nextReviewDelta = Object.keys(nextReview).length
  const nextWorkingDelta = Object.keys(nextWorking).length
  set(arrivalState, {
    ...prev,
    reviewNewIds: nextReview,
    workingNewIds: nextWorking,
    reviewDelta: nextReviewDelta,
    workingDelta: nextWorkingDelta,
    bannerExpiresAt: nextReviewDelta > 0 || nextWorkingDelta > 0 ? prev.bannerExpiresAt : 0
  })
}

function dismissArrivalBanner(bucket?: 'review' | 'working'): void {
  update(arrivalState, (prev) => {
    const clearReview = !bucket || bucket === 'review'
    const clearWorking = !bucket || bucket === 'working'
    const nextReviewDelta = clearReview ? 0 : prev.reviewDelta
    const nextWorkingDelta = clearWorking ? 0 : prev.workingDelta
    return {
      ...prev,
      reviewDelta: nextReviewDelta,
      workingDelta: nextWorkingDelta,
      bannerExpiresAt: nextReviewDelta > 0 || nextWorkingDelta > 0 ? prev.bannerExpiresAt : 0
    }
  })
}

function agentLabel(agent: string): string {
  const map: Record<string, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    cursor: 'Cursor'
  }
  return map[agent.toLowerCase()] || agent
}

function compactSnippet(text: string, maxLen = 72): string {
  const s = (text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, maxLen).trimEnd()}…` : s
}

function cleanCardPrompt(prompt: string | undefined): string {
  const raw = (prompt || '').trim()
  if (!raw) return ''
  const stripped = raw.replace(/^[-─—–━\s]*From:.*$/gim, '').trim()
  if (!stripped || /^You are working inside Orca/i.test(stripped)) return ''
  return stripped
}

function shouldShowDetailToggle(text: string, density: DensityMode, isExpanded: boolean): boolean {
  if (isExpanded) return true
  const trimmed = (text || '').trim()
  if (!trimmed) return false
  return trimmed.includes('\n') || trimmed.length > (density === 'compact' ? 64 : 120)
}

export function detailPresentation(preview: string, fullText: string, isLoading: boolean): {
  mode: 'preview' | 'full'
  text: string
} {
  return isLoading ? { mode: 'preview', text: preview } : { mode: 'full', text: fullText }
}

function formatSnoozeLabel(card: ReviewCard): string {
  if (!card.snooze || card.snooze.mode === 'until_new_reply' || !card.snooze.untilAt) {
    return '等新回复'
  }
  const d = new Date(card.snooze.untilAt)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const now = new Date()
  const isSameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return isSameDay ? `至 ${hh}:${mm}` : `至明日 ${hh}:${mm}`
}

function cardSourceLabel(card: ReviewCard): string {
  if (card.isBotChat && card.botName) {
    return card.botName
  }
  return card.workspace
}

function detailKey(card: ReviewCard): string {
  return `${card.id}:${card.updatedAt}:${card.replyHash || card.replyPreview}`
}

function putDetailCache(key: string, text: string): void {
  if (detailCache.has(key)) detailCache.delete(key)
  detailCache.set(key, text)
  if (detailCache.size > DETAIL_CACHE_MAX) {
    const oldest = detailCache.keys().next().value
    if (oldest) detailCache.delete(oldest)
  }
}

async function loadDetail(card: ReviewCard): Promise<string> {
  const key = detailKey(card)
  const cached = detailCache.get(key)
  if (cached !== undefined) return cached
  const pending = detailRequests.get(key)
  if (pending) return pending
  const request = plugin
    .request('card.detail', { id: card.id })
    .then((res) => {
      if (!res.ok) throw new Error(res.error || '读取失败')
      putDetailCache(key, res.text)
      return res.text
    })
    .finally(() => {
      detailRequests.delete(key)
    })
  detailRequests.set(key, request)
  return request
}

function prewarmDetails(cards: readonly ReviewCard[]): void {
  for (const card of cards
    .filter((item) => item.bucket === 'review' && item.kind !== 'item' && item.replyPreview)
    .slice(0, 4)) {
    const key = detailKey(card)
    if (
      !detailCache.has(key) &&
      !detailRequests.has(key) &&
      !detailPrewarmQueue.some((item) => detailKey(item) === key)
    ) {
      detailPrewarmQueue.push(card)
    }
  }
  const pump = (): void => {
    while (activeDetailPrewarms < 2 && detailPrewarmQueue.length > 0) {
      const card = detailPrewarmQueue.shift()!
      activeDetailPrewarms += 1
      void loadDetail(card)
        .catch(() => undefined)
        .finally(() => {
          activeDetailPrewarms -= 1
          pump()
        })
    }
  }
  pump()
}

function syncSettingsDefaults(snap: BoardSnapshot): void {
  const nextScope: WorkspaceScopeSetting = snap.settings?.workspaceScope === 'focused' ? 'focused' : 'all'
  const prevScope = read(lastSettingsScope)
  if (prevScope !== nextScope) {
    set(lastSettingsScope, nextScope)
    const current = read(workspaceFilter)
    if (current === ALL_WORKSPACES || current === FOCUSED_WORKSPACE) {
      set(workspaceFilter, nextScope === 'focused' ? FOCUSED_WORKSPACE : ALL_WORKSPACES)
    }
  }
  const nextDensity: DensityMode = snap.settings?.defaultDensity === 'compact' ? 'compact' : 'standard'
  const prevDensity = read(lastSettingsDensity)
  if (prevDensity !== nextDensity) {
    set(lastSettingsDensity, nextDensity)
    if (prevDensity !== null) {
      set(densityMode, nextDensity)
    }
  }
}

function reconcileTransientUi(snap: BoardSnapshot): void {
  const repId = read(replyingId)
  if (repId) {
    const card = snap.cards.find((c) => c.id === repId)
    if (!card || card.bucket === 'done') {
      set(replyingId, null)
      set(replyDraft, '')
      set(replyAutoExpandedId, null)
    }
  }
  const expId = read(expandedId)
  if (expId) {
    const card = snap.cards.find((c) => c.id === expId)
    const trackedAt = read(expandedUpdatedAt)
    if (!card || (trackedAt > 0 && card.updatedAt > 0 && card.updatedAt !== trackedAt)) {
      set(expandedId, null)
      set(expandedUpdatedAt, 0)
      set(expandedText, '')
      set(loadingDetail, false)
      if (read(replyAutoExpandedId) === expId) set(replyAutoExpandedId, null)
    }
  }
  const undo = read(undoBanner)
  if (undo && undo.expiresAt > 0 && Date.now() > undo.expiresAt) {
    clearUndoTimer()
    set(undoBanner, null)
  }

  // If the host switched to another workspace or explicit session, drop stale local focus override.
  const nextFocusKey = `${snap.focusedWorkspaceId || ''}|${snap.focusedWorkspace || ''}|${snap.focusedSessionId || ''}`
  const localId = read(localFocusedCardId)
  if (localId && lastSnapshotFocusKey !== null && nextFocusKey !== lastSnapshotFocusKey) {
    const localCard = snap.cards.find((c) => c.id === localId)
    const hostChangedSession = Boolean(snap.focusedSessionId && normalizeId(snap.focusedSessionId) !== normalizeId(localId))
    const hostChangedWs = Boolean(
      (snap.focusedWorkspaceId || snap.focusedWorkspace) &&
        (!localCard || !cardMatchesWorkspace(localCard, snap.focusedWorkspaceId, snap.focusedWorkspace))
    )
    if (hostChangedSession || hostChangedWs) {
      set(localFocusedCardId, null)
    }
  }
  lastSnapshotFocusKey = nextFocusKey
}

function applySnapshot(snap: BoardSnapshot, options?: { suppressArrivals?: boolean }): void {
  const currentDetails = new Set(snap.cards.map(detailKey))
  for (const key of detailCache.keys()) {
    if (!currentDetails.has(key)) detailCache.delete(key)
  }
  for (let i = detailPrewarmQueue.length - 1; i >= 0; i -= 1) {
    if (!currentDetails.has(detailKey(detailPrewarmQueue[i]))) detailPrewarmQueue.splice(i, 1)
  }

  const suppress = Boolean(options?.suppressArrivals || suppressNextArrivalDetection)
  suppressNextArrivalDetection = false
  const detected = detectBucketArrivals(arrivalBaseline, read(arrivalState), snap.cards, Date.now(), {
    suppress,
    serverArrivals: snap.recentArrivals ?? null
  })
  arrivalBaseline = detected.baseline
  set(arrivalState, detected.state)
  scheduleArrivalCleanup(detected.state)

  set(liveBoard, snap)
  syncSettingsDefaults(snap)
  reconcileTransientUi(snap)
  set(loading, false)
  prewarmDetails(snap.cards)
}

async function fetchBoard(refresh: boolean): Promise<void> {
  if (!read(liveBoard) && !read(persistedBoard)) set(loading, true)
  try {
    const snap = await plugin.request('board.get', { refresh })
    applySnapshot(snap)
    if (refresh) showNotice(null)
  } catch (err) {
    showNotice({ tone: 'danger', text: `刷新失败：${(err as Error).message}` })
    set(loading, false)
  }
}

async function handleComplete(id: string): Promise<void> {
  dismissCardNewHighlight(id)
  setBusy(id, true)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('card.complete', { id })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.ok) {
      showNotice(null)
    } else {
      showNotice({ tone: 'danger', text: res.message || '确认完成失败' })
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `确认完成失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    setBusy(id, false)
  }
}

async function handleSnooze(id: string): Promise<void> {
  dismissCardNewHighlight(id)
  setBusy(id, true)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('card.snooze', { id })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.ok) {
      showNotice(null)
    } else {
      showNotice({ tone: 'warning', text: res.message || '暂缓失败' })
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `暂缓失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    setBusy(id, false)
  }
}

async function handleUnsnooze(id: string): Promise<void> {
  dismissCardNewHighlight(id)
  setBusy(id, true)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('card.unsnooze', { id })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.ok) {
      showNotice(null)
    } else {
      showNotice({ tone: 'danger', text: res.message || '唤醒失败' })
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `唤醒失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    setBusy(id, false)
  }
}

async function handleReopen(id: string): Promise<void> {
  dismissCardNewHighlight(id)
  setBusy(id, true)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('card.reopen', { id })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.ok) {
      showNotice(null)
    } else {
      showNotice({ tone: 'danger', text: res.message || '移回待审失败' })
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `移回待审失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    setBusy(id, false)
  }
}

async function handleClearNonBlocking(cards: readonly ReviewCard[]): Promise<void> {
  const sessionIds = cards.map((c) => c.id)
  if (sessionIds.length === 0) return
  set(batchBusy, true)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('board.clearNonBlocking', { sessionIds })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.ok && res.batchId && (res.clearedCount ?? 0) > 0) {
      clearUndoTimer()
      const banner: UndoBannerState = {
        batchId: res.batchId,
        clearedCount: res.clearedCount ?? 0,
        skippedDecisionCount: res.skippedDecisionCount ?? 0,
        expiresAt: res.expiresAt ?? Date.now() + UNDO_BANNER_AUTO_HIDE_MS
      }
      set(undoBanner, banner)
      showNotice(null)
      undoHideTimer = setTimeout(() => {
        undoHideTimer = null
        const cur = read(undoBanner)
        if (cur?.batchId === banner.batchId) {
          set(undoBanner, null)
        }
      }, UNDO_BANNER_AUTO_HIDE_MS)
    } else if (res.message) {
      showNotice({ tone: 'neutral', text: res.message })
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `批量清空失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    set(batchBusy, false)
  }
}

async function handleUndoClear(batchId: string): Promise<void> {
  set(batchBusy, true)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('board.undoClear', { batchId })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    clearUndoTimer()
    set(undoBanner, null)
    if (!res.ok) {
      showNotice({ tone: 'warning', text: res.message || '撤销失败' })
    } else {
      showNotice(null)
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `撤销失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    set(batchBusy, false)
  }
}

async function handleOpen(id: string): Promise<void> {
  dismissCardNewHighlight(id)
  set(localFocusedCardId, id)
  setBusy(id, true)
  try {
    const res = await plugin.request('card.open', { id })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.message) {
      showNotice({ tone: res.ok ? 'neutral' : 'warning', text: res.message })
    } else if (res.ok) {
      showNotice(null)
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `打开工作区失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleToggleDetail(card: ReviewCard): Promise<void> {
  dismissCardNewHighlight(card.id)
  if (read(expandedId) === card.id) {
    if (read(replyingId) === card.id) return
    detailSeq += 1
    set(expandedId, null)
    set(expandedUpdatedAt, 0)
    set(expandedText, '')
    set(loadingDetail, false)
    return
  }
  const reqId = ++detailSeq
  set(expandedId, card.id)
  set(expandedUpdatedAt, card.updatedAt)
  set(expandedText, card.replyPreview)
  const cached = detailCache.get(detailKey(card))
  if (cached !== undefined) {
    set(expandedText, cached)
    set(loadingDetail, false)
    return
  }
  set(loadingDetail, true)
  try {
    const text = await loadDetail(card)
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, text)
    }
  } catch (err) {
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, `读取失败：${(err as Error).message}`)
    }
  } finally {
    if (detailSeq === reqId) {
      set(loadingDetail, false)
    }
  }
}

function closeReply(id: string): void {
  set(replyingId, null)
  set(replyDraft, '')
  if (read(replyAutoExpandedId) === id) {
    if (read(expandedId) === id) {
      detailSeq += 1
      set(expandedId, null)
      set(expandedUpdatedAt, 0)
      set(expandedText, '')
      set(loadingDetail, false)
    }
    set(replyAutoExpandedId, null)
  }
}

async function handleSendReply(id: string): Promise<void> {
  const text = read(replyDraft).trim()
  if (!text) return
  dismissCardNewHighlight(id)
  setBusy(id, true)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('card.reply', { id, text })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.ok) {
      closeReply(id)
      showNotice(null)
    } else {
      showNotice({ tone: 'danger', text: res.message || '发送回复失败' })
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `发送回复失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    setBusy(id, false)
  }
}

async function handleAnswerItem(card: ReviewCard, answer: string, submitKey: string): Promise<void> {
  const text = (answer || '').trim()
  if (!text) return
  dismissCardNewHighlight(card.id)
  setBusy(card.id, true)
  set(submittingItemOption, submitKey)
  try {
    suppressNextArrivalDetection = true
    const res = await plugin.request('item.answer', { id: card.id, answer: text })
    if (res.snapshot) applySnapshot(res.snapshot, { suppressArrivals: true })
    if (res.ok) {
      if (read(replyingId) === card.id) {
        set(replyingId, null)
        set(replyDraft, '')
      }
      showNotice({
        tone: 'success',
        text: res.message || `已将拍板回复发给 ${card.botName || card.workspace}`
      })
    } else {
      showNotice({ tone: 'danger', text: res.message || '提交拍板回答失败' })
    }
  } catch (err) {
    showNotice({ tone: 'danger', text: `提交拍板回答失败：${(err as Error).message}` })
  } finally {
    suppressNextArrivalDetection = false
    set(submittingItemOption, null)
    setBusy(card.id, false)
  }
}

export function setup(ctx: PanelContext): void {
  detailCache.clear()
  detailRequests.clear()
  detailPrewarmQueue.length = 0
  activeDetailPrewarms = 0
  arrivalBaseline = null
  lastSnapshotFocusKey = null
  suppressNextArrivalDetection = false
  clearArrivalExpiryTimer()
  const pReplyId = read(previewReplyId)
  const pDetail = read(previewDetailText)
  set(arrivalState, EMPTY_ARRIVALS)
  set(localFocusedCardId, null)
  set(submittingItemOption, null)
  set(itemContextExpandedIds, {})
  set(replyingId, pReplyId)
  set(replyDraft, '')
  set(expandedId, pReplyId)
  set(expandedUpdatedAt, 0)
  set(expandedText, pReplyId ? pDetail : '')
  set(loadingDetail, false)
  set(replyAutoExpandedId, pReplyId)
  set(showAllDone, false)

  panelVisibleAtom = ctx.visible
  lastReportedVisible = read(ctx.visible)
  ctx.subscriptions.push(
    plugin.on('board.changed', (snap) => {
      applySnapshot(snap)
    }),
    {
      dispose() {
        clearUndoTimer()
        clearNoticeTimer()
        clearArrivalExpiryTimer()
        panelVisibleAtom = null
        lastReportedVisible = null
      }
    }
  )
  // Stale-While-Revalidate: never block first paint on CLI (`refresh: false`).
  void fetchBoard(false)
}

function MessagePreview({
  card,
  density,
  isExpanded,
  isLoading,
  text,
  preview,
  showToggle = true,
  surface = 'muted'
}: {
  card: ReviewCard
  density: DensityMode
  isExpanded: boolean
  isLoading: boolean
  text: string
  preview: string
  showToggle?: boolean
  surface?: 'muted' | 'card'
}) {
  const isCompact = density === 'compact'
  const long = shouldShowDetailToggle(preview, density, isExpanded)
  const presentation = isExpanded
    ? detailPresentation(preview, text || preview, isLoading)
    : { mode: 'preview' as const, text: preview }
  return (
    <Box direction="column" gap="xs" paddingX="sm" paddingY="xs" background={surface} radius="sm">
      {isExpanded && presentation.mode === 'full' ? (
        <Box maxHeight={220} scroll="y">
          <Markdown content={presentation.text} />
        </Box>
      ) : (
        <Text size="xs" muted truncate={isCompact}>
          {isCompact ? compactSnippet(presentation.text, 76) : presentation.text}
        </Text>
      )}
      {long && showToggle ? (
        <Row justify="end">
          <Button
            size="xs"
            variant="ghost"
            disabled={isLoading}
            onPress={() => handleToggleDetail(card)}
          >
            {isLoading ? '展开中…' : isExpanded ? '收起全文' : '展开全文'}
          </Button>
        </Row>
      ) : null}
    </Box>
  )
}

function NeedsYouCardView({
  card,
  density,
  isCurrent,
  isNew
}: {
  card: ReviewCard
  density: DensityMode
  isCurrent: boolean
  isNew: boolean
}) {
  const isBusy = Boolean(read(busyIds)[card.id]) || read(batchBusy)
  const submittingKey = read(submittingItemOption)
  const isReplying = read(replyingId) === card.id
  const draft = read(replyDraft)
  const isCompact = density === 'compact'
  const contextText = (card.itemContext || '').trim()
  const contextExpanded = Boolean(read(itemContextExpandedIds)[card.id])
  const contextThreshold = isCompact ? 88 : 160
  const contextLong = Boolean(contextText && (contextText.includes('\n') || contextText.length > contextThreshold))
  const questions = card.itemQuestions ?? []
  const displayTime = card.reviewSinceAt ?? card.updatedAt

  return (
    <Box
      direction="column"
      gap="xs"
      paddingX="sm"
      paddingY={isCompact ? 'xs' : 'sm'}
      border="danger"
      radius="md"
      background={isCurrent ? 'success' : 'card'}
    >
      <Row justify="between" align="center" gap="xs">
        <Row align="center" gap="xs">
          <Badge tone="danger">需你拍板</Badge>
          {card.itemNumber ? (
            <Text size="xs" weight="semibold" tone="danger">
              {`#${card.itemNumber}`}
            </Text>
          ) : null}
          <Text size="xs" muted truncate>
            {card.botName || card.workspace}
          </Text>
        </Row>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          {isCurrent ? <Badge tone="success">当前</Badge> : null}
          {isNew ? <Badge tone="warning">新</Badge> : null}
          {displayTime > 0 ? (
            <Text size="xs" muted>
              <RelativeTime at={displayTime} format="short" muted />
            </Text>
          ) : null}
        </Box>
      </Row>

      <Text weight="semibold" size="sm">
        {card.title}
      </Text>

      {contextText ? (
        <Box
          direction="column"
          gap="xs"
          paddingX="sm"
          paddingY="xs"
          background={isCurrent ? 'card' : 'muted'}
          radius="sm"
        >
          {contextExpanded ? (
            <Box maxHeight={200} scroll="y">
              <Markdown content={contextText} />
            </Box>
          ) : (
            <Text size="xs" muted>
              {compactSnippet(contextText, contextThreshold)}
            </Text>
          )}
          {contextLong ? (
            <Row justify="end">
              <Button
                size="xs"
                variant="ghost"
                onPress={() =>
                  update(itemContextExpandedIds, (prev) => ({ ...prev, [card.id]: !prev[card.id] }))
                }
              >
                {contextExpanded ? '收起背景' : '展开背景'}
              </Button>
            </Row>
          ) : null}
        </Box>
      ) : null}

      {questions.length > 0 ? (
        <Stack gap="xs">
          {questions.map((q, qIdx) => (
            <Stack key={`${card.id}-q-${qIdx}`} gap="xs">
              <Text size="xs" weight="semibold">
                {q.prompt}
              </Text>
              {q.options.length > 0 ? (
                <Stack gap="xs" align="stretch">
                  {q.options.map((opt, optIdx) => {
                    const isRec = q.recommended === optIdx
                    const key = `${card.id}:${qIdx}:${optIdx}`
                    const isSubmittingThis = submittingKey === key
                    return (
                      <Stack key={key} gap="none" align="stretch">
                        <Button
                          size="sm"
                          variant={isRec ? 'solid' : 'outline'}
                          tone={isRec ? 'success' : 'neutral'}
                          tooltip={opt.detail}
                          disabled={isBusy}
                          onPress={() => handleAnswerItem(card, opt.label, key)}
                        >
                          {isSubmittingThis ? '提交中…' : isRec ? `${opt.label}（推荐）` : opt.label}
                        </Button>
                        {!isCompact && opt.detail ? (
                          <Text size="xs" muted>
                            {opt.detail}
                          </Text>
                        ) : null}
                      </Stack>
                    )
                  })}
                </Stack>
              ) : null}
            </Stack>
          ))}
        </Stack>
      ) : card.replyPreview ? (
        <Text size="xs" weight="medium">
          {card.replyPreview}
        </Text>
      ) : null}

      <Box columns={2} gap="xs">
        <Button
          size="sm"
          variant={isReplying ? 'solid' : 'outline'}
          tone={isReplying ? 'accent' : 'neutral'}
          disabled={isBusy}
          onPress={() => {
            dismissCardNewHighlight(card.id)
            if (isReplying) {
              set(replyingId, null)
              set(replyDraft, '')
            } else {
              set(replyingId, card.id)
              set(replyDraft, '')
            }
          }}
        >
          {isReplying ? '收起回复' : '自定义回复'}
        </Button>
        <Button size="sm" variant="outline" disabled={isBusy} onPress={() => handleOpen(card.id)}>
          查看
        </Button>
      </Box>

      {isReplying ? (
        <Box
          direction="column"
          gap="xs"
          padding="xs"
          background={isCurrent ? 'card' : 'muted'}
          radius="sm"
        >
          <Textarea
            label="自定义拍板回复"
            labelHidden
            rows={3}
            placeholder="输入你的拍板决定或补充说明..."
            value={draft}
            disabled={isBusy}
            onChange={(val) => set(replyDraft, val)}
            onSubmit={() => handleAnswerItem(card, draft, `${card.id}:custom`)}
          />
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" muted>
              Cmd+Enter 发送
            </Text>
            <Row gap="xs" align="center">
              <Button
                size="xs"
                variant="ghost"
                disabled={isBusy}
                onPress={() => {
                  set(replyingId, null)
                  set(replyDraft, '')
                }}
              >
                取消
              </Button>
              <Button
                size="xs"
                tone="success"
                variant="solid"
                disabled={isBusy || !draft.trim()}
                onPress={() => handleAnswerItem(card, draft, `${card.id}:custom`)}
              >
                {submittingKey === `${card.id}:custom` ? '提交中…' : '提交回答'}
              </Button>
            </Row>
          </Row>
        </Box>
      ) : null}
    </Box>
  )
}

function ReviewCardView({
  card,
  density,
  showLastReply,
  isCurrent,
  isNew
}: {
  card: ReviewCard
  density: DensityMode
  showLastReply: boolean
  isCurrent: boolean
  isNew: boolean
}) {
  const isBusy = Boolean(read(busyIds)[card.id]) || read(batchBusy)
  const isReplying = read(replyingId) === card.id
  const isExpanded = read(expandedId) === card.id
  const detail = read(expandedText)
  const detailLoading = isExpanded && read(loadingDetail)
  const draft = read(replyDraft)
  const isCompact = density === 'compact'
  const displayTime = card.reviewSinceAt ?? card.updatedAt
  const cleanPrompt = cleanCardPrompt(card.promptPreview)
  const showDetailToggle = showLastReply && shouldShowDetailToggle(card.replyPreview, density, isExpanded)
  const cardBorder = card.needsDecision ? 'danger' : isCurrent ? 'success' : isNew ? 'warning' : true
  const cardBackground = isCurrent ? 'success' : 'card'

  return (
    <Box
      direction="column"
      gap="xs"
      paddingX="sm"
      paddingY={isCompact ? 'xs' : 'sm'}
      border={cardBorder}
      radius="md"
      background={cardBackground}
    >
      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text weight="semibold" size="sm" truncate>
            {card.title}
          </Text>
        </Box>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          {card.needsDecision ? <Badge tone="danger">需拍板</Badge> : null}
          {isCurrent ? <Badge tone="success">当前</Badge> : null}
          {isNew && !card.needsDecision ? <Badge tone="warning">新</Badge> : null}
          {displayTime > 0 ? (
            <Text size="xs" muted>
              <RelativeTime at={displayTime} format="short" muted />
            </Text>
          ) : null}
        </Box>
      </Row>

      <Row justify="between" align="center" gap="xs">
        <Text size="xs" muted truncate>
          {cardSourceLabel(card)} · {agentLabel(card.agent)}
          {card.isHomeChat ? ' · 主窗' : ''}
        </Text>
        {isNew && card.needsDecision ? <Badge tone="warning">新</Badge> : null}
      </Row>

      {!isCompact && cleanPrompt ? (
        <Text size="xs" muted truncate>
          问：{cleanPrompt}
        </Text>
      ) : null}

      {showLastReply && (isExpanded || card.replyPreview) ? (
        <MessagePreview
          card={card}
          density={density}
          isExpanded={isExpanded}
          isLoading={detailLoading}
          text={detail}
          preview={card.replyPreview}
          showToggle={showDetailToggle && !isReplying}
          surface={isCurrent ? 'card' : 'muted'}
        />
      ) : null}

      <Row align="center" gap="xs">
        <Box columns={card.kind === 'chat' ? 3 : 2} gap="xs" grow>
          {card.needsDecision ? (
            <Button size="sm" tone="danger" variant="solid" disabled={isBusy} onPress={() => handleOpen(card.id)}>
              去处理
            </Button>
          ) : (
            <Button
              size="sm"
              tone="success"
              variant="solid"
              icon="check"
              disabled={isBusy}
              onPress={() => handleComplete(card.id)}
            >
              完成
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={isBusy} onPress={() => handleOpen(card.id)}>
            查看
          </Button>
          {card.kind === 'chat' ? (
            <Button
              size="sm"
              variant={isReplying ? 'solid' : 'outline'}
              tone={isReplying ? 'accent' : 'neutral'}
              disabled={isBusy}
              onPress={() => {
                dismissCardNewHighlight(card.id)
                if (isReplying) {
                  closeReply(card.id)
                } else {
                  set(replyingId, card.id)
                  set(replyDraft, '')
                  if (showLastReply && read(expandedId) !== card.id) {
                    set(replyAutoExpandedId, card.id)
                    void handleToggleDetail(card)
                  } else {
                    set(replyAutoExpandedId, null)
                  }
                }
              }}
            >
              回复
            </Button>
          ) : null}
        </Box>
        <Box shrink={false}>
          <IconButton
            icon="pause"
            label="暂缓"
            tooltip={card.needsDecision ? '需拍板项请先处理或回复' : '暂缓此对话（收到新回复或到期自动唤醒）'}
            size="sm"
            variant="ghost"
            disabled={isBusy || card.needsDecision}
            onPress={() => handleSnooze(card.id)}
          />
        </Box>
      </Row>

      {isReplying ? (
        <Box direction="column" gap="xs" padding="xs" background="muted" radius="sm">
          <Textarea
            label="快捷回复"
            labelHidden
            rows={3}
            placeholder="输入回复内容..."
            value={draft}
            disabled={isBusy}
            onChange={(val) => set(replyDraft, val)}
            onSubmit={() => handleSendReply(card.id)}
          />
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" muted>
              Cmd+Enter 发送
            </Text>
            <Row gap="xs" align="center">
              <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => closeReply(card.id)}>
                取消
              </Button>
              <Button
                size="xs"
                tone="accent"
                variant="solid"
                disabled={isBusy || !draft.trim()}
                onPress={() => handleSendReply(card.id)}
              >
                发送
              </Button>
            </Row>
          </Row>
        </Box>
      ) : null}
    </Box>
  )
}

function WorkingCardView({
  card,
  density,
  isCurrent,
  isNew,
  isSubtask = false,
  treeConnector = null
}: {
  card: ReviewCard
  density: DensityMode
  isCurrent: boolean
  isNew: boolean
  isSubtask?: boolean
  treeConnector?: 'branch' | 'last' | null
}) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const isWaitingChildren = card.activeChildCount > 0 && card.rawState !== 'working'
  const statusLabel = isSubtask
    ? '子任务'
    : isWaitingChildren
      ? `等 ${card.activeChildCount} 子任务`
      : card.waitingForChildren && card.rawState !== 'working'
        ? '子任务收尾'
        : card.activeChildCount > 0
          ? `运行中 · ${card.activeChildCount}子`
          : '运行中'
  const statusTone = isSubtask
    ? 'accent'
    : isWaitingChildren || card.waitingForChildren
      ? 'warning'
      : 'neutral'
  const activeAt = card.workingSinceAt && card.workingSinceAt > 0 ? card.workingSinceAt : card.updatedAt
  const cleanPrompt = cleanCardPrompt(card.promptPreview)
  const progressText = cleanPrompt || (card.replyPreview || '').trim()
  const isExpanded = read(expandedId) === card.id
  const isLoading = isExpanded && read(loadingDetail)
  const repoSuffix = !card.isBotChat && card.repo && card.repo !== card.workspace ? ` · ${card.repo}` : ''
  const cardBorder = isCurrent ? 'success' : isNew ? 'warning' : true
  const cardBackground = isCurrent ? 'success' : isSubtask ? 'muted' : 'card'

  const childIds = card.childSessionIds ?? []
  const primaryChildId = childIds[0]
  const parentId = card.parentSessionId
  const hasChild = Boolean(primaryChildId)
  const hasParent = Boolean(parentId)
  const navColumns: 1 | 2 | 3 = hasChild && hasParent ? 3 : hasChild || hasParent ? 2 : 1
  const selfBusy = isBusy || Boolean(primaryChildId && read(busyIds)[primaryChildId]) || Boolean(parentId && read(busyIds)[parentId])
  const selfButtonLabel =
    navColumns === 1
      ? isCurrent
        ? '当前窗口 · 查看进度'
        : '查看进度'
      : navColumns === 3
        ? isCurrent
          ? '当前'
          : '进度'
        : isCurrent
          ? '当前窗口'
          : '查看进度'
  const childButtonLabel = childIds.length > 1 ? `看子任务 (${childIds.length})` : '看子任务'

  const cardBody = (
    <Box
      direction="column"
      gap="xs"
      grow={isSubtask}
      minWidth={0}
      paddingX="sm"
      paddingY={density === 'compact' ? 'xs' : 'sm'}
      border={cardBorder}
      radius="md"
      background={cardBackground}
    >
      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text weight={isSubtask ? 'medium' : 'semibold'} size="sm" truncate>
            {card.title}
          </Text>
        </Box>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          {isCurrent ? <Badge tone="success">当前</Badge> : null}
          {isNew ? <Badge tone="warning">新</Badge> : null}
          <Badge tone={statusTone}>{statusLabel}</Badge>
        </Box>
      </Row>

      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text size="xs" muted truncate>
            {cardSourceLabel(card)} · {agentLabel(card.agent)}
            {repoSuffix}
          </Text>
        </Box>
        {activeAt > 0 ? (
          <Box shrink={false}>
            <Text size="xs" muted>
              已运行 <RelativeTime at={activeAt} format="duration" muted />
            </Text>
          </Box>
        ) : null}
      </Row>

      {progressText ? (
        <MessagePreview
          card={card}
          density={density}
          isExpanded={isExpanded}
          isLoading={isLoading}
          text={read(expandedText) || progressText}
          preview={cleanPrompt ? `任务：${cleanPrompt}` : progressText}
          showToggle={Boolean(card.replyPreview) && shouldShowDetailToggle(progressText, density, isExpanded)}
          surface={isCurrent || isSubtask ? 'card' : 'muted'}
        />
      ) : null}

      <Box columns={navColumns} gap="xs">
        <Button
          size="sm"
          variant={isCurrent ? 'solid' : 'outline'}
          tone={isCurrent ? 'success' : 'neutral'}
          icon={navColumns === 1 ? 'open-external' : undefined}
          disabled={selfBusy}
          onPress={() => handleOpen(card.id)}
        >
          {selfButtonLabel}
        </Button>
        {hasChild && primaryChildId ? (
          <Button
            size="sm"
            variant="outline"
            tone="neutral"
            tooltip={
              childIds.length > 1
                ? `跳转到最新活跃的子任务窗口（共 ${childIds.length} 个关联子任务）`
                : '跳转到该对话派发的子任务窗口'
            }
            disabled={selfBusy}
            onPress={() => handleOpen(primaryChildId)}
          >
            {childButtonLabel}
          </Button>
        ) : null}
        {hasParent && parentId ? (
          <Button
            size="sm"
            variant="outline"
            tone="neutral"
            tooltip={card.parentSessionTitle ? `跳回上游：${card.parentSessionTitle}` : '跳回派发该子任务的上游对话'}
            disabled={selfBusy}
            onPress={() => handleOpen(parentId)}
          >
            回上游
          </Button>
        ) : null}
      </Box>
    </Box>
  )

  if (!isSubtask) return cardBody

  return (
    <Box direction="row" gap="xs" align="stretch">
      <Box width={14} shrink={false} align="center" justify="start" paddingY="sm">
        <Text size="xs" muted>
          {treeConnector === 'branch' ? '├' : '└'}
        </Text>
      </Box>
      {cardBody}
    </Box>
  )
}

function SnoozedCardView({
  card,
  density,
  isCurrent
}: {
  card: ReviewCard
  density: DensityMode
  isCurrent: boolean
}) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const isExpanded = read(expandedId) === card.id
  const isLoading = isExpanded && read(loadingDetail)

  return (
    <Box
      direction="column"
      gap="xs"
      paddingX="sm"
      paddingY={density === 'compact' ? 'xs' : 'sm'}
      border={isCurrent ? 'success' : true}
      radius="md"
      background={isCurrent ? 'success' : 'muted'}
    >
      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text weight="medium" size="sm" truncate>
            {card.title}
          </Text>
        </Box>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          {isCurrent ? <Badge tone="success">当前</Badge> : null}
          <Badge tone="neutral">{formatSnoozeLabel(card)}</Badge>
        </Box>
      </Row>

      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text size="xs" muted truncate>
            {cardSourceLabel(card)} · {agentLabel(card.agent)}
          </Text>
        </Box>
        {card.updatedAt > 0 ? (
          <Box shrink={false}>
            <Text size="xs" muted>
              <RelativeTime at={card.updatedAt} format="short" muted />
            </Text>
          </Box>
        ) : null}
      </Row>

      {card.replyPreview ? (
        <MessagePreview
          card={card}
          density={density}
          isExpanded={isExpanded}
          isLoading={isLoading}
          text={read(expandedText)}
          preview={card.replyPreview}
          surface="card"
        />
      ) : null}

      <Row align="center" gap="xs">
        <Box columns={2} gap="xs" grow>
          <Button
            size="sm"
            tone="accent"
            variant="solid"
            icon="play"
            disabled={isBusy}
            onPress={() => handleUnsnooze(card.id)}
          >
            恢复待审
          </Button>
          <Button size="sm" variant="outline" disabled={isBusy} onPress={() => handleOpen(card.id)}>
            查看
          </Button>
        </Box>
        <Box shrink={false}>
          <IconButton
            icon="check"
            label="完成"
            tooltip="直接归档为已完成"
            size="sm"
            variant="ghost"
            disabled={isBusy}
            onPress={() => handleComplete(card.id)}
          />
        </Box>
      </Row>
    </Box>
  )
}

function DoneCardView({
  card,
  density,
  isCurrent
}: {
  card: ReviewCard
  density: DensityMode
  isCurrent: boolean
}) {
  const isBusy = Boolean(read(busyIds)[card.id])
  const isExpanded = read(expandedId) === card.id
  const isLoading = isExpanded && read(loadingDetail)
  const doneTime = card.completedAt && card.completedAt > 0 ? card.completedAt : card.updatedAt

  return (
    <Box
      direction="column"
      gap="xs"
      paddingX="sm"
      paddingY="xs"
      border={isCurrent ? 'success' : true}
      radius="md"
      background={isCurrent ? 'success' : 'card'}
    >
      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text size="sm" weight="medium" truncate>
            {card.title}
          </Text>
        </Box>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          {isCurrent ? <Badge tone="success">当前</Badge> : null}
          {doneTime > 0 ? (
            <Text size="xs" muted>
              <RelativeTime at={doneTime} format="short" muted />
            </Text>
          ) : null}
        </Box>
      </Row>

      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text size="xs" muted truncate>
            {cardSourceLabel(card)} · {agentLabel(card.agent)}
          </Text>
        </Box>
        <Box direction="row" align="center" gap="xs" shrink={false}>
          <Button size="xs" variant="outline" disabled={isBusy} onPress={() => handleOpen(card.id)}>
            查看
          </Button>
          <IconButton
            icon="refresh"
            label="移回待审"
            tooltip="移回待审列表"
            size="xs"
            variant="ghost"
            disabled={isBusy}
            onPress={() => handleReopen(card.id)}
          />
        </Box>
      </Row>

      {card.replyPreview ? (
        <MessagePreview
          card={card}
          density={density}
          isExpanded={isExpanded}
          isLoading={isLoading}
          text={read(expandedText)}
          preview={card.replyPreview}
          surface={isCurrent ? 'card' : 'muted'}
        />
      ) : null}
    </Box>
  )
}

export default function Panel() {
  if (panelVisibleAtom) {
    const isVis = read(panelVisibleAtom)
    if (lastReportedVisible !== null && isVis !== lastReportedVisible) {
      lastReportedVisible = isVis
      queueMicrotask(() => {
        void plugin.request('panel.visibility', { visible: isVis }).catch(() => undefined)
      })
    }
  }
  const snap = read(liveBoard) ?? read(persistedBoard)
  const isLoading = read(loading)
  const tab = read(activeTab)
  const density = read(densityMode)
  const selectedWs = read(workspaceFilter)
  const query = read(searchQuery)
  const undo = read(undoBanner)
  const msg = read(notice)
  const isBatchBusy = read(batchBusy)
  const arrivals = read(arrivalState)
  const localFocused = read(localFocusedCardId)
  const expandAllDone = read(showAllDone)

  if (isLoading && !snap) {
    return (
      <Stack gap="sm">
        <Row gap="sm" align="center">
          <Spinner label="加载审查看板" />
          <Text size="xs" muted>
            正在同步各工作区对话...
          </Text>
        </Row>
      </Stack>
    )
  }

  const data: BoardSnapshot = snap ?? {
    cards: [],
    workspaces: [],
    focusedWorkspace: null,
    focusedWorkspaceId: null,
    focusedSessionId: null,
    recentArrivals: null,
    settings: {
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, needsDecision: 0, working: 0, snoozed: 0, done: 0 },
    revision: 0,
    refreshedAt: 0,
    error: null
  }

  const wsOptions = [
    { value: ALL_WORKSPACES, label: '全部工作区' },
    {
      value: FOCUSED_WORKSPACE,
      label: data.focusedWorkspace ? `当前：${data.focusedWorkspace}` : '跟随当前'
    },
    ...data.workspaces.map((w) => {
      const stats: string[] = []
      if (w.reviewCount > 0) stats.push(`审${w.reviewCount}`)
      if (w.workingCount > 0) stats.push(`跑${w.workingCount}`)
      if (w.snoozedCount > 0) stats.push(`缓${w.snoozedCount}`)
      const suffix = stats.length > 0 ? ` (${stats.join('/')})` : ''
      return { value: w.name, label: `${w.name}${suffix}` }
    })
  ]

  const validFilter = wsOptions.some((o) => o.value === selectedWs) ? selectedWs : ALL_WORKSPACES
  const effectiveWorkspace =
    validFilter === FOCUSED_WORKSPACE
      ? data.focusedWorkspace
      : validFilter === ALL_WORKSPACES
        ? null
        : validFilter

  const wsFilteredCards = effectiveWorkspace
    ? data.cards.filter((c) => c.workspace === effectiveWorkspace)
    : data.cards

  const cleanQuery = query.trim().toLowerCase()
  const visibleCards = cleanQuery
    ? wsFilteredCards.filter((c) => {
        const questionHay = (c.itemQuestions || []).map((q) => q.prompt).join(' ')
        const hay =
          `${c.title} ${c.itemNumber ? `#${c.itemNumber}` : ''} ${c.workspace} ${c.botName || ''} ${c.agent} ${c.replyPreview} ${c.itemContext || ''} ${questionHay}`.toLowerCase()
        return hay.includes(cleanQuery)
      })
    : wsFilteredCards

  const reviewCards = visibleCards.filter((c) => c.bucket === 'review')
  const workingCards = visibleCards.filter((c) => c.bucket === 'working')
  const snoozedCards = visibleCards.filter((c) => c.bucket === 'snoozed')
  const doneCards = visibleCards.filter((c) => c.bucket === 'done')
  const nonBlockingReviewCards = reviewCards.filter((c) => !c.needsDecision)
  const decisionCount = reviewCards.length - nonBlockingReviewCards.length

  const currentCardId = resolveCurrentCardId(data.cards, {
    focusedSessionId: data.focusedSessionId,
    focusedWorkspaceId: data.focusedWorkspaceId,
    focusedWorkspace: data.focusedWorkspace,
    localFocusedCardId: localFocused
  })

  const nowMs = Date.now()
  const effectiveArrivals = pruneArrivalHighlights(
    arrivals,
    nowMs,
    new Set(data.cards.filter((c) => c.bucket === 'review').map((c) => c.id)),
    new Set(data.cards.filter((c) => c.bucket === 'working').map((c) => c.id))
  )
  // Also honor snapshot.recentArrivals on static replay frames (e.g. `orca plugin shot --scenario`).
  const replayReviewIds = new Set(Object.keys(effectiveArrivals.reviewNewIds))
  const replayWorkingIds = new Set(Object.keys(effectiveArrivals.workingNewIds))
  if (data.recentArrivals && (data.recentArrivals.expiresAt === 0 || data.recentArrivals.expiresAt > nowMs)) {
    for (const id of data.recentArrivals.reviewIds) replayReviewIds.add(id)
    for (const id of data.recentArrivals.workingIds) replayWorkingIds.add(id)
  }

  const activeUndo = undo && (undo.expiresAt === 0 || Date.now() <= undo.expiresAt) ? undo : null
  const renderedDoneCards = expandAllDone ? doneCards : doneCards.slice(0, DONE_INITIAL_LIMIT)
  const hiddenDoneCount = Math.max(0, doneCards.length - renderedDoneCards.length)
  const hasBottomToast = Boolean(data.error || activeUndo || msg)

  return (
    <Box direction="column" gap="sm" height="100%" minHeight={0}>
      <Box direction="column" gap="sm" shrink={false}>
        <Row justify="between" align="center" gap="xs">
          <Row gap="xs" align="center">
            {decisionCount > 0 ? (
              <Badge tone="danger">拍板 {decisionCount}</Badge>
            ) : reviewCards.length > 0 ? (
              <Badge tone="warning">待审 {reviewCards.length}</Badge>
            ) : workingCards.length > 0 ? (
              <Badge tone="neutral">运行 {workingCards.length}</Badge>
            ) : (
              <Badge tone="success">已清零</Badge>
            )}
            {decisionCount > 0 && reviewCards.length > decisionCount ? (
              <Badge tone="warning">待审 {reviewCards.length}</Badge>
            ) : null}
            {workingCards.length > 0 && (decisionCount > 0 || reviewCards.length > 0) ? (
              <Badge tone="neutral">运行 {workingCards.length}</Badge>
            ) : null}
          </Row>
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="ghost"
              tooltip="切换紧凑态与标准态密度"
              onPress={() => set(densityMode, density === 'compact' ? 'standard' : 'compact')}
            >
              {density === 'compact' ? '紧凑' : '标准'}
            </Button>
            <IconButton
              icon="refresh"
              label="刷新看板"
              tooltip="立即重新同步对话状态"
              size="xs"
              variant="ghost"
              onPress={() => fetchBoard(true)}
            />
          </Row>
        </Row>

        <Box direction="row" gap="xs" align="center">
          <Box width="58%" minWidth={0}>
            <Input
              label="搜索对话"
              labelHidden
              type="search"
              placeholder="搜索议题、Bot…"
              value={query}
              onChange={(val) => set(searchQuery, val)}
            />
          </Box>
          <Box width="42%" minWidth={0}>
            <Select
              label="筛选工作区"
              labelHidden
              value={validFilter}
              options={wsOptions}
              onChange={(val) => {
                set(workspaceFilter, val)
                showNotice(null)
              }}
            />
          </Box>
        </Box>
      </Box>

      <Box direction="column" grow minHeight={0} scroll="y">
        <Tabs
          label="审查分栏"
          value={tab}
          onChange={(val) => {
            if (val === 'review' || val === 'working' || val === 'snoozed' || val === 'done') {
              set(activeTab, val)
              if (val === 'review') dismissArrivalBanner('review')
              if (val === 'working') dismissArrivalBanner('working')
            }
          }}
        >
        <Tab value="review" label={`待审 ${reviewCards.length}`}>
          <Stack gap="xs">
            {nonBlockingReviewCards.length > 0 ? (
              <Row justify="between" align="center" gap="xs">
                <Text size="xs" muted>
                  {decisionCount > 0
                    ? `需拍板 ${decisionCount} · 可批量清 ${nonBlockingReviewCards.length}`
                    : `共 ${reviewCards.length} 条待你审查`}
                </Text>
                <Button
                  size="xs"
                  variant="outline"
                  icon="check"
                  disabled={isBatchBusy}
                  tooltip="一键归档当前列表所有非阻塞待审项，自动跳过需拍板项并支持撤销"
                  onPress={() => handleClearNonBlocking(reviewCards)}
                >
                  {`清空非阻塞 (${nonBlockingReviewCards.length})`}
                </Button>
              </Row>
            ) : null}

            {reviewCards.length === 0 ? (
              <EmptyState
                icon="check"
                title={
                  cleanQuery
                    ? '未匹配到待审对话'
                    : effectiveWorkspace
                      ? `「${effectiveWorkspace}」暂无待审`
                      : '收件箱已清零'
                }
                description={
                  effectiveWorkspace && data.counts.review > 0
                    ? `其他工作区还有 ${data.counts.review} 条待审对话。`
                    : '有新回复或需要拍板时，对话会自动停在这里等你处理。'
                }
              >
                {effectiveWorkspace && data.counts.review > 0 ? (
                  <Button size="sm" variant="outline" onPress={() => set(workspaceFilter, ALL_WORKSPACES)}>
                    {`查看全部工作区（${data.counts.review}）`}
                  </Button>
                ) : null}
              </EmptyState>
            ) : (
              <Stack gap="xs">
                {reviewCards.map((card) =>
                  card.kind === 'item' ? (
                    <NeedsYouCardView
                      key={card.id}
                      card={card}
                      density={density}
                      isCurrent={currentCardId === card.id}
                      isNew={replayReviewIds.has(card.id)}
                    />
                  ) : (
                    <ReviewCardView
                      key={card.id}
                      card={card}
                      density={density}
                      showLastReply={data.settings.showLastReply}
                      isCurrent={currentCardId === card.id}
                      isNew={replayReviewIds.has(card.id)}
                    />
                  )
                )}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="working" label={`进行中 ${workingCards.length}`}>
          <Stack gap="xs">
            {workingCards.length > 0 ? (
              <Row justify="between" align="center" gap="xs">
                <Text size="xs" muted>
                  {`共 ${workingCards.length} 条正在执行`}
                </Text>
                {workingCards.some((c) => c.activeChildCount > 0 || c.waitingForChildren) ? (
                  <Text size="xs" muted>
                    含子任务协作
                  </Text>
                ) : null}
              </Row>
            ) : null}
            {workingCards.length === 0 ? (
              <EmptyState
                icon="activity"
                title={cleanQuery ? '未匹配到进行中对话' : '暂无运行中的对话'}
                description="正在执行的任务或等待子任务收尾的对话会实时显示在这里。"
              />
            ) : (
              <Stack gap="xs">
                {workingCards.map((card, idx) => {
                  const isSubtask = Boolean(card.parentSessionId || card.delegatedReviewerName)
                  const nextCard = workingCards[idx + 1]
                  const hasNextSameParent = Boolean(
                    isSubtask &&
                      card.parentSessionId &&
                      nextCard?.parentSessionId &&
                      normalizeId(nextCard.parentSessionId) === normalizeId(card.parentSessionId)
                  )
                  return (
                    <WorkingCardView
                      key={card.id}
                      card={card}
                      density={density}
                      isCurrent={currentCardId === card.id}
                      isNew={replayWorkingIds.has(card.id)}
                      isSubtask={isSubtask}
                      treeConnector={isSubtask ? (hasNextSameParent ? 'branch' : 'last') : null}
                    />
                  )
                })}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="snoozed" label={`暂缓 ${snoozedCards.length}`}>
          <Stack gap="xs">
            {snoozedCards.length > 0 ? (
              <Text size="xs" muted>
                {`共 ${snoozedCards.length} 条暂缓中 · 收到新回复或到期自动唤醒`}
              </Text>
            ) : null}
            {snoozedCards.length === 0 ? (
              <EmptyState
                icon="pause"
                title={cleanQuery ? '未匹配到暂缓对话' : '没有暂缓中的对话'}
                description="暂时不处理的待审项可点「暂缓」，收到新回复或到期后会自动回到待审。"
              />
            ) : (
              <Stack gap="xs">
                {snoozedCards.map((card) => (
                  <SnoozedCardView
                    key={card.id}
                    card={card}
                    density={density}
                    isCurrent={currentCardId === card.id}
                  />
                ))}
              </Stack>
            )}
          </Stack>
        </Tab>

        <Tab value="done" label={`已完成 ${doneCards.length}`}>
          <Stack gap="xs">
            {doneCards.length > 0 ? (
              <Text size="xs" muted>
                {`共 ${doneCards.length} 条已完成 · 新回复到达时自动重新提醒`}
              </Text>
            ) : null}
            {doneCards.length === 0 ? (
              <EmptyState
                icon="check"
                title={cleanQuery ? '未匹配到已完成对话' : '还没有已完成的记录'}
                description="确认完成的对话会留在这里，之后有新回复时会自动重新唤醒。"
              />
            ) : (
              <Stack gap="xs">
                {renderedDoneCards.map((card) => (
                  <DoneCardView
                    key={card.id}
                    card={card}
                    density={density}
                    isCurrent={currentCardId === card.id}
                  />
                ))}
                {hiddenDoneCount > 0 ? (
                  <Button size="xs" variant="ghost" onPress={() => set(showAllDone, true)}>
                    {`展开其余 ${hiddenDoneCount} 条历史记录`}
                  </Button>
                ) : null}
              </Stack>
            )}
          </Stack>
        </Tab>
        </Tabs>
      </Box>

      {hasBottomToast ? (
        <Box direction="row" justify="end" align="end" shrink={false}>
          <Box direction="column" gap="xs" align="end" maxWidth="100%">
            {data.error ? (
              <Box
                direction="row"
                align="center"
                gap="xs"
                paddingX="sm"
                paddingY="xs"
                border="danger"
                background="danger"
                radius="md"
              >
                <Badge tone="danger">受阻</Badge>
                <Text size="xs">{data.error}</Text>
              </Box>
            ) : null}

            {activeUndo ? (
              <Box
                direction="row"
                align="center"
                gap="xs"
                paddingX="sm"
                paddingY="xs"
                border="accent"
                background="card"
                radius="md"
              >
                <Text size="xs">
                  已归档 {activeUndo.clearedCount} 条
                  {activeUndo.skippedDecisionCount > 0 ? `（跳过 ${activeUndo.skippedDecisionCount} 拍板）` : ''}
                </Text>
                <Button
                  size="xs"
                  tone="success"
                  variant="solid"
                  disabled={isBatchBusy}
                  onPress={() => handleUndoClear(activeUndo.batchId)}
                >
                  撤销
                </Button>
                <IconButton
                  icon="close"
                  label="关闭撤销提示"
                  size="xs"
                  variant="ghost"
                  onPress={() => {
                    clearUndoTimer()
                    set(undoBanner, null)
                  }}
                />
              </Box>
            ) : null}

            {msg ? (
              <Box
                direction="row"
                align="center"
                gap="xs"
                paddingX="sm"
                paddingY="xs"
                border={msg.tone}
                background={msg.tone === 'neutral' ? 'card' : msg.tone}
                radius="md"
              >
                <Text size="xs">{msg.text}</Text>
                <IconButton
                  icon="close"
                  label="关闭提示"
                  size="xs"
                  variant="ghost"
                  onPress={() => showNotice(null)}
                />
              </Box>
            ) : null}
          </Box>
        </Box>
      ) : null}
    </Box>
  )
}
