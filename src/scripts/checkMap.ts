/**
 * Self-check for the town map (GET /api/v1/map/places): only published places
 * with a pin, only the town asked for, only the kinds asked for, and nothing
 * private on the wire.
 *
 *   npm run check:map
 *
 * No database and no server: every model is stubbed, as check:catalogue does,
 * and the stub applies the controller's own filter to a small catalogue.
 */
import assert from 'assert'
import { Types } from 'mongoose'

import { mapPlaces } from '../controllers/public/mapController'
import { Hotel } from '../model/hotelModel'
import { Listing } from '../model/listingModel'
import { Location } from '../model/locationModel'
import { Restaurant } from '../model/restaurantModel'
import { TransferPlace } from '../model/transferPlaceModel'
import { Parking, SaleVehicle } from '../model/vehicleSaleModel'
import { asClient } from '../utils/clientContent'

let failures = 0
const run = async (name: string, fn: () => Promise<void>) => {
   try {
      await asClient(true, fn)
      console.log(`  ✓ ${name}`)
   } catch (err: any) {
      failures += 1
      console.error(`  ✗ ${name}\n      ${err.message}`)
   }
}

/** A handler's answer: the JSON body, or the error passed to next. */
const call = (query: Record<string, string>) =>
   new Promise<any>((resolve) => {
      const res: any = { set: () => res, status: () => res, json: resolve }
      ;(mapPlaces as any)({ query, params: {}, body: {}, headers: {} }, res, resolve)
   })

// --- The catalogue, stubbed -------------------------------------------------

const KIN = { lat: -4.32, lng: 15.31 }
const secret = { costPrice: { CDF: 1 }, supplier: new Types.ObjectId(), createdBy: new Types.ObjectId(), phone: '+243810000000' }
const doc = (name: string, extra: Record<string, unknown> = {}) => ({
   _id: new Types.ObjectId(),
   name: { fr: name, en: `${name} EN` },
   slug: name.toLowerCase().replace(/\W+/g, '-'),
   city: 'Kinshasa',
   address: `${name}, Gombe`,
   status: 'PUBLISHED',
   geo: KIN,
   images: [`/uploads/${name}.webp`],
   ...secret,
   ...extra,
})

const hotels = [
   doc('Hotel Fleuve'),
   doc('Hotel Draft', { status: 'INACTIVE' }),
   doc('Hotel Nopin', { geo: undefined }),
   doc('Hotel Halfpin', { geo: { lat: -4.3 } }),
   doc('Hotel Goma', { city: 'Goma' }),
   doc('Hotel Spaced', { city: ' kinshasa ' }),
]
const restaurants = [doc('Chez Ntemba'), doc('Resto Archived', { status: 'ARCHIVED' })]
const parkings = [doc('Parking Limete'), doc('Parking Empty'), doc('Parking Draft', { status: 'INACTIVE' })]
/** Transfer places: the office's own (no source) and copied ones (a source: already pinned as what they are). */
const place = (fr: string, kind: string, extra: Record<string, unknown> = {}) => ({
   _id: new Types.ObjectId(),
   city: 'Kinshasa',
   name: { fr, en: `${fr} EN` },
   kind,
   lat: -4.38,
   lng: 15.44,
   isActive: true,
   sortOrder: 0,
   ...extra,
})
const places = [
   place('Aéroport de Ndjili', 'AIRPORT'),
   place('Gare centrale', 'STATION', { isActive: false }),
   place('Hotel Fleuve', 'HOTEL', { source: { kind: 'HOTEL', id: new Types.ObjectId() } }),
   place('Rond-point Victoire', 'LANDMARK', { city: 'Goma' }),
]
const listings = [
   { ...doc('Villa Gombe'), name: undefined, title: { fr: 'Villa Gombe' }, vertical: 'PROPERTY', sellPrice: { CDF: 9 } },
   // A pin on a non-property listing (an old import, a hand-made request) is never a map kind.
   { ...doc('Safari Activity'), name: undefined, title: { fr: 'Safari' }, vertical: 'ACTIVITY' },
]

const at = (d: any, path: string) => path.split('.').reduce((o, k) => o?.[k], d)
const matches = (d: any, q: Record<string, any>) =>
   Object.entries(q).every(([k, v]) => {
      const value = at(d, k)
      if (v instanceof RegExp) return v.test(String(value ?? ''))
      if (v && typeof v === 'object' && '$type' in v) return typeof value === 'number'
      if (v && typeof v === 'object' && '$exists' in v) return (value !== undefined) === v.$exists
      return value === v
   })

const asked: Record<string, any> = {}
const finder = (name: string, rows: any[]) => (q: any) => {
   asked[name] = q
   const hits = rows.filter((d) => matches(d, q))
   return { select: () => ({ limit: (n: number) => ({ lean: async () => hits.slice(0, n) }) }) }
}
;(Hotel as any).find = finder('Hotel', hotels)
;(TransferPlace as any).find = finder('TransferPlace', places)
;(Restaurant as any).find = finder('Restaurant', restaurants)
;(Parking as any).find = finder('Parking', parkings)
;(Listing as any).find = finder('Listing', listings)
;(Location as any).findOne = (q: any) => ({
   select: () => ({ lean: async () => (q.name.test('Kinshasa') ? { name: 'Kinshasa', geo: { lat: -4.44, lng: 15.27 } } : null) }),
})
;(SaleVehicle as any).aggregate = async () => [{ _id: parkings[0]._id, n: 3 }]

const names = (out: any) => out.items.filter((i: any) => !['PARKING', 'OTHER'].includes(i.kind)).map((i: any) => i.name.fr).sort()

const main = async () => {
   console.log('\nTown map checks\n')

   await run('only published places with both coordinates, in the town asked for', async () => {
      const out = await call({ city: 'kinshasa' })
      assert.deepStrictEqual(names(out), ['Chez Ntemba', 'Hotel Fleuve', 'Hotel Spaced', 'Villa Gombe'])
      assert.strictEqual(asked.Hotel.status, 'PUBLISHED', 'the query itself asks for published only')
      assert.strictEqual(asked.Listing.vertical, 'PROPERTY', 'listings are properties only')
   })

   await run('another town shows only its own places; an unknown one, none', async () => {
      assert.deepStrictEqual(names(await call({ city: 'Goma' })), ['Hotel Goma'])
      const none = await call({ city: 'Kin.*' })
      assert.deepStrictEqual(none.items, [], 'the town is matched as text, not as a pattern')
   })

   await run('the town centre comes from its Location; a town without one is named as typed', async () => {
      assert.deepStrictEqual((await call({ city: ' KINSHASA ' })).town, { name: 'Kinshasa', lat: -4.44, lng: 15.27 })
      assert.deepStrictEqual((await call({ city: 'Goma' })).town, { name: 'Goma' })
   })

   await run('kinds narrow the answer; unknown kinds are ignored', async () => {
      const out = await call({ city: 'Kinshasa', kinds: 'hotel, restaurant,ACTIVITY' })
      assert.deepStrictEqual([...new Set(out.items.map((i: any) => i.kind))].sort(), ['HOTEL', 'RESTAURANT'])
      assert.deepStrictEqual((await call({ city: 'Kinshasa', kinds: 'ACTIVITY,CAR' })).items, [])
   })

   await run('a parking is pinned unnamed (2026-12-04): the generic name, its count and the town\'s cars, nothing of its own', async () => {
      const out = await call({ city: 'Kinshasa', kinds: 'PARKING' })
      assert.strictEqual(out.items.length, 2, 'only the published parkings')
      const [limete, empty] = out.items
      assert.deepStrictEqual(Object.keys(limete).sort(), ['id', 'kind', 'lat', 'link', 'lng', 'name', 'vehicleCount'])
      assert.strictEqual(limete.name.fr, 'Parking — voitures à vendre')
      assert.deepStrictEqual(Object.keys(limete.name).sort(), ['ar', 'en', 'es', 'fr', 'pt', 'ru', 'zh'], 'the name in every language')
      assert.deepStrictEqual([limete.vehicleCount, empty.vehicleCount], [3, 0])
      assert.strictEqual(limete.link, '/vehicles?city=Kinshasa')
      const all = JSON.stringify(await call({ city: 'Kinshasa' }))
      assert.ok(!/Limete|Parking Empty|\/uploads\/Parking|\+243/.test(all), `a parking's own name, photo or phone reached the map — ${all}`)
      assert.strictEqual(asked.Parking.status, 'PUBLISHED')
   })

   await run("OTHER: the office's own active places of the town, with their kind and no link", async () => {
      const out = await call({ city: 'Kinshasa', kinds: 'OTHER' })
      assert.deepStrictEqual(out.items.map((i: any) => [i.name.fr, i.placeKind]), [['Aéroport de Ndjili', 'AIRPORT']], 'a switched-off, copied or other-town place')
      assert.deepStrictEqual(Object.keys(out.items[0]).sort(), ['id', 'kind', 'lat', 'lng', 'name', 'placeKind'])
      assert.deepStrictEqual(out.items[0].name, { fr: 'Aéroport de Ndjili', en: 'Aéroport de Ndjili EN' })
      assert.strictEqual(out.items[0].kind, 'OTHER')
      assert.deepStrictEqual([out.items[0].lat, out.items[0].lng], [-4.38, 15.44])
      assert.deepStrictEqual((await call({ city: 'Goma', kinds: 'other' })).items.map((i: any) => i.placeKind), ['LANDMARK'])
   })

   await run('each item is exactly the public fields: no price, cost, supplier or contact', async () => {
      const out = await call({ city: 'Kinshasa' })
      const allowed = new Set(['id', 'kind', 'name', 'slug', 'lat', 'lng', 'image', 'subtitle', 'vehicleCount', 'link', 'placeKind'])
      for (const item of out.items) {
         const extra = Object.keys(item).filter((k) => !allowed.has(k))
         assert.deepStrictEqual(extra, [], `${item.name.fr} carries ${extra}`)
      }
      assert.ok(!/costPrice|supplier|sellPrice|\+243|createdBy/.test(JSON.stringify(out)), 'a private value reached the wire')
      const villa = out.items.find((i: any) => i.kind === 'PROPERTY')
      assert.deepStrictEqual(villa.name, { fr: 'Villa Gombe' }, 'a listing is named by its title')
   })

   await run('no town is a 400; the answer is capped at 500', async () => {
      const err = await call({})
      assert.strictEqual(err.statusCode, 400)
      const many = Array.from({ length: 600 }, (_, i) => doc(`Many ${i}`))
      ;(Hotel as any).find = finder('Hotel', many)
      assert.strictEqual((await call({ city: 'Kinshasa' })).items.length, 500)
   })

   console.log(failures === 0 ? '\nAll town map checks passed.\n' : `\n${failures} town map check(s) FAILED.\n`)
   process.exit(failures === 0 ? 0 : 1)
}

main()
