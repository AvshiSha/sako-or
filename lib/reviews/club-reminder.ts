import 'server-only'
import { e164ToLocalPhone, triggerInforuAutomation } from '../inforu'
import type { InforuCustomFieldName } from '../inforu'

/**
 * Asks a reviewer who is not in the customer club to join it.
 *
 * Review points are credited by hand in Verifone against a club account, so a
 * review from someone with no account cannot be paid out at all — the follow-up is
 * a human one: contact her and ask her to register. This is that message, sent
 * from the "Not registered" queue in /admin/reviews with one click instead of by
 * hand in WhatsApp.
 *
 * Deliberately manual. Submitting a review never triggers this; an admin decides,
 * per review, that this particular customer is worth chasing. (Automatic
 * encouragement to join already happens earlier, in the review *request* — see
 * INFORU_REVIEW_EVENT_NAME_NON_MEMBER in channels/inforu.ts.)
 *
 * Like every other Inforu send here, the message body lives in the Inforu console
 * and pulls per-recipient values from the contact's fields; the console also decides
 * whether it goes out as WhatsApp or SMS.
 */

/**
 * The automation to trigger, as named in the Inforu console.
 *
 * Hardcoded rather than env-gated, unlike the review and points automations. Those
 * stay dark until configured because they fire automatically and a half-configured
 * cron job is worse than none. This one only ever runs when an admin presses a
 * button and is told the result, so a wrong name surfaces immediately as a visible
 * error ("ApiEventName not found", StatusId -4000) rather than as silence.
 *
 * The env var remains as an escape hatch for renaming the automation in the console
 * without a deploy.
 */
export const CLUB_REMINDER_EVENT_NAME = 'customer_made_review_and_not_member'

function resolveEventName(): string {
  return process.env.INFORU_CLUB_REMINDER_EVENT_NAME?.trim() || CLUB_REMINDER_EVENT_NAME
}

/**
 * Optional merge-field slot carrying the order number.
 *
 * The order number always reaches Inforu as `ContactRefId`, which is what the
 * template should merge. This exists only for the case where the console cannot
 * merge ContactRefId into the body and needs a custom field instead.
 *
 * It is opt-in because the slot number is ACCOUNT-SPECIFIC — Inforu numbers custom
 * fields by position in the account's own schema, so there is no safe default (ours
 * puts the review link in Text27, not Text1). Writing to an unmapped slot fails in
 * the worst way available: Inforu answers `StatusId: 1, Records: 1` and the message
 * goes out with the value missing. Guessing a slot would also overwrite whatever
 * that slot means on the contact record, which is shared across automations.
 *
 * Falls back to the review channel's slot, since both messages carry the same value
 * and the account only has one field mapped for it.
 */
function orderNumberField(): InforuCustomFieldName | null {
  const field =
    process.env.INFORU_CLUB_REMINDER_ORDER_FIELD?.trim() ||
    process.env.INFORU_REVIEW_ORDER_FIELD?.trim()
  return field ? (field as InforuCustomFieldName) : null
}

export interface ClubReminderResult {
  ok: boolean
  /** Nothing was attempted — missing contact details, not a provider failure. */
  skipped?: boolean
  reason?: string
  messageId?: string
  error?: string
  /**
   * Which merge-field slots this send wrote to, if any. A wrong slot is invisible
   * in Inforu's response, so the field names are the only evidence available when a
   * message arrives with a value missing.
   */
  mergeFields?: string
  /** Echoed back so the admin UI can say who was actually contacted. */
  sentToPhone?: string
}

export async function sendClubRegistrationReminder(params: {
  orderNumber: string
  /** Given name only; used for the template's greeting. */
  firstName: string | null
  /** E.164 as stored; converted to Inforu's local format here. */
  customerPhone: string | null
}): Promise<ClubReminderResult> {
  // Inforu expects the local Israeli format, not E.164.
  const phone = e164ToLocalPhone(params.customerPhone)

  // No email fallback, unlike the review request. This message is the WhatsApp
  // follow-up the admin would otherwise send by hand; without a number there is
  // nothing to send it to, and quietly turning it into an email would mean the
  // admin thinks the customer was reached on WhatsApp when she was not.
  if (!phone) {
    return {
      ok: false,
      skipped: true,
      reason: params.customerPhone
        ? `Phone number is not a valid Israeli number (${params.customerPhone})`
        : 'This review has no phone number on the order',
    }
  }

  const eventName = resolveEventName()
  const orderField = orderNumberField()

  const customFields: Partial<Record<InforuCustomFieldName, string>> = {}
  if (orderField) {
    customFields[orderField] = params.orderNumber
  }

  try {
    const result = await triggerInforuAutomation({
      apiEventName: eventName,
      contacts: [
        {
          phoneNumber: phone,
          // A native Inforu contact field, so the template merges it without a slot.
          firstName: params.firstName?.trim() || undefined,
          // Carries the order number, and lets Inforu correlate the send back to it.
          contactRefId: params.orderNumber,
          ...(orderField ? { customFields } : {}),
        },
      ],
    })

    if (!result.success) {
      return {
        ok: false,
        error: typeof result.error === 'string' ? result.error : JSON.stringify(result.error),
        sentToPhone: phone,
      }
    }

    const mergeFields = Object.keys(customFields).join(', ') || undefined

    console.log('[CLUB_REMINDER] Inforu triggered', {
      event: eventName,
      orderNumber: params.orderNumber,
      mergeFields,
    })

    return { ok: true, messageId: result.messageId, mergeFields, sentToPhone: phone }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      sentToPhone: phone,
    }
  }
}
