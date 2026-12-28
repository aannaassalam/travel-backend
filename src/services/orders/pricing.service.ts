import { Types } from 'mongoose'
import { CURRENCIES, BASE_CURRENCY, Currency, VERTICALS } from '../../constants/domain.constants'
import { isScheduledRoute, Listing } from '../../model/listingModel'
import { Hotel, RoomType } from '../../model/hotelModel'
import { MenuItem, Restaurant } from '../../model/restaurantModel'
import { baseAmount, geoPoint, Money, toLocalized } from '../../model/shared.schema'
import { Parking, SaleVehicle, VEHICLE_AVAILABILITY } from '../../model/vehicleSaleModel'
import { DutyFreeProduct, DutyFreeShop } from '../../model/dutyFreeModel'
import { Equipment, equipmentPlaceIn, equipmentRates, isPriceOnDemand } from '../../model/equipmentModel'
import AppError from '../../utils/appError'
import { vehicleLabel } from '../vehicleSale.service'
import { currentRates, inAllCurrencies } from '../fx.service'
import { nightsBetween } from './inventory.service'
import { carRates, parseRental, planBlocks } from './rental.service'
import { scheduledDeparture } from './schedule.service'
import { priceTransferItem, RideDraft } from '../transfers/quote.service'

/**
 * Server-side re-pricing.
 *
 * The client sends WHAT it wants, never WHAT IT COSTS. Every figure on an order
 * is read back out of the database here, because a price posted by a browser is
 * a price chosen by whoever is driving that browser. §5 also requires cost price
 * on every line for margin reporting, and cost price must never travel to a
 * public client in either direction — so the only place it can come from is a
 * lookup like this one.
 *
 * Prices are stored in francs; the other currencies of a line are worked out
 * from the office's exchange rates (fx.service), per unit and then multiplied,
 * so a USD total is exactly the USD prices the customer was shown added up.
 */

export interface Passengers {
   adults: number
   children: number
   infants: number
}

export interface Baggage {
   cabinKg: number
   checkedKg: number
}

export interface RequestedItem {
   vertical: string
   listingId?: string
   roomTypeId?: string
   startDate?: string
   endDate?: string
   quantity: number
   /** Bus and flight seats by fare. */
   passengers?: Partial<Passengers>
   /** Flights: what the customer will carry, in kg. */
   baggage?: Partial<Baggage>
   /** A ride with a driver: the quote request, re-priced here (transfers/quote.service). */
   transfer?: Record<string, unknown>
   /** Equipment: the town chosen, one of those it is offered in. */
   city?: string
}

export interface PricedItem {
   vertical: string
   listingId: Types.ObjectId
   listingLabel: string
   roomTypeId?: Types.ObjectId
   startDate?: Date
   endDate?: Date
   quantity: number
   unitSellPrice: number
   unitCostPrice: number
   lineTotal: number
   lineCost: number
   /** The line's total in each currency it can be charged in. */
   lineTotalByCurrency: Record<string, number>
   passengers?: Passengers
   baggage?: Baggage
   origin?: string
   destination?: string
   /** A car hired by the hour: pick-up to return. Absent when it was booked by the day. */
   rentalHours?: number
   /** A transfer: what its Ride is created from, under `listingId`, once the order exists. */
   transfer?: RideDraft
   /** A vehicle for sale: its stock reference, and the parking it is collected at (the order's `pickup`). */
   stockRef?: string
   pickup?: Record<string, unknown>
   /** The item's processing fee, whole francs, and which item it is: paid once per order (`priceProcessingFee`). */
   processingFee?: number
   feeItem?: string
   /** A bus or flight: NATIONAL or INTERNATIONAL, as the route was sold (an international one needs the visa confirmation). */
   tripScope?: string
   /** Equipment: the mode, and what the order keeps of the item (`order.equipment`); francs. */
   equipment?: {
      mode: 'RENTAL' | 'SALE'
      rates: { hours: number; sell: number }[]
      deposit: number
      installationFee: number
      /** The town the customer chose, as the office typed it; absent from an app built before towns. */
      city?: string
   }
   /**
    * Equipment with no price (2026-12-28): booked at 0, priced by the office
    * afterwards (priceOnDemand.service). The fees it carries, to suggest then.
    */
   onDemand?: { installationFee: number; processingFee: number }
}

/** An item's processing fee and the item it belongs to, so two lines of one item pay it once. */
const feeOf = (item: { _id: unknown; processingFee?: Money }) => ({
   processingFee: baseAmount(item.processingFee),
   feeItem: String(item._id),
})

const label = (value: any): string =>
   typeof value === 'string' ? value : value?.fr || value?.en || 'Article'

/**
 * §BUG-008: server-side date guard. The client sends WHICH dates, never whether
 * they are sane — a reversed range, a past date, or `endDate: "banana"` must be
 * refused here, not priced. Throws 'INVALID_DATES', which createOrder maps to 400.
 */
const DAY_MS = 86_400_000
const MAX_SPAN_DAYS = 365
const validateDates = (startRaw: string, endRaw: string) => {
   const start = new Date(startRaw).getTime()
   const end = new Date(endRaw).getTime()
   if (Number.isNaN(start) || Number.isNaN(end)) throw new Error('INVALID_DATES')
   if (end <= start) throw new Error('INVALID_DATES')
   // Start of today in server time: a same-day booking is valid, yesterday is not.
   const today = new Date()
   today.setHours(0, 0, 0, 0)
   if (start < today.getTime()) throw new Error('INVALID_DATES')
   if ((end - start) / DAY_MS > MAX_SPAN_DAYS) throw new Error('INVALID_DATES')
}

/** A franc price times a count, in every currency it converts to. */
export const scaled = (cdf: number, times: number): Record<string, number> => {
   const out: Record<string, number> = {}
   for (const [c, v] of Object.entries(inAllCurrencies(cdf))) out[c] = (v ?? 0) * times
   return out
}

/** Adds price lists together, currency by currency, keeping those every part has. */
const added = (...parts: Record<string, number>[]): Record<string, number> => {
   const out: Record<string, number> = {}
   for (const c of CURRENCIES) {
      if (parts.every((p) => typeof p[c] === 'number')) out[c] = parts.reduce((s, p) => s + p[c], 0)
   }
   return out
}

/**
 * Seats by fare, as asked for: whole numbers, at least one adult (a child or
 * a baby does not travel alone), no more babies than adults (one on each lap),
 * twenty seats at most, as for any other line.
 */
export const parsePassengers = (raw: any): Passengers => {
   const n = (v: unknown) => (v === undefined || v === null || v === '' ? 0 : Number(v))
   const p = { adults: n(raw?.adults), children: n(raw?.children), infants: n(raw?.infants) }
   const whole = Object.values(p).every((v) => Number.isInteger(v) && v >= 0)
   const total = p.adults + p.children + p.infants
   if (!whole || p.adults < 1 || p.infants > p.adults || total > 20) {
      throw new Error('INVALID_PASSENGERS')
   }
   return p
}

/** Flights: both weights, in kg, as the customer declares them (0 is "none"). */
export const parseBaggage = (raw: any): Baggage => {
   const kg = (v: unknown) => (v === '' || v === null || v === undefined ? NaN : Number(v))
   const b = { cabinKg: kg(raw?.cabinKg), checkedKg: kg(raw?.checkedKg) }
   if (Object.values(b).some((v) => !Number.isFinite(v) || v < 0 || v > 200)) {
      throw new Error('INVALID_BAGGAGE')
   }
   return { cabinKg: Math.round(b.cabinKg * 10) / 10, checkedKg: Math.round(b.checkedKg * 10) / 10 }
}

/**
 * A bus or flight booking: one departure from the route's timetable, and a
 * fare per passenger — adult, child (2–12) and baby (under 2) each pay their
 * own. There is no seat count to check; the agency is the one who confirms.
 */
const priceRouteItem = (listing: any, item: RequestedItem): PricedItem => {
   const attrs = listing.attributes ?? {}
   const departure = scheduledDeparture(attrs, item.startDate)
   if (!departure) throw new Error('INVALID_DEPARTURE')
   const p = parsePassengers(item.passengers)
   const baggage = listing.vertical === VERTICALS.FLIGHT ? parseBaggage(item.baggage) : undefined

   const fare = {
      adult: baseAmount(listing.sellPrice),
      child: baseAmount(listing.childSellPrice),
      infant: baseAmount(listing.infantSellPrice),
   }
   const cost = {
      adult: baseAmount(listing.costPrice),
      child: baseAmount(listing.childCostPrice),
      infant: baseAmount(listing.infantCostPrice),
   }
   return {
      vertical: listing.vertical,
      listingId: listing._id,
      listingLabel: label(listing.title),
      startDate: departure,
      quantity: p.adults + p.children + p.infants,
      // Per adult: the headline fare. The line total is the real sum.
      unitSellPrice: fare.adult,
      unitCostPrice: cost.adult,
      lineTotal: fare.adult * p.adults + fare.child * p.children + fare.infant * p.infants,
      lineCost: cost.adult * p.adults + cost.child * p.children + cost.infant * p.infants,
      lineTotalByCurrency: added(
         scaled(fare.adult, p.adults),
         scaled(fare.child, p.children),
         scaled(fare.infant, p.infants)
      ),
      passengers: p,
      baggage,
      origin: listing.city,
      destination: attrs.destination,
      // A record from before the field reads as national.
      tripScope: listing.tripScope ?? 'NATIONAL',
      ...feeOf(listing),
   }
}

/**
 * A car: from a pick-up time to a return time, at the cheapest mix of its
 * rates that covers the hours (rental.service). Each block is converted on its
 * own and the blocks added up, so a USD total is the USD prices shown, added
 * up. A booking sent as days only (older app builds) is priced the same way,
 * on whole days, and keeps no hours: its views go on showing dates.
 */
const priceCarItem = (listing: any, item: RequestedItem): PricedItem => {
   if (!item.startDate || !item.endDate) throw new Error('INVALID_DATES')
   const rental = parseRental(item.startDate, item.endDate)
   const rates = carRates(listing)
   const blocks = planBlocks(rates.map((r) => ({ hours: r.hours, base: r.sell })), rental.hours).map(
      (b) => ({ ...b, rate: rates.find((r) => r.hours === b.hours)! })
   )
   if (!blocks.length) throw new Error('ITEM_UNAVAILABLE')
   // Per car, for the whole rental.
   const sell = blocks.reduce((s, b) => s + b.rate.sell * b.count, 0)
   const cost = blocks.reduce((s, b) => s + b.rate.cost * b.count, 0)
   return {
      vertical: listing.vertical,
      listingId: listing._id,
      listingLabel: label(listing.title),
      startDate: rental.start,
      endDate: rental.end,
      quantity: item.quantity,
      unitSellPrice: sell,
      unitCostPrice: cost,
      lineTotal: sell * item.quantity,
      lineCost: cost * item.quantity,
      lineTotalByCurrency: added(...blocks.map((b) => scaled(b.rate.sell, b.count * item.quantity))),
      rentalHours: rental.timed ? rental.hours : undefined,
      ...feeOf(listing),
   }
}

export const priceListingItem = async (item: RequestedItem): Promise<PricedItem> => {
   const listing = await Listing.findOne({
      _id: item.listingId,
      status: 'PUBLISHED',
   })
   if (!listing) throw new Error('ITEM_UNAVAILABLE')
   if (listing.vertical === VERTICALS.PROPERTY) throw new Error('PROPERTY_IS_ENQUIRY_ONLY')
   if (isScheduledRoute(listing.vertical)) return priceRouteItem(listing, item)

   // A dated listing that has left is not for sale, whatever its status still
   // says: the job that marks it expired runs every ten minutes, not every
   // second. The same reading of "departed" as publishBlockers.
   const attrs = listing.attributes as any
   const departs = attrs?.departsAt ?? attrs?.segments?.[0]?.departsAt
   if (departs && new Date(departs).getTime() < Date.now()) throw new Error('ITEM_UNAVAILABLE')
   if (listing.vertical === VERTICALS.CAR) return priceCarItem(listing, item)

   // §BUG-008: a dated product (a dated activity) carries a range — guard it.
   if (item.startDate && item.endDate) validateDates(item.startDate, item.endDate)

   // Nights for a dated product, otherwise a single unit. Same helper the
   // margin maths uses, so revenue and cost always span the same period.
   const units =
      item.startDate && item.endDate
         ? Math.max(nightsBetween(new Date(item.startDate), new Date(item.endDate)).length, 1)
         : 1

   const sell = baseAmount(listing.sellPrice)
   const cost = baseAmount(listing.costPrice)
   return {
      vertical: listing.vertical,
      listingId: listing._id,
      listingLabel: label(listing.title),
      startDate: item.startDate ? new Date(item.startDate) : undefined,
      endDate: item.endDate ? new Date(item.endDate) : undefined,
      quantity: item.quantity,
      unitSellPrice: sell,
      unitCostPrice: cost,
      lineTotal: sell * item.quantity * units,
      lineCost: cost * item.quantity * units,
      lineTotalByCurrency: scaled(sell, item.quantity * units),
      ...feeOf(listing),
   }
}

/**
 * A hotel stay: the room type's nightly price, times the nights, times the
 * rooms. One price holds for every future night, and rooms are not counted —
 * the office decided neither should limit a booking.
 */
export const priceStayItem = async (item: RequestedItem): Promise<PricedItem> => {
   if (!item.roomTypeId || !item.startDate || !item.endDate) {
      throw new Error('STAY_REQUIRES_ROOM_AND_DATES')
   }
   // §BUG-008: reject invalid, reversed, past or absurdly long stays before pricing.
   validateDates(item.startDate, item.endDate)
   // The room has to be live, and so does its hotel — the same rule a dish and
   // its restaurant follow below. Without it a deactivated or archived hotel
   // left the catalogue but stayed bookable by anyone still holding a room id.
   const roomType = await RoomType.findOne({ _id: item.roomTypeId, status: 'PUBLISHED' })
   if (!roomType) throw new Error('ITEM_UNAVAILABLE')
   const hotel = await Hotel.findOne({ _id: roomType.hotel, status: 'PUBLISHED' }).select('processingFee')
   if (!hotel) throw new Error('ITEM_UNAVAILABLE')

   const nights = nightsBetween(new Date(item.startDate), new Date(item.endDate)).length
   if (!nights) throw new Error('STAY_REQUIRES_AT_LEAST_ONE_NIGHT')

   const sell = baseAmount(roomType.sellPrice)
   const cost = baseAmount(roomType.costPrice)
   if (sell <= 0) throw new Error('ITEM_UNAVAILABLE')
   const qty = item.quantity

   return {
      vertical: VERTICALS.HOTEL,
      listingId: roomType.hotel,
      listingLabel: label((roomType as any).name),
      roomTypeId: roomType._id,
      startDate: new Date(item.startDate),
      endDate: new Date(item.endDate),
      quantity: qty,
      // Per night per room, so the admin's per-line arithmetic still reads true.
      unitSellPrice: sell,
      unitCostPrice: cost,
      lineTotal: sell * nights * qty,
      lineCost: cost * nights * qty,
      lineTotalByCurrency: scaled(sell, nights * qty),
      // The hotel's, not the room's: once per stay.
      ...feeOf(hotel),
   }
}

/**
 * A dish. The simplest line on the system: no dates, no nights, no allotment —
 * a quantity times a price.
 *
 * `isAvailable` is checked here rather than only in the menu query, because the
 * kitchen can 86 a dish while the customer is filling their cart. Re-reading it
 * at checkout is the difference between "sold out, we removed it" and taking
 * money for food nobody can cook.
 */
export const priceMenuItem = async (item: RequestedItem): Promise<PricedItem> => {
   const dish = await MenuItem.findOne({ _id: item.listingId, status: 'PUBLISHED' })
   if (!dish) throw new Error('ITEM_UNAVAILABLE')
   if (!dish.isAvailable) throw new Error('ITEM_UNAVAILABLE')

   // A dish on a restaurant that has since been unpublished is not sellable
   // either, and the menu query would never have returned it.
   const restaurant = await Restaurant.findOne({ _id: dish.restaurant, status: 'PUBLISHED' })
   if (!restaurant) throw new Error('ITEM_UNAVAILABLE')

   const sell = baseAmount(dish.sellPrice)
   const cost = baseAmount(dish.costPrice)
   return {
      vertical: VERTICALS.RESTAURANT,
      // The restaurant, not the dish: `listingId` is what the admin order view
      // links through to, and a dish on its own is not a page.
      listingId: dish.restaurant,
      listingLabel: label((dish as any).name),
      // Reusing the room-type slot for the dish keeps the order item shape
      // unchanged — it is already "the child record this line actually sold".
      roomTypeId: dish._id,
      quantity: item.quantity,
      unitSellPrice: sell,
      unitCostPrice: cost,
      lineTotal: sell * item.quantity,
      lineCost: cost * item.quantity,
      lineTotalByCurrency: scaled(sell, item.quantity),
      // The restaurant's, not the dish's: once per delivery order.
      ...feeOf(restaurant),
   }
}

/**
 * A vehicle for sale: on the website, at a parking on the website, and not
 * reserved or sold — the sell price, as a dish's (a promotion is display only).
 * Its parking is snapshotted as the order's `pickup`, as a meal's delivery is.
 */
export const priceSaleVehicle = async (item: RequestedItem): Promise<PricedItem> => {
   const vehicle = await SaleVehicle.findOne({
      _id: item.listingId,
      status: 'PUBLISHED',
      availability: VEHICLE_AVAILABILITY.AVAILABLE,
   })
   if (!vehicle) throw new Error('ITEM_UNAVAILABLE')
   const parking = await Parking.findOne({ _id: vehicle.parking, status: 'PUBLISHED' })
   if (!parking) throw new Error('ITEM_UNAVAILABLE')

   const sell = baseAmount(vehicle.sellPrice)
   const cost = baseAmount(vehicle.costPrice)
   return {
      vertical: VERTICALS.VEHICLE_SALE,
      // The parking, as a dish line names its restaurant; the vehicle in the dish's slot.
      listingId: parking._id,
      listingLabel: vehicleLabel(vehicle),
      roomTypeId: vehicle._id,
      stockRef: vehicle.stockRef,
      quantity: 1,
      unitSellPrice: sell,
      unitCostPrice: cost,
      lineTotal: sell,
      lineCost: cost,
      lineTotalByCurrency: scaled(sell, 1),
      ...feeOf(vehicle),
      pickup: {
         parkingId: parking._id,
         name: toLocalized(parking.name),
         city: parking.city,
         address: parking.address,
         phone: parking.phone,
         openingHours: toLocalized(parking.openingHours),
         geo: geoPoint(parking.geo),
      },
   }
}

/**
 * A Duty Free product: published and in stock, at a published shop — the
 * sell price, as a dish's (a promotion is display only). The line names the
 * shop, the product in the dish's slot; the fee is the shop's, so an order
 * pays it once per shop whatever it holds of that shop.
 */
export const priceDutyFreeProduct = async (item: RequestedItem): Promise<PricedItem> => {
   const product = await DutyFreeProduct.findOne({ _id: item.listingId, status: 'PUBLISHED' })
   if (!product || !product.isAvailable) throw new Error('ITEM_UNAVAILABLE')
   const shop = await DutyFreeShop.findOne({ _id: product.shop, status: 'PUBLISHED' })
   if (!shop) throw new Error('ITEM_UNAVAILABLE')

   const sell = baseAmount(product.sellPrice)
   const cost = baseAmount(product.costPrice)
   return {
      vertical: VERTICALS.DUTY_FREE,
      listingId: shop._id,
      // The shop too: the customer's order page shows only this label, and the
      // office collects each line from its shop.
      listingLabel: `${label(product.name)} · ${label(shop.name)}`,
      roomTypeId: product._id,
      quantity: item.quantity,
      unitSellPrice: sell,
      unitCostPrice: cost,
      lineTotal: sell * item.quantity,
      lineCost: cost * item.quantity,
      lineTotalByCurrency: scaled(sell, item.quantity),
      ...feeOf(shop),
   }
}

/**
 * Equipment (2026-12-04), published, any quantity — its stock is booked at
 * checkout, not here. RENTED: from a pick-up time to a return time at the
 * cheapest mix of its hour, day, week and month rates (the car rules: same
 * parsing, limits and `planBlocks`), times the quantity; the collection place
 * goes on the order as `pickup`. SOLD: the sale price times the quantity (its
 * installation is a line of its own, `priceInstallation`). A promotion is
 * display only.
 *
 * In several towns (2026-12-28) the customer says which: a rental is collected
 * at that town's address. With no price at all it is booked at 0 and marked
 * `onDemand`, fees included: the office sets every amount at once later.
 */
export const priceEquipmentItem = async (item: RequestedItem): Promise<PricedItem> => {
   const eq = await Equipment.findOne({ _id: item.listingId, status: 'PUBLISHED' })
   if (!eq) throw new Error('ITEM_UNAVAILABLE')
   const q = item.quantity
   const deposit = baseAmount(eq.deposit) * q
   const asked = typeof item.city === 'string' ? item.city.trim() : ''
   const place = asked ? equipmentPlaceIn(eq, asked) : undefined
   if (asked && !place) {
      throw new AppError("Cet équipement n'est pas proposé dans cette ville. Choisissez une ville de la liste.", 400, 'CITY_NOT_SERVED')
   }
   const pickup = place
      ? { city: place.city, address: place.address || undefined, geo: geoPoint(place.geo) }
      : { city: eq.city, address: eq.pickupAddress || undefined, geo: geoPoint(eq.geo) }
   const base = { vertical: VERTICALS.EQUIPMENT, listingId: eq._id, listingLabel: label(eq.name), quantity: q, ...feeOf(eq) }
   if (isPriceOnDemand(eq)) {
      const sale = eq.mode === 'SALE'
      if (!sale && (!item.startDate || !item.endDate)) throw new Error('INVALID_DATES')
      const rental = sale ? null : parseRental(item.startDate!, item.endDate!)
      return {
         ...base,
         processingFee: 0,
         ...(rental ? { startDate: rental.start, endDate: rental.end, rentalHours: rental.hours, pickup } : {}),
         unitSellPrice: 0,
         unitCostPrice: 0,
         lineTotal: 0,
         lineCost: 0,
         lineTotalByCurrency: scaled(0, q),
         equipment: { mode: eq.mode, rates: [], deposit, installationFee: 0, city: place?.city },
         onDemand: { installationFee: sale ? baseAmount(eq.installationFee) : 0, processingFee: baseAmount(eq.processingFee) },
      }
   }
   if (eq.mode === 'SALE') {
      const sell = baseAmount(eq.salePrice)
      const cost = baseAmount(eq.saleCostPrice)
      if (!(sell > 0)) throw new Error('ITEM_UNAVAILABLE')
      return {
         ...base,
         unitSellPrice: sell,
         unitCostPrice: cost,
         lineTotal: sell * q,
         lineCost: cost * q,
         lineTotalByCurrency: scaled(sell, q),
         equipment: { mode: 'SALE', rates: [], deposit, installationFee: baseAmount(eq.installationFee), city: place?.city },
      }
   }
   if (!item.startDate || !item.endDate) throw new Error('INVALID_DATES')
   const rental = parseRental(item.startDate, item.endDate)
   const rates = equipmentRates(eq)
   const blocks = planBlocks(rates.map((r) => ({ hours: r.hours, base: r.sell })), rental.hours).map((b) => ({
      ...b,
      rate: rates.find((r) => r.hours === b.hours)!,
   }))
   if (!blocks.length) throw new Error('ITEM_UNAVAILABLE')
   // Per unit, for the whole rental.
   const sell = blocks.reduce((s, b) => s + b.rate.sell * b.count, 0)
   const cost = blocks.reduce((s, b) => s + b.rate.cost * b.count, 0)
   return {
      ...base,
      startDate: rental.start,
      endDate: rental.end,
      rentalHours: rental.hours,
      unitSellPrice: sell,
      unitCostPrice: cost,
      lineTotal: sell * q,
      lineCost: cost * q,
      lineTotalByCurrency: added(...blocks.map((b) => scaled(b.rate.sell, b.count * q))),
      pickup,
      equipment: { mode: 'RENTAL', rates: rates.map(({ hours, sell: s }) => ({ hours, sell: s })), deposit, installationFee: 0, city: place?.city },
   }
}

/** A sale's installation, its own line: the fee per unit times the quantity; null when it is included (0). */
export const priceInstallation = (line: PricedItem): PricedItem | null => {
   const fee = line.equipment?.installationFee ?? 0
   if (line.equipment?.mode !== 'SALE' || !(fee > 0)) return null
   return {
      vertical: VERTICALS.EQUIPMENT,
      listingId: line.listingId,
      listingLabel: `Installation — ${line.listingLabel}`,
      quantity: line.quantity,
      unitSellPrice: fee,
      unitCostPrice: 0,
      lineTotal: fee * line.quantity,
      lineCost: 0,
      lineTotalByCurrency: scaled(fee, line.quantity),
   }
}

export const priceItem = (item: RequestedItem) => {
   if (item.vertical === VERTICALS.EQUIPMENT) return priceEquipmentItem(item)
   if (item.vertical === VERTICALS.HOTEL) return priceStayItem(item)
   if (item.vertical === VERTICALS.RESTAURANT) return priceMenuItem(item)
   if (item.vertical === VERTICALS.VEHICLE_SALE) return priceSaleVehicle(item)
   if (item.vertical === VERTICALS.DUTY_FREE) return priceDutyFreeProduct(item)
   if (item.vertical === VERTICALS.TRANSFER) return priceTransferItem(item)
   return priceListingItem(item)
}

/**
 * The delivery fee, shaped like a line so `settle` can treat it as one, and
 * converted the same way as the food it comes with.
 */
export const priceDelivery = (zone: any, deliveryLabel: string, vertical: string = VERTICALS.RESTAURANT): PricedItem => {
   const fee = baseAmount(zone?.fee as Money)
   return {
      vertical,
      listingId: zone._id,
      listingLabel: `Livraison — ${deliveryLabel}`,
      quantity: 1,
      unitSellPrice: fee,
      unitCostPrice: 0,
      lineTotal: fee,
      lineCost: 0,
      lineTotalByCurrency: scaled(fee, 1),
   }
}

/**
 * The processing fees (2026-11-05), shaped like a line so `settle` adds them,
 * as the delivery fee is: each distinct item's fee once, whatever the
 * quantity, nights or dishes, each converted on its own and added up. Cost 0
 * (it is margin), never discounted. Null when no item carries one. Not an
 * order item: the order keeps it as `processingFee` / `processingFeeCharged`.
 */
export const priceProcessingFee = (lines: PricedItem[]): PricedItem | null => {
   const fees = new Map<string, number>()
   for (const l of lines) if (l.feeItem && (l.processingFee ?? 0) > 0) fees.set(l.feeItem, l.processingFee!)
   if (!fees.size) return null
   const fee = [...fees.values()].reduce((s, f) => s + f, 0)
   return {
      vertical: lines[0].vertical,
      listingId: lines[0].listingId,
      listingLabel: 'Frais de dossier',
      quantity: 1,
      unitSellPrice: fee,
      unitCostPrice: 0,
      lineTotal: fee,
      lineCost: 0,
      lineTotalByCurrency: added(...[...fees.values()].map((f) => scaled(f, 1))),
   }
}

/**
 * What the customer is actually charged: the lines in the currency they chose,
 * at today's rate — or francs when that currency has no rate set. The rate goes
 * on the order (`fxRate`, francs per 1 unit of the charged currency) so a later
 * change of rate never moves a booking already made.
 */
export const settle = (items: PricedItem[], requested: string) => {
   const totalBase = items.reduce((s, i) => s + i.lineTotal, 0)
   const everyLineHasIt =
      requested !== BASE_CURRENCY &&
      CURRENCIES.includes(requested as any) &&
      items.every((i) => typeof i.lineTotalByCurrency[requested] === 'number')

   if (!everyLineHasIt) {
      return { chargedCurrency: BASE_CURRENCY, chargedTotal: totalBase, fxRate: 1, totalBase }
   }
   const chargedTotal = items.reduce((s, i) => s + i.lineTotalByCurrency[requested], 0)
   return {
      chargedCurrency: requested,
      chargedTotal,
      fxRate: currentRates()[requested as Currency] ?? 1,
      totalBase,
   }
}

/** A ride's cash is handed to the driver at the end of it: its deadline waits a day past the pick-up. */
export const TRANSFER_CASH_GRACE_MS = 24 * 3600_000

/**
 * When an unpaid cash booking lapses (the cash-deadline job cancels it then):
 * the office's hold from now — or, for a ride, a day after the pick-up time
 * and never before the ride, since the fare is paid to the driver at the end
 * of it, not brought to a counter first. Pure; the items as priced or stored.
 */
export const cashDeadlineFor = (
   items: { vertical?: string; startDate?: Date | string | null }[],
   holdTtlCashHours: number,
   now = Date.now()
) => {
   const ride = items.find((i) => i.vertical === VERTICALS.TRANSFER && i.startDate)
   return ride
      ? new Date(new Date(ride.startDate!).getTime() + TRANSFER_CASH_GRACE_MS)
      : new Date(now + holdTtlCashHours * 3600_000)
}
