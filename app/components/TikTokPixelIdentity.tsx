'use client'

import { useEffect, useRef } from 'react'

import { useAuth } from '@/app/contexts/AuthContext'
import { useUserProfile } from '@/app/hooks/useUserProfile'
import { identifyTikTokUser, type TikTokIdentifyInput } from '@/lib/tiktokPixel'

/**
 * A key that changes only when the identifiers themselves change.
 *
 * `useUserProfile` hands back a fresh object on every revalidation, so without
 * this the effect below would re-send an identical `ttq.identify()` on every
 * SWR tick. It mirrors `buildAdvancedMatchingSyncKey` in `lib/facebookPixel.ts`
 * and is kept local because the normalisation that matters here (E.164, the
 * SDK's own hashing) happens inside `identifyTikTokUser`.
 */
function buildSyncKey(scope: string, input: TikTokIdentifyInput): string {
  return [
    scope,
    input.externalId ?? '',
    input.email ?? '',
    input.phone ?? '',
    input.firstName ?? '',
    input.lastName ?? '',
    input.city ?? '',
    input.country ?? '',
  ].join(':')
}

/**
 * TikTok Advanced Matching: the hashed-identifier half of the pixel.
 *
 * Without it the pixel matches on cookies and `ttclid` alone, which is what
 * TikTok's Events Manager reports as a low "event match quality" and what
 * limits how many conversions it can credit back to an ad. The values are sent
 * in plain and the SDK hashes them with SHA-256 in the browser before they
 * leave — see `buildTikTokIdentifyPayload`, which is where that is justified
 * against the SDK's own source.
 *
 * Mounted beside `FacebookPixelAdvancedMatching` in `FirebaseAuthBridge`, and
 * for the same reason: it must render inside `AuthProvider`, it renders nothing
 * itself, and it should start reporting at the moment the session does.
 *
 * Guests are identified too, with `external_id` only. `identifyTikTokUser`
 * fills that in from `lib/metaExternalId.ts` — the Firebase uid when signed in,
 * otherwise a persisted first-party guest id — so a guest conversion is
 * matchable at all, and so the same person stays one person across a later
 * login.
 */
export default function TikTokPixelIdentity() {
  const { user: firebaseUser, loading: authLoading } = useAuth()
  const { profile, error: profileError } = useUserProfile()
  const lastSyncedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (authLoading) return

    try {
      // Guest: external_id only, resolved inside identifyTikTokUser.
      if (!firebaseUser) {
        const syncKey = buildSyncKey('guest', {})
        if (lastSyncedKeyRef.current === syncKey) return
        lastSyncedKeyRef.current = syncKey
        identifyTikTokUser({})
        return
      }

      // Signed in, profile not (yet) available: the uid alone is worth
      // reporting, and the profile pass below will enrich it when it arrives.
      if (profileError || !profile) {
        const authOnly: TikTokIdentifyInput = {
          externalId: firebaseUser.uid,
          email: firebaseUser.email,
          phone: firebaseUser.phoneNumber,
        }
        const syncKey = buildSyncKey('auth', authOnly)
        if (lastSyncedKeyRef.current === syncKey) return
        lastSyncedKeyRef.current = syncKey
        identifyTikTokUser(authOnly)
        return
      }

      const profileMatching: TikTokIdentifyInput = {
        externalId: firebaseUser.uid,
        email: profile.email ?? firebaseUser.email,
        phone: profile.phone ?? firebaseUser.phoneNumber,
        firstName: profile.firstName,
        lastName: profile.lastName,
        city: profile.addressCity,
        country: 'israel',
      }

      const syncKey = buildSyncKey('profile', profileMatching)
      if (lastSyncedKeyRef.current === syncKey) return
      lastSyncedKeyRef.current = syncKey

      identifyTikTokUser(profileMatching)
    } catch {
      // Non-critical analytics enrichment.
    }
  }, [authLoading, firebaseUser, profile, profileError])

  return null
}
