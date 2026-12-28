import mongoose, { Document, Schema, Types } from 'mongoose'
import { LISTING_STATUS, ListingStatus } from '../constants/domain.constants'
import { baseAmount, Localized, localizedField, Money, moneyField, videoField } from './shared.schema'

/**
 * Equipment (round 13, 2026-12-04): generators, light towers, scaffolding…
 * that the office RENTS (by the hour, day, week or month) or SELLS once and
 * installs. Stock is a set of counters, not a calendar: a unit is out from its
 * booking until the office confirms its return.
 *
 *   available = totalUnits − bookedUnits − rentedUnits − maintenanceUnits − soldUnits
 *
 * worked out, never stored; every change is one conditional update
 * (services/equipment.service) and a line in `EquipmentStockMove`.
 *
 * The owner (a Supplier: agency = supplier) and the exact collection address
 * and pin are the office's: customers see the town, and the address once
 * their booking is paid (the order's `pickup` snapshot).
 */

export const EQUIPMENT_MODES = ['RENTAL', 'SALE'] as const
export type EquipmentMode = (typeof EQUIPMENT_MODES)[number]

/** The rental rates, shortest first: each a block of hours, priced like a car's (rental.service planBlocks). */
export const EQUIPMENT_RATES = [
   { unit: 'HOUR', hours: 1, sell: 'hourSellPrice', cost: 'hourCostPrice', promo: 'hourPromoCompareAtPrice', label: 'hourly rate' },
   { unit: 'DAY', hours: 24, sell: 'daySellPrice', cost: 'dayCostPrice', promo: 'dayPromoCompareAtPrice', label: 'daily rate' },
   { unit: 'WEEK', hours: 168, sell: 'weekSellPrice', cost: 'weekCostPrice', promo: 'weekPromoCompareAtPrice', label: 'weekly rate' },
   { unit: 'MONTH', hours: 720, sell: 'monthSellPrice', cost: 'monthCostPrice', promo: 'monthPromoCompareAtPrice', label: 'monthly rate' },
] as const

/** The sale price's promotion slot, for applyPromotion. */
export const SALE_PROMO = { promo: 'salePromoCompareAtPrice', sell: 'salePrice', label: 'sale price' }

/** The rates an item is offered at (sell > 0), shortest first, whole francs. */
export const equipmentRates = (e: any) =>
   EQUIPMENT_RATES.map((r) => ({ unit: r.unit, hours: r.hours, sell: baseAmount(e?.[r.sell]), cost: baseAmount(e?.[r.cost]) })).filter(
      (r) => r.sell > 0
   )

/**
 * No price typed: the website shows "Price on demand" (the client,
 * 2026-12-28), the customer books without one, and the office sets it on the
 * booking once it has evaluated the work.
 */
export const isPriceOnDemand = (e: any) => (e?.mode === 'SALE' ? !(baseAmount(e.salePrice) > 0) : !equipmentRates(e).length)

/** Every town it is offered in, the first place's first. */
export const equipmentCities = (e: any): string[] =>
   [e?.city, ...(e?.otherLocations ?? []).map((l: any) => l?.city)].filter((c): c is string => typeof c === 'string' && Boolean(c.trim()))

/** Where it is collected in a town (its address and pin), or undefined when it is not offered there. Any case. */
export const equipmentPlaceIn = (e: any, city: string) => {
   const wanted = city.trim().toLowerCase()
   return [{ city: e.city, address: e.pickupAddress, geo: e.geo }, ...(e.otherLocations ?? [])].find(
      (l: any) => typeof l?.city === 'string' && l.city.trim().toLowerCase() === wanted
   ) as { city: string; address?: string; geo?: { lat: number; lng: number } } | undefined
}

export const STOCK_COUNTERS = ['totalUnits', 'bookedUnits', 'rentedUnits', 'maintenanceUnits', 'soldUnits'] as const

export const availableOf = (e: Partial<Record<(typeof STOCK_COUNTERS)[number], number>>) =>
   Math.max(
      0,
      (e.totalUnits ?? 0) - (e.bookedUnits ?? 0) - (e.rentedUnits ?? 0) - (e.maintenanceUnits ?? 0) - (e.soldUnits ?? 0)
   )

/** The same, inside a query (`$expr`), so the test and the change are one atomic operation. */
export const AVAILABLE_EXPR = {
   $subtract: ['$totalUnits', { $add: ['$bookedUnits', '$rentedUnits', '$maintenanceUnits', '$soldUnits'] }],
}

// ---------------------------------------------------------------- categories

export interface IEquipmentCategory extends Document {
   _id: Types.ObjectId
   name: Localized
   image: string
   sortOrder: number
   isActive: boolean
}

const categorySchema = new Schema<IEquipmentCategory>(
   {
      name: localizedField({ required: true }),
      image: { type: String, default: '', trim: true },
      sortOrder: { type: Number, default: 0 },
      isActive: { type: Boolean, default: true },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const EquipmentCategory = mongoose.model<IEquipmentCategory>(
   'EquipmentCategory',
   categorySchema,
   'equipmentcategories'
)

// ----------------------------------------------------------------- equipment

export interface IEquipment extends Document {
   _id: Types.ObjectId
   name: Localized
   description: Localized
   slug: string
   category?: Types.ObjectId
   mode: EquipmentMode
   images: string[]
   videoUrl?: string
   specs: { label: string; value: string }[]
   hourSellPrice?: Money
   hourCostPrice?: Money
   hourPromoCompareAtPrice?: Money
   daySellPrice?: Money
   dayCostPrice?: Money
   dayPromoCompareAtPrice?: Money
   weekSellPrice?: Money
   weekCostPrice?: Money
   weekPromoCompareAtPrice?: Money
   monthSellPrice?: Money
   monthCostPrice?: Money
   monthPromoCompareAtPrice?: Money
   /** Every rate's (and the sale price's) promotion ends on this day. */
   promoEndsAt?: Date | null
   /** The caution: shown and written into the contract, never charged online. Per unit. */
   deposit?: Money
   salePrice?: Money
   saleCostPrice?: Money
   salePromoCompareAtPrice?: Money
   /** Per unit; 0 = included in the price. */
   installationFee?: Money
   installationNotes: Localized
   /** "Taxes et frais": once per order. */
   processingFee?: Money
   totalUnits: number
   /** Held by unpaid orders (and paid sales until installed). */
   bookedUnits: number
   /** Paid rentals not yet returned. */
   rentedUnits: number
   maintenanceUnits: number
   /** Sold and installed. */
   soldUnits: number
   /** Office only: the supplier who owns it (name and phone come from it). */
   owner?: Types.ObjectId
   /** A Locations town: what customers see while browsing. */
   city: string
   /** Office only until a booking is paid. */
   pickupAddress: string
   geo?: { lat: number; lng: number }
   /**
    * The other towns it is offered in, at the same price and from the same
    * stock (the client, 2026-12-28: "avoid creating the same equipment for the
    * second or third city"). `city`, `pickupAddress` and `geo` are the first.
    */
   otherLocations: { city: string; address: string; geo?: { lat: number; lng: number } }[]
   status: ListingStatus
   createdBy?: Types.ObjectId
   createdAt: Date
   updatedAt: Date
}

const counter = () => ({ type: Number, default: 0, min: 0 })

const equipmentSchema = new Schema<IEquipment>(
   {
      name: localizedField({ required: true }),
      description: localizedField(),
      slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
      category: { type: Schema.Types.ObjectId, ref: 'EquipmentCategory', index: true },
      mode: { type: String, enum: EQUIPMENT_MODES, required: true, default: 'RENTAL' },
      images: { type: [String], default: [] },
      videoUrl: videoField(),
      specs: {
         type: [
            {
               _id: false,
               label: { type: String, trim: true, maxlength: 60 },
               value: { type: String, trim: true, maxlength: 120 },
            },
         ],
         default: [],
      },
      ...Object.fromEntries(
         EQUIPMENT_RATES.flatMap((r) => [
            [r.sell, moneyField()],
            [r.cost, moneyField()],
            [r.promo, moneyField()],
         ])
      ),
      promoEndsAt: Date,
      deposit: moneyField(),
      salePrice: moneyField(),
      saleCostPrice: moneyField(),
      salePromoCompareAtPrice: moneyField(),
      installationFee: moneyField(),
      installationNotes: localizedField(),
      processingFee: moneyField(),
      totalUnits: counter(),
      bookedUnits: counter(),
      rentedUnits: counter(),
      maintenanceUnits: counter(),
      soldUnits: counter(),
      owner: { type: Schema.Types.ObjectId, ref: 'Supplier' },
      city: { type: String, default: '', trim: true, index: true },
      pickupAddress: { type: String, default: '', trim: true, maxlength: 300 },
      geo: { lat: Number, lng: Number },
      otherLocations: {
         type: [
            {
               _id: false,
               city: { type: String, required: true, trim: true, maxlength: 80 },
               address: { type: String, default: '', trim: true, maxlength: 300 },
               geo: { type: { _id: false, lat: Number, lng: Number }, default: undefined },
            },
         ],
         default: [],
      },
      status: { type: String, enum: Object.values(LISTING_STATUS), default: LISTING_STATUS.INACTIVE, index: true },
      createdBy: { type: Schema.Types.ObjectId, ref: 'AdminUser' },
   },
   { timestamps: true, optimisticConcurrency: true }
)

equipmentSchema.index({ status: 1, mode: 1, category: 1 })
equipmentSchema.index({ 'otherLocations.city': 1 })

/** What stops it going on the website, said to the office. A missing price does not: it is then on demand. */
export const equipmentPublishBlockers = (e: any): string[] => {
   const b: string[] = []
   if (!e.name?.fr) b.push('French name is required')
   if (!e.category) b.push('Category is required')
   if (!e.city) b.push('Town is required')
   return b
}

export const Equipment = mongoose.model<IEquipment>('Equipment', equipmentSchema, 'equipment')

// --------------------------------------------------------------- stock moves

export const STOCK_MOVE_KINDS = [
   'BOOKED',
   'RELEASED',
   'RENTED',
   'RETURNED',
   'TO_MAINTENANCE',
   'FROM_MAINTENANCE',
   'SOLD',
   'ADDED',
   'REMOVED',
   'REPLACED',
] as const
export type StockMoveKind = (typeof STOCK_MOVE_KINDS)[number]

export interface IEquipmentStockMove extends Document {
   _id: Types.ObjectId
   equipment: Types.ObjectId
   at: Date
   kind: StockMoveKind
   count: number
   order?: Types.ObjectId
   note?: string
   /** An admin's e-mail, CUSTOMER or SYSTEM. */
   actor: string
}

const moveSchema = new Schema<IEquipmentStockMove>({
   equipment: { type: Schema.Types.ObjectId, ref: 'Equipment', required: true },
   at: { type: Date, default: Date.now },
   kind: { type: String, enum: STOCK_MOVE_KINDS, required: true },
   count: { type: Number, required: true, min: 0 },
   order: { type: Schema.Types.ObjectId, ref: 'Order' },
   note: { type: String, maxlength: 500 },
   actor: { type: String, default: 'SYSTEM' },
})

moveSchema.index({ equipment: 1, at: -1 })

export const EquipmentStockMove = mongoose.model<IEquipmentStockMove>(
   'EquipmentStockMove',
   moveSchema,
   'equipmentstockmoves'
)
