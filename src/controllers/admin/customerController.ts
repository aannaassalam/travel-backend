import { NextFunction, Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'

import { AUDIT_ACTIONS } from '../../constants/admin.constants'
import {
   presentCustomer,
   presentCustomerList,
   presentOrderList,
} from '../../dto/admin/order.dto'
import { Customer } from '../../model/customerModel.admin'
import { Order } from '../../model/orderModel'
import { getSettings } from '../../model/settingsModel'
import { DeviceToken } from '../../model/deviceTokenModel'
import { PhoneVerification } from '../../model/phoneVerificationModel'
import { Review } from '../../model/reviewModel'
import { deleteDoc, paginate, sortBy, updateDoc } from '../../services/adminCrud.service'
import { recordAudit } from '../../services/auditLog.service'
import { removeCustomerRecruitment } from '../../services/jobAccount.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { forReader } from '../../middleware/adminAuth'

/** Free-text search box: NUL stripped (the driver throws on it) and capped so a pasted paragraph never becomes a regex. */
const searchTerm = (v: unknown) =>
   typeof v === 'string' ? v.replace(/\0/g, '').trim().slice(0, 80) : ''
// §BUG-007: escape before building the RegExp — an unescaped user string is a
// malformed regex that makes the driver throw and leak Mongo internals (e.g.
// Location51091), and at worst a ReDoS.
const searchRx = (value: string) =>
   new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')

export const listCustomers = catchAsync(async (req: Request, res: Response) => {
   const q = searchTerm(req.query.q)
   const filter: Record<string, any> = {}
   if (q) {
      // §8: searchable by phone (primary), name, email.
      const rx = searchRx(q)
      filter.$or = [
         { phone: rx },
         { firstName: rx },
         { lastName: rx },
         { email: rx },
      ]
   }
   const { items, ...paging } = await paginate(
      Customer,
      filter,
      req,
      sortBy(req.query.sort, {
         name: ['firstName', 'lastName'],
         phone: 'phone',
         status: 'isBlocked',
         since: 'createdAt',
      })
   )
   return sendResponse(res, 200, 'OK', {
      // Phones masked in the list (§8) — a screenshot must not be a database.
      items: presentCustomerList(items as any),
      ...paging,
   })
})

export const getCustomer = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const customer = await Customer.findById(req.params.id)
      if (!customer) return next(new AppError('Customer not found', 404))

      const orders = await Order.find({ customer: customer._id })
         .sort({ _id: -1 })
         .limit(50)

      // §8: lifetime value.
      const lifetimeValue = orders
         .filter((o) => o.paymentStatus === 'PAID')
         .reduce((sum, o) => sum + o.total, 0)

      return sendResponse(res, 200, 'OK', {
         customer: presentCustomer(customer),
         orders: presentOrderList(orders),
         lifetimeValue,
      })
   }
)

export const updateCustomer = catchAsync(async (req: Request, res: Response) => {
   const customer = await updateDoc<any>(
      req,
      Customer,
      req.params.id,
      {
         firstName: req.body.firstName,
         lastName: req.body.lastName,
         email: req.body.email,
         phone: req.body.phone,
         city: req.body.city,
         internalNotes: req.body.internalNotes,
         isBlocked: req.body.isBlocked,
      },
      { entityType: 'Customer' }
   )
   return sendResponse(res, 200, 'Customer updated', {
      // The full profile only for someone who may read customers.
      customer: forReader(req, 'customers:read', () => presentCustomer(customer), {
         id: customer._id.toString(),
         isBlocked: customer.isBlocked,
      }),
   })
})

/**
 * §8 / §14.4: bulk customer export. This is the most valuable dataset in the
 * system to an attacker and the most likely thing to walk out of the building.
 *
 * Route-level middleware already enforces step-up re-authentication. Here the
 * export is bounded by the configured cap, logged, and alerted out-of-band.
 *
 * ponytail: returns rows inline, bounded by the cap. §14.4 wants this queued
 * with a 15-minute signed single-use link and a watermark — that needs a job
 * runner and object storage, neither of which is chosen yet (storage was
 * dropped with Azure). The cap, the log and the alert are the controls that
 * matter most and they are live now.
 */
export const exportCustomers = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const settings = await getSettings()
      const cap = settings.customerExportRowCap

      const total = await Customer.countDocuments()
      if (total > cap) {
         return next(
            new AppError(
               `Export would return ${total} rows, above the configured cap of ${cap}. Narrow the export or raise the cap in Settings.`,
               400
            )
         )
      }

      const customers = await Customer.find().limit(cap)

      await recordAudit(req, {
         action: AUDIT_ACTIONS.CUSTOMER_EXPORTED,
         entityType: 'Customer',
         reason: req.body.reason,
         after: { rows: customers.length, cap },
      })

      return sendResponse(res, 200, `${customers.length} customer(s) exported`, {
         rows: customers.map((c) => ({
            id: c._id.toString(),
            fullName: [c.firstName, c.lastName].filter(Boolean).join(' '),
            phone: c.phone,
            email: c.email,
            city: c.city,
            createdAt: c.createdAt,
         })),
         exportedAt: new Date().toISOString(),
         // §14.4: watermark so a leaked file is traceable to a session.
         watermark: `${(req as any).admin?.email} · session ${(req as any).adminSessionId}`,
      })
   }
)

/**
 * DELETE /customers/:id — an account with no bookings, and what hangs off it
 * (its devices, its pending phone check).
 *
 * One with bookings is refused: a booking is a record that stays, and it
 * names its customer — there is no copy of the booker on the order to fall
 * back on. Blocking is how such an account is switched off.
 */
export const deleteCustomer = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      const bookings = await Order.countDocuments({ customer: req.params.id })
      if (bookings) {
         return next(
            new AppError(
               `This customer has ${bookings} booking${bookings === 1 ? '' : 's'}. Bookings are kept as records, so the account cannot be deleted — block it instead.`,
               409,
               'HAS_BOOKINGS'
            )
         )
      }
      // Their candidate profile (and its files) and recruiter record go with the account.
      if (isValidObjectId(req.params.id) && (await Customer.exists({ _id: req.params.id }))) {
         await removeCustomerRecruitment(req.params.id, (req as any).admin?.email ?? 'office')
      }
      const customer = await deleteDoc<any>(req, Customer, { _id: req.params.id }, {
         entityType: 'Customer',
         // Enough to say who it was; the point of deleting is that the rest goes.
         snapshot: (c) => ({
            _id: c._id,
            firstName: c.firstName,
            lastName: c.lastName,
            phone: `…${String(c.phone ?? '').slice(-3)}`,
            isBlocked: c.isBlocked,
            createdAt: c.createdAt,
         }),
      })
      await Promise.all([
         DeviceToken.deleteMany({ customer: customer._id }),
         PhoneVerification.deleteMany({ phone: customer.phone }),
         // Their reviews stay, and keep counting, but no longer carry their name.
         Review.updateMany({ customer: customer._id }, { $set: { authorName: 'Client' } }),
      ])
      return sendResponse(res, 200, 'Customer deleted', {})
   }
)
