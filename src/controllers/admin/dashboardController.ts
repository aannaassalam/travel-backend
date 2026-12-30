import { NextFunction, Request, Response } from 'express'

import {
   BASE_CURRENCY,
   LISTING_STATUS,
   ORDER_STATUS,
   PAYMENT_METHOD,
   PAYMENT_STATUS,
   VERTICALS,
} from '../../constants/domain.constants'
import { Enquiry } from '../../model/enquiryModel'
import { Hotel } from '../../model/hotelModel'
import { Listing } from '../../model/listingModel'
import { Customer } from '../../model/customerModel.admin'
import { Order } from '../../model/orderModel'
import { Restaurant } from '../../model/restaurantModel'
import { Driver } from '../../model/driverModel'
import { DutyFreeProduct, DutyFreeShop } from '../../model/dutyFreeModel'
import { Equipment } from '../../model/equipmentModel'
import { Review, REVIEW_STATUS } from '../../model/reviewModel'
import { Vehicle } from '../../model/vehicleModel'
import { SaleVehicle } from '../../model/vehicleSaleModel'
import { getSettings } from '../../model/settingsModel'
import { VisaApplication } from '../../model/visaModel'
import { EquipmentIssue } from '../../model/equipmentIssueModel'
import { CandidateProfile, JobApplication, JobPosting, Recruiter } from '../../model/jobModel'
import { visaToReviewFilter } from '../../services/visa.service'
import { pendingCompletionFilter, pendingDocumentFilter, pendingPriceFilter, PRICED } from '../../services/orders/orderStage'
import { listStatusFilter } from '../../services/adminCrud.service'
import { currentRates } from '../../services/fx.service'
import { priceStatusOf } from '../../services/orders/priceOnDemand.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { lineCost, orderCost } from '../../utils/orderMath'
import { sendResponse } from '../../utils/response'

/**
 * Dashboard metrics (§4).
 *
 * ponytail: computed live from the transactional collections, bounded by the
 * period filter. Swap for a nightly rollup collection behind the same response
 * shape once order volume makes the query cost visible.
 */

const DAY = 86400000
/** The window when the dashboard is opened with no dates chosen: a month. */
const DEFAULT_RANGE_DAYS = 30
/**
 * Upper bound on a hand-picked range. Every day in the window is one bucket in
 * `series` and one point on the chart, so without a cap a careless pair of
 * dates returns a payload nobody can read and scans years of orders per load.
 */
const MAX_RANGE_DAYS = 366
const UNPAID_CASH = {
   // (equipment waiting for its price owes nothing yet)
   ...PRICED,
   paymentMethod: PAYMENT_METHOD.CASH,
   paymentStatus: { $in: [PAYMENT_STATUS.UNPAID, PAYMENT_STATUS.PENDING] },
   status: { $ne: ORDER_STATUS.CANCELLED },
}
const PAID_ORDER = {
   paymentStatus: PAYMENT_STATUS.PAID,
   status: { $ne: ORDER_STATUS.CANCELLED },
}
const isoDay = (d: Date) => d.toISOString().slice(0, 10)

const statusCounts = async (Model: any) => {
   const rows: { _id: string; n: number }[] = await Model.aggregate([
      { $group: { _id: '$status', n: { $sum: 1 } } },
   ])
   return Object.fromEntries(rows.map((r) => [r._id, r.n])) as Record<string, number>
}

/**
 * Records on the site, and those that are not, counted exactly as the lists the
 * figures open: a record archived long ago is inactive there (`listStatusFilter`),
 * so 14 here beside 15 in the list was one too few (2026-12-30).
 */
const shelf = async (kind: string, Model: any, match: Record<string, unknown> = {}, shown: Record<string, unknown> = {}) => {
   const [published, inactive] = await Promise.all([
      Model.countDocuments({ ...match, ...shown, status: { $in: [LISTING_STATUS.PUBLISHED, LISTING_STATUS.SOLD_OUT] } }),
      Model.countDocuments({ ...match, ...listStatusFilter(LISTING_STATUS.INACTIVE) }),
   ])
   return { kind, published, inactive }
}
const activeOrNot = async (kind: string, Model: any) => {
   const [published, inactive] = await Promise.all([
      Model.countDocuments({ isActive: { $ne: false } }),
      Model.countDocuments({ isActive: false }),
   ])
   return { kind, published, inactive }
}

/** The inventory table (the client, 2026-12-28), in their order: how many of each are on the site, how many are not. */
const inventoryByKind = () =>
   Promise.all([
      shelf('HOTEL', Hotel),
      shelf('ACTIVITY', Listing, { vertical: VERTICALS.ACTIVITY }),
      shelf('FLIGHT', Listing, { vertical: VERTICALS.FLIGHT }),
      shelf('BUS', Listing, { vertical: VERTICALS.BUS }),
      activeOrNot('TAXI', Vehicle),
      activeOrNot('DRIVER', Driver),
      shelf('CAR', Listing, { vertical: VERTICALS.CAR }),
      shelf('GIFT', DutyFreeProduct),
      shelf('RESTAURANT', Restaurant),
      // A sold one is no longer on the site.
      shelf('VEHICLE_SALE', SaleVehicle, {}, { availability: { $ne: 'SOLD' } }),
      shelf('PROPERTY', Listing, { vertical: VERTICALS.PROPERTY }),
      shelf('EQUIPMENT_RENTAL', Equipment, { mode: 'RENTAL' }),
      shelf('EQUIPMENT_SALE', Equipment, { mode: 'SALE' }),
      Promise.all([
         JobPosting.countDocuments({ status: 'OPEN' }),
         JobPosting.countDocuments({ status: 'PENDING_APPROVAL' }),
      ]).then(([published, inactive]) => ({ kind: 'JOB', published, inactive })),
   ])

export const getDashboard = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const now = new Date()
      const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())

      /**
       * The window the two date pickers sent, snapped to whole UTC days so it
       * lines up with the `series` buckets. Both ends are inclusive: picking
       * the same day twice means that one day, not nothing.
       */
      const startOfDay = (value: unknown, label: string) => {
         if (value === undefined || value === '') return null
         const text = String(value)
         if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
            throw new AppError(`${label} must be a date written as YYYY-MM-DD`, 400)
         }
         const ms = Date.parse(`${text}T00:00:00.000Z`)
         if (Number.isNaN(ms)) throw new AppError(`${label} is not a real date`, 400)
         return ms
      }
      const toStart = startOfDay(req.query.to, 'to') ?? today
      const fromStart =
         startOfDay(req.query.from, 'from') ?? toStart - (DEFAULT_RANGE_DAYS - 1) * DAY
      if (fromStart > toStart) {
         return next(new AppError('The start date must be on or before the end date', 400))
      }
      const days = Math.round((toStart - fromStart) / DAY) + 1
      if (days > MAX_RANGE_DAYS) {
         return next(
            new AppError(`A range cannot be longer than ${MAX_RANGE_DAYS} days`, 400)
         )
      }
      const from = new Date(fromStart)
      // The last millisecond of the chosen end day, so that day counts in full.
      const to = new Date(toStart + DAY - 1)
      const prevFrom = new Date(fromStart - days * DAY)
      const in24h = new Date(now.getTime() + DAY)
      const settings = await getSettings()

      // Both windows in one bounded read; split in memory.
      const paid = await Order.find({ ...PAID_ORDER, createdAt: { $gte: prevFrom, $lte: to } })
         .select('total items createdAt')
         .lean()
      const current = paid.filter((o) => o.createdAt >= from)
      const previous = paid.filter((o) => o.createdAt < from)
      const sum = (os: typeof paid, f: (o: (typeof paid)[number]) => number) =>
         os.reduce((s, o) => s + f(o), 0)
      const revenue = sum(current, (o) => o.total)
      const prevRevenue = sum(previous, (o) => o.total)
      const grossMargin = revenue - sum(current, (o) => orderCost(o.items))
      const prevGrossMargin = prevRevenue - sum(previous, (o) => orderCost(o.items))

      // One bucket per day, empty days included.
      const series = Array.from({ length: days }, (_, i) => ({
         date: isoDay(new Date(from.getTime() + i * DAY)),
         revenue: 0,
         bookings: 0,
      }))
      const byDay = new Map(series.map((b) => [b.date, b]))
      const byVertical = Object.fromEntries(
         Object.values(VERTICALS).map((v) => [v, { vertical: v, bookings: 0, revenue: 0, margin: 0 }])
      )
      const listings = new Map<string, { listingLabel: string; vertical: string; units: number; revenue: number }>()
      for (const o of current) {
         const bucket = byDay.get(isoDay(o.createdAt))
         if (bucket) {
            bucket.revenue += o.total
            bucket.bookings += 1
         }
         const seen = new Set<string>()
         for (const it of o.items) {
            const v = byVertical[it.vertical]
            if (!v) continue
            if (!seen.has(it.vertical)) v.bookings += 1
            seen.add(it.vertical)
            v.revenue += it.lineTotal
            v.margin += it.lineTotal - lineCost(it)
            const key = String(it.listingId)
            const row = listings.get(key) ?? {
               listingLabel: it.listingLabel,
               vertical: it.vertical,
               units: 0,
               revenue: 0,
            }
            row.units += it.quantity
            row.revenue += it.lineTotal
            listings.set(key, row)
         }
      }

      const [
         newCustomers,
         prevNewCustomers,
         enquiriesWon,
         prevEnquiriesWon,
         [outstanding],
         expiring24h,
         [collected],
         awaitingCompletion,
         awaitingDocuments,
         departingSoon,
         enquiriesOverdue,
         failedPayments24h,
         reversedPayments,
         hotelStatus,
         listingStatus,
         restaurantStatus,
      ] = await Promise.all([
         Customer.countDocuments({ createdAt: { $gte: from, $lte: to } }),
         Customer.countDocuments({ createdAt: { $gte: prevFrom, $lt: from } }),
         Enquiry.countDocuments({ stage: 'WON', updatedAt: { $gte: from, $lte: to } }),
         Enquiry.countDocuments({ stage: 'WON', updatedAt: { $gte: prevFrom, $lt: from } }),
         Order.aggregate([
            { $match: UNPAID_CASH },
            { $group: { _id: null, amount: { $sum: '$total' }, count: { $sum: 1 } } },
         ]),
         Order.countDocuments({ ...UNPAID_CASH, cashDeadline: { $gte: now, $lte: in24h } }),
         Order.aggregate([
            {
               $match: {
                  paymentMethod: PAYMENT_METHOD.CASH,
                  paymentStatus: PAYMENT_STATUS.PAID,
                  paidAt: { $gte: from, $lte: to },
               },
            },
            { $group: { _id: null, amount: { $sum: '$total' } } },
         ]),
         // The workflow's two stages after the payment (as the bookings queues).
         Order.countDocuments(pendingCompletionFilter()),
         Order.countDocuments(pendingDocumentFilter()),
         Order.countDocuments({
            status: ORDER_STATUS.CONFIRMED,
            travelDate: { $gte: now, $lte: new Date(now.getTime() + 2 * DAY) },
         }),
         Enquiry.countDocuments({
            firstContactAt: { $exists: false },
            stage: { $nin: ['WON', 'LOST'] },
            createdAt: { $lt: new Date(now.getTime() - settings.enquirySlaHours * 3600000) },
         }),
         Order.countDocuments({
            paymentStatus: PAYMENT_STATUS.FAILED,
            updatedAt: { $gte: new Date(now.getTime() - DAY) },
         }),
         Order.countDocuments({ paymentStatus: PAYMENT_STATUS.REVERSED }),
         statusCounts(Hotel),
         statusCounts(Listing),
         statusCounts(Restaurant),
      ])

      // Duty Free shops count as inventory too.
      const dutyFreeStatus = await statusCounts(DutyFreeShop)
      const countStatus = (s: string) =>
         (hotelStatus[s] ?? 0) + (listingStatus[s] ?? 0) + (restaurantStatus[s] ?? 0) + (dutyFreeStatus[s] ?? 0)
      const delta = (value: number, prev: number) => ({ value, previous: prev })

      const body: Record<string, any> = {
         // Every figure below is francs: order totals are stored in the base.
         currency: BASE_CURRENCY,
         // Francs per 1 USD and per 1 EUR today, so the panel can show these
         // figures in dollars or euros for a role that may not open Settings.
         rates: currentRates(),
         dataAsOf: now.toISOString(),
         period: { days, from: from.toISOString(), to: to.toISOString() },
         headline: {
            revenue: delta(revenue, prevRevenue),
            bookings: delta(current.length, previous.length),
            averageBooking: delta(
               current.length ? Math.round(revenue / current.length) : 0,
               previous.length ? Math.round(prevRevenue / previous.length) : 0
            ),
            grossMargin: delta(grossMargin, prevGrossMargin),
            marginPercent: delta(
               revenue ? (grossMargin / revenue) * 100 : 0,
               prevRevenue ? (prevGrossMargin / prevRevenue) * 100 : 0
            ),
            newCustomers: delta(newCustomers, prevNewCustomers),
            enquiriesWon: delta(enquiriesWon, prevEnquiriesWon),
         },
         cash: {
            outstanding: { amount: outstanding?.amount ?? 0, count: outstanding?.count ?? 0 },
            expiring24h,
            collectedInPeriod: collected?.amount ?? 0,
         },
         series,
         byVertical: Object.values(byVertical),
         topListings: [...listings.values()].sort((a, b) => b.units - a.units).slice(0, 5),
         actions: {
            awaitingCompletion,
            cashExpiring24h: expiring24h,
            awaitingDocuments,
            departingSoon,
            enquiriesOverdue,
            failedPayments24h,
            reversedPayments,
            // E-Visa: new applications, and those the customer just sent documents to.
            visaToReview: await VisaApplication.countDocuments(visaToReviewFilter()),
            // Recruitment: postings recruiters sent, and recruiter requests, waiting for the office.
            jobsToApprove: await JobPosting.countDocuments({ status: 'PENDING_APPROVAL' }),
            recruitersToApprove: await Recruiter.countDocuments({ status: 'PENDING' }),
            // Equipment: problems customers reported that are not settled yet (open or in progress).
            equipmentIssuesOpen: await EquipmentIssue.countDocuments({ status: { $in: ['OPEN', 'IN_PROGRESS'] } }),
            // 2026-12-28: equipment booked without a price, reviews to moderate, applications not looked at yet…
            pricesToSet: await Order.countDocuments(pendingPriceFilter()),
            reviewsToApprove: await Review.countDocuments({ status: REVIEW_STATUS.PENDING }),
            candidateApplications: await JobApplication.countDocuments({ stage: 'APPLIED' }),
            // …and how many customers and candidates are recorded: figures, not alarms.
            customersTotal: await Customer.countDocuments({ deletedAt: null }),
            candidatesTotal: await CandidateProfile.countDocuments({}),
         },
         inventoryByKind: await inventoryByKind(),
         inventory: {
            published: countStatus(LISTING_STATUS.PUBLISHED),
            inactive: countStatus(LISTING_STATUS.INACTIVE),
         },
      }

      // Order rows carry customer names: only for admins who may open bookings.
      const permissions: string[] = (req as any).adminAccess?.permissions ?? []
      if (permissions.includes('orders:read')) {
         const recent = await Order.find({})
            .sort({ _id: -1 })
            .limit(8)
            .select('reference customer items total currency baseCurrency chargedTotal chargedCurrency paymentStatus paymentMethod status priceRequest createdAt')
            .populate('customer', 'firstName lastName')
            .lean()
         body.recentOrders = recent.map((o: any) => ({
            id: String(o._id),
            reference: o.reference,
            customerName: o.customer
               ? `${o.customer.firstName} ${o.customer.lastName ?? ''}`.trim()
               : '',
            services: [...new Set((o.items ?? []).map((i: any) => i.vertical))],
            // Shown as charged, with the francs beside it — like the bookings list.
            total: o.total,
            // `total`'s currency, as on the order list (dto/admin/order.dto).
            currency: o.baseCurrency ?? o.currency,
            chargedTotal: o.chargedTotal,
            chargedCurrency: o.chargedCurrency,
            paymentStatus: o.paymentStatus,
            paymentMethod: o.paymentMethod,
            status: o.status,
            priceStatus: priceStatusOf(o),
            createdAt: o.createdAt,
         }))
      }

      return sendResponse(res, 200, 'OK', body)
   }
)
