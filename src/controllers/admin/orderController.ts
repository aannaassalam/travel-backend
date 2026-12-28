import { NextFunction, Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'

import { AUDIT_ACTIONS, PANEL_WORDS } from '../../constants/admin.constants'
import {
   ALLOWED_ORDER_TRANSITIONS,
   CANCELLATION_REASONS,
   FULFILMENT_STATUS,
   ORDER_STATUS,
   PAYMENT_STATUS,
} from '../../constants/domain.constants'
import { presentOrder, presentOrderList, SupplierContact } from '../../dto/admin/order.dto'
import { Customer } from '../../model/customerModel.admin'
import { Hotel, RatePlan } from '../../model/hotelModel'
import { Listing } from '../../model/listingModel'
import { NOTIFICATION_EVENTS } from '../../model/enquiryModel'
import { money, notifyOrder } from '../../services/notifications/notify.service'
import { tellPriceSet } from '../../services/notifications/customerMail.service'
import { applyPrice, assertPriced, parsePrice } from '../../services/orders/priceOnDemand.service'
import {
   commitOrderStock,
   releaseListing,
   releaseStay,
} from '../../services/orders/inventory.service'
import { Order } from '../../model/orderModel'
import {
   documentsDelivered,
   needsDocuments,
   orderStage,
   pendingCompletionFilter,
   pendingDocumentFilter,
   pendingPriceFilter,
   PRICED,
} from '../../services/orders/orderStage'
import { byWords, customerNameSort, paginate, sortBy } from '../../services/adminCrud.service'
import { forReader } from '../../middleware/adminAuth'
import { recordAudit } from '../../services/auditLog.service'
import { storage } from '../../services/storage'
import { cancelRideOfOrder } from '../../services/transfers/rideLifecycle'
import { releaseVehiclesOf, sellVehiclesOf } from '../../services/vehicleSale.service'
import { releaseEquipmentOf } from '../../services/equipment.service'
import { contractKindOf, ensureContract, voidContractsOnCancel } from '../../services/contract.service'
import { Equipment } from '../../model/equipmentModel'
import { Parking } from '../../model/vehicleSaleModel'
import { DutyFreeShop } from '../../model/dutyFreeModel'
import { resolveLocalized } from '../../model/shared.schema'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'

/** The changed order for someone who may read orders; its bare state otherwise. */
const orderFor = (req: Request, order: any) =>
   forReader(req, 'orders:read', () => presentOrder(order), {
      id: order._id.toString(),
      status: order.status,
      paymentStatus: order.paymentStatus,
      fulfilmentStatus: order.fulfilmentStatus,
   })

/** Free-text search box: NUL stripped (the driver throws on it) and capped so a pasted paragraph never becomes a regex. */
const searchTerm = (v: unknown) =>
   typeof v === 'string' ? v.replace(/\0/g, '').trim().slice(0, 80) : ''
const searchRx = (value: string) =>
   new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')

/**
 * §6.1: queues, not one list. Default landing is "Cash pending", the first
 * stage of the workflow. There is no "Needs action" queue (2026-11-09): with
 * cash only it repeated "Pending document".
 */
const QUEUE_FILTERS: Record<string, () => Record<string, any>> = {
   // Equipment booked without a price: the office's first move (2026-12-28).
   'price-pending': pendingPriceFilter,
   'cash-pending': () => ({
      ...PRICED,
      paymentMethod: 'CASH',
      paymentStatus: { $in: [PAYMENT_STATUS.UNPAID, PAYMENT_STATUS.PENDING] },
      status: { $ne: ORDER_STATUS.CANCELLED },
   }),
   // The workflow (2026-11-06): payment confirmed → documents → completion.
   // There is no separate "confirm" step: confirming the payment confirms the booking.
   'pending-document': pendingDocumentFilter,
   'pending-completion': pendingCompletionFilter,
   'departing-soon': () => ({
      status: ORDER_STATUS.CONFIRMED,
      travelDate: {
         $gte: new Date(),
         $lte: new Date(Date.now() + 48 * 60 * 60 * 1000),
      },
   }),
   completed: () => ({ status: ORDER_STATUS.COMPLETED }),
   cancellations: () => ({ status: ORDER_STATUS.CANCELLED }),
   all: () => ({}),
}

export const listOrders = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const queue = String(req.query.queue || 'cash-pending')
      const build = QUEUE_FILTERS[queue]
      if (!build) return next(new AppError(`Unknown queue: ${queue}`, 400))

      const filter: Record<string, any> = build()
      // §3: the reference read out over the phone is the primary lookup, but
      // the caller may equally give their name or number — so the customer
      // record is searched too and the order list is filtered to their ids.
      const q = searchTerm(req.query.q)
      if (q) {
         const rx = searchRx(q)
         const phones = [rx]
         // Local "0 81…" dialled form of a +243 E.164 phone.
         if (/^0\d+$/.test(q)) phones.push(searchRx('+243' + q.slice(1)))
         const customers = await Customer.find({
            $or: [
               ...phones.map((phone) => ({ phone })),
               { firstName: rx },
               { lastName: rx },
               { email: rx },
            ],
         })
            .select('_id')
            .limit(200)
         const search = {
            $or: [
               { reference: rx },
               // A vehicle for sale by its stock reference ("VS-000012").
               { 'items.stockRef': rx },
               { customer: { $in: customers.map((c) => c._id) } },
            ],
         }
         // The queue's own $or (pending completion) must stay in force as well.
         if (filter.$or) {
            filter.$and = [{ $or: filter.$or }, search]
            delete filter.$or
         } else {
            filter.$or = search.$or
         }
      }

      const sort =
         queue === 'cash-pending'
            ? ({ cashDeadline: 1, _id: 1 } as const) // §6.1: deadline ascending; _id settles ties across pages
            : ({ _id: -1 } as const)

      // A column header pressed in the panel overrides the queue's own order.
      const asked = sortBy(req.query.sort, {
         reference: 'reference',
         customer: customerNameSort,
         // By the words in the cell, not the codes under them.
         status: byWords('status', PANEL_WORDS.orderStatus),
         payment: byWords('paymentStatus', PANEL_WORDS.paymentStatus),
         documents: 'fulfilmentStatus',
         total: 'total',
         deadline: 'cashDeadline',
         travel: 'travelDate',
      })
      const { items, ...paging } = await paginate(Order, filter, req, {
         sort: sort as any,
         ...asked,
         populate: 'customer',
      })
      return sendResponse(res, 200, 'OK', {
         items: presentOrderList(items as any),
         ...paging,
      })
   }
)

/**
 * Counts for the queue tabs and the dashboard action panel: one per tab, "all"
 * included, so the number on a tab is the number of rows behind it.
 */
export const queueCounts = catchAsync(async (_req: Request, res: Response) => {
   const entries = await Promise.all(
      Object.entries(QUEUE_FILTERS).map(async ([key, build]) => [
         key,
         await Order.countDocuments(build()),
      ])
   )
   return sendResponse(res, 200, 'OK', Object.fromEntries(entries))
})

export const getOrder = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      /**
       * documentNumber is select:false, so it must be asked for explicitly —
       * but §6.2 wants it MASKED here, not absent. Without it the UI renders
       * "—", which reads as "no passport on file" rather than "hidden".
       *
       * Safe because the DTO only ever emits `documentNumberMasked`; the raw
       * value has no allow-list entry and the leak tests assert that. Revealing
       * it is a separate step-up-gated, reason-required, logged endpoint below.
       */
      const order = await Order.findById(req.params.id)
         .select('+travellers.documentNumber')
         .populate('customer')
      if (!order) return next(new AppError('Order not found', 404))
      return sendResponse(res, 200, 'OK', {
         order: presentOrder(order, await suppliersOf(order.items)),
      })
   }
)

/**
 * The supplier behind each line — the hotel's, or the listing's (a route's
 * travel agency) — with the details to reach them, keyed by the line's
 * `listingId`. So whoever is on duty can call the supplier from the booking.
 */
export const suppliersOf = async (items: { listingId?: unknown; vertical?: string }[]) => {
   const ids = items.map((i) => i.listingId).filter(Boolean)
   const equipmentIds = items.filter((i) => i.vertical === 'EQUIPMENT').map((i) => i.listingId)
   const [hotels, listings, parkings, shops, equipment] = await Promise.all([
      Hotel.find({ _id: { $in: ids } }).select('supplier').populate('supplier').lean(),
      Listing.find({ _id: { $in: ids } }).select('supplier').populate('supplier').lean(),
      Parking.find({ _id: { $in: ids } }).select('supplier').populate('supplier').lean(),
      DutyFreeShop.find({ _id: { $in: ids } }).select('name phone address city').lean(),
      // Equipment: its owner (agency = supplier), the office's to call. Looked up only for equipment lines.
      equipmentIds.length ? Equipment.find({ _id: { $in: equipmentIds } }).select('owner').populate('owner').lean() : [],
   ])
   const out = new Map<string, SupplierContact>()
   for (const r of [...hotels, ...listings, ...parkings, ...equipment.map((e: any) => ({ _id: e._id, supplier: e.owner }))] as any[]) {
      const s = r.supplier
      if (!s?._id) continue
      out.set(String(r._id), {
         id: String(s._id),
         name: s.name,
         phone: s.phone || undefined,
         email: s.email || undefined,
         contactName: s.contactName || undefined,
         address: s.address || undefined,
      })
   }
   // A Duty Free line's supplier is its shop: where the office collects it.
   for (const s of shops as any[]) {
      out.set(String(s._id), {
         id: String(s._id),
         name: resolveLocalized(s.name),
         phone: s.phone || undefined,
         address: [s.address, s.city].filter(Boolean).join(', ') || undefined,
      })
   }
   return out
}

const addTimeline = (order: any, req: Request, event: string, detail?: string, reason?: string) => {
   order.timeline.push({
      at: new Date(),
      event,
      detail,
      reason,
      actorEmail: (req as any).admin?.email,
   })
}

/**
 * §6.3: allow-listed transitions only, enforced server-side. Every manual
 * override requires a reason, stored and surfaced in the timeline and audit log.
 */
export const transitionOrder = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const { to, reason } = req.body
      const order = await Order.findById(req.params.id)
      if (!order) return next(new AppError('Order not found', 404))

      const allowed = ALLOWED_ORDER_TRANSITIONS[order.status] || []
      if (!allowed.includes(to)) {
         return next(
            new AppError(
               `Cannot move an order from ${order.status} to ${to}`,
               400
            )
         )
      }
      // A cancellation is explained; moving a booking on along the workflow is not.
      if (to === ORDER_STATUS.CANCELLED && !String(reason ?? '').trim()) {
         return next(new AppError('A reason is required to cancel', 400))
      }

      const before = order.toObject()

      if (to === ORDER_STATUS.CANCELLED) {
         const code = req.body.cancellationReason
         if (!code || !(code in CANCELLATION_REASONS)) {
            return next(
               new AppError('A valid cancellation reason code is required', 400)
            )
         }
         order.cancellationReason = code
         order.cancelledAt = new Date()

         /**
          * §6.3: cancelling automatically releases inventory back to the lot.
          * Manual re-adding will be forgotten and the client will fail to sell
          * stock it still owns.
          */
         /**
          * What goes back depends on what the order was holding. A paid order
          * holds SOLD stock; an unpaid one only a HOLD. This used to subtract
          * from `sold` for hotel rooms whatever the order's state, and did
          * nothing at all for flights, buses, cars and activities — so
          * cancelling an unpaid booking took a night off the sold count it had
          * never added to, and left every other kind of seat held for ever.
          */
         const paid = order.paymentStatus === PAYMENT_STATUS.PAID
         const heldIds = order.heldRatePlanIds ?? []
         for (const item of order.items) {
            if (item.roomTypeId) {
               if (paid && item.startDate) {
                  await RatePlan.updateMany(
                     {
                        roomType: item.roomTypeId,
                        date: { $gte: item.startDate, $lt: item.endDate || item.startDate },
                        sold: { $gte: item.quantity },
                     },
                     { $inc: { sold: -item.quantity } }
                  )
               } else if (heldIds.length) {
                  await releaseStay(heldIds, item.quantity)
               }
            } else if (item.listingId) {
               if (paid) {
                  await Listing.updateOne(
                     { _id: item.listingId, quantitySold: { $gte: item.quantity } },
                     { $inc: { quantitySold: -item.quantity } }
                  )
               } else {
                  await releaseListing(item.listingId, item.quantity)
               }
            }
         }
         order.heldRatePlanIds = undefined
         addTimeline(order, req, 'INVENTORY_RELEASED', `${order.items.length} item(s)`)
      }

      if (to === ORDER_STATUS.COMPLETED) {
         // Completed means paid for and delivered; an unpaid one is neither.
         if (order.paymentStatus !== PAYMENT_STATUS.PAID) {
            return next(
               new AppError('An unpaid order cannot be completed', 409, 'ORDER_UNPAID')
            )
         }
         // Then the documents: confirmed handed over before the booking closes.
         // Equipment closes with its own step, which moves its stock: the return, or the installation.
         if (['BOOKED', 'RENTED'].includes((order as any).equipment?.stock)) {
            return next(
               new AppError(
                  (order as any).equipment.mode === 'SALE'
                     ? 'Confirm the installation to complete this booking'
                     : 'Confirm the return to complete this booking',
                  409,
                  'EQUIPMENT_STEP_REQUIRED'
               )
            )
         }
         if (needsDocuments(order) && !documentsDelivered(order)) {
            return next(
               new AppError(
                  'Confirm the documents were handed over before completing the booking',
                  409,
                  'DOCUMENTS_PENDING'
               )
            )
         }
         order.fulfilmentStatus = FULFILMENT_STATUS.DELIVERED
      }

      order.status = to
      addTimeline(order, req, `STATUS_${to}`, undefined, reason || undefined)
      await order.save()

      // A vehicle for sale: back on sale when its order is cancelled, sold
      // when it is handed over — only the one this order reserved.
      if (to === ORDER_STATUS.CANCELLED) await releaseVehiclesOf(order)
      if (to === ORDER_STATUS.COMPLETED) await sellVehiclesOf(order)
      // Equipment: its units back (booked, or rented before their return); its contract voided unless signed by both.
      if (to === ORDER_STATUS.CANCELLED) {
         await releaseEquipmentOf(order, (req as any).admin?.email ?? 'office', 'Booking cancelled')
         await voidContractsOnCancel(order)
      }

      // App users are told by push. Cancellations are not texted (2026-10-26):
      // for anyone else the delivery log records SKIPPED.
      if (to === ORDER_STATUS.CANCELLED) {
         void notifyOrder(NOTIFICATION_EVENTS.ORDER_CANCELLED, order._id)
         // A transfer booking's ride goes with it (a ride holds no stock). Awaited
         // so the page's next read sees it cancelled; it never throws.
         await cancelRideOfOrder(order._id, order.cancellationReason!, 'OFFICE', reason)
      }
      // One of the few customer texts left (2026-10-26), and the office's last e-mail.
      if (to === ORDER_STATUS.COMPLETED) {
         void notifyOrder(NOTIFICATION_EVENTS.ORDER_COMPLETED, order._id, { sms: true, office: 'COMPLETED' })
      }

      await recordAudit(req, {
         action: AUDIT_ACTIONS.UPDATE,
         entityType: 'Order',
         entityId: order._id.toString(),
         before,
         after: order.toObject(),
         reason: reason || undefined,
      })

      return sendResponse(res, 200, `Order ${to.toLowerCase()}`, {
         order: orderFor(req, order),
      })
   }
)

const DOCUMENT_KINDS = ['ETICKET', 'VOUCHER', 'INVOICE']
/** Enough for a family's tickets in one go; the multer cap (10) sits above it. */
export const MAX_DOCUMENTS_PER_UPLOAD = 7

/**
 * Attach issued documents (e-tickets, vouchers, invoices) to an order.
 *
 * This is what DOCUMENTS_ISSUED had been missing: the Notifications screen
 * offered a template for the event, and nothing in the system could ever fire
 * it because there was no way to record that a document existed. The files
 * arrive with the request (multipart, field `files`, up to seven), are stored
 * privately (§6.5) and reached later through a signed link — only the key is
 * kept. One kind for the batch (`kind`), or one per file (`kinds`, a JSON list
 * in file order). The customer is told once, however many files came.
 */
export const attachDocument = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const files = ((req as any).files as Express.Multer.File[] | undefined) ?? []
      if (!files.length) return next(new AppError('Choose a file to attach', 400))
      if (files.length > MAX_DOCUMENTS_PER_UPLOAD) {
         return next(
            new AppError(`Attach up to ${MAX_DOCUMENTS_PER_UPLOAD} documents at a time`, 400)
         )
      }
      let kinds: unknown[]
      if (req.body?.kinds !== undefined) {
         try {
            kinds = JSON.parse(String(req.body.kinds))
         } catch {
            return next(new AppError('kinds must be a JSON list', 400))
         }
         if (!Array.isArray(kinds) || kinds.length !== files.length) {
            return next(new AppError('kinds must name one kind per file, in order', 400))
         }
      } else {
         kinds = files.map(() => req.body?.kind)
      }
      if (kinds.some((k) => !DOCUMENT_KINDS.includes(String(k)))) {
         return next(new AppError('kind must be ETICKET, VOUCHER or INVOICE', 400))
      }

      const order = await Order.findById(req.params.id)
      if (!order) return next(new AppError('Order not found', 404))
      if (order.status === ORDER_STATUS.CANCELLED) {
         return next(new AppError('A cancelled order cannot be issued documents', 409))
      }
      // Completed means handed over: the paperwork is closed with it.
      if (order.status === ORDER_STATUS.COMPLETED) {
         return next(new AppError('A completed order no longer takes documents', 409))
      }
      /**
       * A ticket or voucher is the thing being sold, so it is not handed over
       * before the money is recorded. An invoice is a request for payment and
       * may go out first.
       */
      if (kinds.some((k) => k !== 'INVOICE') && order.paymentStatus !== PAYMENT_STATUS.PAID) {
         return next(
            new AppError(
               'Record the payment before issuing a ticket or voucher',
               409,
               'ORDER_UNPAID'
            )
         )
      }
      const before = order.toObject()

      const issued: string[] = []
      for (const [i, file] of files.entries()) {
         const kind = String(kinds[i])
         /**
          * Stored here, in one step, rather than taking a storage key from the
          * request: a key in the body would let a caller attach ANY private
          * file they could name — another customer's ticket included. Always
          * private (§6.5): the customer reaches it through a short-lived
          * signed link.
          */
         const stored = await storage().save(
            {
               buffer: file.buffer,
               originalName: file.originalname,
               mimeType: file.mimetype,
               size: file.size,
            },
            { folder: `orders/${order.reference.toLowerCase()}`, visibility: 'private' }
         )
         // Re-issuing supersedes rather than replaces: a customer may already
         // hold the previous version, so support needs to see both.
         const previous = order.documents.filter((d: any) => d.kind === kind).length
         order.documents.push({
            kind,
            fileName: String(file.originalname).slice(0, 120),
            storageKey: stored.key,
            version: previous + 1,
            uploadedAt: new Date(),
            uploadedBy: (req as any).admin?.email,
         })
         issued.push(`${kind} v${previous + 1}`)
      }
      // A ticket or voucher attached is the documents handed over: the booking
      // moves on to completion. An invoice alone does not. Never step back from DELIVERED.
      if (
         kinds.some((k) => k !== 'INVOICE') &&
         order.fulfilmentStatus !== FULFILMENT_STATUS.DELIVERED
      ) {
         order.fulfilmentStatus = FULFILMENT_STATUS.DOCUMENTS_ISSUED
      }
      addTimeline(order, req, 'DOCUMENTS_ISSUED', issued.join(', '))
      await order.save()

      await recordAudit(req, {
         action: AUDIT_ACTIONS.UPDATE,
         entityType: 'Order',
         entityId: order._id.toString(),
         before,
         after: order.toObject(),
      })

      void notifyOrder(NOTIFICATION_EVENTS.DOCUMENTS_ISSUED, order._id, { office: 'DOCUMENTS' })

      return sendResponse(
         res,
         200,
         files.length === 1 ? 'Document attached' : `${files.length} documents attached`,
         { order: orderFor(req, order) }
      )
   }
)

/**
 * Take a document back — the wrong file was sent, or the right one to the
 * wrong booking. Allowed until the order is completed; after that the
 * paperwork is closed. The customer's signed links expire within minutes and
 * the file itself is removed, so nothing keeps serving it.
 */
export const removeDocument = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const order = await Order.findById(req.params.id)
      if (!order) return next(new AppError('Order not found', 404))
      if (order.status === ORDER_STATUS.COMPLETED) {
         return next(new AppError('Documents on a completed order cannot be removed', 409))
      }
      const doc = (order.documents as any).id(req.params.documentId)
      if (!doc) return next(new AppError('Document not found', 404))
      const before = order.toObject()
      const { storageKey, kind, version, fileName } = doc

      ;(order.documents as any).pull(doc._id)
      // No ticket or voucher left, and none confirmed handed over another way:
      // back to "paid, documents pending".
      if (
         !order.documents.some((d: any) => d.kind !== 'INVOICE') &&
         !order.timeline.some((t: any) => t.event === 'DOCUMENTS_DELIVERED') &&
         order.fulfilmentStatus === FULFILMENT_STATUS.DOCUMENTS_ISSUED
      ) {
         order.fulfilmentStatus = FULFILMENT_STATUS.DOCUMENTS_PENDING
      }
      addTimeline(order, req, 'DOCUMENT_REMOVED', `${kind} v${version} — ${fileName}`, req.body?.reason)
      await order.save()
      // The record is what matters; a file already gone is not an error.
      await storage()
         .remove(storageKey)
         .catch(() => undefined)

      await recordAudit(req, {
         action: AUDIT_ACTIONS.UPDATE,
         entityType: 'Order',
         entityId: order._id.toString(),
         before,
         after: order.toObject(),
         reason: req.body?.reason,
      })

      return sendResponse(res, 200, 'Document removed', { order: orderFor(req, order) })
   }
)

/**
 * The office recording that an order has been paid.
 *
 * A cash order: the money is in hand at the counter. An online order: MaxiCash
 * has the money, and its notice to this server never arrived or could not be
 * read — the office has seen the payment in its MaxiCash account and says so,
 * with that payment's reference as the reason. Without this, a customer who
 * paid online and whose notice went missing could only be cancelled.
 */
export const markCashReceived = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const order = await Order.findById(req.params.id)
      if (!order) return next(new AppError('Order not found', 404))
      const cash = order.paymentMethod === 'CASH'
      /**
       * §BUG-001: idempotent, and only while the order is open and unpaid.
       * Without this guard a second click double-fires the hold→sold
       * conversion, and a CANCELLED (inventory already released) order could be
       * revived straight to PAID. Open includes CONFIRMED: an order the office
       * confirmed before the money came, when there was still a separate
       * "confirm" button, is still owed (it used to be refused here).
       */
      if (
         ![ORDER_STATUS.SUBMITTED, ORDER_STATUS.CONFIRMED].includes(order.status as any) ||
         order.paymentStatus === PAYMENT_STATUS.PAID ||
         order.paymentStatus === PAYMENT_STATUS.REVERSED
      ) {
         return next(
            new AppError(cash ? 'Order is not awaiting cash payment' : 'Order is not awaiting payment', 409)
         )
      }
      assertPriced(order)
      if (!cash && !String(req.body?.reason ?? '').trim()) {
         return next(
            new AppError('Give the MaxiCash payment reference as the reason', 400, 'REASON_REQUIRED')
         )
      }
      const before = order.toObject()

      /**
       * Convert the hold into a sale. Checkout holds stock; only payment sells
       * it. Marking a cash order paid without this leaves `quantityHeld`
       * incremented forever — the unit is neither on sale nor counted as sold,
       * so it silently disappears from the catalogue.
       */
      // Once only, even if MaxiCash's own notice lands at this very moment.
      await commitOrderStock(order)
      order.heldRatePlanIds = undefined

      order.status = ORDER_STATUS.CONFIRMED
      order.paymentStatus = PAYMENT_STATUS.PAID
      order.paidAt = new Date()
      order.cashDeadline = undefined
      // (an online order the office had already confirmed may have its
      // documents out: that is not undone by recording the payment)
      if (cash || order.fulfilmentStatus === FULFILMENT_STATUS.NOT_STARTED) {
         order.fulfilmentStatus = FULFILMENT_STATUS.DOCUMENTS_PENDING
      }
      if (cash) addTimeline(order, req, 'CASH_RECEIVED', undefined, req.body.reason)
      else {
         addTimeline(
            order,
            req,
            'PAYMENT_RECEIVED',
            'Recorded by the office from the MaxiCash account',
            req.body.reason
         )
      }
      await order.save()

      void notifyOrder(NOTIFICATION_EVENTS.PAYMENT_RECEIVED, order._id, { office: 'PAID' })
      // An equipment or car rental: its contract, made now and pushed to the customer.
      if (contractKindOf(order)) await ensureContract(order._id)

      await recordAudit(req, {
         action: AUDIT_ACTIONS.UPDATE,
         entityType: 'Order',
         entityId: order._id.toString(),
         before,
         after: order.toObject(),
         reason: req.body.reason,
      })
      return sendResponse(res, 200, cash ? 'Cash recorded as received' : 'Payment recorded as received', {
         order: orderFor(req, order),
      })
   }
)

/**
 * POST /orders/:id/price `{ unitPrice, unitCost?, installationFee?, processingFee?, note? }`
 * — the price of equipment booked without one, in francs, per unit but the
 * fee. May be corrected until the booking is paid. The customer is told by
 * push, and by e-mail when an address is known; never texted.
 */
export const setPrice = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const order = isValidObjectId(req.params.id) ? await Order.findById(req.params.id) : null
   if (!order) return next(new AppError('Order not found', 404))
   const before = order.toObject()
   const again = Boolean(order.priceRequest?.setAt)
   await applyPrice(order, parsePrice(req.body), (req as any).admin?.email ?? 'office')
   addTimeline(order, req, 'PRICE_SET', `${money(order.chargedTotal, order.chargedCurrency)}${again ? ' (corrected)' : ''}`, order.priceRequest.note)
   await order.save()
   void tellPriceSet(order._id)
   await recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: 'Order',
      entityId: order._id.toString(),
      before,
      after: order.toObject(),
      reason: order.priceRequest.note,
   })
   // With the customer: the panel offers to write to them with the price.
   await order.populate('customer')
   return sendResponse(res, 200, 'Price set', { order: orderFor(req, order) })
})

/**
 * "Confirm document submission": the tickets, vouchers or vehicle papers
 * reached the customer another way than a file attached here (attaching one
 * already does this) — at the counter, by WhatsApp, by e-mail. The booking then
 * waits only to be completed. The customer is not messaged: nothing new is
 * there for them to open.
 */
export const markDocumentsDelivered = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const order = await Order.findById(req.params.id)
      if (!order) return next(new AppError('Order not found', 404))
      if (!orderStage(order).endsWith('PENDING_DOCUMENT')) {
         return next(new AppError('This booking is not waiting for its documents', 409))
      }
      const before = order.toObject()
      order.fulfilmentStatus = FULFILMENT_STATUS.DOCUMENTS_ISSUED
      const note = String(req.body?.reason ?? '').trim() || undefined
      addTimeline(
         order,
         req,
         'DOCUMENTS_DELIVERED',
         order.documents.some((d: any) => d.kind !== 'INVOICE')
            ? undefined
            : 'Handed over outside the site',
         note
      )
      await order.save()

      await recordAudit(req, {
         action: AUDIT_ACTIONS.UPDATE,
         entityType: 'Order',
         entityId: order._id.toString(),
         before,
         after: order.toObject(),
         reason: note,
      })
      return sendResponse(res, 200, 'Documents recorded as handed over', {
         order: orderFor(req, order),
      })
   }
)

/**
 * §6.2 / §14.5: unmasking traveller document data is deliberate,
 * reason-required and logged — a sensitive READ that still writes to the audit
 * log even though nothing changed (§2.2).
 */
export const unmaskTravellerDocument = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const { reason } = req.body
      if (!reason) {
         return next(
            new AppError('A typed reason is required to view document data', 400)
         )
      }
      const order = await Order.findById(req.params.id).select(
         '+travellers.documentNumber'
      )
      if (!order) return next(new AppError('Order not found', 404))

      const traveller = order.travellers.find(
         (t: any) => t._id.toString() === req.params.travellerId
      )
      if (!traveller) return next(new AppError('Traveller not found', 404))

      await recordAudit(req, {
         action: AUDIT_ACTIONS.PASSPORT_UNMASKED,
         entityType: 'Order',
         entityId: order._id.toString(),
         reason,
      })

      return sendResponse(res, 200, 'Document revealed', {
         documentNumber: traveller.documentNumber,
      })
   }
)

export const addInternalNote = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const order = await Order.findById(req.params.id)
      if (!order) return next(new AppError('Order not found', 404))
      // §6.2: internal notes are never customer-visible.
      order.internalNotes = req.body.note ?? order.internalNotes
      addTimeline(order, req, 'NOTE_ADDED', req.body.note)
      await order.save()
      return sendResponse(res, 200, 'Note saved', {
         order: orderFor(req, order),
      })
   }
)
