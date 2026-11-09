/**
 * Self-check for national / international trips and the visa confirmation
 * (2026-11-06): what a booking needs, what is stored, the DTOs and the
 * spreadsheet column.
 *
 *   npm run check:trip
 *
 * No database and no server: every lookup is stubbed, as check:catalogue does.
 */
import assert from 'assert'
import { Types } from 'mongoose'

import { createListing, presentListing as presentAdminListing } from '../controllers/admin/listingController'
import { readCell, TRIP_SCOPE, writeCell } from '../controllers/admin/inventoryCsvController'
import { createOrder } from '../controllers/public/orderController'
import { presentOrder as presentAdminOrder } from '../dto/admin/order.dto'
import { presentListing } from '../dto/public/catalogue.dto'
import AuditLog from '../model/auditLogModel'
import { Customer } from '../model/customerModel.admin'
import { Listing } from '../model/listingModel'
import { Location } from '../model/locationModel'
import { Order } from '../model/orderModel'
import * as settingsModel from '../model/settingsModel'
import SettingsModel from '../model/settingsModel'
import { refreshRates } from '../services/fx.service'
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

const call = (handler: any, req: Record<string, any>) =>
   new Promise<any>((resolve) => {
      const res: any = { set: () => res, status: () => res, json: resolve }
      handler({ headers: {}, query: {}, params: {}, body: {}, get: () => '', header: () => undefined, ip: '127.0.0.1', ...req }, res, resolve)
   })

const id = () => new Types.ObjectId()
const route = (vertical: 'BUS' | 'FLIGHT', tripScope?: string) => ({
   _id: id(),
   vertical,
   status: 'PUBLISHED',
   title: { fr: `${vertical} Kinshasa → Brazzaville` },
   city: 'Kinshasa',
   sellPrice: { CDF: 85_500 },
   costPrice: { CDF: 57_000 },
   childSellPrice: { CDF: 57_000 },
   ...(tripScope ? { tripScope } : {}),
   attributes: { destination: 'Brazzaville', dailyTimes: ['08:00'] },
})
const intlBus = route('BUS', 'INTERNATIONAL')
const intlFlight = route('FLIGHT', 'INTERNATIONAL')
const natBus = route('BUS', 'NATIONAL')
const oldBus = route('BUS') // from before the field
const listings = [intlBus, intlFlight, natBus, oldBus]

const day = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)
const seat = (l: any) => ({
   vertical: l.vertical,
   listingId: String(l._id),
   quantity: 1,
   startDate: `${day}T08:00`,
   passengers: { adults: 1 },
   ...(l.vertical === 'FLIGHT' ? { baggage: { cabinKg: 7, checkedKg: 23 } } : {}),
})

let written: any = null
const checkout = async (items: unknown[], extra: Record<string, unknown> = {}) => {
   written = null
   const answer = await call(createOrder, {
      header: (h: string) => (h === 'Idempotency-Key' ? `trip-${Math.random()}` : undefined),
      body: { items, contact: { firstName: 'Aline', lastName: 'K', phone: '0810000042' }, paymentMethod: 'CASH', locale: 'fr', ...extra },
   })
   return { answer, doc: written }
}

const main = async () => {
   ;(SettingsModel as any).findOne = () => ({ select: () => ({ lean: async () => ({ exchangeRates: { USD: 2_850, EUR: 3_100 } }) }) })
   await refreshRates()
   ;(settingsModel as any).getSettings = async () => ({ holdTtlCashHours: 24 })
   ;(settingsModel.PolicyVersion as any).findOne = () => ({ sort: async () => ({ _id: id(), label: 'v1', body: 'No refund', locale: 'fr' }) })
   ;(Customer as any).findOneAndUpdate = async () => ({ _id: id(), hasAccount: false })
   ;(Order as any).findOne = async () => null
   ;(Order as any).findById = async () => null
   ;(Order as any).create = async (doc: any) => {
      written = doc
      return { ...doc, populate: async () => undefined }
   }
   ;(Listing as any).findOne = async (q: any) => listings.find((l) => String(l._id) === String(q._id)) ?? null

   console.log('\nBooking an international trip')

   await run('an international bus or flight without the visa confirmation: 400 VISA_CONFIRMATION_REQUIRED, nothing booked', async () => {
      for (const extra of [{}, { visaConfirmed: false }, { visaConfirmed: 'true' }, { visaConfirmed: 1 }]) {
         for (const l of [intlBus, intlFlight]) {
            const { answer, doc } = await checkout([seat(l)], extra)
            assert.strictEqual(doc, null, `${l.vertical} booked with ${JSON.stringify(extra)}`)
            assert.strictEqual(answer.statusCode, 400)
            assert.strictEqual(answer.code, 'VISA_CONFIRMATION_REQUIRED')
         }
      }
   })

   await run('with the confirmation: booked, the time stored, a VISA_CONFIRMED event, the line marked international', async () => {
      const before = Date.now()
      const { answer, doc } = await checkout([seat(intlFlight)], { visaConfirmed: true })
      assert.ok(doc, answer?.message)
      assert.ok(doc.visaConfirmedAt instanceof Date && doc.visaConfirmedAt.getTime() >= before, 'no visaConfirmedAt')
      assert.deepStrictEqual(doc.timeline.map((t: any) => t.event), ['ORDER_CREATED', 'VISA_CONFIRMED'])
      assert.strictEqual(doc.items[0].tripScope, 'INTERNATIONAL')
      const admin: any = presentAdminOrder({ ...doc, _id: id() } as any)
      assert.strictEqual(admin.visaConfirmedAt, doc.visaConfirmedAt)
      assert.strictEqual(admin.items[0].tripScope, 'INTERNATIONAL')
   })

   await run('a national trip needs no confirmation and stores none; an old route reads as national', async () => {
      for (const l of [natBus, oldBus]) {
         const { answer, doc } = await checkout([seat(l)])
         assert.ok(doc, answer?.message)
         assert.ok(!('visaConfirmedAt' in doc), 'a national trip stored a visa confirmation')
         assert.deepStrictEqual(doc.timeline.map((t: any) => t.event), ['ORDER_CREATED'])
         assert.strictEqual(doc.items[0].tripScope, 'NATIONAL')
      }
      // A flag sent anyway changes nothing.
      const { doc } = await checkout([seat(natBus)], { visaConfirmed: true })
      assert.ok(!('visaConfirmedAt' in doc))
   })

   await run('one international line among national ones is enough to need it', async () => {
      const { answer } = await checkout([seat(natBus), seat(intlBus)])
      assert.strictEqual(answer.code, 'VISA_CONFIRMATION_REQUIRED')
   })

   await run('an order line from before the field reads as national in the admin; other services have none', async () => {
      // As it goes on the wire.
      const admin: any = JSON.parse(JSON.stringify(presentAdminOrder({
         _id: id(),
         items: [
            { vertical: 'BUS', listingId: id(), quantity: 1 },
            { vertical: 'HOTEL', listingId: id(), quantity: 1 },
         ],
      } as any)))
      assert.strictEqual(admin.items[0].tripScope, 'NATIONAL')
      assert.ok(!('tripScope' in admin.items[1]))
      assert.ok(!('visaConfirmedAt' in admin))
   })

   console.log('\nThe listing')

   await run('a new route is national unless said; the DTOs send it for buses and flights only', async () => {
      assert.strictEqual(new Listing({ vertical: 'BUS' }).tripScope, 'NATIONAL')
      const pub = (l: any) => (presentListing(Listing.hydrate(l)) as any).tripScope
      const adm = (l: any) => (presentAdminListing(Listing.hydrate(l)) as any).tripScope
      assert.strictEqual(pub(intlFlight), 'INTERNATIONAL')
      assert.strictEqual(adm(intlBus), 'INTERNATIONAL')
      assert.strictEqual(pub(natBus), 'NATIONAL')
      const car = { _id: id(), vertical: 'CAR', title: { fr: 'Corolla' }, city: 'Kinshasa', tripScope: 'NATIONAL' }
      assert.strictEqual(pub(car), undefined)
      assert.strictEqual(adm(car), undefined)
   })

   await run('the panel: a route takes NATIONAL or INTERNATIONAL (blank is national); another service keeps none', async () => {
      ;(Location as any).findOne = async () => ({ name: 'Kinshasa', isActive: true, servesVerticals: ['BUS', 'FLIGHT', 'CAR'] })
      ;(Listing as any).exists = async () => null
      let created: any = null
      ;(Listing as any).create = async (d: any) => {
         created = d
         return Listing.hydrate({ _id: id(), ...d })
      }
      ;(AuditLog as any).create = async (d: any) => d
      const create = (body: Record<string, unknown>) =>
         call(createListing, { body: { title: { fr: 'Ligne' }, city: 'Kinshasa', ...body }, admin: { _id: id() } })

      const bad = await create({ vertical: 'FLIGHT', tripScope: 'ABROAD' })
      assert.strictEqual(bad.statusCode, 400)
      assert.strictEqual(created, null, 'saved with an unknown trip')

      const intl = await create({ vertical: 'BUS', tripScope: 'INTERNATIONAL' })
      assert.strictEqual(created.tripScope, 'INTERNATIONAL', intl?.message)
      assert.strictEqual(intl.listing.tripScope, 'INTERNATIONAL')
      await create({ vertical: 'FLIGHT', tripScope: '' })
      assert.strictEqual(created.tripScope, 'NATIONAL')

      created = null
      await create({ vertical: 'CAR', tripScope: 'INTERNATIONAL', attributes: { make: 'Toyota' } })
      assert.ok(created && !('tripScope' in created), 'a car kept a trip')
   })

   console.log('\nThe spreadsheet')

   await run('trip_scope reads national / international in any case, French too; anything else is an error', async () => {
      const read = (raw: string) => readCell(TRIP_SCOPE, raw, { decimalComma: false, slashOrder: 'DMY' })
      for (const [raw, want] of [
         ['national', 'NATIONAL'],
         ['INTERNATIONAL', 'INTERNATIONAL'],
         ['International', 'INTERNATIONAL'],
         ['nationale', 'NATIONAL'],
         ['Internationale', 'INTERNATIONAL'],
      ]) {
         assert.deepStrictEqual(read(raw), { value: want }, raw)
      }
      assert.ok(read('abroad').error, 'an unknown trip was read')
      assert.strictEqual(TRIP_SCOPE.required, undefined, 'a blank cell must be allowed (it is national)')
      assert.strictEqual(writeCell(TRIP_SCOPE, { tripScope: 'INTERNATIONAL' }, ';'), 'INTERNATIONAL')
      assert.strictEqual(writeCell(TRIP_SCOPE, {}, ','), '')
   })

   console.log(failures === 0 ? '\nAll trip checks passed.\n' : `\n${failures} trip check(s) FAILED.\n`)
   process.exit(failures === 0 ? 0 : 1)
}

void main()
