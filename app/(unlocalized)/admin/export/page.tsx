'use client'

import { useState } from 'react'
import ProtectedRoute from '@/app/components/ProtectedRoute'
import { useAuth } from '@/app/hooks/useAuth'

type FeedKey = 'meta' | 'tiktok'

const FEEDS: Record<
  FeedKey,
  { label: string; endpoint: string; fallbackFilename: string; description: string }
> = {
  meta: {
    label: 'Meta',
    endpoint: '/api/admin/export/meta-catalog',
    fallbackFilename: 'meta_catalog.csv',
    description: 'One row per colour variant, in Meta Commerce Manager column order.',
  },
  tiktok: {
    label: 'TikTok',
    endpoint: '/api/admin/export/tiktok-catalog',
    fallbackFilename: 'tiktok_catalog.csv',
    description:
      "TikTok's own 44-column template. Excludes disabled products and inactive colours; sale prices carry the currency.",
  },
}

function filenameFrom(contentDisposition: string | null, fallback: string): string {
  const match = contentDisposition?.match(/filename="?([^"]+)"?/i)
  return match?.[1] ?? fallback
}

export default function AdminExportPage() {
  const { user } = useAuth()
  const [pending, setPending] = useState<FeedKey | null>(null)
  const [error, setError] = useState<string | null>(null)

  // The routes are guarded by requireAdmin, which reads the Firebase ID token from
  // the Authorization header. A plain <a href> navigation cannot send that header,
  // so the CSV has to be fetched and handed to the browser as a blob.
  const downloadCsv = async (key: FeedKey) => {
    const feed = FEEDS[key]
    try {
      setPending(key)
      setError(null)
      const idToken = await user?.getIdToken()
      const response = await fetch(feed.endpoint, {
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
      })

      if (!response.ok) {
        const text = await response.text()
        setError(text || `${feed.label} export failed (${response.status})`)
        return
      }

      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filenameFrom(response.headers.get('content-disposition'), feed.fallbackFilename)
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
    } catch (err) {
      console.error(`Error exporting ${feed.label} catalog:`, err)
      setError(`Failed to download the ${feed.label} catalog CSV`)
    } finally {
      setPending(null)
    }
  }

  return (
    <ProtectedRoute requireAdmin={true}>
      <div className="min-h-screen bg-white px-6 py-10">
        <div className="max-w-3xl mx-auto">
          <h1 className="text-2xl font-semibold mb-6 text-gray-900">Export Product Catalog</h1>
          <p className="text-gray-600 mb-8">
            Download the latest catalog CSV for each ad platform, with Hebrew-safe encoding.
          </p>

          {error && (
            <div className="mb-6 bg-red-50 border border-red-200 rounded-lg p-4">
              <p className="text-sm text-red-700">{error}</p>
            </div>
          )}

          <div className="space-y-4">
            {(Object.keys(FEEDS) as FeedKey[]).map(key => (
              <div
                key={key}
                className="flex items-start justify-between gap-6 rounded-lg border border-gray-200 p-5"
              >
                <div>
                  <h2 className="text-lg font-medium text-gray-900">{FEEDS[key].label} catalog</h2>
                  <p className="mt-1 text-sm text-gray-600">{FEEDS[key].description}</p>
                </div>
                <button
                  onClick={() => downloadCsv(key)}
                  disabled={pending !== null || !user}
                  className="shrink-0 inline-flex items-center rounded-md bg-indigo-600 px-4 py-2 text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {pending === key ? 'Preparing CSV...' : 'Download CSV'}
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </ProtectedRoute>
  )
}
