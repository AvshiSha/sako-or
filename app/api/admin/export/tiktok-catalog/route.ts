import { NextRequest, NextResponse } from 'next/server'
import { requireAdminSession as requireAdmin } from '@/lib/server/auth'

/**
 * Admin-session wrapper around `/api/export/tiktok-catalog`, mirroring the Meta
 * one beside it: the admin panel authenticates with a Firebase ID token, while
 * the feed route itself is keyed for TikTok's scheduled fetches.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdmin(request)
  if (auth instanceof NextResponse) return auth

  const origin = request.nextUrl.origin
  const apiKey = process.env.ADMIN_API_KEY
  const vercelBypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET
  if (!apiKey) {
    return new NextResponse('Server not configured', { status: 500 })
  }

  const cookieHeader = request.headers.get('cookie') || undefined

  const upstream = await fetch(`${origin}/api/export/tiktok-catalog`, {
    headers: {
      'x-api-key': apiKey,
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
      ...(vercelBypass ? { 'x-vercel-protection-bypass': vercelBypass } : {})
    },
    cache: 'no-store'
  })

  // If upstream failed, pass through status and body as-is
  if (!upstream.ok) {
    const errorText = await upstream.text()
    return new NextResponse(errorText, { status: upstream.status })
  }

  // Stream bytes to preserve BOM and exact encoding
  const arrayBuffer = await upstream.arrayBuffer()
  const contentDisposition =
    upstream.headers.get('content-disposition') || 'attachment; filename="tiktok_catalog.csv"'
  const contentType = upstream.headers.get('content-type') || 'text/csv; charset=utf-8'

  return new NextResponse(new Uint8Array(arrayBuffer), {
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': contentDisposition
    }
  })
}
