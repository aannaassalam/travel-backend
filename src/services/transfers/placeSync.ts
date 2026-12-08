import mongoose, { Types } from 'mongoose'
import { LISTING_STATUS, VERTICALS } from '../../constants/domain.constants'
import { Hotel } from '../../model/hotelModel'
import { Listing } from '../../model/listingModel'
import { Restaurant } from '../../model/restaurantModel'
import { Supplier } from '../../model/supplierModel'
import { PlaceKind, PlaceSource, TransferPlace } from '../../model/transferPlaceModel'
import { Parking } from '../../model/vehicleSaleModel'

/**
 * The Places table holds, besides the office's own points, one place per
 * PUBLISHED hotel, restaurant, vehicle-sale parking and (2026-12-04) property
 * listing, and per ACTIVE supplier, that has a city and a map position
 * (2026-11-09, the owner's request). This brings it in line:
 *   - a new or newly published record gets its place (switched on);
 *   - a renamed or moved one carries its new name and position across;
 *   - one unpublished, archived or deleted loses its place.
 * The office's on/off and order on a copied place are kept across syncs.
 *
 * ponytail: reads every published record each time — fine for hundreds; make
 * it per-record if the catalogue ever reaches thousands.
 */

const KIND_OF: Record<PlaceSource, PlaceKind> = {
   HOTEL: 'HOTEL',
   RESTAURANT: 'RESTAURANT',
   PARKING: 'PARKING',
   PROPERTY: 'PROPERTY',
   SUPPLIER: 'AGENCY',
}

const where = { city: { $nin: [null, ''] }, 'geo.lat': { $type: 'number' }, 'geo.lng': { $type: 'number' } }
const placed = { status: LISTING_STATUS.PUBLISHED, ...where }

export const syncTransferPlaces = async () => {
   const [hotels, restaurants, parkings, properties, suppliers] = await Promise.all([
      ...[Hotel, Restaurant, Parking].map((model: any) => model.find(placed).select('name city geo').lean()),
      Listing.find({ ...placed, vertical: VERTICALS.PROPERTY }).select('title city geo').lean(),
      Supplier.find({ ...where, isActive: true }).select('name city geo').lean(),
   ] as Promise<any[]>[])
   const sources: [PlaceSource, any[]][] = [
      ['HOTEL', hotels],
      ['RESTAURANT', restaurants],
      ['PARKING', parkings],
      // A property is named by its title; a supplier's name is one plain text (French).
      ['PROPERTY', properties.map((r) => ({ ...r, name: r.title }))],
      ['SUPPLIER', suppliers.map((r) => ({ ...r, name: r.name?.trim() ? { fr: r.name.trim() } : {} }))],
   ]
   const wanted = sources.flatMap(([source, rows]) =>
      rows
         .filter((r) => r.name?.fr)
         .map((r) => ({ source, id: r._id as Types.ObjectId, name: r.name, city: r.city, lat: r.geo.lat, lng: r.geo.lng }))
   )

   if (wanted.length) {
      await TransferPlace.bulkWrite(
         wanted.map((w) => ({
            updateOne: {
               filter: { 'source.kind': w.source, 'source.id': w.id },
               update: {
                  $set: { name: w.name, city: w.city, lat: w.lat, lng: w.lng, kind: KIND_OF[w.source] },
                  // First time only: shown, after the office's own places.
                  $setOnInsert: { source: { kind: w.source, id: w.id }, isActive: true, sortOrder: 100 },
               },
               upsert: true,
            },
         })),
         { ordered: false }
      )
   }
   const keep = new Set(wanted.map((w) => `${w.source}:${w.id}`))
   const linked = await TransferPlace.find({ 'source.id': { $exists: true } }).select('source').lean()
   const gone = linked.filter((p: any) => !keep.has(`${p.source.kind}:${p.source.id}`)).map((p) => p._id)
   if (gone.length) await TransferPlace.deleteMany({ _id: { $in: gone } })
   return { linked: wanted.length, removed: gone.length }
}

let timer: NodeJS.Timeout | undefined
/** A few seconds after a hotel, restaurant, parking, property or supplier changes: one sync for a burst of saves. */
export const scheduleTransferPlaceSync = () => {
   if (timer) clearTimeout(timer)
   timer = setTimeout(() => {
      timer = undefined
      // A script that wrote and disconnected: nothing to sync against.
      if (mongoose.connection.readyState !== 1) return
      syncTransferPlaces().catch((e) => console.error('Could not sync transfer places:', e.message))
   }, 3000)
   timer.unref()
}
