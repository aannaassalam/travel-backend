import mongoose, { Document, Schema, Types } from 'mongoose'
import { LISTING_STATUS, ListingStatus } from '../constants/domain.constants'
import { baseAmount, Localized, localizedField, Money, moneyField, videoField } from './shared.schema'

/**
 * Duty Free (2026-11-06): shops the office buys from, selling products
 * customers order for delivery to a point.
 *
 *   DutyFreeShop  →  DutyFreeProduct  ←  DutyFreeCategory
 *   DutyFreePoint                          where an order is delivered
 *
 * Customers browse categories, not shops. A category belongs to each PRODUCT
 * (2026-12-04); a shop has none — the shops of a category are the shops with
 * products in it. Every live product was given its own on 2026-12-08 (backup in
 * travel-db-backups/2026-12-08-dutyfree-product-categories). Old shop documents
 * may still hold `categories`/`category`: nothing reads them. Shaped like restaurants (a shop is a kitchen, a
 * product a dish): an "in stock" switch, no counted stock, a processing fee
 * per shop. Shops and products are archived, not removed, unless the office
 * deletes them for good; an order keeps its own copy of what it sold.
 */

const statusField = () => ({
   type: String,
   enum: Object.values(LISTING_STATUS),
   default: LISTING_STATUS.INACTIVE,
   index: true,
})

// ---------------------------------------------------------------- categories

export interface IDutyFreeCategory extends Document {
   _id: Types.ObjectId
   name: Localized
   slug: string
   /** The category tile's cover photo. */
   image: string
   sortOrder: number
   isActive: boolean
}

const categorySchema = new Schema<IDutyFreeCategory>(
   {
      name: localizedField({ required: true }),
      slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
      image: { type: String, default: '', trim: true },
      sortOrder: { type: Number, default: 0 },
      isActive: { type: Boolean, default: true },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const DutyFreeCategory = mongoose.model<IDutyFreeCategory>(
   'DutyFreeCategory',
   categorySchema,
   'dutyfreecategories'
)

// --------------------------------------------------------------------- shops

export interface IDutyFreeShop extends Document {
   _id: Types.ObjectId
   name: Localized
   description: Localized
   slug: string
   city: string
   /** Where the office collects the products. */
   address: string
   phone: string
   images: string[]
   /** Once per order for this shop, whatever the products and quantities; 0 = in the prices. */
   processingFee?: Money
   status: ListingStatus
   createdBy?: Types.ObjectId
   createdAt: Date
   updatedAt: Date
   publishBlockers(): string[]
}

const shopSchema = new Schema<IDutyFreeShop>(
   {
      name: localizedField({ required: true }),
      description: localizedField(),
      slug: { type: String, required: true, unique: true, lowercase: true },
      city: { type: String, default: '', trim: true, index: true },
      address: { type: String, default: '', trim: true },
      phone: { type: String, default: '', trim: true },
      images: { type: [String], default: [] },
      processingFee: moneyField(),
      status: statusField(),
      createdBy: { type: Schema.Types.ObjectId, ref: 'AdminUser' },
   },
   { timestamps: true, optimisticConcurrency: true }
)

/** Server-side, as restaurants; "a published product" is checked by the publish route. */
shopSchema.methods.publishBlockers = function (): string[] {
   const b: string[] = []
   if (!this.name?.fr) b.push('French name is required')
   if (!this.city) b.push('City is required')
   return b
}

export const DutyFreeShop = mongoose.model<IDutyFreeShop>('DutyFreeShop', shopSchema, 'dutyfreeshops')

// ------------------------------------------------------------------ products

export interface IDutyFreeProduct extends Document {
   _id: Types.ObjectId
   shop: Types.ObjectId
   /** The one category it is listed in (required since 2026-12-04; every live product has one). */
   category: Types.ObjectId
   name: Localized
   description: Localized
   costPrice: Money
   sellPrice: Money
   /** A promotion, display only (as on a dish): old price + last day. */
   promoCompareAtPrice?: Money
   promoEndsAt?: Date | null
   images: string[]
   videoUrl?: string
   /** "In stock": off keeps it listed, greyed and unorderable. */
   isAvailable: boolean
   sortOrder: number
   status: ListingStatus
   createdAt: Date
   updatedAt: Date
}

const productSchema = new Schema<IDutyFreeProduct>(
   {
      shop: { type: Schema.Types.ObjectId, ref: 'DutyFreeShop', required: true, index: true },
      category: { type: Schema.Types.ObjectId, ref: 'DutyFreeCategory', required: [true, 'Choose the category'], index: true },
      name: localizedField({ required: true }),
      description: localizedField(),
      costPrice: moneyField({ required: true }),
      sellPrice: moneyField({ required: true }),
      promoCompareAtPrice: moneyField(),
      promoEndsAt: Date,
      images: { type: [String], default: [] },
      videoUrl: videoField(),
      isAvailable: { type: Boolean, default: true },
      sortOrder: { type: Number, default: 0 },
      status: statusField(),
   },
   { timestamps: true, optimisticConcurrency: true }
)

productSchema.index({ shop: 1, sortOrder: 1 })

productSchema.virtual('marginBase').get(function (this: IDutyFreeProduct) {
   return baseAmount(this.sellPrice) - baseAmount(this.costPrice)
})
productSchema.set('toObject', { virtuals: true })
productSchema.set('toJSON', { virtuals: true })

export const DutyFreeProduct = mongoose.model<IDutyFreeProduct>(
   'DutyFreeProduct',
   productSchema,
   'dutyfreeproducts'
)

// ------------------------------------------------------------ delivery points

/** Every kind but OFFICE asks the customer for an address (which terminal, hotel, restaurant, or any). */
export const DUTY_FREE_POINT_KINDS = ['OFFICE', 'AIRPORT', 'BUS_TERMINAL', 'HOTEL', 'RESTAURANT', 'OTHER'] as const
export type DutyFreePointKind = (typeof DUTY_FREE_POINT_KINDS)[number]

export const pointNeedsAddress = (kind: string) => kind !== 'OFFICE'

export interface IDutyFreePoint extends Document {
   _id: Types.ObjectId
   name: Localized
   /** Its town: checkout lists the points of the shops' towns. Blank serves every town. */
   city: string
   kind: DutyFreePointKind
   /** The office's own address, shown to the customer for OFFICE. */
   address: string
   /** For OTHER, the one cost charged whatever address the customer types. 0 = free. */
   fee: Money
   etaMinutes: number
   isActive: boolean
   sortOrder: number
}

const pointSchema = new Schema<IDutyFreePoint>(
   {
      name: localizedField({ required: true }),
      city: { type: String, default: '', trim: true, index: true },
      kind: { type: String, enum: DUTY_FREE_POINT_KINDS, required: true },
      address: { type: String, default: '', trim: true },
      fee: moneyField({ required: true }),
      etaMinutes: { type: Number, min: 0, default: 60 },
      isActive: { type: Boolean, default: true },
      sortOrder: { type: Number, default: 0 },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const DutyFreePoint = mongoose.model<IDutyFreePoint>('DutyFreePoint', pointSchema, 'dutyfreepoints')
