/**
 * Self-check for Equipment (round 13, 2026-12-04): stock booked, refused,
 * rented, returned (with maintenance), released by the expiry job, sold by an
 * installation; the office's stock actions; pricing by blocks; the checkout's
 * 409 with the count left; contracts (signature rules, rendering, signing
 * order); invoices (blocks over a period, numbering, overlaps); the report's
 * arithmetic; the collection address hidden until payment and no owner in a
 * public answer.
 *
 *   npm run check:equipment
 *
 * No database and no server: the collections are small in-memory fakes that
 * apply the same conditional updates the service sends (`$expr` available ≥ n,
 * `$gte` guards, `$inc`, `$set`), so the atomic rules are what is tested.
 */
import assert from 'assert'
import { Types } from 'mongoose'

import { VERTICALS } from '../constants/domain.constants'

import { createOrder } from '../controllers/public/orderController'
import { presentOrder } from '../dto/public/order.dto'
import { presentEquipmentDetail } from '../dto/public/equipment.dto'
import AuditLog from '../model/auditLogModel'
import { Contract, ContractTemplate } from '../model/contractModel'
import { Customer } from '../model/customerModel.admin'
import { Equipment, equipmentCities, equipmentPlaceIn, equipmentPublishBlockers, EquipmentStockMove, isPriceOnDemand } from '../model/equipmentModel'
import { Invoice, InvoiceCounter } from '../model/invoiceModel'
import { Listing } from '../model/listingModel'
import { Order } from '../model/orderModel'
import { Ride } from '../model/rideModel'
import * as settingsModel from '../model/settingsModel'
import { MAX_SHOWN, newsMail } from '../services/announcement.service'
import { customerOfToken, unsubscribeToken } from '../services/notifications/customerMail.service'
import { orderStage } from '../services/orders/orderStage'
import { applyPrice, assertPriced, parsePrice, priceStatusOf } from '../services/orders/priceOnDemand.service'
import {
   contractBodies,
   contractKindOf,
   contractVars,
   durationText,
   generateContract,
   issuerOf,
   parseSignature,
   renderContract,
   statusAfterSigning,
   unknownPlaceholders,
} from '../services/contract.service'
import { CONTRACT_TEMPLATE_DEFAULTS } from '../constants/contract.defaults'
import {
   applyStockAction,
   clientNameOf,
   commitEquipmentOf,
   equipmentRefusal,
   installEquipmentOf,
   MAX_EQUIPMENT_QUANTITY,
   overlapHours,
   parseCount,
   parseInstallation,
   releaseEquipmentOf,
   replaceUnits,
   reportPeriod,
   reserveEquipment,
   returnEquipmentOf,
} from '../services/equipment.service'
import { blockName, issueInvoice, rentalLines } from '../services/invoice.service'
import { priceEquipmentItem, priceInstallation } from '../services/orders/pricing.service'
import { releaseExpiredCashHolds } from '../services/scheduledJobs.service'
import { asClient } from '../utils/clientContent'

let failures = 0
const run = async (name: string, fn: () => unknown) => {
   try {
      await asClient(true, fn as () => Promise<void>)
      console.log(`  ✓ ${name}`)
   } catch (err: any) {
      failures += 1
      console.error(`  ✗ ${name}\n      ${err.message}`)
   }
}
/** The status an AppError would answer with, or null when nothing was thrown. */
const status = async (fn: () => unknown) => {
   try {
      await fn()
   } catch (err: any) {
      return { code: err.statusCode ?? 'thrown', reason: err.code }
   }
   return null
}

// ------------------------------------------------------ in-memory collections

const get = (doc: any, path: string) => path.split('.').reduce((v, k) => v?.[k], doc)
const put = (doc: any, path: string, value: unknown) => {
   const keys = path.split('.')
   let o = doc
   for (const k of keys.slice(0, -1)) o = o[k] ??= {}
   o[keys[keys.length - 1]] = value
}
const evalExpr = (doc: any, e: any): any => {
   if (typeof e === 'string' && e.startsWith('$')) return get(doc, e.slice(1)) ?? 0
   if (typeof e === 'number') return e
   if (e.$subtract) return evalExpr(doc, e.$subtract[0]) - evalExpr(doc, e.$subtract[1])
   if (e.$add) return e.$add.reduce((s: number, x: any) => s + evalExpr(doc, x), 0)
   if (e.$gte) return evalExpr(doc, e.$gte[0]) >= evalExpr(doc, e.$gte[1])
   throw new Error(`unknown expression ${JSON.stringify(e)}`)
}
const matches = (doc: any, q: any) =>
   Object.entries(q).every(([k, want]: [string, any]) => {
      if (k === '$expr') return evalExpr(doc, want)
      const have = get(doc, k)
      if (want && typeof want === 'object' && !(want instanceof Types.ObjectId) && !(want instanceof Date)) {
         if ('$gte' in want) return (have ?? 0) >= want.$gte
         if ('$in' in want) return want.$in.map(String).includes(String(have))
         if ('$ne' in want) return String(have) !== String(want.$ne)
      }
      return String(have) === String(want)
   })
const apply = (doc: any, u: any) => {
   for (const [k, n] of Object.entries(u.$inc ?? {})) put(doc, k, (get(doc, k) ?? 0) + (n as number))
   for (const [k, v] of Object.entries(u.$set ?? {})) put(doc, k, v)
}
const copy = (d: any) => (d ? JSON.parse(JSON.stringify(d)) : null)
/** A mongoose query's chain: select / populate / lean / await. */
const query = (value: any) => {
   const q: any = {
      select: () => q,
      populate: () => q,
      sort: () => q,
      limit: () => q,
      lean: () => Promise.resolve(value),
      then: (ok: any, ko: any) => Promise.resolve(value).then(ok, ko),
   }
   return q
}
const fake = (model: any, docs: any[]) => {
   model.updateOne = async (q: any, u: any) => {
      const d = docs.find((x) => matches(x, q))
      if (d) apply(d, u)
      return { modifiedCount: d ? 1 : 0 }
   }
   model.findOneAndUpdate = (q: any, u: any, opts: any = {}) => {
      const d = docs.find((x) => matches(x, q))
      const before = copy(d)
      if (d) apply(d, u)
      return query(d ? (opts.new ? copy(d) : before) : null)
   }
   model.findById = (id: unknown) => query(copy(docs.find((x) => String(x._id) === String(id))))
}

const id = () => new Types.ObjectId()
const day = (offset: number, hh = '08:00') => `${new Date(Date.now() + offset * 86_400_000 + 3_600_000).toISOString().slice(0, 10)}T${hh}`

const generator = {
   _id: id(),
   name: { fr: 'Groupe électrogène 20 kVA', en: '20 kVA generator' },
   slug: 'groupe-20-kva',
   mode: 'RENTAL',
   status: 'PUBLISHED',
   city: 'Kinshasa',
   pickupAddress: '12, avenue du Port, Gombe',
   geo: { lat: -4.31, lng: 15.29 },
   owner: id(),
   hourSellPrice: { CDF: 20_000 },
   hourCostPrice: { CDF: 12_000 },
   daySellPrice: { CDF: 150_000 },
   dayCostPrice: { CDF: 90_000 },
   weekSellPrice: { CDF: 800_000 },
   weekCostPrice: { CDF: 500_000 },
   monthSellPrice: { CDF: 2_500_000 },
   monthCostPrice: { CDF: 1_600_000 },
   deposit: { CDF: 300_000 },
   processingFee: { CDF: 5_000 },
   totalUnits: 10,
   bookedUnits: 0,
   rentedUnits: 0,
   maintenanceUnits: 0,
   soldUnits: 0,
}
const solar = {
   _id: id(),
   name: { fr: 'Kit solaire 3 kW' },
   slug: 'kit-solaire-3kw',
   mode: 'SALE',
   status: 'PUBLISHED',
   city: 'Lubumbashi',
   salePrice: { CDF: 4_000_000 },
   saleCostPrice: { CDF: 3_000_000 },
   installationFee: { CDF: 250_000 },
   processingFee: { CDF: 10_000 },
   totalUnits: 3,
   bookedUnits: 0,
   rentedUnits: 0,
   maintenanceUnits: 0,
   soldUnits: 0,
}
const equipment: any[] = [generator, solar]
const orders: any[] = []
const moves: any[] = []
fake(Equipment, equipment)
fake(Order, orders)
;(Equipment as any).findOne = async (q: any) => equipment.find((e) => matches(e, q)) ?? null
;(EquipmentStockMove as any).create = async (doc: any) => moves.push(doc)

const reset = (e: any, counters: Record<string, number>) =>
   Object.assign(e, { totalUnits: 0, bookedUnits: 0, rentedUnits: 0, maintenanceUnits: 0, soldUnits: 0, ...counters })
const avail = (e: any) => e.totalUnits - e.bookedUnits - e.rentedUnits - e.maintenanceUnits - e.soldUnits
/** An order in the fake collection, as checkout writes one. */
const orderOf = (e: any, qty: number, over: Record<string, unknown> = {}) => {
   const o = {
      _id: id(),
      reference: 'FA-EQ',
      status: 'SUBMITTED',
      paymentStatus: 'UNPAID',
      paymentMethod: 'CASH',
      items: [{ vertical: 'EQUIPMENT', listingId: e._id, listingLabel: e.name.fr, quantity: qty, startDate: new Date(), endDate: new Date(Date.now() + 86_400_000) }],
      equipment: { mode: e.mode, stock: 'BOOKED' },
      timeline: [],
      ...over,
   }
   orders.push(o)
   return o
}

/** A handler's answer: the JSON body, or the error passed to next. */
const call = (handler: any, req: Record<string, any>) =>
   new Promise<any>((resolve) => {
      const res: any = { set: () => res, status: (s: number) => ((res.statusCode = s), res), json: (b: any) => resolve({ ...b, statusCode: res.statusCode }) }
      handler({ headers: {}, query: {}, params: {}, body: {}, get: () => '', header: () => undefined, ip: '127.0.0.1', ...req }, res, resolve)
   })

const main = async () => {
   console.log('\nEquipment: pricing by blocks')

   await run('a rental is the cheapest mix of its hour, day, week and month rates, times the quantity', async () => {
      const price = (from: string, to: string, quantity = 1) =>
         priceEquipmentItem({ vertical: 'EQUIPMENT', listingId: String(generator._id), startDate: from, endDate: to, quantity })
      const five = await price(day(1), day(1, '13:00'))
      assert.strictEqual(five.unitSellPrice, 100_000, '5 hours = 5 × 20 000 (cheaper than a day)')
      assert.strictEqual(five.rentalHours, 5)
      assert.strictEqual((await price(day(1), day(1, '16:00'))).unitSellPrice, 150_000, '8 hours: one day is cheaper')
      const ten = await price(day(1), day(11), 3)
      assert.strictEqual(ten.unitSellPrice, 800_000 + 3 * 150_000, '10 days = a week and 3 days')
      assert.strictEqual(ten.lineTotal, 3 * 1_250_000)
      assert.strictEqual(ten.lineCost, 3 * (500_000 + 3 * 90_000))
      assert.strictEqual((await price(day(1), day(31))).unitSellPrice, 2_500_000, '30 days = a month')
      assert.deepStrictEqual(ten.pickup, { city: 'Kinshasa', address: '12, avenue du Port, Gombe', geo: { lat: -4.31, lng: 15.29 } })
      assert.strictEqual(ten.equipment?.deposit, 900_000, 'the deposit is per unit')
      assert.deepStrictEqual(ten.equipment?.rates.map((r) => r.hours), [1, 24, 168, 720])
      assert.strictEqual(ten.processingFee, 5_000)
      assert.deepStrictEqual(await status(() => price(day(-3), day(1))), { code: 'thrown', reason: undefined }, 'a rental in the past')
   })

   await run('a sale is the price times the quantity, with its installation as a line of its own', async () => {
      const sale = await priceEquipmentItem({ vertical: 'EQUIPMENT', listingId: String(solar._id), quantity: 2 })
      assert.strictEqual(sale.lineTotal, 8_000_000)
      const install = priceInstallation(sale)!
      assert.strictEqual(install.lineTotal, 500_000)
      assert.strictEqual(install.listingLabel, 'Installation — Kit solaire 3 kW')
      assert.strictEqual(install.feeItem, undefined, 'the processing fee is once, on the equipment line')
      assert.strictEqual(priceInstallation({ ...sale, equipment: { ...sale.equipment!, installationFee: 0 } }), null, '0 = included')
   })

   console.log('\nEquipment: stock')

   await run('10 generators: a booking of 9 leaves 1; a second of 2 is refused with the count left', async () => {
      reset(generator, { totalUnits: 10 })
      const first = await reserveEquipment(generator._id, 9, id())
      assert.ok(first.ok)
      assert.strictEqual(avail(generator), 1)
      const second = await reserveEquipment(generator._id, 2, id())
      assert.deepStrictEqual(second, { ok: false, available: 1 })
      assert.strictEqual(generator.bookedUnits, 9, 'a refused booking changed the stock')
      assert.ok(moves.some((m) => m.kind === 'BOOKED' && m.count === 9))
   })

   await run('paid: a rental goes out (booked → rented) once, however often the payment is confirmed', async () => {
      reset(generator, { totalUnits: 10, bookedUnits: 9 })
      const o = orderOf(generator, 9)
      await commitEquipmentOf(o)
      await commitEquipmentOf(o)
      assert.deepStrictEqual([generator.bookedUnits, generator.rentedUnits, avail(generator)], [0, 9, 1])
      assert.strictEqual(o.equipment.stock, 'RENTED')
   })

   await run('returned with 1 to maintenance: rented −9, maintenance +1, the rest available; a second return is a 409', async () => {
      reset(generator, { totalUnits: 10, rentedUnits: 9 })
      const o = orderOf(generator, 9, { status: 'CONFIRMED', paymentStatus: 'PAID', equipment: { mode: 'RENTAL', stock: 'RENTED' } })
      assert.strictEqual((await status(() => returnEquipmentOf(o, { returned: 9, toMaintenance: 10 }, 'office')))?.code, 400)
      await returnEquipmentOf(o, { returned: 9, toMaintenance: 1 }, 'office')
      assert.deepStrictEqual([generator.rentedUnits, generator.maintenanceUnits, avail(generator)], [0, 1, 9])
      assert.strictEqual(o.equipment.stock, 'RETURNED')
      assert.strictEqual((await status(() => returnEquipmentOf(o, { returned: 9, toMaintenance: 0 }, 'office')))?.reason, 'EQUIPMENT_NOT_RENTED')
   })

   await run('a unit not returned is written off the total', async () => {
      reset(generator, { totalUnits: 10, rentedUnits: 3 })
      const o = orderOf(generator, 3, { status: 'CONFIRMED', paymentStatus: 'PAID', equipment: { mode: 'RENTAL', stock: 'RENTED' } })
      await returnEquipmentOf(o, { returned: 2, toMaintenance: 0 }, 'office')
      assert.deepStrictEqual([generator.totalUnits, generator.rentedUnits, avail(generator)], [9, 0, 9])
      assert.ok(moves.some((m) => m.kind === 'REMOVED' && m.count === 1 && /Not returned/.test(m.note)))
   })

   await run('cancelled: booked or rented units come back, once', async () => {
      reset(generator, { totalUnits: 10, bookedUnits: 2, rentedUnits: 4 })
      const booked = orderOf(generator, 2)
      const rented = orderOf(generator, 4, { paymentStatus: 'PAID', equipment: { mode: 'RENTAL', stock: 'RENTED' } })
      await releaseEquipmentOf(booked)
      await releaseEquipmentOf(booked)
      await releaseEquipmentOf(rented)
      assert.deepStrictEqual([generator.bookedUnits, generator.rentedUnits, avail(generator)], [0, 0, 10])
      // A returned rental holds nothing: cancelling it gives nothing back.
      const back = orderOf(generator, 5, { equipment: { mode: 'RENTAL', stock: 'RETURNED' } })
      await releaseEquipmentOf(back)
      assert.strictEqual(avail(generator), 10)
   })

   await run('the cash-deadline job releases an unpaid booking’s units', async () => {
      reset(generator, { totalUnits: 10, bookedUnits: 3 })
      const lapsed: any = orderOf(generator, 3, { cashDeadline: new Date(Date.now() - 1000), customer: id() })
      lapsed.save = async () => lapsed
      ;(Order as any).find = () => ({ limit: async () => [lapsed] })
      ;(Listing as any).updateOne = async () => ({ modifiedCount: 0 })
      ;(Customer as any).updateOne = async () => undefined
      ;(AuditLog as any).create = async (doc: any) => doc
      ;(Ride as any).findOne = () => query(null)
      ;(Ride as any).exists = async () => null
      assert.strictEqual(await releaseExpiredCashHolds(), 1)
      assert.strictEqual(lapsed.status, 'CANCELLED')
      assert.deepStrictEqual([generator.bookedUnits, avail(generator)], [0, 10])
      assert.strictEqual(lapsed.equipment.stock, 'RELEASED')
   })

   await run('a sale stays booked when paid, and is sold when installed', async () => {
      reset(solar, { totalUnits: 3, bookedUnits: 2 })
      const o = orderOf(solar, 2, { status: 'CONFIRMED', paymentStatus: 'PAID', equipment: { mode: 'SALE', stock: 'BOOKED' } })
      await commitEquipmentOf(o)
      assert.deepStrictEqual([solar.bookedUnits, solar.soldUnits], [2, 0], 'payment must not sell it')
      await installEquipmentOf(o, 'office')
      assert.deepStrictEqual([solar.bookedUnits, solar.soldUnits, avail(solar)], [0, 2, 1])
      assert.strictEqual((await status(() => installEquipmentOf(o, 'office')))?.code, 409)
      const unpaid = orderOf(solar, 1, { equipment: { mode: 'SALE', stock: 'BOOKED' } })
      assert.strictEqual((await status(() => installEquipmentOf(unpaid, 'office')))?.reason, 'ORDER_UNPAID')
   })

   await run('the office’s stock actions: maintenance in and out, units added and removed, never past what is there', async () => {
      reset(generator, { totalUnits: 5, rentedUnits: 2 })
      await applyStockAction(String(generator._id), 'TO_MAINTENANCE', 2, 'office', 'Vidange')
      assert.deepStrictEqual([generator.maintenanceUnits, avail(generator)], [2, 1])
      assert.deepStrictEqual(await status(() => applyStockAction(String(generator._id), 'TO_MAINTENANCE', 2, 'office')), { code: 409, reason: 'STOCK_INSUFFICIENT' })
      assert.strictEqual((await status(() => applyStockAction(String(generator._id), 'FROM_MAINTENANCE', 3, 'office')))?.code, 409)
      await applyStockAction(String(generator._id), 'FROM_MAINTENANCE', 1, 'office')
      await applyStockAction(String(generator._id), 'ADD_UNITS', 4, 'office')
      assert.deepStrictEqual([generator.totalUnits, avail(generator)], [9, 6])
      assert.strictEqual((await status(() => applyStockAction(String(generator._id), 'REMOVE_UNITS', 7, 'office')))?.code, 409)
      await applyStockAction(String(generator._id), 'REMOVE_UNITS', 6, 'office')
      assert.deepStrictEqual([generator.totalUnits, avail(generator)], [3, 0])
      assert.deepStrictEqual(moves.slice(-3).map((m) => m.kind), ['FROM_MAINTENANCE', 'ADDED', 'REMOVED'])
      assert.ok(['TO_MAINTENANCE', 'FROM_MAINTENANCE', 'ADDED', 'REMOVED'].every((k) => moves.some((m) => m.kind === k)))
   })

   await run('a replacement moves available units to maintenance; the customer keeps the same quantity out', async () => {
      reset(generator, { totalUnits: 5, rentedUnits: 3 })
      await replaceUnits(generator._id, 1, id(), 'office', 'Moteur en panne')
      assert.deepStrictEqual([generator.rentedUnits, generator.maintenanceUnits, avail(generator)], [3, 1, 1])
      assert.deepStrictEqual(await status(() => replaceUnits(generator._id, 2, id(), 'office')), { code: 409, reason: 'EQUIPMENT_UNAVAILABLE' })
   })

   console.log('\nEquipment: checkout')

   let written: any = null
   ;(settingsModel as any).getSettings = async () => ({ holdTtlCashHours: 24 })
   ;(settingsModel.PolicyVersion as any).findOne = () => ({ sort: async () => ({ _id: id(), label: 'v1', body: '80 %', locale: 'fr' }) })
   ;(Customer as any).findOneAndUpdate = async () => ({ _id: id(), hasAccount: false })
   ;(Order as any).findOne = async () => null
   ;(Order as any).findById = () => query(null)
   ;(Order as any).create = async (doc: any) => {
      written = doc
      return { ...doc, populate: async () => undefined }
   }
   const checkout = async (items: unknown[], extra: Record<string, unknown> = {}) => {
      written = null
      const answer = await call(createOrder, {
         header: (h: string) => (h === 'Idempotency-Key' ? `eq-${Math.random()}` : undefined),
         body: { items, contact: { firstName: 'Aline', lastName: 'K', phone: '0810000042' }, paymentMethod: 'CASH', locale: 'fr', ...extra },
      })
      return { answer, doc: written }
   }
   const rent = (quantity: number) => ({ vertical: 'EQUIPMENT', listingId: String(generator._id), quantity, startDate: day(1), endDate: day(3) })

   await run('a rental books its units, keeps the collection place and the agreed rates; too many is a 409 with the count', async () => {
      reset(generator, { totalUnits: 30 })
      const { answer, doc } = await checkout([rent(25)])
      assert.ok(doc, `no order: ${answer?.message}`)
      assert.strictEqual(generator.bookedUnits, 25, 'more than twenty units of equipment in one line')
      assert.deepStrictEqual(doc.equipment.stock, 'BOOKED')
      assert.strictEqual(doc.pickup.address, '12, avenue du Port, Gombe')
      assert.strictEqual(doc.processingFee, 5_000)
      assert.strictEqual(doc.total, 25 * 300_000 + 5_000)
      assert.strictEqual(answer.order.pickup.address, undefined, 'the address before payment')
      const refused = await checkout([rent(6)])
      assert.strictEqual(refused.answer.statusCode, 409)
      assert.deepStrictEqual([refused.answer.code, refused.answer.available], ['EQUIPMENT_UNAVAILABLE', 5])
      assert.strictEqual(refused.doc, null)
   })

   await run('equipment is ordered alone; a sale needs an address and a date from tomorrow, and adds its installation line', async () => {
      const mixed = await checkout([rent(1), { vertical: 'HOTEL', listingId: String(id()), quantity: 1 }])
      assert.strictEqual(mixed.answer.code, 'EQUIPMENT_ALONE')
      reset(solar, { totalUnits: 3 })
      const sale = { vertical: 'EQUIPMENT', listingId: String(solar._id), quantity: 2 }
      assert.strictEqual((await checkout([sale])).answer.code, 'INSTALLATION_ADDRESS_REQUIRED')
      assert.strictEqual((await checkout([sale], { installation: { address: 'Q. Golf', preferredDate: day(0).slice(0, 10) } })).answer.code, 'INVALID_INSTALLATION_DATE')
      const { answer, doc } = await checkout([sale], { installation: { address: 'Quartier Golf, 4', city: 'Lubumbashi', preferredDate: day(2).slice(0, 10) } })
      assert.ok(doc, `no order: ${answer?.message}`)
      assert.deepStrictEqual(doc.items.map((i: any) => i.lineTotal), [8_000_000, 500_000])
      assert.strictEqual(doc.total, 8_510_000)
      assert.strictEqual(doc.installation.address, 'Quartier Golf, 4')
      assert.deepStrictEqual([solar.bookedUnits, doc.equipment.mode], [2, 'SALE'])
      assert.deepStrictEqual(equipmentRefusal([{ vertical: 'EQUIPMENT' }]), null)
      assert.strictEqual((await status(() => parseInstallation({ address: 'x'.repeat(301), preferredDate: day(2).slice(0, 10) })))?.reason, 'INSTALLATION_ADDRESS_TOO_LONG')
   })

   console.log('\nEquipment: what the customer sees')

   await run('the collection address and pin only once paid; owner never', async () => {
      const o = (paymentStatus: string) =>
         presentOrder({
            reference: 'FA-1',
            paymentStatus,
            items: [{ vertical: 'EQUIPMENT', listingLabel: 'Groupe', quantity: 1, unitSellPrice: 1, lineTotal: 1, rentalHours: 5, startDate: new Date('2030-01-01T08:00:00Z'), endDate: new Date('2030-01-01T13:00:00Z') }],
            pickup: { city: 'Kinshasa', address: '12, avenue du Port', geo: { lat: -4.3, lng: 15.3 } },
            equipment: { mode: 'RENTAL', stock: 'BOOKED', deposit: 300_000 },
         }) as any
      assert.deepStrictEqual(o('UNPAID').pickup, { city: 'Kinshasa' })
      assert.deepStrictEqual(o('PAID').pickup.geo, { lat: -4.3, lng: 15.3 })
      assert.deepStrictEqual([o('PAID').items[0].pickupTime, o('PAID').items[0].returnTime], ['08:00', '13:00'])
      const page = JSON.stringify(presentEquipmentDetail({ ...generator, category: null }))
      assert.ok(!/owner|pickupAddress|avenue du Port|-4\.31|CostPrice|bookedUnits/.test(page), page)
   })

   console.log('\nContracts')

   await run('a signature: M L Q C Z with numbers, inside 600×200, 10 points or more (one stroke is fine)', () => {
      const stroke = 'M 10 10 ' + Array.from({ length: 9 }, (_, i) => `L ${20 + i * 10} ${15 + (i % 3)}`).join(' ')
      assert.strictEqual(parseSignature(stroke), stroke)
      assert.ok(parseSignature('M10,10 Q 20 20 30 10 C 40 0 50 30 60 10 L 70 12 L 80 14 Z M 100 100 L 120 120'))
      const bad = (d: unknown) => {
         try {
            parseSignature(d)
            return null
         } catch (err: any) {
            return err.code
         }
      }
      assert.strictEqual(bad('M 10 10 L 20 20'), 'INVALID_SIGNATURE', 'two points is not a signature')
      assert.strictEqual(bad(`${stroke} A 1 1 0 0 1 5 5`), 'INVALID_SIGNATURE', 'an arc')
      assert.strictEqual(bad(`${stroke} l 1 1`), 'INVALID_SIGNATURE', 'a relative command')
      assert.strictEqual(bad(`${stroke} L 700 10`), 'INVALID_SIGNATURE', 'outside the box')
      assert.strictEqual(bad(`${stroke}<script>`), 'INVALID_SIGNATURE')
      assert.strictEqual(bad(`L 10 10 ${stroke}`), 'INVALID_SIGNATURE', 'not starting with M')
      assert.strictEqual(bad(`${stroke} L 5`), 'INVALID_SIGNATURE', 'an odd number of coordinates')
      assert.strictEqual(bad('M 1 1 ' + 'L 2 2 '.repeat(6000)), 'INVALID_SIGNATURE', 'over 30 000 characters')
      assert.strictEqual(bad(42), 'INVALID_SIGNATURE')
   })

   await run('signing in either order ends SIGNED; a side signs once; a void one is refused', () => {
      assert.deepStrictEqual(statusAfterSigning({ status: 'AWAITING_SIGNATURES' }, 'CLIENT'), { status: 'CLIENT_SIGNED' })
      assert.deepStrictEqual(statusAfterSigning({ status: 'CLIENT_SIGNED', client: {} }, 'AGENCY'), { status: 'SIGNED' })
      assert.deepStrictEqual(statusAfterSigning({ status: 'AWAITING_SIGNATURES' }, 'AGENCY'), { status: 'AGENCY_SIGNED' })
      assert.deepStrictEqual(statusAfterSigning({ status: 'AGENCY_SIGNED', agency: {} }, 'CLIENT'), { status: 'SIGNED' })
      assert.deepStrictEqual(statusAfterSigning({ status: 'CLIENT_SIGNED', client: {} }, 'CLIENT'), { refused: 'CONTRACT_ALREADY_SIGNED' })
      assert.deepStrictEqual(statusAfterSigning({ status: 'VOID' }, 'AGENCY'), { refused: 'CONTRACT_VOID' })
   })

   await run('the default templates use known placeholders only, and render with none left over', () => {
      for (const [kind, t] of Object.entries(CONTRACT_TEMPLATE_DEFAULTS)) {
         for (const lang of ['fr', 'en'] as const) {
            assert.deepStrictEqual(unknownPlaceholders(t[lang]), [], `${kind} ${lang}`)
            assert.ok(/80/.test(t[lang]) && /(Congo)/.test(t[lang]), `${kind} ${lang}: the 80 % rule and the governing law`)
         }
      }
      const order = {
         reference: 'FA-ABCDE-12345',
         chargedTotal: 3_755_000,
         chargedCurrency: 'CDF',
         items: [{ vertical: 'EQUIPMENT', listingLabel: 'Groupe électrogène 20 kVA', quantity: 3, startDate: new Date('2030-01-07T08:00:00Z'), endDate: new Date('2030-01-17T08:00:00Z'), rentalHours: 240 }],
         equipment: { mode: 'RENTAL', deposit: 900_000 },
         pickup: { city: 'Kinshasa', address: '12, avenue du Port' },
      }
      assert.strictEqual(contractKindOf(order), 'EQUIPMENT_RENTAL')
      assert.strictEqual(contractKindOf({ items: [{ vertical: 'CAR' }] }), 'CAR_RENTAL')
      assert.strictEqual(contractKindOf({ items: [{ vertical: 'HOTEL' }] }), null)
      const vars = contractVars(order, {
         number: 'CTR-3001-0042',
         lang: 'fr',
         now: new Date('2030-01-05T00:00:00Z'),
         agency: { name: 'Flexi Agency', address: 'Gombe, Kinshasa' },
         client: { name: 'Aline K', phone: '+243810000042' },
      })
      const text = renderContract(CONTRACT_TEMPLATE_DEFAULTS.EQUIPMENT_RENTAL.fr, vars)
      assert.ok(!text.includes('{{'), 'a placeholder left over')
      for (const want of ['CTR-3001-0042', 'Aline K', '3 unité(s)', '7 janvier 2030 à 08:00', '10 jours', '3 755 000 FC', '900 000 FC', '12, avenue du Port, Kinshasa']) {
         assert.ok(text.includes(want), `the contract lacks "${want}"`)
      }
      assert.strictEqual(durationText(26, 'en'), '1 day and 2 hours')
      assert.strictEqual(durationText(5, 'fr'), '5 heures')
   })

   await run('a paid booking’s contract: in English for an English customer, numbered CTR-YYMM-NNNN', async () => {
      ;(Customer as any).findById = () => query({ firstName: 'John', lastName: 'Doe', phone: '+243810000001', locale: 'en' })
      ;(settingsModel as any).getSettings = async () => ({ companyName: 'Flexi Agency', offices: [{ isPrimary: true, streetAddress: '1, bd du 30 Juin', city: 'Kinshasa' }] })
      ;(ContractTemplate as any).findOne = () => query(null)
      ;(Contract as any).exists = async () => null
      ;(Contract as any).create = async (doc: any) => doc
      ;(Listing as any).findById = () => query({ city: 'Kinshasa', attributes: { make: 'Toyota', model: 'Prado', year: 2022, deposit: 400_000, pickupLocations: ['Aéroport de N’djili'] } })
      const car = await generateContract({
         _id: id(),
         reference: 'FA-CAR',
         customer: id(),
         chargedTotal: 1_026_000,
         chargedCurrency: 'CDF',
         consent: { locale: 'en' },
         items: [{ vertical: 'CAR', listingId: id(), listingLabel: 'Prado', quantity: 1, startDate: new Date('2030-01-07T08:00:00Z'), endDate: new Date('2030-01-09T08:00:00Z') }],
      })
      assert.strictEqual(car.kind, 'CAR_RENTAL')
      assert.strictEqual(car.language, 'en')
      assert.match(car.number, /^CTR-\d{4}-\d{4}$/)
      for (const want of ['VEHICLE RENTAL AGREEMENT', 'Toyota Prado 2022', 'John Doe', '400 000 FC', 'Aéroport de N’djili', '1, bd du 30 Juin, Kinshasa', '2 days']) {
         assert.ok(car.body.includes(want), `the car contract lacks "${want}"`)
      }
      assert.strictEqual(car.status, 'AWAITING_SIGNATURES')
   })

   console.log('\nInvoices')

   await run('a period is priced with the same blocks, in the order’s currency at its own rate', async () => {
      assert.strictEqual(blockName(168, 'fr'), '1 semaine')
      assert.strictEqual(blockName(1440, 'fr'), '2 mois')
      assert.strictEqual(blockName(48, 'en'), '2 days')
      const rates = [{ hours: 24, sell: 150_000 }, { hours: 168, sell: 800_000 }]
      const lines = rentalLines(rates, 240, 3, 'Groupe', (c) => c, 'fr')
      assert.deepStrictEqual(lines, [
         { label: 'Groupe — 1 semaine', quantity: 3, unitPrice: 800_000, amount: 2_400_000 },
         { label: 'Groupe — 1 jour', quantity: 9, unitPrice: 150_000, amount: 1_350_000 },
      ])
      let seq = 0
      const issued: any[] = []
      ;(InvoiceCounter as any).findOneAndUpdate = async (q: any) => ({ _id: q._id, seq: ++seq })
      ;(Invoice as any).find = () => query(issued.filter((i) => i.status === 'ISSUED'))
      ;(Invoice as any).create = async (doc: any) => (issued.push(doc), doc)
      ;(Customer as any).findById = () => query({ firstName: 'Aline', lastName: 'K', phone: '+243810000042' })
      const order = {
         _id: id(),
         reference: 'FA-INV',
         status: 'CONFIRMED',
         chargedCurrency: 'USD',
         fxRate: 2_850,
         processingFee: 5_000,
         processingFeeCharged: 176,
         items: [{ vertical: 'EQUIPMENT', listingId: id(), listingLabel: 'Groupe', quantity: 2, startDate: new Date('2030-01-01T08:00:00Z'), endDate: new Date('2030-01-31T08:00:00Z') }],
         equipment: { mode: 'RENTAL', rates },
      }
      const first = await issueInvoice(order, { from: '2030-01-01T08:00', to: '2030-01-09T08:00' }, 'office')
      assert.match(first.number, /^FAC-\d{4}-00001$/)
      // 8 days: a week and a day; 800 000 FC = 280.71 → 28 071 cents, rounded up.
      assert.deepStrictEqual(first.lines.map((l: any) => [l.quantity, l.unitPrice]), [[2, 28_071], [2, 5_264]])
      assert.strictEqual(first.processingFee, 176, 'the processing fee on the first invoice')
      assert.strictEqual(first.total, 2 * 28_071 + 2 * 5_264 + 176)
      assert.strictEqual((await status(() => issueInvoice(order, { from: '2030-01-08T08:00', to: '2030-01-10T08:00' }, 'office')))?.reason, 'INVOICE_OVERLAP')
      assert.strictEqual((await status(() => issueInvoice(order, { from: '2030-01-30T08:00', to: '2030-02-02T08:00' }, 'office')))?.reason, 'PERIOD_OUTSIDE_RENTAL')
      const second = await issueInvoice(order, { from: '2030-01-09T08:00', to: '2030-01-10T08:00' }, 'office')
      assert.match(second.number, /-00002$/, 'gapless: the refusals took no number')
      assert.strictEqual(second.processingFee, 0, 'the fee once per order')
   })

   console.log('\nThe report')

   await run('unit-hours inside the period, and its bounds', () => {
      const from = new Date('2030-01-01T00:00:00Z')
      const to = new Date('2030-01-31T00:00:00Z')
      assert.strictEqual(overlapHours(new Date('2029-12-31T00:00:00Z'), new Date('2030-01-02T00:00:00Z'), from, to), 24)
      assert.strictEqual(overlapHours(new Date('2030-02-01T00:00:00Z'), new Date('2030-02-02T00:00:00Z'), from, to), 0)
      const p = reportPeriod('2030-01-01', '2030-01-30')
      assert.strictEqual((p.to.getTime() - p.from.getTime()) / 3_600_000, 720)
      assert.strictEqual((() => { try { reportPeriod('2030-02-01', '2030-01-01') } catch (e: any) { return e.code } })(), 'INVALID_PERIOD')
   })

   console.log('\nRound 14 (2026-12-11)')

   await run('a stock count up to a million (100 000 chairs are real); more is refused', () => {
      assert.strictEqual(MAX_EQUIPMENT_QUANTITY, 1_000_000)
      assert.strictEqual(parseCount(1_000_000), 1_000_000)
      assert.strictEqual(parseCount('9000'), 9000)
      const code = (raw: unknown) => { try { parseCount(raw) } catch (e: any) { return e.code } }
      assert.strictEqual(code(1_000_001), 'INVALID_COUNT')
      assert.strictEqual(code(0), 'INVALID_COUNT')
      assert.strictEqual(code(2.5), 'INVALID_COUNT')
   })

   await run('the issuer at the top of a contract: the default office only (never the support contact), legal lines without blanks', () => {
      const issuer = issuerOf({
         companyName: 'Flexi Agency',
         supportPhone: '+243800000000',
         supportEmail: 'support@example.test',
         legalInfo: 'RCCM : CD/KWZ/1\n\n  Id. Nat. : 01-2 \n',
         offices: [
            { streetAddress: 'Avenue A', city: 'Lubumbashi', phone: '+243811111111', email: 'lsh@example.test', isPrimary: false },
            { streetAddress: "Route de l'aéroport", city: 'Kolwezi', phone: '+243970000000', email: '', isPrimary: true },
         ],
      })
      assert.deepStrictEqual(issuer, {
         name: 'Flexi Agency',
         address: "Route de l'aéroport, Kolwezi",
         phone: '+243970000000',
         email: '',
         legal: ['RCCM : CD/KWZ/1', 'Id. Nat. : 01-2'],
      })
      assert.deepStrictEqual(issuerOf({}), { name: 'Flexi Agency', address: '', phone: '', email: '', legal: [] })
   })

   await run('contracts and invoices: car rentals and equipment only — every other service is refused (the user, 2026-12-11)', async () => {
      for (const vertical of Object.values(VERTICALS)) {
         const order = { status: 'CONFIRMED', items: [{ vertical }], ...(vertical === VERTICALS.EQUIPMENT ? { equipment: { mode: 'RENTAL' } } : {}) }
         const takes = vertical === VERTICALS.CAR || vertical === VERTICALS.EQUIPMENT
         assert.strictEqual(Boolean(contractKindOf(order)), takes, `contract for ${vertical}`)
         if (!takes) {
            await assert.rejects(issueInvoice(order, {}, 'check'), (e: any) => e.code === 'INVOICE_NOT_APPLICABLE', `invoice for ${vertical}`)
         }
      }
   })

   console.log('\nRound 16 (2026-12-28)')

   await run('towns: the first place first, any case; an unknown town has no place', () => {
      const e = { city: 'Kolwezi', pickupAddress: 'A', geo: { lat: 1, lng: 2 }, otherLocations: [{ city: 'Lubumbashi', address: 'B' }, { city: 'Likasi' }] }
      assert.deepStrictEqual(equipmentCities(e), ['Kolwezi', 'Lubumbashi', 'Likasi'])
      assert.strictEqual(equipmentPlaceIn(e, ' lubumbashi ')?.address, 'B')
      assert.strictEqual(equipmentPlaceIn(e, 'KOLWEZI')?.address, 'A')
      assert.strictEqual(equipmentPlaceIn(e, 'Goma'), undefined)
      assert.deepStrictEqual(equipmentCities({ city: 'Goma' }), ['Goma'], 'equipment saved before towns')
   })

   await run('no price: on demand, and it can be published; a price in any rate is a price', () => {
      assert.ok(isPriceOnDemand({ mode: 'SALE' }) && isPriceOnDemand({ mode: 'SALE', salePrice: { CDF: 0 } }) && isPriceOnDemand({ mode: 'RENTAL' }))
      assert.ok(!isPriceOnDemand({ mode: 'SALE', salePrice: { CDF: 1 } }) && !isPriceOnDemand({ mode: 'RENTAL', weekSellPrice: { CDF: 5 } }))
      // A rental's leftover sale price is not its price.
      assert.ok(isPriceOnDemand({ mode: 'RENTAL', salePrice: { CDF: 9 } }))
      assert.deepStrictEqual(equipmentPublishBlockers({ name: { fr: 'X' }, category: 'c', city: 'Goma', mode: 'SALE' }), [])
   })

   await run('a booking without a price: its own first stage, not payable until the office sets it', () => {
      const o = { status: 'SUBMITTED', paymentStatus: 'UNPAID', paymentMethod: 'CASH' }
      assert.strictEqual(orderStage({ ...o, priceRequest: {} }), 'PRICE_PENDING')
      assert.strictEqual(orderStage({ ...o, priceRequest: { setAt: new Date() } }), 'CASH_PENDING')
      assert.strictEqual(orderStage({ ...o, status: 'CANCELLED', priceRequest: {} }), 'CANCELLED')
      assert.deepStrictEqual([priceStatusOf({}), priceStatusOf({ priceRequest: {} }), priceStatusOf({ priceRequest: { setAt: new Date() } })], [undefined, 'PENDING', 'SET'])
      assert.throws(() => assertPriced({ priceRequest: {} }), (e: any) => e.code === 'PRICE_PENDING')
      assertPriced({})
      const code = (raw: any) => { try { parsePrice(raw) } catch (e: any) { return e.code } }
      assert.deepStrictEqual([code({}), code({ unitPrice: 0 }), code({ unitPrice: 1.5 }), code({ unitPrice: 5, processingFee: -1 })], ['PRICE_REQUIRED', 'PRICE_REQUIRED', 'INVALID_PRICE', 'INVALID_PRICE'])
      assert.deepStrictEqual(parsePrice({ unitPrice: '5000' }), { unitPrice: 5000, unitCost: 0, installationFee: 0, processingFee: 0, note: undefined })
   })

   await run('a paid, closed or ordinary booking takes no price', async () => {
      const line = { vertical: 'EQUIPMENT', listingId: new Types.ObjectId(), quantity: 1 }
      const o = (over: any) => ({ status: 'SUBMITTED', paymentStatus: 'UNPAID', items: [line], equipment: { mode: 'SALE' }, priceRequest: {}, ...over })
      const price = parsePrice({ unitPrice: 5 })
      for (const [over, code] of [[{ priceRequest: undefined }, 'PRICE_NOT_REQUESTED'], [{ status: 'CANCELLED' }, 'ORDER_CLOSED'], [{ paymentStatus: 'PAID' }, 'ORDER_PAID'], [{ paymentStatus: 'PENDING' }, 'ORDER_PAID']] as [any, string][]) {
         await assert.rejects(applyPrice(o(over), price, 'check'), (e: any) => e.code === code, code)
      }
   })

   await run('a contract names the client typed at checkout for equipment, the account holder otherwise', () => {
      const account = { firstName: 'Jean', lastName: 'Mukendi' }
      const travellers = [{ firstName: 'Paul', lastName: 'Kabila' }]
      assert.strictEqual(clientNameOf({ items: [{ vertical: 'EQUIPMENT' }], travellers }, account), 'Paul Kabila')
      assert.strictEqual(clientNameOf({ items: [{ vertical: 'EQUIPMENT' }], travellers: [] }, account), 'Jean Mukendi')
      assert.strictEqual(clientNameOf({ items: [{ vertical: 'CAR' }], travellers }, account), 'Jean Mukendi')
   })

   await run('a contract is shown in the languages it has, its own always', () => {
      assert.deepStrictEqual(contractBodies({ language: 'fr', body: 'F' }), { fr: 'F', en: undefined })
      assert.deepStrictEqual(contractBodies({ language: 'en', body: 'E' }), { fr: undefined, en: 'E' })
      assert.deepStrictEqual(contractBodies({ language: 'fr', body: 'F', bodies: { fr: 'F', en: 'E' } }), { fr: 'F', en: 'E' })
   })

   await run("the news e-mail: one language, everything typed is text, the customer's own stop link; the link's token cannot be forged", () => {
      process.env.JWT_SECRET ||= 'check'
      const items = [
         { kind: 'JOB' as const, label: { fr: 'Soudeur <i>', en: 'Welder <i>' }, city: 'Kolwezi', path: '/jobs/J1' },
         ...Array.from({ length: MAX_SHOWN + 2 }, (_, n) => ({ kind: 'HOTEL' as const, label: { fr: `Hôtel ${n}` }, path: `/hotels/hotel/h${n}` })),
      ]
      const id = new Types.ObjectId()
      const token = unsubscribeToken(id)
      const mail = newsMail(items, 'en', 'Ann & Co', token, 'https://site.test')
      assert.strictEqual(mail.subject, `${items.length} new items on Flexi Agency`)
      assert.ok(mail.html.includes('Welder &lt;i&gt;') && !mail.html.includes('Welder <i>') && mail.html.includes('Ann &amp; Co'), 'unescaped text')
      assert.ok(mail.html.includes(`https://site.test/unsubscribe?token=${token}`) && mail.text.includes('https://site.test/jobs/J1'))
      assert.ok(mail.text.includes('And 3 more new items'), mail.text)
      assert.strictEqual(newsMail([items[0]], 'fr', '', token, 'https://site.test').subject, 'Nouveau sur Flexi Agency : Soudeur <i>')
      assert.strictEqual(customerOfToken(token), String(id))
      assert.strictEqual(customerOfToken(`${new Types.ObjectId()}.${token.split('.')[1]}`), null, "another customer's id")
      for (const bad of ['', 'x', `${id}`, `${id}.`, `${id}.zz`]) assert.strictEqual(customerOfToken(bad), null, bad)
   })

   console.log(failures ? `\n${failures} check(s) FAILED\n` : '\nAll equipment checks passed\n')
   process.exit(failures ? 1 : 0)
}

main().catch((err) => {
   console.error(err)
   process.exit(1)
})
