import { LISTING_STATUS } from '../constants/domain.constants'
import { presentVehicleCards } from '../dto/public/catalogue.dto'
import { presentDutyFreeProducts } from '../dto/public/dutyFree.dto'
import { presentEquipmentCards } from '../dto/public/equipment.dto'
import { DutyFreeCategory, DutyFreeProduct, DutyFreeShop } from '../model/dutyFreeModel'
import { Equipment, EQUIPMENT_RATES, SALE_PROMO } from '../model/equipmentModel'
import { livePromotionClauses, notEndedClause, runningClause } from '../model/listingModel'
import { Parking, SaleVehicle, VEHICLE_AVAILABILITY } from '../model/vehicleSaleModel'

/**
 * What else is on promotion for the homepage rail, beside the listings, hotels
 * and restaurants the feed already reads: "under promotion we should find
 * products that are under promotion, whatever the category is" (the client,
 * 2026-12-28). As cards, the biggest discount first.
 */

const PUBLISHED = LISTING_STATUS.PUBLISHED
const SHOWN = 12
/** Read before the biggest discounts are picked, in memory. ponytail: past this many promotions of one kind, rank in an aggregate. */
const READ = 500

/** A running promotion on what the item is offered at: any rate of a rental, the price of a sale. For an `$and`. */
export const equipmentOnPromotion = (now = Date.now()) => [
   {
      $or: [
         { mode: 'RENTAL', $or: EQUIPMENT_RATES.map((r) => runningClause(r)) },
         { mode: 'SALE', ...runningClause(SALE_PROMO) },
      ],
   },
   notEndedClause(now),
]

const biggest = <T>(cards: T[], off: (card: T) => number) =>
   cards
      .map((card) => ({ card, by: off(card) }))
      .filter((c) => c.by > 0)
      .sort((a, b) => b.by - a.by)
      .slice(0, SHOWN)
      .map((c) => c.card)

const percent = (p: any) => p?.discountPercent ?? 0

const equipment = async () =>
   biggest(
      presentEquipmentCards(
         await Equipment.find({ status: PUBLISHED, $and: equipmentOnPromotion() }).populate('category', 'name').limit(READ).lean()
      ) as any[],
      (e) => Math.max(percent(e.salePromotion), ...(e.rates ?? []).map((r: any) => percent(r.promotion)))
   )

const vehicles = async () =>
   biggest(
      presentVehicleCards(
         await SaleVehicle.find({
            status: PUBLISHED,
            availability: VEHICLE_AVAILABILITY.AVAILABLE,
            parking: { $in: await Parking.distinct('_id', { status: PUBLISHED }) },
            $and: livePromotionClauses(),
         })
            .populate('parking', 'city')
            .populate('vehicleType', 'slug name')
            .populate('specs.spec')
            .limit(READ)
            .lean()
      ) as any[],
      (v) => percent(v.promotion)
   )

const gifts = async () => {
   const shops = await DutyFreeShop.find({ status: PUBLISHED }).select('name slug city processingFee').lean()
   const products = await DutyFreeProduct.find({
      shop: { $in: shops.map((s) => s._id) },
      status: PUBLISHED,
      isAvailable: true,
      $and: livePromotionClauses(),
   })
      .limit(READ)
      .lean()
   const categories = await DutyFreeCategory.find({ _id: { $in: products.map((p) => p.category) } }).select('name slug').lean()
   const byId = (list: any[], id: unknown) => list.find((x) => String(x._id) === String(id)) ?? null
   return biggest(
      presentDutyFreeProducts(products.map((p) => ({ ...p, shop: byId(shops, p.shop), category: byId(categories, p.category) }))) as any[],
      (p) => percent(p.promotion)
   )
}

export const otherPromotions = async () => {
   const [promoEquipment, promoVehicles, promoGifts] = await Promise.all([equipment(), vehicles(), gifts()])
   return { promoEquipment, promoVehicles, promoGifts }
}
