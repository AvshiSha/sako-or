'use client'

/**
 * Once-per-action guard for TikTok Pixel events that must not repeat.
 *
 * A third store alongside `lib/purchase-tracking-guard.ts` (Meta) and
 * `lib/openai-tracking-guard.ts`, rather than a shared one, for the reason the
 * OpenAI guard already gives: the three integrations can be enabled, disabled
 * or re-pointed at a new pixel independently, and sharing one key would mean
 * turning one on inherits the others' history — every order placed while TikTok
 * was not installed would be treated as already reported.
 *
 * The second line of defence is the deterministic `event_id`
 * (`buildTikTokOrderEventId`): a duplicate that still gets through — a different
 * browser, cleared storage, or a later Events API report of the same order —
 * collapses at TikTok rather than counting twice.
 */

const PURCHASE_KEY = 'sako_ttq_tracked_purchases'
const REGISTRATION_KEY = 'sako_ttq_tracked_registrations'
const MAX_REMEMBERED = 50

function readList(storageKey: string): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    // Private mode / storage disabled / corrupt value — fall back to "not yet
    // tracked". A duplicate is collapsed by event_id; a silently skipped
    // conversion is not recoverable.
    return []
  }
}

function has(storageKey: string, id: string): boolean {
  if (!id) return false
  return readList(storageKey).includes(id)
}

function mark(storageKey: string, id: string): void {
  if (typeof window === 'undefined' || !id) return
  try {
    const tracked = readList(storageKey)
    if (tracked.includes(id)) return
    tracked.push(id)
    window.localStorage.setItem(storageKey, JSON.stringify(tracked.slice(-MAX_REMEMBERED)))
  } catch {
    // Storage unavailable: the deterministic event_id still dedupes purchases
    // at TikTok.
  }
}

export function hasTikTokOrderBeenTracked(orderNumber: string): boolean {
  return has(PURCHASE_KEY, orderNumber)
}

export function markTikTokOrderTracked(orderNumber: string): void {
  mark(PURCHASE_KEY, orderNumber)
}

export function hasTikTokRegistrationBeenTracked(accountId: string): boolean {
  return has(REGISTRATION_KEY, accountId)
}

export function markTikTokRegistrationTracked(accountId: string): void {
  mark(REGISTRATION_KEY, accountId)
}
