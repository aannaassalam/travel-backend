import { NextFunction, Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'

import { AUDIT_ACTIONS } from '../../constants/admin.constants'
import { FULFILMENT_STATUS, LISTING_STATUS, LOCALES, ORDER_STATUS } from '../../constants/domain.constants'
import { presentOrder } from '../../dto/admin/order.dto'
import {
   presentAdminEquipment,
   presentAdminEquipmentCategory,
   presentAdminIssue,
   presentStockMove,
} from '../../dto/admin/equipment.dto'
import { Customer } from '../../model/customerModel.admin'
import { NOTIFICATION_EVENTS } from '../../model/enquiryModel'
import { EquipmentIssue, ISSUE_RESOLUTIONS, ISSUE_STATUSES } from '../../model/equipmentIssueModel'
import {
   EQUIPMENT_MODES,
   EQUIPMENT_RATES,
   Equipment,
   EquipmentCategory,
   EquipmentStockMove,
   equipmentPublishBlockers,
   IEquipment,
   IEquipmentCategory,
   SALE_PROMO,
   STOCK_COUNTERS,
} from '../../model/equipmentModel'
import { Order } from '../../model/orderModel'
import { parseFee, parseGeo, parseMoney } from '../../model/shared.schema'
import {
   createDoc,
   deactivateDoc,
   deleteDoc,
   listStatusFilter,
   paginate,
   sortBy,
   updateDoc,
} from '../../services/adminCrud.service'
import { recordAudit } from '../../services/auditLog.service'
import {
   applyStockAction,
   canReportIssue,
   equipmentLineOf,
   installEquipmentOf,
   logMove,
   parseCount,
   replaceUnits,
   reportPeriod,
   returnEquipmentOf,
   STOCK_ACTIONS,
   StockAction,
   usageReport,
} from '../../services/equipment.service'
import { notifyOrder } from '../../services/notifications/notify.service'
import { applyPromotion } from '../../services/promotion.service'
import { cleanText, signedVisaLink } from '../../services/visa.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { uniqueSlug } from '../../utils/uniqueSlug'
import { suppliersOf } from './orderController'
import { supplierRef } from './supplierController'
import { images, localizedIn, sortOrder, text } from './vehicleSaleController'

/**
 * Equipment, admin side (round 13, 2026-12-04): categories and equipment
 * (inventory:*), the stock actions, the reported problems and the usage report,
 * and the two steps that close an equipment booking (orders:write). Every
 * write goes through the audit log; the counters move only through
 * services/equipment.service, never a request body.
 */

const ENTITY = { CATEGORY: 'EquipmentCategory', EQUIPMENT: 'Equipment', ISSUE: 'EquipmentIssue', ORDER: 'Order' }
const actorOf = (req: Request) => String((req as any).admin?.email ?? 'office')
const escapeRx = (v: string) => v.replace(/\0/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const searchRx = (v: unknown) => {
   const term = typeof v === 'string' ? v.trim().slice(0, 80) : ''
   return term ? new RegExp(escapeRx(term), 'i') : undefined
}
const counterOf = (e: any) => Object.fromEntries(STOCK_COUNTERS.map((k) => [k, e?.[k] ?? 0]))

// ================================================================ categories

const categoryInput = (raw: any, creating: boolean) => {
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 120, true)
   if (raw.image !== undefined) body.image = text(raw.image, 'Cover photo', 1000)
   if (raw.sortOrder !== undefined) body.sortOrder = sortOrder(raw.sortOrder)
   if (raw.isActive !== undefined) body.isActive = Boolean(raw.isActive)
   return body
}

export const listCategories = catchAsync(async (_req: Request, res: Response) => {
   const [items, counts] = await Promise.all([
      EquipmentCategory.find().sort({ sortOrder: 1, 'name.fr': 1 }).limit(500),
      Equipment.aggregate([{ $group: { _id: '$category', n: { $sum: 1 } } }]),
   ])
   const n = new Map(counts.map((c: any) => [String(c._id), c.n as number]))
   return sendResponse(res, 200, 'OK', {
      items: items.map((c) => presentAdminEquipmentCategory({ ...c.toObject(), equipmentCount: n.get(String(c._id)) ?? 0 })),
   })
})

export const createCategory = catchAsync(async (req: Request, res: Response) => {
   const category = await createDoc<IEquipmentCategory>(req, EquipmentCategory, categoryInput(req.body ?? {}, true), {
      entityType: ENTITY.CATEGORY,
   })
   return sendResponse(res, 201, 'Category added', { category: presentAdminEquipmentCategory(category) })
})

export const updateCategory = catchAsync(async (req: Request, res: Response) => {
   const category = await updateDoc<IEquipmentCategory>(req, EquipmentCategory, req.params.id, categoryInput(req.body ?? {}, false), {
      entityType: ENTITY.CATEGORY,
   })
   return sendResponse(res, 200, 'Category saved', { category: presentAdminEquipmentCategory(category) })
})

/** Refused while equipment names it (inactive ones too). */
export const deleteCategory = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!isValidObjectId(req.params.id)) return next(new AppError('Category not found', 404))
   const used = await Equipment.countDocuments({ category: req.params.id })
   if (used) throw new AppError(`${used} equipment item(s) in this category. Move them first.`, 409, 'IN_USE')
   await deleteDoc(req, EquipmentCategory, { _id: req.params.id }, { entityType: ENTITY.CATEGORY })
   return sendResponse(res, 200, 'Category deleted', {})
})

// ================================================================= equipment

/** Whole francs, 0 or more; a blank box is 0 (a rate not offered, no deposit, installation included). */
const francs = (raw: unknown, label: string) => {
   const m = parseMoney(raw)
   const n = m?.CDF ?? 0
   if (!Number.isInteger(n) || n < 0) throw new AppError(`${label} must be 0 FC or more`, 400)
   return { CDF: n }
}

const specsIn = (raw: unknown) => {
   if (!Array.isArray(raw) || raw.length > 20) throw new AppError('Specifications: a list of 20 rows at most', 400)
   return raw
      .map((s: any) => ({ label: text(s?.label, 'Specification name', 60), value: text(s?.value, 'Specification value', 120) }))
      .filter((s) => s.label || s.value)
      .map((s) => {
         if (!s.label || !s.value) throw new AppError('Each specification needs a name and a value', 400)
         return s
      })
}

const categoryRef = async (raw: unknown) => {
   if (raw === null || raw === '') return null
   const id = typeof raw === 'string' ? raw : String((raw as any)?.id ?? (raw as any)?._id ?? '')
   if (!isValidObjectId(id) || !(await EquipmentCategory.exists({ _id: id }))) {
      throw new AppError('Category: choose one from the list', 400, 'CATEGORY_REQUIRED')
   }
   return id
}

/** The other towns, each once and not the first place's; the whole list is sent and replaced. */
const locationsIn = (raw: unknown, firstCity: string) => {
   if (!Array.isArray(raw) || raw.length > 30) throw new AppError('Places: a list of 30 at most', 400)
   const seen = new Set([firstCity.trim().toLowerCase()])
   return raw.map((l: any) => {
      const city = text(l?.city, 'Town', 80, true)
      if (seen.has(city.toLowerCase())) throw new AppError(`${city} is in the list twice`, 400, 'DUPLICATE_CITY')
      seen.add(city.toLowerCase())
      const geo = l?.geo ? parseGeo(l.geo) : undefined
      return { city, address: text(l?.address, 'Collection address', 300), ...(geo ? { geo } : {}) }
   })
}

const PROMO_SLOTS = [...EQUIPMENT_RATES.map((r) => ({ promo: r.promo, sell: r.sell, label: r.label })), SALE_PROMO]

/** What a body may set; slug, status, counters (but `totalUnits` on create) and createdBy never. Only what it carries is checked. */
const equipmentInput = async (raw: any, creating: boolean, current?: IEquipment | null) => {
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 160, true)
   if (raw.description !== undefined) body.description = localizedIn(raw.description, 'Description', 4000)
   if (raw.category !== undefined) body.category = await categoryRef(raw.category)
   if (creating || raw.mode !== undefined) {
      const mode = raw.mode ?? 'RENTAL'
      if (!(EQUIPMENT_MODES as readonly string[]).includes(mode)) throw new AppError('Mode: RENTAL or SALE', 400)
      if (current && mode !== current.mode && (current.bookedUnits || current.rentedUnits)) {
         throw new AppError('Units are booked or out on rental: the mode can change once they are back', 409, 'MODE_LOCKED')
      }
      body.mode = mode
   }
   if (raw.images !== undefined) body.images = images(raw.images)
   if (raw.videoUrl !== undefined) body.videoUrl = text(raw.videoUrl, 'Video', 1000)
   if (raw.specs !== undefined) body.specs = specsIn(raw.specs)
   for (const r of EQUIPMENT_RATES) {
      if (raw[r.sell] !== undefined) body[r.sell] = francs(raw[r.sell], `The ${r.label}`)
      if (raw[r.cost] !== undefined) body[r.cost] = francs(raw[r.cost], `The cost of the ${r.label}`)
   }
   for (const [field, label] of [
      ['deposit', 'The deposit'],
      ['salePrice', 'The sale price'],
      ['saleCostPrice', 'The sale cost'],
      ['installationFee', 'The installation fee'],
   ] as const) {
      if (raw[field] !== undefined) body[field] = francs(raw[field], label)
   }
   if (raw.installationNotes !== undefined) body.installationNotes = localizedIn(raw.installationNotes, 'Installation notes', 300)
   if (creating || raw.processingFee !== undefined) body.processingFee = parseFee(raw.processingFee) ?? { CDF: 0 }
   if (raw.owner !== undefined) body.owner = await supplierRef(raw.owner)
   if (raw.city !== undefined) body.city = text(raw.city, 'Town', 80)
   if (raw.pickupAddress !== undefined) body.pickupAddress = text(raw.pickupAddress, 'Collection address', 300)
   if (raw.geo !== undefined) body.geo = parseGeo(raw.geo)
   // Checked against the first town too when only that one changes.
   if (raw.otherLocations !== undefined || (body.city !== undefined && current?.otherLocations?.length)) {
      const places = locationsIn(raw.otherLocations ?? current?.toObject?.().otherLocations ?? [], body.city ?? current?.city ?? '')
      if (raw.otherLocations !== undefined) body.otherLocations = places
   }
   // Old prices (display only) and their one end day, checked against the prices as this save leaves them.
   applyPromotion(raw, body, current?.toObject?.() ?? null, PROMO_SLOTS)
   return body
}

const withRefs = (id: unknown) => Equipment.findById(id).populate('category', 'name').populate('owner', 'name phone')

export const listEquipment = catchAsync(async (req: Request, res: Response) => {
   const { category, mode, city } = req.query
   const filter: Record<string, any> = listStatusFilter(req.query.status)
   if (category && isValidObjectId(category)) filter.category = String(category)
   if (mode && (EQUIPMENT_MODES as readonly string[]).includes(String(mode))) filter.mode = String(mode)
   if (city) filter.$and = [{ $or: [{ city: String(city) }, { 'otherLocations.city': String(city) }] }]
   const rx = searchRx(req.query.q)
   if (rx) filter.$or = [...LOCALES.map((l) => ({ [`name.${l}`]: rx })), { slug: rx }, { city: rx }, { 'otherLocations.city': rx }]
   const { items, ...paging } = await paginate<IEquipment>(Equipment, filter, req, {
      ...sortBy(req.query.sort, { name: 'name.fr', city: 'city', mode: 'mode', status: 'status', updated: 'updatedAt' }),
      populate: 'category owner',
   })
   return sendResponse(res, 200, 'OK', { items: items.map(presentAdminEquipment), ...paging })
})

export const getEquipment = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const item = isValidObjectId(req.params.id) ? await withRefs(req.params.id) : null
   if (!item) return next(new AppError('Equipment not found', 404))
   return sendResponse(res, 200, 'OK', { equipment: presentAdminEquipment(item) })
})

/** `totalUnits` sets the starting stock (an ADDED move); after that the stock actions change it. */
export const createEquipment = catchAsync(async (req: Request, res: Response) => {
   const body = await equipmentInput(req.body ?? {}, true)
   const units = req.body?.totalUnits
   body.totalUnits = units === undefined || units === null || units === '' ? 0 : parseCount(units, 'Units')
   body.slug = await uniqueSlug(Equipment, [body.name.fr, body.city])
   body.createdBy = (req as any).admin?._id
   const item = await createDoc<IEquipment>(req, Equipment, body, { entityType: ENTITY.EQUIPMENT })
   await logMove(item._id, 'ADDED', item.totalUnits, actorOf(req), { note: 'Initial stock' })
   return sendResponse(res, 201, 'Equipment created', { equipment: presentAdminEquipment(await withRefs(item._id)) })
})

/** `totalUnits` in a body is ignored here: the stock changes only through POST /:id/stock. */
export const updateEquipment = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const current = isValidObjectId(req.params.id) ? await Equipment.findById(req.params.id) : null
   if (!current) return next(new AppError('Equipment not found', 404))
   const body = await equipmentInput(req.body ?? {}, false, current)
   await updateDoc<IEquipment>(req, Equipment, req.params.id, body, { entityType: ENTITY.EQUIPMENT })
   return sendResponse(res, 200, 'Equipment saved', { equipment: presentAdminEquipment(await withRefs(req.params.id)) })
})

export const publishEquipment = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const item = isValidObjectId(req.params.id) ? await Equipment.findById(req.params.id) : null
   if (!item) return next(new AppError('Equipment not found', 404))
   const blockers = equipmentPublishBlockers(item)
   if (blockers.length) return next(new AppError(`Cannot publish: ${blockers.join('; ')}`, 400, 'PUBLISH_BLOCKED'))
   await updateDoc<IEquipment>(req, Equipment, req.params.id, { status: LISTING_STATUS.PUBLISHED }, { entityType: ENTITY.EQUIPMENT })
   return sendResponse(res, 200, 'Equipment published', { equipment: presentAdminEquipment(await withRefs(req.params.id)) })
})

export const deactivateEquipment = catchAsync(async (req: Request, res: Response) => {
   await deactivateDoc<IEquipment>(req, Equipment, req.params.id, { entityType: ENTITY.EQUIPMENT })
   return sendResponse(res, 200, 'Equipment deactivated', { equipment: presentAdminEquipment(await withRefs(req.params.id)) })
})

/** For good. Refused while units are booked or out on rental; orders keep their own copy of what they sold. */
export const deleteEquipment = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const item = isValidObjectId(req.params.id) ? await Equipment.findById(req.params.id) : null
   if (!item) return next(new AppError('Equipment not found', 404))
   if (item.bookedUnits || item.rentedUnits) {
      throw new AppError('Units are booked or out on rental: delete it once they are back', 409, 'IN_USE')
   }
   await deleteDoc(req, Equipment, { _id: item._id }, { entityType: ENTITY.EQUIPMENT })
   return sendResponse(res, 200, 'Equipment deleted', {})
})

/** POST /equipment/:id/stock `{ action, count, note }`: TO_MAINTENANCE, FROM_MAINTENANCE, ADD_UNITS, REMOVE_UNITS. */
export const stockAction = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!isValidObjectId(req.params.id)) return next(new AppError('Equipment not found', 404))
   const action = String(req.body?.action ?? '') as StockAction
   if (!STOCK_ACTIONS.includes(action)) {
      return next(new AppError(`action: one of ${STOCK_ACTIONS.join(', ')}`, 400, 'INVALID_ACTION'))
   }
   const count = parseCount(req.body?.count)
   const note = cleanText(req.body?.note, 500) || undefined
   const before = await Equipment.findById(req.params.id).lean()
   if (!before) return next(new AppError('Equipment not found', 404))
   const after = await applyStockAction(req.params.id, action, count, actorOf(req), note)
   await recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: ENTITY.EQUIPMENT,
      entityId: String(after._id),
      before: counterOf(before),
      after: counterOf(after),
      reason: `${action} ${count}${note ? ` — ${note}` : ''}`,
   })
   return sendResponse(res, 200, 'Stock updated', { equipment: presentAdminEquipment(await withRefs(after._id)) })
})

/** GET /equipment/:id/moves?limit= — newest first (100 by default, 500 at most). */
export const listMoves = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!isValidObjectId(req.params.id)) return next(new AppError('Equipment not found', 404))
   const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 100, 1), 500)
   const moves = await EquipmentStockMove.find({ equipment: req.params.id })
      .sort({ at: -1, _id: -1 })
      .limit(limit)
      .populate('order', 'reference')
      .lean()
   return sendResponse(res, 200, 'OK', { items: moves.map(presentStockMove) })
})

// ================================================================== issues

const issueOut = async (req: Request, issue: any) =>
   presentAdminIssue(issue, await Promise.all((issue.photos ?? []).map((p: any) => signedVisaLink(req, p))))

const loadIssue = (id: unknown) =>
   EquipmentIssue.findById(id)
      .populate('order', 'reference status paymentStatus items')
      .populate('equipment', 'name')
      .populate({ path: 'customer', model: Customer, select: 'firstName lastName phone' })

/** GET /equipment/issues?status=&q=&order= — the queue; `order` narrows to one booking's. */
export const listIssues = catchAsync(async (req: Request, res: Response) => {
   const filter: Record<string, any> = {}
   if ((ISSUE_STATUSES as readonly string[]).includes(String(req.query.status))) filter.status = String(req.query.status)
   if (req.query.order && isValidObjectId(req.query.order)) filter.order = String(req.query.order)
   const rx = searchRx(req.query.q)
   if (rx) {
      const orders = await Order.find({ reference: rx, 'items.vertical': 'EQUIPMENT' }).select('_id').limit(200)
      filter.$or = [{ description: rx }, { order: { $in: orders.map((o) => o._id) } }]
   }
   const { items, ...paging } = await paginate<any>(EquipmentIssue, filter, req, { sort: { createdAt: -1, _id: -1 } })
   const full = await Promise.all(items.map((i: any) => loadIssue(i._id)))
   return sendResponse(res, 200, 'OK', {
      items: await Promise.all(full.filter(Boolean).map((i) => issueOut(req, i))),
      ...paging,
   })
})

const OPEN_ISSUE = ['OPEN', 'IN_PROGRESS']

/**
 * One office move on an issue, claimed atomically (a double click moves it
 * once), audited, and pushed to the customer.
 */
const moveIssue = async (
   req: Request,
   from: string[],
   set: Record<string, unknown>,
   event: string,
   note: string | undefined,
   work?: (issue: any) => Promise<void>
) => {
   if (!isValidObjectId(req.params.id)) throw new AppError('Problem not found', 404)
   const before = await EquipmentIssue.findById(req.params.id)
   if (!before) throw new AppError('Problem not found', 404)
   const claimed = await EquipmentIssue.findOneAndUpdate(
      { _id: before._id, status: { $in: from } },
      { $set: set, $push: { timeline: { at: new Date(), event, note, actor: actorOf(req) } } },
      { new: true }
   )
   if (!claimed) throw new AppError(`This problem is ${before.status.toLowerCase().replace('_', ' ')}`, 409, 'ISSUE_CLOSED')
   if (work) {
      try {
         await work(claimed)
      } catch (err) {
         // Put it back as it was: nothing moved.
         await EquipmentIssue.updateOne(
            { _id: before._id },
            before.resolution
               ? { $set: { status: before.status, resolution: before.resolution }, $pop: { timeline: 1 } }
               : { $set: { status: before.status }, $unset: { resolution: 1 }, $pop: { timeline: 1 } }
         )
         throw err
      }
   }
   await recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: ENTITY.ISSUE,
      entityId: String(before._id),
      before: before.toObject(),
      after: claimed.toObject(),
      reason: note,
   })
   void notifyOrder(NOTIFICATION_EVENTS.EQUIPMENT_ISSUE_UPDATE, before.order)
   return issueOut(req, await loadIssue(before._id))
}

export const startIssue = catchAsync(async (req: Request, res: Response) => {
   const note = cleanText(req.body?.note, 1000) || undefined
   return sendResponse(res, 200, 'Problem in progress', { issue: await moveIssue(req, ['OPEN'], { status: 'IN_PROGRESS' }, 'STARTED', note) })
})

/** `{ count, note }`: `count` good units go out in place of the faulty ones, which go to maintenance; resolved as REPLACED. */
export const replaceIssue = catchAsync(async (req: Request, res: Response) => {
   const count = parseCount(req.body?.count)
   const note = cleanText(req.body?.note, 1000) || undefined
   const by = actorOf(req)
   const issue = await moveIssue(
      req,
      OPEN_ISSUE,
      { status: 'RESOLVED', resolution: { kind: 'REPLACED', note: note ?? '', at: new Date(), by } },
      'REPLACED',
      note,
      async (claimed) => {
         const order = await Order.findById(claimed.order)
         if (!order || !canReportIssue(order)) throw new AppError('The booking is no longer out with the customer', 409, 'ORDER_CLOSED')
         const line = equipmentLineOf(order)!
         if (count > line.quantity) throw new AppError(`At most ${line.quantity} unit(s) on this booking`, 400, 'INVALID_COUNT')
         await replaceUnits(claimed.equipment, count, order._id, by, note)
      }
   )
   return sendResponse(res, 200, 'Units replaced', { issue })
})

/** `{ kind: REPLACED | REPAIRED | NO_ACTION, note }`. */
export const resolveIssue = catchAsync(async (req: Request, res: Response) => {
   const kind = String(req.body?.kind ?? '')
   if (!(ISSUE_RESOLUTIONS as readonly string[]).includes(kind)) {
      throw new AppError(`kind: one of ${ISSUE_RESOLUTIONS.join(', ')}`, 400, 'INVALID_KIND')
   }
   const note = cleanText(req.body?.note, 1000)
   const issue = await moveIssue(
      req,
      OPEN_ISSUE,
      { status: 'RESOLVED', resolution: { kind, note, at: new Date(), by: actorOf(req) } },
      'RESOLVED',
      note || undefined
   )
   return sendResponse(res, 200, 'Problem resolved', { issue })
})

/** `{ note }`, required: the customer reads why. */
export const rejectIssue = catchAsync(async (req: Request, res: Response) => {
   const note = cleanText(req.body?.note, 1000)
   if (!note) throw new AppError('Say why, for the customer', 400, 'NOTE_REQUIRED')
   const issue = await moveIssue(
      req,
      OPEN_ISSUE,
      { status: 'REJECTED', resolution: { kind: 'NO_ACTION', note, at: new Date(), by: actorOf(req) } },
      'REJECTED',
      note
   )
   return sendResponse(res, 200, 'Problem rejected', { issue })
})

// =================================================================== report

/** GET /equipment/report?from=&to=&category=&equipment= */
export const getReport = catchAsync(async (req: Request, res: Response) => {
   const period = reportPeriod(req.query.from, req.query.to)
   const id = (v: unknown) => (typeof v === 'string' && isValidObjectId(v) ? v : undefined)
   return sendResponse(res, 200, 'OK', await usageReport(period, { category: id(req.query.category), equipment: id(req.query.equipment) }))
})

// ========================================================= closing a booking

/** The whole number sent, or `fallback` when none was. */
const wholeOr = (raw: unknown, fallback: number) => (raw === undefined || raw === null || raw === '' ? fallback : Number(raw))

/** Equipment back, or installed: the booking is completed, with the completion text and e-mail. */
const complete = async (req: Request, order: any, before: any, event: string, detail: string) => {
   order.status = ORDER_STATUS.COMPLETED
   order.fulfilmentStatus = FULFILMENT_STATUS.DELIVERED
   const at = new Date()
   order.timeline.push({ at, event, detail, actorEmail: actorOf(req) })
   order.timeline.push({ at, event: `STATUS_${ORDER_STATUS.COMPLETED}`, actorEmail: actorOf(req) })
   await order.save()
   void notifyOrder(NOTIFICATION_EVENTS.ORDER_COMPLETED, order._id, { sms: true, office: 'COMPLETED' })
   await recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: ENTITY.ORDER,
      entityId: String(order._id),
      before,
      after: order.toObject(),
      reason: detail,
   })
   return presentOrder(order, await suppliersOf(order.items))
}

/** POST /orders/:id/equipment/return `{ returned, toMaintenance, note }` — returned defaults to all, toMaintenance to 0. */
export const confirmReturn = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const order = isValidObjectId(req.params.id) ? await Order.findById(req.params.id) : null
   if (!order) return next(new AppError('Order not found', 404))
   const before = order.toObject()
   const qty = equipmentLineOf(order)?.quantity ?? 0
   const returned = wholeOr(req.body?.returned, qty)
   const toMaintenance = wholeOr(req.body?.toMaintenance, 0)
   const note = cleanText(req.body?.note, 500) || undefined
   await returnEquipmentOf(order, { returned, toMaintenance, note }, actorOf(req))
   const missing = qty - returned
   const detail = [
      `${returned} returned`,
      toMaintenance && `${toMaintenance} to maintenance`,
      missing && `${missing} not returned`,
      note,
   ]
      .filter(Boolean)
      .join(', ')
   return sendResponse(res, 200, 'Return confirmed', { order: await complete(req, order, before, 'EQUIPMENT_RETURNED', detail) })
})

/** POST /orders/:id/equipment/installed `{ note }`. */
export const confirmInstalled = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const order = isValidObjectId(req.params.id) ? await Order.findById(req.params.id) : null
   if (!order) return next(new AppError('Order not found', 404))
   const before = order.toObject()
   const note = cleanText(req.body?.note, 500) || undefined
   await installEquipmentOf(order, actorOf(req), note)
   const detail = [`${equipmentLineOf(order)?.quantity ?? 0} installed`, note].filter(Boolean).join(', ')
   return sendResponse(res, 200, 'Installation confirmed', { order: await complete(req, order, before, 'EQUIPMENT_INSTALLED', detail) })
})
