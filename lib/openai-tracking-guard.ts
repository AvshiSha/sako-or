'use client'

/**
 * Once-per-action guard for OpenAI Pixel events that must not repeat.
 *
 * Deliberately a SEPARATE store from `lib/purchase-tracking-guard.ts`, even
 * though both remember order numbers, for two reasons:
 *
 *  1. The Meta guard is marked *before* `trackPurchase` runs and without
 *     consulting consent, because Meta's pixel on this site is unconditional.
 *     The OpenAI Pixel waits on the cookie notice, so an order must only be
 *     recorded here once the event was genuinely handed to the SDK — otherwise
 *     a first-time visitor whose notice had not been dismissed would have the
 *     conversion marked as reported and never sent.
 *  2. The two integrations can be enabled, disabled or re-pointed at a new
 *     pixel independently. Sharing one key would mean turning one on inherits
 *     the other's history.
 *
 * The second line of defence is the deterministic `event_id`: any duplicate
 * that still gets through (a different browser, cleared storage, or a later
 * server-side report of the same order) collapses at OpenAI, which keeps the
 * first event for a given (pixel, event name, event_id).
 */

const PURCHASE_KEY = 'sako_oai_tracked_purchases'
const REGISTRATION_KEY = 'sako_oai_tracked_registrations'
const MAX_REMEMBERED = 50

function readList(storageKey: string): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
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
    // at OpenAI.
  }
}

export function hasOpenAiOrderBeenTracked(orderNumber: string): boolean {
  return has(PURCHASE_KEY, orderNumber)
}

export function markOpenAiOrderTracked(orderNumber: string): void {
  mark(PURCHASE_KEY, orderNumber)
}

export function hasOpenAiRegistrationBeenTracked(accountId: string): boolean {
  return has(REGISTRATION_KEY, accountId)
}

export function markOpenAiRegistrationTracked(accountId: string): void {
  mark(REGISTRATION_KEY, accountId)
}
