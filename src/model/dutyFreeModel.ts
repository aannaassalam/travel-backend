import mongoose, { Document, Schema, Types } from 'mongoose'
import { LISTING_STATUS, ListingStatus } from '../constants/domain.constants'
import { baseAmount, Localized, localizedField, Money, moneyField, videoField } from './shared.schema'

/**
 * Duty Free (2026-11-06): shops the office buys from, each in one or more
 * categories (2026-11-27), selling products customers order for delivery to a point.
 *
 *   DutyFreeCategory  →  DutyFreeShop  →  DutyFreeProduct
 *   DutyFreePoint                          where an order is delivered
 *
 * Customers browse categories, not shops. Since 2026-12-04 a product names its
 * own category; one from before (none of its own) belongs to its shop's
 * categories — `productCategories`. A shop's categories are kept for that
 * legacy rule only; the panel no longer edits them. Shaped like restaurants (a shop is a kitchen, a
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
   /** Legacy (before 2026-12-04): where its products with no category of their own are listed. */
   categories: Types.ObjectId[]
   /**
    * Before 2026-11-27 a shop had one category. Not migrated (live data waits
    * for the owner's go-ahead): read through `shopCategories`, and dropped the
    * first time the shop is saved with `categories`.
    */
   category?: Types.ObjectId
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
      categories: { type: [{ type: Schema.Types.ObjectId, ref: 'DutyFreeCategory' }], index: true },
      category: { type: Schema.Types.ObjectId, ref: 'DutyFreeCategory', index: true },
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

/** A shop's categories, a legacy single `category` read as a list of one. */
export const shopCategories = (s: { categories?: unknown[]; category?: unknown }): any[] =>
   s.categories?.length ? s.categories : s.category ? [s.category] : []

/** Shops in a category, whether they list it in `categories` or (legacy) as their one `category`. */
export const inCategory = (id: unknown) => ({ $or: [{ categories: id }, { category: id }] })

// Saved with categories: the legacy single one goes (it would only disagree later).
shopSchema.pre('save', function () {
   if (this.categories?.length && this.category) this.set('category', undefined)
})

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
   /** Required from the panel since 2026-12-04; unset on older products (their shop's categories). */
   category?: Types.ObjectId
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
      category: { type: Schema.Types.ObjectId, ref: 'DutyFreeCategory', index: true },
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

/** A product's categories: its own, or (one from before 2026-12-04, none of its own) its shop's. */
export const productCategories = (p: { category?: unknown }, shop?: { categories?: unknown[]; category?: unknown } | null): any[] =>
   p.category ? [p.category] : shop ? shopCategories(shop) : []

/**
 * Products in a category, as a query: those naming it, and those naming none
 * whose shop is in it (`legacyShops`: the ids of the shops in it, by `shopCategories`).
 */
export const productsInCategory = (id: unknown, legacyShops: unknown[]) => ({
   $or: [{ category: id }, { category: null, shop: { $in: legacyShops } }],
})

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
