/**
 * Self-check for Duty Free (2026-11-06): what an order is charged, what is
 * refused, what the office sees, and what the public never does.
 *
 *   npm run check:dutyfree
 *
 * No database and no server: every lookup is stubbed, as check:catalogue does.
 */
import assert from 'assert'
import { Types } from 'mongoose'

import { createOrder } from '../controllers/public/orderController'
import { listCategories as listPublicCategories, listPoints, listProducts } from '../controllers/public/dutyFreeController'
import { suppliersOf } from '../controllers/admin/orderController'
import { createPoint, createProduct, createShop } from '../controllers/admin/dutyFreeController'
import { presentDutyFreeProduct, presentDutyFreeShop } from '../dto/admin/dutyFree.dto'
import { presentOrder as presentAdminOrder } from '../dto/admin/order.dto'
import { presentDutyFreeProducts } from '../dto/public/dutyFree.dto'
import AuditLog from '../model/auditLogModel'
import { Customer } from '../model/customerModel.admin'
import { DutyFreeCategory, DutyFreePoint, DutyFreeProduct, DutyFreeShop } from '../model/dutyFreeModel'
import { Hotel } from '../model/hotelModel'
import { Listing } from '../model/listingModel'
import { Order } from '../model/orderModel'
import * as settingsModel from '../model/settingsModel'
import SettingsModel from '../model/settingsModel'
import { Parking } from '../model/vehicleSaleModel'
import { refreshRates } from '../services/fx.service'
import { officeMail } from '../services/notifications/officeMail.service'
import { needsDocuments, orderStage } from '../services/orders/orderStage'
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

/** A handler's answer: the JSON body, or the error passed to next. */
const call = (handler: any, req: Record<string, any>) =>
   new Promise<any>((resolve) => {
      const res: any = { set: () => res, status: () => res, json: resolve }
      handler({ headers: {}, query: {}, params: {}, body: {}, get: () => '', header: () => undefined, ip: '127.0.0.1', ...req }, res, resolve)
   })

// --- The catalogue, stubbed -------------------------------------------------

const id = () => new Types.ObjectId()
const shopA = { _id: id(), name: { fr: 'Parfumerie' }, slug: 'parfumerie', city: 'Kinshasa', address: 'Hall des départs', phone: '+243810002201', status: 'PUBLISHED', processingFee: { CDF: 2_000 } }
const shopB = { _id: id(), name: { fr: 'La Cave' }, slug: 'cave', city: 'Kinshasa', address: '25, bd du 30 Juin', phone: '+243810002202', status: 'PUBLISHED', processingFee: { CDF: 3_000 } }
const closed = { ...shopB, _id: id(), status: 'INACTIVE' }
const product = (shop: any, sell: number, extra: Record<string, unknown> = {}) => ({
   _id: id(),
   shop: shop._id,
   name: { fr: `Produit ${sell}` },
   sellPrice: { CDF: sell },
   costPrice: { CDF: Math.round(sell * 0.7) },
   isAvailable: true,
   status: 'PUBLISHED',
   ...extra,
})
const perfume = product(shopA, 100_000)
const soap = product(shopA, 20_000)
const whisky = product(shopB, 50_000)
const soldOut = product(shopB, 40_000, { isAvailable: false })
const orphan = product(closed, 30_000)
const products = [perfume, soap, whisky, soldOut, orphan]
const shops = [shopA, shopB, closed]

const point = (kind: string, fee: number, extra: Record<string, unknown> = {}) => ({
   _id: id(),
   name: { fr: kind, en: kind },
   kind,
   city: 'Kinshasa',
   address: '',
   fee: { CDF: fee },
   etaMinutes: 60,
   isActive: true,
   ...extra,
})
const airport = point('AIRPORT', 15_000)
const other = point('OTHER', 11_500)
const office = point('OFFICE', 0, { address: 'Flexi Agency, Gombe' })
const shut = point('HOTEL', 8_500, { isActive: false })
const goma = point('AIRPORT', 20_000, { city: 'Goma' })
const anywhere = point('OTHER', 9_000, { city: '' })
const points = [airport, other, office, shut, goma, anywhere]

const matches = (doc: any, q: any) =>
   Object.entries(q).every(([k, v]) => (v && typeof v === 'object' && '$in' in (v as any) ? (v as any).$in.map(String).includes(String(doc[k])) : String(doc[k]) === String(v)))

;(DutyFreeProduct as any).findOne = async (q: any) => products.find((p) => matches(p, q)) ?? null
;(DutyFreeShop as any).findOne = async (q: any) => shops.find((s) => matches(s, q)) ?? null
;(DutyFreePoint as any).findOne = async (q: any) => points.find((p) => matches(p, q)) ?? null

// --- Checkout, as check:catalogue stubs it --------------------------------------

let written: any = null
const checkout = async (items: unknown[], extra: Record<string, unknown> = {}) => {
   written = null
   const answer = await call(createOrder, {
      header: (h: string) => (h === 'Idempotency-Key' ? `df-${Math.random()}` : undefined),
      body: { items, contact: { firstName: 'Aline', lastName: 'K', phone: '0810000042' }, paymentMethod: 'CASH', locale: 'fr', ...extra },
   })
   return { answer, doc: written }
}
const line = (p: any, quantity = 1) => ({ vertical: 'DUTY_FREE', listingId: String(p._id), quantity })

const main = async () => {
   ;(SettingsModel as any).findOne = () => ({ select: () => ({ lean: async () => ({ exchangeRates: { USD: 2_850, EUR: 3_100 } }) }) })
   await refreshRates()
   ;(settingsModel as any).getSettings = async () => ({ holdTtlCashHours: 24 })
   ;(settingsModel.PolicyVersion as any).findOne = () => ({ sort: async () => ({ _id: id(), label: 'v1', body: 'No refund', locale: 'fr' }) })
   ;(Customer as any).findOneAndUpdate = async () => ({ _id: id(), hasAccount: false })
   ;(Order as any).findOne = async () => null
   ;(Order as any).findById = async () => null // the order's messages: nothing to send in a check
   ;(Order as any).create = async (doc: any) => {
      written = doc
      return { ...doc, populate: async () => undefined }
   }

   console.log('\nDuty Free orders')

   await run('products of two shops to the airport: the subtotal, the point fee once, each shop fee once', async () => {
      const { answer, doc } = await checkout([line(perfume, 2), line(soap, 3), line(whisky, 1)], {
         delivery: { zoneId: String(airport._id), address: 'Terminal 1, vol de 14h', notes: 'Appeler à l’arrivée' },
      })
      assert.ok(doc, `no order: ${answer?.message}`)
      const subtotal = 100_000 * 2 + 20_000 * 3 + 50_000
      assert.strictEqual(doc.items.length, 3)
      assert.strictEqual(doc.delivery.fee, 15_000)
      assert.strictEqual(doc.processingFee, 2_000 + 3_000, 'a shop fee was charged per product or per unit')
      assert.strictEqual(doc.total, subtotal + 15_000 + 5_000)
      // The line names the shop; the product is in the dish's slot.
      assert.strictEqual(String(doc.items[0].listingId), String(shopA._id))
      assert.strictEqual(String(doc.items[0].roomTypeId), String(perfume._id))
      assert.strictEqual(doc.items[0].vertical, 'DUTY_FREE')
      assert.strictEqual(doc.delivery.address, 'Terminal 1, vol de 14h')
      assert.strictEqual(String(doc.delivery.zoneId), String(airport._id))
      assert.deepStrictEqual(doc.delivery.zoneName, { fr: 'AIRPORT', en: 'AIRPORT' })
      assert.strictEqual(doc.delivery.notes, 'Appeler à l’arrivée')
      // The customer's copy: the fees, never a cost.
      assert.strictEqual(answer.order.delivery.fee, 15_000)
      assert.strictEqual(answer.order.processingFee, 5_000)
      assert.ok(!/cost|margin/i.test(JSON.stringify(answer.order)), 'the public order carries a cost')
   })

   await run('in dollars: each fee converted on its own, the total the prices shown added up', async () => {
      const { doc } = await checkout([line(perfume)], { currency: 'USD', delivery: { zoneId: String(airport._id), address: 'Terminal 1' } })
      assert.strictEqual(doc.chargedCurrency, 'USD')
      // $35.09 + $5.27 + $0.71 (2 000, 15 000 and 100 000 FC at 2 850, each rounded up to the cent).
      assert.strictEqual(doc.chargedTotal, 3_509 + 527 + 71)
   })

   await run('every point but the office needs an address: Other without one is a 400, with one it is booked', async () => {
      for (const p of [other, airport]) {
         const { answer, doc } = await checkout([line(whisky)], { delivery: { zoneId: String(p._id), address: '   ' } })
         assert.strictEqual(doc, null, `${p.kind}: booked without an address`)
         assert.strictEqual(answer.statusCode, 400)
         assert.strictEqual(answer.code, 'ADDRESS_REQUIRED')
      }
      const { doc } = await checkout([line(whisky)], { delivery: { zoneId: String(other._id), address: 'Hôtel du Fleuve, chambre 12' } })
      assert.ok(doc, 'Other with an address was refused')
      assert.strictEqual(doc.delivery.fee, 11_500, 'Other is its one fixed fee, whatever the address')
      assert.strictEqual(doc.delivery.address, 'Hôtel du Fleuve, chambre 12')
   })

   await run("the office needs no address: its own is copied in, and its fee (0) adds nothing", async () => {
      const { answer, doc } = await checkout([line(whisky)], { delivery: { zoneId: String(office._id) } })
      assert.ok(doc, answer?.message)
      assert.strictEqual(doc.delivery.address, 'Flexi Agency, Gombe')
      assert.strictEqual(doc.delivery.fee, 0)
      assert.strictEqual(doc.total, 50_000 + 3_000)
      // An office with no address typed yet still leaves one (the delivery path needs it).
      const bare = point('OFFICE', 0, { name: { fr: 'Notre agence' } })
      points.push(bare)
      const again = await checkout([line(whisky)], { delivery: { zoneId: String(bare._id) } })
      assert.strictEqual(again.doc.delivery.address, 'Notre agence')
   })

   await run('no point, an unknown or a switched-off one: 400 DELIVERY_POINT_REQUIRED', async () => {
      for (const delivery of [undefined, { zoneId: 'nope', address: 'x' }, { zoneId: String(id()), address: 'x' }, { zoneId: String(shut._id), address: 'x' }]) {
         const { answer, doc } = await checkout([line(whisky)], { delivery })
         assert.strictEqual(doc, null)
         assert.strictEqual(answer.code, 'DELIVERY_POINT_REQUIRED', JSON.stringify(delivery))
      }
   })

   await run('Duty Free cannot be mixed with another service', async () => {
      const flight = { _id: id(), vertical: 'BUS', status: 'PUBLISHED', title: { fr: 'Bus' }, city: 'Kinshasa', sellPrice: { CDF: 285_000 }, costPrice: { CDF: 200_000 }, attributes: { destination: 'Goma', dailyTimes: ['08:00'] } }
      ;(Listing as any).findOne = async () => flight
      const day = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)
      const { answer, doc } = await checkout(
         [line(whisky), { vertical: 'BUS', listingId: String(flight._id), quantity: 1, startDate: `${day}T08:00`, passengers: { adults: 1 } }],
         { delivery: { zoneId: String(airport._id), address: 'Terminal 1' } }
      )
      assert.strictEqual(doc, null)
      assert.strictEqual(answer.statusCode, 400)
      assert.strictEqual(answer.code, 'DUTY_FREE_ALONE')
   })

   await run('out of stock, unpublished, or at a shop that is not live: 409 ITEM_UNAVAILABLE', async () => {
      for (const p of [soldOut, orphan, { ...whisky, _id: id() }]) {
         const { answer, doc } = await checkout([line(p)], { delivery: { zoneId: String(office._id) } })
         assert.strictEqual(doc, null)
         assert.strictEqual(answer.statusCode, 409)
         assert.strictEqual(answer.code, 'ITEM_UNAVAILABLE')
      }
   })

   console.log('\nThe office')

   await run('a Duty Free order skips the documents step: paid → pending completion', async () => {
      const { doc } = await checkout([line(perfume)], { delivery: { zoneId: String(office._id) } })
      assert.strictEqual(needsDocuments(doc), false)
      assert.strictEqual(orderStage({ ...doc, status: 'SUBMITTED' }), 'CASH_PENDING')
      assert.strictEqual(orderStage({ ...doc, status: 'CONFIRMED', paymentStatus: 'PAID' }), 'PAID_PENDING_COMPLETION')
      // The queues find it by its delivery address.
      assert.ok(doc.delivery.address, 'no delivery address: the pending-completion queue would miss it')
   })

   await run('each line names its shop as the supplier: name, phone and where to collect', async () => {
      const { doc } = await checkout([line(perfume), line(whisky)], { delivery: { zoneId: String(office._id) } })
      const none = () => ({ select: () => ({ populate: () => ({ lean: async () => [] }) }) })
      ;(Hotel as any).find = none
      ;(Listing as any).find = none
      ;(Parking as any).find = none
      ;(DutyFreeShop as any).find = (q: any) => ({ select: () => ({ lean: async () => shops.filter((s) => matches(s, q)) }) })
      const suppliers = await suppliersOf(doc.items)
      const admin: any = presentAdminOrder({ ...doc, _id: id() } as any, suppliers)
      assert.deepStrictEqual(admin.items[0].supplier, { id: String(shopA._id), name: 'Parfumerie', phone: '+243810002201', address: 'Hall des départs, Kinshasa' })
      assert.strictEqual(admin.items[1].supplier.name, 'La Cave')
      assert.deepStrictEqual(admin.verticals, ['DUTY_FREE'])
      assert.strictEqual(admin.delivery.address, 'Flexi Agency, Gombe')
   })

   await run("the office's e-mail says where it goes", async () => {
      const { doc } = await checkout([line(whisky)], { delivery: { zoneId: String(other._id), address: 'Hôtel du Fleuve' } })
      const mail = officeMail('NEW', { ...doc, reference: 'FA-DF', _id: id() }, { firstName: 'Aline', phone: '+243810000042' })
      assert.ok(mail.text.includes('Delivery: OTHER · Hôtel du Fleuve'), mail.text)
      assert.ok(mail.text.includes('Service: Duty free'), mail.text)
   })

   console.log('\nThe catalogue')

   await run('a product never carries its cost; its shop carries its fee, not its contact', async () => {
      const [out]: any[] = presentDutyFreeProducts([{ ...perfume, shop: shopA }])
      const json = JSON.stringify(out)
      assert.ok(!/cost|margin|70000|phone|address/i.test(json), json)
      assert.strictEqual(out.sellPrice.CDF, 100_000)
      assert.deepStrictEqual(out.shop, { id: String(shopA._id), slug: 'parfumerie', name: { fr: 'Parfumerie' }, city: 'Kinshasa', processingFee: { CDF: 2_000, USD: 71, EUR: 65 } })
   })

   await run("checkout lists the points of the shops' towns (and those with none); every point when there is no town", async () => {
      ;(DutyFreeShop as any).find = (q: any) => ({ select: () => ({ lean: async () => shops.filter((s) => matches(s, q)) }) })
      ;(DutyFreePoint as any).find = () => ({ sort: () => ({ limit: () => ({ lean: async () => points.filter((p) => p.isActive) }) }) })
      const names = async (query: Record<string, unknown>) =>
         (await call(listPoints, { query })).items.map((p: any) => `${p.kind}${p.city ? `@${p.city}` : ''}`)
      const kinshasa = await names({ shops: `${shopA._id},${shopB._id}` })
      assert.ok(!kinshasa.includes('AIRPORT@Goma'), `another town's point: ${kinshasa}`)
      assert.ok(kinshasa.includes('AIRPORT@Kinshasa') && kinshasa.includes('OTHER'), `${kinshasa}`)
      assert.ok(!kinshasa.includes('HOTEL@Kinshasa'), 'a switched-off point is listed')
      assert.ok((await names({ city: 'goma' })).includes('AIRPORT@Goma'))
      assert.ok((await names({})).includes('AIRPORT@Goma'), 'no town: every active point')
      const [first] = (await call(listPoints, { query: { city: 'Kinshasa' } })).items
      assert.deepStrictEqual(Object.keys(first).sort(), ['city', 'etaMinutes', 'fee', 'id', 'kind', 'name', 'needsAddress'])
      const officeOut = (await call(listPoints, { query: {} })).items.find((p: any) => p.kind === 'OFFICE' && p.address)
      assert.deepStrictEqual([officeOut.address, officeOut.needsAddress], ['Flexi Agency, Gombe', false])
   })

   console.log('\nThe panel')

   await run('a point needs a known kind and a fee of 0 or more; a blank fee is free', async () => {
      const bad = await call(createPoint, { body: { name: { fr: 'Port' }, kind: 'PORT' } })
      assert.strictEqual(bad.statusCode, 400)
      const negative = await call(createPoint, { body: { name: { fr: 'Port' }, kind: 'OTHER', fee: { CDF: -5 } } })
      assert.strictEqual(negative.statusCode, 400)
      let created: any = null
      ;(DutyFreePoint as any).create = async (d: any) => (created = DutyFreePoint.hydrate({ _id: id(), ...d }))
      ;(AuditLog as any).create = async (d: any) => d
      const ok = await call(createPoint, { body: { name: { fr: 'Gare de Matadi' }, kind: 'BUS_TERMINAL', city: 'Matadi', fee: { CDF: '' } }, admin: { _id: id() } })
      assert.ok(ok.point, ok.message)
      assert.deepStrictEqual(created.fee.CDF, 0)
      assert.strictEqual(ok.point.needsAddress, true)
   })

   await run('a shop needs no category (2026-12-04); one a page from before sends must be from the list', async () => {
      const known = String(id())
      ;(DutyFreeCategory as any).countDocuments = async (q: any) => q._id.$in.filter((c: string) => c === known).length
      for (const body of [{ categories: [String(id())] }, { categories: [known, String(id())] }, { category: String(id()) }]) {
         const out = await call(createShop, { body: { name: { fr: 'Boutique' }, city: 'Kinshasa', ...body }, admin: { _id: id() } })
         assert.strictEqual(out.statusCode, 400, JSON.stringify(body))
      }
      ;(DutyFreeShop as any).exists = async () => null // the unique slug is free
      ;(DutyFreeShop as any).create = async (d: any) => DutyFreeShop.hydrate({ _id: id(), ...d })
      ;(DutyFreeProduct as any).aggregate = async () => []
      const ok = await call(createShop, { body: { name: { fr: 'Boutique' }, city: 'Kinshasa' }, admin: { _id: id() } })
      assert.ok(ok.shop, ok.message)
      assert.deepStrictEqual(ok.shop.categories, [])
      assert.deepStrictEqual(DutyFreeShop.hydrate({ ...shopA }).publishBlockers(), [], 'a shop with no category cannot be published')
   })

   await run('a product needs a category from the list; it is saved with it', async () => {
      const known = id()
      ;(DutyFreeShop as any).findById = async () => DutyFreeShop.hydrate({ ...shopA })
      ;(DutyFreeCategory as any).exists = async (q: any) => (String(q._id) === String(known) ? { _id: known } : null)
      const body = { name: { fr: 'Savon' }, sellPrice: { CDF: 5_000 }, costPrice: { CDF: 3_000 } }
      for (const category of [undefined, '', 'nope', String(id())]) {
         const out = await call(createProduct, { params: { id: String(shopA._id) }, body: { ...body, category }, admin: { _id: id() } })
         assert.strictEqual(out.code, 'CATEGORY_REQUIRED', String(category))
      }
      let saved: any = null
      ;(DutyFreeProduct as any).create = async (d: any) => (saved = DutyFreeProduct.hydrate({ _id: id(), ...d }))
      const ok = await call(createProduct, { params: { id: String(shopA._id) }, body: { ...body, category: String(known) }, admin: { _id: id() } })
      assert.ok(ok.product, ok.message)
      assert.strictEqual(String(saved.category), String(known))
      assert.deepStrictEqual([ok.product.category, ok.product.categoryFromShop], [String(known), false])
   })

   console.log('\nA product in its category (2026-12-04); legacy products under their shop\'s')

   const perfumes = { _id: id(), slug: 'parfums', name: { fr: 'Parfums' }, isActive: true, sortOrder: 0 }
   const drinks = { _id: id(), slug: 'alcools', name: { fr: 'Alcools' }, isActive: true, sortOrder: 1 }
   const sweets = { _id: id(), slug: 'chocolats', name: { fr: 'Chocolats' }, isActive: true, sortOrder: 2 }
   const cats = [perfumes, drinks, sweets]
   // From 2026-11-27: a shop in several categories; from before: one `category`. Never migrated.
   const both = { ...shopA, _id: id(), slug: 'both', categories: [perfumes._id, drinks._id] }
   const legacy = { ...shopB, _id: id(), slug: 'legacy', category: drinks._id }
   const browsed = [both, legacy, { ...closed, categories: [sweets._id] }]
   const giftSet = product(both, 70_000) // no category of its own: under both of its shop's
   const rum = product(legacy, 45_000) // no category of its own: under its shop's one
   const chocolate = product(both, 15_000, { category: sweets._id }) // its own wins over its shop's
   const scent = product(legacy, 90_000, { category: perfumes._id })
   const wares = [giftSet, rum, chocolate, scent, product(closed, 10_000, { category: sweets._id })]
   /** Equality (an array field matching one of its values; null: missing), `$in`, `$or` and `$and`: what these handlers ask. */
   const fits = (doc: any, q: any): boolean =>
      Object.entries(q ?? {}).every(([k, v]: [string, any]) => {
         if (k === '$or') return v.some((sub: any) => fits(doc, sub))
         if (k === '$and') return v.every((sub: any) => fits(doc, sub))
         const value = doc[k]
         if (v === null) return value == null
         const has = (x: unknown) => (Array.isArray(value) ? value.map(String).includes(String(x)) : String(value) === String(x))
         if (v && typeof v === 'object' && '$in' in v) return v.$in.some(has)
         return value !== undefined && has(v)
      })
   /** Any chain of select/sort/skip/limit, then lean. */
   const chain = (rows: () => any[]) => {
      const q: any = { lean: async () => rows() }
      for (const m of ['select', 'sort', 'skip', 'limit']) q[m] = () => q
      return q
   }
   const stubCatalogue = () => {
      ;(DutyFreeCategory as any).findOne = (q: any) => ({ lean: async () => cats.find((c) => c.slug === q.slug) ?? null })
      ;(DutyFreeCategory as any).find = () => chain(() => cats)
      ;(DutyFreeShop as any).find = (q: any) => chain(() => browsed.filter((sh) => fits(sh, q)))
      ;(DutyFreeProduct as any).find = (q: any) => chain(() => wares.filter((w) => fits(w, q)))
      ;(DutyFreeProduct as any).countDocuments = async (q: any) => wares.filter((w) => fits(w, q)).length
      // Grouped per shop and own category, as both handlers ask.
      ;(DutyFreeProduct as any).aggregate = async (pipeline: any[]) => {
         const groups = new Map<string, any>()
         for (const w of wares.filter((x) => fits(x, pipeline[0].$match))) {
            const key = `${w.shop}:${(w as any).category ?? null}`
            const g = groups.get(key) ?? { _id: { shop: w.shop, category: (w as any).category ?? null }, n: 0 }
            g.n += 1
            groups.set(key, g)
         }
         return [...groups.values()]
      }
   }
   const listed = async (query: Record<string, string>) => {
      const out = await call(listProducts, { query })
      return { names: out.items.map((p: any) => p.name.fr).sort(), out }
   }

   await run("a product is listed under its own category, never its shop's; a legacy one under each of its shop's", async () => {
      stubCatalogue()
      assert.deepStrictEqual((await listed({ category: 'parfums' })).names, ['Produit 70000', 'Produit 90000'])
      assert.deepStrictEqual((await listed({ category: 'alcools' })).names, ['Produit 45000', 'Produit 70000'])
      assert.deepStrictEqual((await listed({ category: 'chocolats' })).names, ['Produit 15000'], "an unpublished shop's product is listed")
   })

   await run('each product names its category: its own, or its shop\'s first', async () => {
      stubCatalogue()
      const { out } = await listed({ category: 'alcools' })
      const by = (fr: string) => out.items.find((p: any) => p.name.fr === fr).category
      assert.deepStrictEqual(by('Produit 70000'), { id: String(perfumes._id), name: { fr: 'Parfums' } })
      assert.deepStrictEqual(by('Produit 45000'), { id: String(drinks._id), name: { fr: 'Alcools' } })
      const [own] = (await listed({ category: 'chocolats' })).out.items
      assert.deepStrictEqual(own.category, { id: String(sweets._id), name: { fr: 'Chocolats' } })
   })

   await run('`shop` narrows to one shop; `shops` lists each shop with its count in the category, whatever `shop` says', async () => {
      stubCatalogue()
      const all = await listed({ category: 'parfums' })
      const facet = [[String(both._id), 1], [String(legacy._id), 1]].sort()
      assert.deepStrictEqual(all.out.shops.map((x: any) => [x.id, x.count]).sort(), facet)
      assert.deepStrictEqual(all.out.shops.find((x: any) => x.id === String(legacy._id)).name, { fr: 'La Cave' })
      const one = await listed({ category: 'parfums', shop: String(legacy._id) })
      assert.deepStrictEqual(one.names, ['Produit 90000'])
      assert.strictEqual(one.out.total, 1)
      assert.deepStrictEqual(one.out.shops.map((x: any) => [x.id, x.count]).sort(), facet, 'the facet followed `shop`')
      assert.deepStrictEqual((await listed({ category: 'alcools', shop: 'legacy' })).names, ['Produit 45000'], 'a shop by its slug')
      assert.deepStrictEqual((await listed({ category: 'alcools', shop: String(id()) })).names, [], 'an unknown shop lists nothing')
      assert.strictEqual((await listed({})).out.shops, undefined, 'a facet without a category')
   })

   await run('the category list counts each product once per category it is listed under', async () => {
      stubCatalogue()
      const out = await call(listPublicCategories, {})
      assert.deepStrictEqual(
         out.items.map((c: any) => [c.slug, c.productCount]),
         [['parfums', 2], ['alcools', 2], ['chocolats', 1]],
         'a category with only an unpublished shop is listed, or a count is off'
      )
   })

   await run('the panel: a legacy product shows its shop\'s category to confirm; a shop the categories its products are in', async () => {
      const row: any = presentDutyFreeProduct(DutyFreeProduct.hydrate({ ...giftSet }), both)
      assert.deepStrictEqual([row.category, row.categoryFromShop], [String(perfumes._id), true])
      const own: any = presentDutyFreeProduct(DutyFreeProduct.hydrate({ ...chocolate }), both)
      assert.deepStrictEqual([own.category, own.categoryFromShop], [String(sweets._id), false])
      const none: any = presentDutyFreeProduct(DutyFreeProduct.hydrate({ ...product(shopA, 1) }), shopA as any)
      assert.deepStrictEqual([none.category, none.categoryFromShop], [null, false])
      const read: any = presentDutyFreeShop(DutyFreeShop.hydrate({ ...legacy }))
      assert.deepStrictEqual(read.categories, [String(drinks._id)], 'a legacy shop reads as a list of one')
      const derived: any = presentDutyFreeShop(DutyFreeShop.hydrate({ ...both }), [String(sweets._id)])
      assert.deepStrictEqual(derived.categories, [String(sweets._id)])
   })

   console.log(failures === 0 ? '\nAll Duty Free checks passed.\n' : `\n${failures} Duty Free check(s) FAILED.\n`)
   process.exit(failures === 0 ? 0 : 1)
}

void main()
