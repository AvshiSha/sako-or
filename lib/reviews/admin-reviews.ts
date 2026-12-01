import 'server-only'
import { Prisma } from '@prisma/client'
import { prisma } from '../prisma'
import { lookupAccount, resolveAccountForOrder, resolveAccountsByContact } from './account-lookup'
import { sendClubRegistrationReminder } from './club-reminder'
import { notifyPointsUpdated } from './points-notification'

/**
 * Admin-side review management: listing, moderation, and the manual
 * loyalty-points follow-up.
 */

export type ReviewFilter =
  | 'all'
  | 'not_credited'
  | 'awaiting_points'
  | 'not_registered'
  | 'awarded'
  | 'unpublished'
  | 'featured'

export interface AdminReviewProduct {
  id: string
  productSku: string
  productName: string
  size: string | null
  colorName: string | null
  primaryImage: string | null
  rating: number
  body: string | null
  sizingFit: string | null
  isPublished: boolean
}

export interface AdminReview {
  id: string
  orderNumber: string
  submittedAt: string
  language: string
  customerName: string | null
  customerEmail: string | null
  customerPhone: string | null
  /** Current balance from our mirror of Verifone, to pre-fill the "from" box. */
  currentPointsBalance: string | null
  isClubMember: boolean
  /** Account was matched by email/phone rather than Order.userId — i.e. the
   *  customer registered after placing the order. */
  joinedAfterOrder: boolean
  overallRating: number
  serviceRating: number | null
  deliveryRating: number | null
  packagingRating: number | null
  serviceComment: string | null
  deliveryComment: string | null
  packagingComment: string | null
  generalComment: string | null
  pointsAwardedAt: string | null
  pointsBefore: string | null
  pointsAfter: string | null
  pointsAwardedBy: string | null
  notifiedAt: string | null
  notifyResult: unknown
  /** pending | credited | not_eligible | failed */
  rewardStatus: string
  rewardPoints: number | null
  /** Set when this review is shown in the About page carousel. */
  featuredAt: string | null
  products: AdminReviewProduct[]
}

export interface AdminReviewsPage {
  reviews: AdminReview[]
  total: number
  counts: {
    all: number
    notCredited: number
    awaitingPoints: number
    notRegistered: number
    awarded: number
    unpublished: number
    featured: number
  }
}

function whereFor(filter: ReviewFilter): Prisma.ReviewWhereInput {
  switch (filter) {
    // Everything still owed something: the union of "awaiting points" and "not
    // registered", plus any status that is neither.
    //
    // Written as `not: 'credited'` rather than an `in` list of the other statuses on
    // purpose. `RewardStatus` includes 'failed', which nothing currently writes — an
    // `in` list would silently drop those rows the day something starts to, which is
    // the same way guest reviews went missing in the first place. Negating the one
    // terminal status is the formulation that cannot rot.
    case 'not_credited':
      return { rewardStatus: { not: 'credited' } }
    // Keyed on rewardStatus rather than `pointsAwardedAt: null`, so guest reviews
    // with no account to credit stay out of the payout queue instead of sitting
    // there permanently unactionable.
    case 'awaiting_points':
      return { rewardStatus: 'pending' }
    // The other half of that split: reviews from customers with no club account.
    // They used to be visible only under "All", buried among already-handled
    // reviews, so in practice nobody noticed a new one. Their own tab makes them a
    // queue the admin can work — by contacting the customer and asking them to join.
    //
    // Note `promoteNewlyEligibleReviews` runs before this query, so anyone who has
    // registered since submitting has already moved to "awaiting points" and will
    // not appear here.
    case 'not_registered':
      return { rewardStatus: 'not_eligible' }
    case 'awarded':
      return { rewardStatus: 'credited' }
    case 'unpublished':
      return { productReviews: { some: { isPublished: false } } }
    // The About page carousel's running order. Its own tab so the admin can see
    // what is currently on the brand page without hunting through the queues.
    case 'featured':
      return { featuredAt: { not: null } }
    default:
      return {}
  }
}

/** How many recent guest reviews to re-check per admin page load. */
const PROMOTION_SCAN_LIMIT = 200

/**
 * Promotes guest reviews whose customer has registered since submitting.
 *
 * Only ever moves `not_eligible` -> `pending`; the guarded `updateMany` means a
 * credited reward can never be walked backwards into the queue, and two concurrent
 * admin page loads cannot double-promote.
 */
async function promoteNewlyEligibleReviews(): Promise<number> {
  const candidates = await prisma.review.findMany({
    where: { rewardStatus: 'not_eligible' },
    orderBy: { submittedAt: 'desc' },
    take: PROMOTION_SCAN_LIMIT,
    select: {
      id: true,
      order: { select: { customerEmail: true, customerPhone: true } },
    },
  })

  if (candidates.length === 0) return 0

  const accounts = await resolveAccountsByContact(
    candidates.map((review) => ({
      email: review.order.customerEmail,
      phone: review.order.customerPhone,
    }))
  )

  const eligibleIds = candidates
    .filter(
      (review) =>
        lookupAccount(accounts, {
          email: review.order.customerEmail,
          phone: review.order.customerPhone,
        }) !== null
    )
    .map((review) => review.id)

  if (eligibleIds.length === 0) return 0

  const promoted = await prisma.review.updateMany({
    where: { id: { in: eligibleIds }, rewardStatus: 'not_eligible' },
    data: { rewardStatus: 'pending' },
  })

  if (promoted.count > 0) {
    console.log('[ADMIN_REVIEW] Promoted reviews to pending after registration', {
      count: promoted.count,
    })
  }
  return promoted.count
}

export async function listReviews(params: {
  filter?: ReviewFilter
  page?: number
  limit?: number
}): Promise<AdminReviewsPage> {
  const filter = params.filter ?? 'all'
  const page = Math.max(params.page ?? 1, 1)
  const limit = Math.min(Math.max(params.limit ?? 25, 1), 100)

  // Self-healing eligibility, run before the page query.
  //
  // A guest review is stored `not_eligible` because there was no account to credit
  // at submission time. If that customer has since registered — exactly what the
  // review message asks them to do — nothing else would move the row into the payout
  // queue unless they happened to re-open their review link.
  //
  // This has to be a separate pass rather than folded into the page query: when the
  // admin is looking at the "awaiting points" tab the query filters on
  // `rewardStatus: 'pending'`, so a `not_eligible` row is never fetched and could
  // never promote itself.
  //
  // Bounded to the most recent rows so this stays a cheap fixed cost rather than a
  // full-table scan that grows with the review count.
  await promoteNewlyEligibleReviews()

  const where = whereFor(filter)

  const [
    rows,
    total,
    all,
    notCredited,
    awaitingPoints,
    notRegistered,
    awarded,
    unpublished,
    featured,
  ] = await Promise.all([
    prisma.review.findMany({
      where,
      orderBy: { submittedAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        productReviews: {
          include: {
            orderItem: {
              select: {
                productName: true,
                size: true,
                colorName: true,
                primaryImage: true,
              },
            },
          },
        },
        order: {
          select: { userId: true, customerName: true, customerEmail: true, customerPhone: true },
        },
        user: {
          select: { pointsBalance: true, verifoneCustomerNo: true, phone: true },
        },
      },
    }),
    prisma.review.count({ where }),
    prisma.review.count(),
    prisma.review.count({ where: whereFor('not_credited') }),
    prisma.review.count({ where: whereFor('awaiting_points') }),
    prisma.review.count({ where: whereFor('not_registered') }),
    prisma.review.count({ where: whereFor('awarded') }),
    prisma.review.count({ where: whereFor('unpublished') }),
    prisma.review.count({ where: whereFor('featured') }),
  ])

  // Reviews from guest checkouts have no linked user, but the person may well have
  // registered since — including in direct response to our own "join before you
  // review" prompt. Resolve those by contact details.
  const guestAccounts = await resolveAccountsByContact(
    rows
      .filter((review) => !review.user)
      .map((review) => ({
        email: review.order.customerEmail,
        phone: review.order.customerPhone,
      }))
  )

  function accountFor(review: (typeof rows)[number]) {
    // "Joined after the order" means the ORDER was a guest checkout, regardless of
    // how we found the account now. Review.userId gets filled in when a guest review
    // is promoted, so keying off that alone would report `false` for exactly the
    // customers this label exists to flag.
    const wasGuestOrder = review.order.userId === null

    if (review.user) return { account: review.user, matchedLater: wasGuestOrder }

    const found = lookupAccount(guestAccounts, {
      email: review.order.customerEmail,
      phone: review.order.customerPhone,
    })

    return { account: found, matchedLater: Boolean(found) && wasGuestOrder }
  }

  return {
    total,
    counts: { all, notCredited, awaitingPoints, notRegistered, awarded, unpublished, featured },
    reviews: rows.map((review) => {
      const { account, matchedLater } = accountFor(review)

      return {
      id: review.id,
      orderNumber: review.orderNumber,
      submittedAt: review.submittedAt.toISOString(),
      language: review.language,
      customerName: review.order.customerName,
      customerEmail: review.order.customerEmail,
      customerPhone: account?.phone ?? review.order.customerPhone,
      currentPointsBalance: account?.pointsBalance?.toString() ?? null,
      // A Verifone customer number is our proxy for club membership; guests have none.
      isClubMember: Boolean(account?.verifoneCustomerNo),
      /** True when the account was found by contact details, not by Order.userId. */
      joinedAfterOrder: matchedLater,
      overallRating: review.overallRating,
      serviceRating: review.serviceRating,
      deliveryRating: review.deliveryRating,
      packagingRating: review.packagingRating,
      serviceComment: review.serviceComment,
      deliveryComment: review.deliveryComment,
      packagingComment: review.packagingComment,
      generalComment: review.generalComment,
      pointsAwardedAt: review.pointsAwardedAt?.toISOString() ?? null,
      pointsBefore: review.pointsBefore?.toString() ?? null,
      pointsAfter: review.pointsAfter?.toString() ?? null,
      pointsAwardedBy: review.pointsAwardedBy,
      notifiedAt: review.notifiedAt?.toISOString() ?? null,
      notifyResult: review.notifyResult,
      rewardStatus: review.rewardStatus,
      rewardPoints: review.rewardPoints,
      featuredAt: review.featuredAt?.toISOString() ?? null,
      products: review.productReviews.map((product) => ({
        id: product.id,
        productSku: product.productSku,
        productName: product.orderItem.productName,
        size: product.orderItem.size,
        colorName: product.orderItem.colorName,
        primaryImage: product.orderItem.primaryImage,
        rating: product.rating,
        body: product.body,
        sizingFit: product.sizingFit,
        isPublished: product.isPublished,
      })),
      }
    }),
  }
}

export type AwardPointsResult =
  | {
      ok: true
      alreadyAwarded: boolean
      notify: { attempted: boolean; ok: boolean; skipped?: boolean; reason?: string; error?: string }
    }
  | { ok: false; reason: 'not_found' }

/**
 * Records that points were credited by hand, and optionally tells the customer.
 *
 * The write is guarded by a conditional update on `pointsAwardedAt: null`, so a
 * double-clicked button cannot record the award twice or fire a second message —
 * the same claim pattern used by the review-request job.
 */
export async function awardPoints(params: {
  reviewId: string
  pointsBefore: number
  pointsAfter: number
  adminEmail: string
  notifyCustomer: boolean
}): Promise<AwardPointsResult> {
  const review = await prisma.review.findUnique({
    where: { id: params.reviewId },
    select: {
      id: true,
      orderNumber: true,
      pointsAwardedAt: true,
      order: { select: { customerName: true, customerEmail: true, customerPhone: true } },
      user: { select: { phone: true } },
    },
  })

  if (!review) return { ok: false, reason: 'not_found' }

  const claimed = await prisma.review.updateMany({
    where: { id: params.reviewId, pointsAwardedAt: null },
    data: {
      pointsAwardedAt: new Date(),
      pointsBefore: new Prisma.Decimal(params.pointsBefore),
      pointsAfter: new Prisma.Decimal(params.pointsAfter),
      pointsAwardedBy: params.adminEmail,
      // Discharge the reward obligation in the same guarded write, so the state
      // machine can never disagree with the manual record beside it.
      rewardStatus: 'credited',
      rewardCreditedAt: new Date(),
      rewardTransactionId: params.adminEmail,
      rewardError: null,
    },
  })

  if (claimed.count !== 1) {
    // Already recorded by an earlier click or another admin — not an error, but we
    // must not send a second notification.
    return {
      ok: true,
      alreadyAwarded: true,
      notify: { attempted: false, ok: false, reason: 'Points were already recorded' },
    }
  }

  console.log('[ADMIN_REVIEW] Points recorded', {
    orderNumber: review.orderNumber,
    before: params.pointsBefore,
    after: params.pointsAfter,
    by: params.adminEmail,
  })

  if (!params.notifyCustomer) {
    return { ok: true, alreadyAwarded: false, notify: { attempted: false, ok: false } }
  }

  const notification = await notifyPointsUpdated({
    orderNumber: review.orderNumber,
    customerName: review.order.customerName,
    customerEmail: review.order.customerEmail,
    customerPhone: review.user?.phone ?? review.order.customerPhone,
    pointsBefore: params.pointsBefore,
    pointsAfter: params.pointsAfter,
  })

  await prisma.review.update({
    where: { id: params.reviewId },
    data: {
      notifiedAt: notification.ok ? new Date() : null,
      notifyResult: {
        ...notification,
        at: new Date().toISOString(),
      } as Prisma.InputJsonValue,
    },
  })

  return {
    ok: true,
    alreadyAwarded: false,
    notify: {
      attempted: true,
      ok: notification.ok,
      skipped: notification.skipped,
      reason: notification.reason,
      error: notification.error,
    },
  }
}

export type ClubReminderOutcome =
  | {
      ok: true
      messageId?: string
      mergeFields?: string
      sentToPhone?: string
    }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'already_member'; message: string }
  | { ok: false; reason: 'skipped' | 'failed'; message: string }

/**
 * Sends one reviewer the "join the club so we can give you your points" message.
 *
 * Membership is re-checked here rather than trusted from the client. The admin
 * list is a snapshot — a customer can register between the page load and the click,
 * which is precisely the behaviour this message is trying to cause — and sending a
 * club-signup prompt to an existing member is the one outcome worth a round trip to
 * avoid. It also means a crafted request cannot do what the disabled button will
 * not.
 *
 * Nothing is written back to the review. There is no "reminder sent" column, so a
 * second click sends a second message; the admin's own feedback (and WhatsApp) is
 * the record. Worth knowing before assuming this is idempotent the way `awardPoints`
 * is.
 */
export async function sendClubReminder(params: {
  reviewId: string
  adminEmail: string
}): Promise<ClubReminderOutcome> {
  const review = await prisma.review.findUnique({
    where: { id: params.reviewId },
    select: {
      id: true,
      orderId: true,
      orderNumber: true,
      order: { select: { customerName: true, customerPhone: true } },
      user: { select: { firstName: true, phone: true, verifoneCustomerNo: true } },
    },
  })

  if (!review) return { ok: false, reason: 'not_found' }

  // Resolves guest checkouts by contact details too — ~91% of orders have no
  // `userId`, so a direct relation check alone would report "not a member" for
  // people who have had an account for months.
  const account = await resolveAccountForOrder({ orderId: review.orderId })

  // Same proxy for club membership the list uses: a Verifone customer number.
  if (account.verifoneCustomerNo) {
    return {
      ok: false,
      reason: 'already_member',
      message: 'This customer is already a club member — their points can be credited directly.',
    }
  }

  const firstName =
    review.user?.firstName?.trim() || review.order.customerName?.trim().split(/\s+/)[0] || null

  const result = await sendClubRegistrationReminder({
    orderNumber: review.orderNumber,
    firstName,
    // The account's phone is E.164 and more current than the one typed at checkout;
    // either format is normalised by the sender.
    customerPhone: account.phone ?? review.user?.phone ?? review.order.customerPhone,
  })

  if (!result.ok) {
    return {
      ok: false,
      reason: result.skipped ? 'skipped' : 'failed',
      message: result.reason ?? result.error ?? 'Unknown error',
    }
  }

  console.log('[ADMIN_REVIEW] Club registration reminder sent', {
    orderNumber: review.orderNumber,
    by: params.adminEmail,
  })

  return {
    ok: true,
    messageId: result.messageId,
    mergeFields: result.mergeFields,
    sentToPhone: result.sentToPhone,
  }
}

/** Publishes or unpublishes a single product review. */
export async function setProductReviewPublished(params: {
  productReviewId: string
  isPublished: boolean
}): Promise<boolean> {
  const updated = await prisma.productReview.updateMany({
    where: { id: params.productReviewId },
    data: { isPublished: params.isPublished },
  })
  return updated.count === 1
}

/**
 * Features or un-features a review in the About page carousel.
 *
 * Re-featuring an already-featured review refreshes the timestamp, which moves
 * it to the front of the carousel - the only ordering control the admin has, and
 * enough of one that a separate position column is not worth the complexity.
 */
export async function setReviewFeatured(params: {
  reviewId: string
  isFeatured: boolean
}): Promise<{ updated: boolean; featuredAt: string | null }> {
  const featuredAt = params.isFeatured ? new Date() : null

  const updated = await prisma.review.updateMany({
    where: { id: params.reviewId },
    data: { featuredAt },
  })

  return {
    updated: updated.count === 1,
    featuredAt: featuredAt?.toISOString() ?? null,
  }
}
