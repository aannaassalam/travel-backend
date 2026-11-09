import { Request, Response } from 'express'
import { LISTING_STATUS, VERTICALS } from '../../constants/domain.constants'
import { MAP_KINDS, MapKind, MapSource, presentMapItems } from '../../dto/public/map.dto'
import { Hotel } from '../../model/hotelModel'
import { Listing } from '../../model/listingModel'
import { Location } from '../../model/locationModel'
import { Restaurant } from '../../model/restaurantModel'
import { Parking } from '../../model/vehicleSaleModel'
import { geoPoint } from '../../model/shared.schema'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { sameName } from '../../utils/sameName'
import { onSaleCounts } from './vehicleSaleController'

/** ponytail: one town's places in one answer, 500 at most; page by kind if a town ever holds more. */
const LIMIT = 500
/** Both coordinates set: what a pin needs. */
const PINNED = { 'geo.lat': { $type: 'number' }, 'geo.lng': { $type: 'number' } }

/**
 * GET /api/v1/map/places?city=Kinshasa[&kinds=HOTEL,PARKING]
 *
 * The town map: every published hotel, restaurant, vehicle-sale parking and
 * property with a map position in that town, and the town centre. The town is
 * matched whole in any case, as typed ("kinshasa "). Kinds outside MAP_KINDS
 * are ignored; none asked means all.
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

   const [town, hotels, restaurants, parkings, properties] = await Promise.all([
      Location.findOne({ name: sameName(city), isActive: true }).select('name geo').lean(),
      load('HOTEL', Hotel),
      load('RESTAURANT', Restaurant),
      load('PARKING', Parking),
      load('PROPERTY', Listing, 'title slug geo images', { vertical: VERTICALS.PROPERTY }),
   ])
   const counts = parkings.length ? await onSaleCounts(parkings.map((p) => p._id)) : new Map<string, number>()

   const rows: MapSource[] = [
      ...hotels.map((doc) => ({ kind: 'HOTEL' as const, doc })),
      ...restaurants.map((doc) => ({ kind: 'RESTAURANT' as const, doc })),
      ...parkings.map((doc) => ({ kind: 'PARKING' as const, doc, vehicleCount: counts.get(String(doc._id)) ?? 0 })),
      ...properties.map((doc) => ({ kind: 'PROPERTY' as const, doc })),
   ]

   sendResponse(res, 200, 'Map', {
      town: { name: town?.name ?? city, ...geoPoint(town?.geo) },
      items: presentMapItems(rows).slice(0, LIMIT),
   })
})
