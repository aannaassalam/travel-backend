import { Request, Response } from 'express'
import { LISTING_STATUS, VERTICALS } from '../../constants/domain.constants'
import { MAP_KINDS, MapKind, MapSource, presentMapItems } from '../../dto/public/map.dto'
import { Hotel } from '../../model/hotelModel'
import { Listing } from '../../model/listingModel'
import { Location } from '../../model/locationModel'
import { Restaurant } from '../../model/restaurantModel'
import { geoPoint } from '../../model/shared.schema'
import { TransferPlace } from '../../model/transferPlaceModel'
import { Parking, SaleVehicle, VEHICLE_AVAILABILITY } from '../../model/vehicleSaleModel'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { sameName } from '../../utils/sameName'

/** ponytail: one town's places in one answer, 500 at most; page by kind if a town ever holds more. */
const LIMIT = 500
/** Both coordinates set: what a pin needs. */
const PINNED = { 'geo.lat': { $type: 'number' }, 'geo.lng': { $type: 'number' } }

/** Published cars available now, per parking. */
const onSaleCounts = async (ids: unknown[]) => {
   const rows = await SaleVehicle.aggregate([
      { $match: { status: LISTING_STATUS.PUBLISHED, availability: VEHICLE_AVAILABILITY.AVAILABLE, parking: { $in: ids } } },
      { $group: { _id: '$parking', n: { $sum: 1 } } },
   ])
   return new Map(rows.map((r: any) => [String(r._id), r.n as number]))
}

/**
 * GET /api/v1/map/places?city=Kinshasa[&kinds=HOTEL,PARKING]
 *
 * The town map: every published hotel, restaurant, property and vehicle-sale
 * parking with a map position in that town, the office's own transfer places
 * (OTHER), and the town centre. A parking comes back unnamed (map.dto). The
 * town is matched whole in any case, as typed ("kinshasa "). Kinds outside
 * MAP_KINDS are ignored; none asked means all.
 */
export const mapPlaces = catchAsync(async (req: Request, res: Response) => {
   const city = typeof req.query.city === 'string' ? req.query.city.replace(/\0/g, '').trim().slice(0, 80) : ''
   if (!city) throw new AppError('Choose a town', 400)
   const asked = String(req.query.kinds ?? '')
      .toUpperCase()
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
   const kinds = asked.length ? MAP_KINDS.filter((k) => asked.includes(k)) : [...MAP_KINDS]

   const where = { status: LISTING_STATUS.PUBLISHED, city: sameName(city), ...PINNED }
   const SELECT = 'name slug address geo images'
   const load = (kind: MapKind, model: any, select = SELECT, extra = {}): Promise<any[]> =>
      kinds.includes(kind) ? model.find({ ...where, ...extra }).select(select).limit(LIMIT).lean() : Promise.resolve([])

   const [town, hotels, restaurants, properties, parkings, places] = await Promise.all([
      Location.findOne({ name: sameName(city), isActive: true }).select('name geo').lean(),
      load('HOTEL', Hotel),
      load('RESTAURANT', Restaurant),
      load('PROPERTY', Listing, 'title slug geo images', { vertical: VERTICALS.PROPERTY }),
      // Its position only: never its name, phone or address.
      load('PARKING', Parking, 'geo'),
      // The office's own places: no `source` (a copied one is already its hotel, restaurant… pin).
      kinds.includes('OTHER')
         ? TransferPlace.find({ city: sameName(city), isActive: true, 'source.id': { $exists: false } })
              .select('name kind lat lng')
              .limit(LIMIT)
              .lean()
         : Promise.resolve([] as any[]),
   ])
   const counts = parkings.length ? await onSaleCounts(parkings.map((p) => p._id)) : new Map<string, number>()
   const link = `/vehicles?city=${encodeURIComponent(town?.name ?? city)}`
   const rows: MapSource[] = [
      ...hotels.map((doc) => ({ kind: 'HOTEL' as const, doc })),
      ...restaurants.map((doc) => ({ kind: 'RESTAURANT' as const, doc })),
      ...properties.map((doc) => ({ kind: 'PROPERTY' as const, doc })),
      ...parkings.map((doc) => ({ kind: 'PARKING' as const, doc, vehicleCount: counts.get(String(doc._id)) ?? 0, link })),
      ...places.map((p: any) => ({ kind: 'OTHER' as const, doc: { ...p, geo: { lat: p.lat, lng: p.lng } } })),
   ]

   sendResponse(res, 200, 'Map', {
      town: { name: town?.name ?? city, ...geoPoint(town?.geo) },
      items: presentMapItems(rows).slice(0, LIMIT),
   })
})
