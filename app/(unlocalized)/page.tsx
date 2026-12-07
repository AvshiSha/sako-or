import { redirect } from 'next/navigation'

/**
 * `/` → `/he`.
 *
 * Normally unreachable: middleware.ts redirects a path with no language prefix
 * (including the bare root) with `request.nextUrl.clone()`, which carries the
 * query string over. This is the backstop for anything that gets past it.
 *
 * The query string is rebuilt rather than dropped because ad landings arrive
 * with attribution parameters on them, and the OpenAI Measurement Pixel reads
 * `oppref` off the URL of the page it first runs on — a bare `redirect('/he')`
 * would strip it before the Pixel ever saw it, and nothing downstream can
 * recover it. Same reasoning applies to Google's `gclid` and Meta's `fbclid`.
 */
export default async function RootPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const entry of value) query.append(key, entry)
    } else if (value !== undefined) {
      query.append(key, value)
    }
  }

  const search = query.toString()
  redirect(search ? `/he?${search}` : '/he')
}
