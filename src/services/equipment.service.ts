import { Types } from 'mongoose'
import { LISTING_STATUS, ORDER_STATUS, PAYMENT_STATUS, VERTICALS } from '../constants/domain.constants'
import {
   AVAILABLE_EXPR,
   availableOf,
   Equipment,
   EquipmentStockMove,
   STOCK_COUNTERS,
   StockMoveKind,
} from '../model/equipmentModel'
import { EquipmentIssue } from '../model/equipmentIssueModel'
import { Order } from '../model/orderModel'
import AppError from '../utils/appError'
import { cleanText, parseDay, todayDay } from './visa.service'

/**
 * Equipment stock and its order rules (round 13, 2026-12-04). The server is
 * the judge: every counter change is ONE conditional update, so two customers
 * racing for the last generator cannot both win, and every change writes an
 * `EquipmentStockMove` (the audit trail and the usage report).
 *
 * An order's own `equipment.stock` (BOOKED → RENTED → RETURNED, BOOKED → SOLD,
 * or → RELEASED) is claimed atomically before its counters move, so a payment
 * confirmed twice, or a cancel racing the expiry job, moves them once.
 *
 *   order placed          available → booked          (reserveEquipment)
 *   paid, RENTAL          booked → rented              (commitEquipmentOf)
 *   paid, SALE            stays booked until installed
 *   cancelled / expired   booked or rented → available (releaseEquipmentOf)
 *   returned              rented → available, n → maintenance, missing → removed
 *   installed             booked → sold
 */

const PUBLISHED = LISTING_STATUS.PUBLISHED
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/**
 * Units in one stock action or one booking line: stocks of 100 000+ chairs or
 * plates are real (the client, 2026-12-11), and a million units at any price
 * stays far below a float's exact range.
 */
export const MAX_EQUIPMENT_QUANTITY = 1_000_000

/** Equipment is ordered alone, one equipment per order: [message, code] when the requested lines break that. */
export const equipmentRefusal = (items: { vertical?: unknown }[]): [string, string] | null => {
   if (!items.some((i) => i?.vertical === VERTICALS.EQUIPMENT)) return null
   return items.length === 1
      ? null
      : ["Un équipement se commande seul : un équipement par commande, sans autre service.", 'EQUIPMENT_ALONE']
}

/** The customer's 409 when the units are not there (French: the clients fall back to it). */
export const unavailableMessage = (available: number) =>
   available > 0
      ? `Il ne reste que ${available} unité(s) disponible(s) pour cet équipement.`
      : "Cet équipement n'est pas disponible pour le moment."

/** A sale's installation as the customer asks for it: address required, a real day from tomorrow (Kinshasa). Throws a 400. */
export const parseInstallation = (raw: any, now = Date.now()) => {
   const address = cleanText(raw?.address, 1000)
   if (!address) {
      throw new AppError("Indiquez l'adresse où installer l'équipement.", 400, 'INSTALLATION_ADDRESS_REQUIRED')
   }
   if (address.length > 300) {
      throw new AppError("L'adresse d'installation est limitée à 300 caractères.", 400, 'INSTALLATION_ADDRESS_TOO_LONG')
   }
   const day = parseDay(raw?.preferredDate)
   const tomorrow = todayDay(now).getTime() + DAY_MS
   if (!day || day.getTime() < tomorrow || day.getTime() > tomorrow + 366 * DAY_MS) {
      throw new AppError("Choisissez une date d'installation à partir de demain.", 400, 'INVALID_INSTALLATION_DATE')
   }
   return {
      address,
      city: cleanText(raw?.city, 80) || undefined,
      preferredDate: day,
      notes: cleanText(raw?.notes, 500) || undefined,
   }
}

/** The order's equipment line (the first; a sale's installation line comes after it). */
export const equipmentLineOf = (order: { items?: any[] }) =>
   (order.items ?? []).find((i: any) => i?.vertical === VERTICALS.EQUIPMENT) as
      | { listingId: Types.ObjectId; quantity: number; listingLabel?: string; startDate?: Date; endDate?: Date; lineTotal?: number }
      | undefined

/**
 * Who an equipment booking is for, as contracts and invoices name them: the
 * client typed at checkout, else the account that booked. (On any other
 * booking the people typed are travellers: the account holder is the client.)
 */
export const clientNameOf = (order: { items?: any[]; travellers?: any[] }, customer: any) => {
   const typed = equipmentLineOf(order) ? order.travellers?.[0] : undefined
   const name = (p: any) => [p?.firstName, p?.lastName].filter(Boolean).join(' ').trim()
   return name(typed) || name(customer)
}

/** The audit trail. A failed write is logged, never thrown: the stock has already moved. */
export const logMove = (
   equipment: unknown,
   kind: StockMoveKind,
   count: number,
   actor: string,
   extra: { order?: unknown; note?: string } = {}
) =>
   count > 0
      ? EquipmentStockMove.create({ equipment, kind, count, actor, ...extra }).catch((err) =>
           console.error(`[equipment] stock move ${kind} not logged:`, (err as Error).message)
        )
      : Promise.resolve()

const countersOf = async (id: unknown) =>
   Equipment.findById(id).select(STOCK_COUNTERS.join(' ')).lean()

/** At least `n` available, as a query clause. */
const availableAtLeast = (n: number) => ({ $expr: { $gte: [AVAILABLE_EXPR, n] } })

// ------------------------------------------------------------------- checkout

/** Books `qty` units for an order; when not enough are left, changes nothing and says how many are. */
export const reserveEquipment = async (id: Types.ObjectId, qty: number, orderId: Types.ObjectId) => {
   const res = await Equipment.updateOne({ _id: id, status: PUBLISHED, ...availableAtLeast(qty) }, { $inc: { bookedUnits: qty } })
   if (res.modifiedCount === 1) {
      await logMove(id, 'BOOKED', qty, 'CUSTOMER', { order: orderId })
      return { ok: true as const, available: 0 }
   }
   const now = await countersOf(id)
   return { ok: false as const, available: now ? availableOf(now) : 0 }
}

/** Gives back what `reserveEquipment` booked when the order is not written after all. */
export const unbookEquipment = async (id: Types.ObjectId, qty: number, orderId: Types.ObjectId) => {
   const res = await Equipment.updateOne({ _id: id, bookedUnits: { $gte: qty } }, { $inc: { bookedUnits: -qty } })
   if (res.modifiedCount) await logMove(id, 'RELEASED', qty, 'SYSTEM', { order: orderId, note: 'Checkout failed' })
}

// ---------------------------------------------------------------- the order

/** Moves the order's `equipment.stock` from one of `from` to `to`; what it was, or undefined when it was none of them. */
const claim = async (orderId: unknown, from: string[], to: string) => {
   const before = await Order.findOneAndUpdate(
      { _id: orderId, 'equipment.stock': { $in: from } },
      { $set: { 'equipment.stock': to } },
      { projection: { 'equipment.stock': 1 } }
   ).lean()
   return (before as any)?.equipment?.stock as string | undefined
}

type EquipmentOrder = { _id: Types.ObjectId; items?: any[]; equipment?: any }

const isEquipmentOrder = (order: EquipmentOrder) => Boolean(order.equipment?.mode && equipmentLineOf(order))

/** Payment confirmed: a rental's units go out (booked → rented). A sale's stay booked until installed. Once only. */
export const commitEquipmentOf = async (order: EquipmentOrder, actor = 'SYSTEM') => {
   if (!isEquipmentOrder(order) || order.equipment.mode !== 'RENTAL') return
   const line = equipmentLineOf(order)!
   if ((await claim(order._id, ['BOOKED'], 'RENTED')) !== 'BOOKED') return
   const q = line.quantity
   const res = await Equipment.updateOne(
      { _id: line.listingId, bookedUnits: { $gte: q } },
      { $inc: { bookedUnits: -q, rentedUnits: q } }
   )
   if (!res.modifiedCount) console.error(`[equipment] ${line.listingId}: fewer booked units than order ${order._id} holds`)
   await logMove(line.listingId, 'RENTED', q, actor, { order: order._id })
   order.equipment.stock = 'RENTED'
}

/** Cancelled or expired: what the order still holds goes back — booked, or rented before its return. Once only. */
export const releaseEquipmentOf = async (order: EquipmentOrder, actor = 'SYSTEM', note?: string) => {
   if (!isEquipmentOrder(order)) return
   const line = equipmentLineOf(order)!
   const was = await claim(order._id, ['BOOKED', 'RENTED'], 'RELEASED')
   if (was !== 'BOOKED' && was !== 'RENTED') return
   const field = was === 'BOOKED' ? 'bookedUnits' : 'rentedUnits'
   const q = line.quantity
   await Equipment.updateOne({ _id: line.listingId, [field]: { $gte: q } }, { $inc: { [field]: -q } })
   await logMove(line.listingId, 'RELEASED', q, actor, { order: order._id, note })
   order.equipment.stock = 'RELEASED'
}

/** The office may confirm a return or an installation: paid, still open. */
const assertOpenPaid = (order: any) => {
   if (order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.COMPLETED) {
      throw new AppError('This booking is closed', 409, 'ORDER_CLOSED')
   }
   if (order.paymentStatus !== PAYMENT_STATUS.PAID) {
      throw new AppError('Record the payment first', 409, 'ORDER_UNPAID')
   }
}

/**
 * "Confirmer le retour": all of the rental's units come off `rented`; of those
 * back, `toMaintenance` go to maintenance; any not returned are written off the
 * total (REMOVED, "not returned"). Throws 409 when the units are not out.
 */
export const returnEquipmentOf = async (
   order: EquipmentOrder & { status?: string; paymentStatus?: string },
   input: { returned: number; toMaintenance: number; note?: string },
   actor: string
) => {
   if (!isEquipmentOrder(order) || order.equipment.mode !== 'RENTAL') {
      throw new AppError('This booking is not an equipment rental', 409, 'NOT_EQUIPMENT_RENTAL')
   }
   assertOpenPaid(order)
   const line = equipmentLineOf(order)!
   const q = line.quantity
   const { returned, toMaintenance, note } = input
   if (!Number.isInteger(returned) || returned < 0 || returned > q) {
      throw new AppError(`Returned: a whole number from 0 to ${q}`, 400, 'INVALID_COUNT')
   }
   if (!Number.isInteger(toMaintenance) || toMaintenance < 0 || toMaintenance > returned) {
      throw new AppError(`To maintenance: a whole number from 0 to ${returned}`, 400, 'INVALID_COUNT')
   }
   if ((await claim(order._id, ['RENTED'], 'RETURNED')) !== 'RENTED') {
      throw new AppError('This rental is not out with the customer', 409, 'EQUIPMENT_NOT_RENTED')
   }
   const missing = q - returned
   const res = await Equipment.updateOne(
      { _id: line.listingId, rentedUnits: { $gte: q }, totalUnits: { $gte: missing } },
      { $inc: { rentedUnits: -q, maintenanceUnits: toMaintenance, totalUnits: -missing } }
   )
   if (!res.modifiedCount) {
      await claim(order._id, ['RETURNED'], 'RENTED')
      throw new AppError("The equipment's counters do not match this rental: check its stock", 409, 'STOCK_DRIFT')
   }
   await logMove(line.listingId, 'RETURNED', returned, actor, { order: order._id, note })
   await logMove(line.listingId, 'TO_MAINTENANCE', toMaintenance, actor, { order: order._id, note })
   await logMove(line.listingId, 'REMOVED', missing, actor, { order: order._id, note: `Not returned${note ? ` — ${note}` : ''}` })
   order.equipment.stock = 'RETURNED'
   order.equipment.returnedAt = new Date()
}

/** "Installation effectuée": a paid sale's units are sold (booked → sold). Throws 409 when not booked. */
export const installEquipmentOf = async (
   order: EquipmentOrder & { status?: string; paymentStatus?: string },
   actor: string,
   note?: string
) => {
   if (!isEquipmentOrder(order) || order.equipment.mode !== 'SALE') {
      throw new AppError('This booking is not an equipment sale', 409, 'NOT_EQUIPMENT_SALE')
   }
   assertOpenPaid(order)
   const line = equipmentLineOf(order)!
   if ((await claim(order._id, ['BOOKED'], 'SOLD')) !== 'BOOKED') {
      throw new AppError('This sale holds no booked units', 409, 'EQUIPMENT_NOT_BOOKED')
   }
   const q = line.quantity
   const res = await Equipment.updateOne(
      { _id: line.listingId, bookedUnits: { $gte: q } },
      { $inc: { bookedUnits: -q, soldUnits: q } }
   )
   if (!res.modifiedCount) {
      await claim(order._id, ['SOLD'], 'BOOKED')
      throw new AppError("The equipment's counters do not match this sale: check its stock", 409, 'STOCK_DRIFT')
   }
   await logMove(line.listingId, 'SOLD', q, actor, { order: order._id, note })
   order.equipment.stock = 'SOLD'
   order.equipment.installedAt = new Date()
}

// ------------------------------------------------------------ office actions

export const STOCK_ACTIONS = ['TO_MAINTENANCE', 'FROM_MAINTENANCE', 'ADD_UNITS', 'REMOVE_UNITS'] as const
export type StockAction = (typeof STOCK_ACTIONS)[number]

const ACTION_RULES: Record<StockAction, (n: number) => { filter: object; inc: Record<string, number>; kind: StockMoveKind; short: string }> = {
   TO_MAINTENANCE: (n) => ({ filter: availableAtLeast(n), inc: { maintenanceUnits: n }, kind: 'TO_MAINTENANCE', short: 'available' }),
   FROM_MAINTENANCE: (n) => ({ filter: { maintenanceUnits: { $gte: n } }, inc: { maintenanceUnits: -n }, kind: 'FROM_MAINTENANCE', short: 'in maintenance' }),
   ADD_UNITS: (n) => ({ filter: {}, inc: { totalUnits: n }, kind: 'ADDED', short: '' }),
   REMOVE_UNITS: (n) => ({ filter: availableAtLeast(n), inc: { totalUnits: -n }, kind: 'REMOVED', short: 'available' }),
}

/** A whole count from 1 to MAX_EQUIPMENT_QUANTITY, or a 400. */
export const parseCount = (raw: unknown, label = 'Count') => {
   const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
   if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_EQUIPMENT_QUANTITY) {
      throw new AppError(`${label}: a whole number from 1 to ${MAX_EQUIPMENT_QUANTITY}`, 400, 'INVALID_COUNT')
   }
   return n
}

/** One of the office's stock actions on an equipment. Returns the equipment after it; 409 when the units are not there. */
export const applyStockAction = async (id: string, action: StockAction, n: number, actor: string, note?: string) => {
   const rule = ACTION_RULES[action](n)
   const after = await Equipment.findOneAndUpdate({ _id: id, ...rule.filter }, { $inc: rule.inc }, { new: true })
   if (!after) {
      const now = await countersOf(id)
      if (!now) throw new AppError('Equipment not found', 404)
      const have = action === 'FROM_MAINTENANCE' ? now.maintenanceUnits ?? 0 : availableOf(now)
      throw new AppError(`Only ${have} unit(s) ${rule.short}`, 409, 'STOCK_INSUFFICIENT')
   }
   await logMove(after._id, rule.kind, n, actor, { note })
   return after
}

/**
 * "Remplacer" on a reported problem: `n` good units go out in place of the
 * faulty ones, which come back to maintenance — so `n` available units move to
 * maintenance and the customer keeps the same quantity out.
 */
export const replaceUnits = async (equipmentId: unknown, n: number, orderId: unknown, actor: string, note?: string) => {
   const after = await Equipment.findOneAndUpdate(
      { _id: equipmentId, ...availableAtLeast(n) },
      { $inc: { maintenanceUnits: n } },
      { new: true }
   )
   if (!after) {
      const now = await countersOf(equipmentId)
      throw new AppError(`Only ${now ? availableOf(now) : 0} unit(s) available to replace with`, 409, 'EQUIPMENT_UNAVAILABLE')
   }
   await logMove(equipmentId, 'REPLACED', n, actor, { order: orderId, note })
   return after
}

/** A customer may report a problem while their equipment booking is paid and still open. */
export const canReportIssue = (order: { status?: string; paymentStatus?: string; items?: any[] }) =>
   Boolean(equipmentLineOf(order)) &&
   order.paymentStatus === PAYMENT_STATUS.PAID &&
   order.status !== ORDER_STATUS.CANCELLED &&
   order.status !== ORDER_STATUS.COMPLETED

// --------------------------------------------------------------- the report

/** `?from=&to=` (YYYY-MM-DD, both days whole): the last 30 days by default; at most 366 days. Throws a 400. */
export const reportPeriod = (fromRaw: unknown, toRaw: unknown, now = Date.now()) => {
   const today = todayDay(now)
   const to = toRaw ? parseDay(toRaw) : today
   const from = fromRaw ? parseDay(fromRaw) : new Date((to ?? today).getTime() - 29 * DAY_MS)
   if (!from || !to) throw new AppError('from and to are days (YYYY-MM-DD)', 400, 'INVALID_PERIOD')
   const end = new Date(to.getTime() + DAY_MS)
   if (end <= from || end.getTime() - from.getTime() > 366 * DAY_MS) {
      throw new AppError('The period must run forwards, a year at most', 400, 'INVALID_PERIOD')
   }
   return { from, to: end }
}

const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places

/** Hours of [a, b) inside [from, to). */
export const overlapHours = (a: Date, b: Date, from: Date, to: Date) =>
   Math.max(0, (Math.min(b.getTime(), to.getTime()) - Math.max(a.getTime(), from.getTime())) / HOUR_MS)

/**
 * The usage report: per equipment, its counters now, and over the period the
 * paid rentals overlapping it, the unit-hours they ran inside it, utilization
 * (unit-hours ÷ (total units × the period's hours)), revenue (paid orders
 * starting in the period: a rental by its pick-up, a sale by its payment;
 * francs, the equipment lines without the processing fee) and problems reported.
 */
export const usageReport = async (
   period: { from: Date; to: Date },
   filter: { category?: string; equipment?: string } = {}
) => {
   const match: Record<string, unknown> = {}
   if (filter.category) match.category = filter.category
   if (filter.equipment) match._id = filter.equipment
   const items = await Equipment.find(match).populate('category', 'name').sort({ 'name.fr': 1 }).limit(2000).lean()
   const ids = items.map((e) => e._id)
   const { from, to } = period
   const [orders, issueCounts] = await Promise.all([
      Order.find({
         paymentStatus: PAYMENT_STATUS.PAID,
         status: { $ne: ORDER_STATUS.CANCELLED },
         items: { $elemMatch: { vertical: VERTICALS.EQUIPMENT, listingId: { $in: ids } } },
         $or: [
            { items: { $elemMatch: { vertical: VERTICALS.EQUIPMENT, startDate: { $lt: to }, endDate: { $gt: from } } } },
            { 'equipment.mode': 'SALE', paidAt: { $gte: from, $lt: to } },
         ],
      })
         .select('items equipment paidAt')
         .lean(),
      EquipmentIssue.aggregate([
         { $match: { equipment: { $in: ids }, createdAt: { $gte: from, $lt: to } } },
         { $group: { _id: '$equipment', n: { $sum: 1 } } },
      ]),
   ])
   const periodHours = (to.getTime() - from.getTime()) / HOUR_MS
   const issuesBy = new Map(issueCounts.map((r: any) => [String(r._id), r.n as number]))
   const acc = new Map(ids.map((id) => [String(id), { rentals: 0, unitHoursRented: 0, revenue: 0 }]))
   for (const o of orders as any[]) {
      const line = equipmentLineOf(o)
      const row = line && acc.get(String(line.listingId))
      if (!row) continue
      const lines = (o.items ?? []).filter((i: any) => i.vertical === VERTICALS.EQUIPMENT)
      const amount = lines.reduce((s: number, i: any) => s + (i.lineTotal ?? 0), 0)
      if (line.startDate && line.endDate) {
         const hours = overlapHours(new Date(line.startDate), new Date(line.endDate), from, to)
         if (hours > 0) {
            row.rentals += 1
            row.unitHoursRented += hours * line.quantity
         }
         if (new Date(line.startDate) >= from && new Date(line.startDate) < to) row.revenue += amount
      } else if (o.paidAt && new Date(o.paidAt) >= from && new Date(o.paidAt) < to) {
         row.revenue += amount
      }
   }
   const rows = items.map((e: any) => {
      const a = acc.get(String(e._id))!
      const capacity = (e.totalUnits ?? 0) * periodHours
      return {
         id: String(e._id),
         name: e.name,
         category: e.category?._id ? { id: String(e.category._id), name: e.category.name } : null,
         mode: e.mode,
         totalUnits: e.totalUnits ?? 0,
         available: availableOf(e),
         rentals: a.rentals,
         unitHoursRented: round(a.unitHoursRented),
         utilization: capacity > 0 ? round(a.unitHoursRented / capacity, 4) : 0,
         revenue: a.revenue,
         maintenanceUnits: e.maintenanceUnits ?? 0,
         issues: issuesBy.get(String(e._id)) ?? 0,
         soldUnits: e.soldUnits ?? 0,
      }
   })
   const sum = (k: keyof (typeof rows)[number]) => rows.reduce((s, r) => s + (r[k] as number), 0)
   const rentalCapacity = rows.filter((r) => r.mode === 'RENTAL').reduce((s, r) => s + r.totalUnits * periodHours, 0)
   return {
      period: { from: from.toISOString(), to: to.toISOString(), hours: periodHours },
      items: rows,
      totals: {
         totalUnits: sum('totalUnits'),
         available: sum('available'),
         rentals: sum('rentals'),
         unitHoursRented: round(sum('unitHoursRented')),
         utilization: rentalCapacity > 0 ? round(sum('unitHoursRented') / rentalCapacity, 4) : 0,
         revenue: sum('revenue'),
         maintenanceUnits: sum('maintenanceUnits'),
         issues: sum('issues'),
         soldUnits: sum('soldUnits'),
      },
   }
}
