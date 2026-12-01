import * as Sentry from '@sentry/nextjs'
import { NextRequest, NextResponse } from 'next/server'
import { requireAdminSession as requireAdmin } from '@/lib/server/auth'
import { sendClubReminder } from '@/lib/reviews/admin-reviews'

/**
 * POST /api/admin/reviews/[id]/club-reminder
 *
 * Sends this reviewer a WhatsApp/SMS asking them to join the customer club, so the
 * points they earned for reviewing can actually be credited to an account.
 *
 * Manual by design — nothing in the review flow calls this. An admin presses the
 * button on one review, and the result of that one send is reported back.
 *
 * Takes no body: everything the message needs (phone, first name, order number) is
 * read from the review server-side, and so is the club-membership check that decides
 * whether sending is appropriate at all.
 */

export const dynamic = 'force-dynamic'

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireAdmin(request)
    if (auth instanceof NextResponse) return auth

    const { id } = await params

    const result = await sendClubReminder({
      reviewId: id,
      // Recorded in the log line, so there is a trace of who contacted a customer.
      adminEmail: auth.email ?? 'unknown',
    })

    if (!result.ok) {
      if (result.reason === 'not_found') {
        return NextResponse.json({ success: false, error: 'Review not found' }, { status: 404 })
      }

      // 409 for an already-registered customer: the request was well-formed, the
      // state says not to send. 502 for a provider failure, which is worth retrying;
      // 422 for missing contact details, which is not.
      const status =
        result.reason === 'already_member' ? 409 : result.reason === 'skipped' ? 422 : 502

      return NextResponse.json(
        { success: false, error: result.message, reason: result.reason },
        { status }
      )
    }

    return NextResponse.json({
      success: true,
      messageId: result.messageId,
      mergeFields: result.mergeFields,
      sentToPhone: result.sentToPhone,
    })
  } catch (error) {
    Sentry.captureException(error, { tags: { route: 'admin-review-club-reminder' } })
    console.error('[ADMIN_REVIEW_CLUB_REMINDER_ERROR]', error)
    return NextResponse.json(
      { success: false, error: 'Failed to send the reminder' },
      { status: 500 }
    )
  }
}
