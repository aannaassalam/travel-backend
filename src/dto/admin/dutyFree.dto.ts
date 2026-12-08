import {
   IDutyFreeCategory,
   IDutyFreePoint,
   IDutyFreeProduct,
   IDutyFreeShop,
   pointNeedsAddress,
   productCategories,
   shopCategories,
} from '../../model/dutyFreeModel'
import { baseAmount, everyLocale, resolveLocalized, translationStatus } from '../../model/shared.schema'
import { FieldMap, present } from '../../utils/present'

/**
 * Duty Free, admin side. Carries cost and margin, so it lives here and never
 * in dto/public (§14.3 rule 2). Texts in every language ('' when empty), as
 * the panel's LocalizedInput edits them.
 */

const day = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : null)

const categoryFields: FieldMap<IDutyFreeCategory> = {
   id: (c) => c._id.toString(),
   name: (c) => everyLocale(c.name),
   displayName: (c) => resolveLocalized(c.name),
   slug: (c) => c.slug,
   image: (c) => c.image ?? '',
   sortOrder: (c) => c.sortOrder,
   isActive: (c) => c.isActive,
   version: (c) => (c as any).__v,
}

export const presentDutyFreeCategory = (c: IDutyFreeCategory) => present(c, categoryFields)

const pointFields: FieldMap<IDutyFreePoint> = {
   id: (p) => p._id.toString(),
   name: (p) => everyLocale(p.name),
   displayName: (p) => resolveLocalized(p.name),
   city: (p) => p.city ?? '',
   kind: (p) => p.kind,
   address: (p) => p.address ?? '',
   fee: (p) => ({ CDF: baseAmount(p.fee) }),
   etaMinutes: (p) => p.etaMinutes,
   isActive: (p) => p.isActive,
   sortOrder: (p) => p.sortOrder,
   needsAddress: (p) => pointNeedsAddress(p.kind),
   version: (p) => (p as any).__v,
}

export const presentDutyFreePoint = (p: IDutyFreePoint) => present(p, pointFields)

const shopFields: FieldMap<IDutyFreeShop> = {
   id: (s) => s._id.toString(),
   name: (s) => everyLocale(s.name),
   displayName: (s) => resolveLocalized(s.name),
   description: (s) => everyLocale(s.description),
   slug: (s) => s.slug,
   // Ids (the panel names them from its category list): the shop's own, legacy ones (a single
   // `category` as a list of one) — presentDutyFreeShop is handed the derived list instead.
   categories: (s) => shopCategories(s).map((c: any) => String(c?._id ?? c)),
   city: (s) => s.city ?? '',
   address: (s) => s.address ?? '',
   phone: (s) => s.phone ?? '',
   images: (s) => s.images ?? [],
   // Once per order for this shop; 0 = in the prices. Francs, as sellPrice.
   processingFee: (s) => ({ CDF: baseAmount(s.processingFee) }),
   status: (s) => s.status,
   publishBlockers: (s) => (typeof s.publishBlockers === 'function' ? s.publishBlockers() : []),
   translations: (s) => {
      const n = translationStatus(s.name)
      const d = translationStatus(s.description)
      return Object.fromEntries(Object.keys(n).map((l) => [l, n[l] && d[l]])) as Record<string, boolean>
   },
   version: (s) => (s as any).__v,
   createdAt: (s) => s.createdAt,
   updatedAt: (s) => s.updatedAt,
}

/**
 * `categories`: since 2026-12-04 what the shop's products are in (derived, not editable),
 * when the caller worked it out; else the shop's own legacy list.
 */
export const presentDutyFreeShop = (s: IDutyFreeShop, categories?: string[]) => ({
   ...present(s, shopFields),
   ...(categories ? { categories } : {}),
})

const productFields: FieldMap<IDutyFreeProduct> = {
   id: (p) => p._id.toString(),
   shopId: (p) => p.shop?.toString(),
   name: (p) => everyLocale(p.name),
   displayName: (p) => resolveLocalized(p.name),
   description: (p) => everyLocale(p.description),
   costPrice: (p) => p.costPrice,
   sellPrice: (p) => p.sellPrice,
   marginBase: (p) => baseAmount(p.sellPrice) - baseAmount(p.costPrice),
   // A promotion (display only): the old price in francs, and its last day.
   promoCompareAtPrice: (p) => ({ CDF: baseAmount(p.promoCompareAtPrice) }),
   promoEndsAt: (p) => day(p.promoEndsAt),
   images: (p) => p.images ?? [],
   videoUrl: (p) => p.videoUrl ?? '',
   isAvailable: (p) => p.isAvailable,
   sortOrder: (p) => p.sortOrder,
   status: (p) => p.status,
   version: (p) => (p as any).__v,
}

/**
 * `category`: its own; a product from before 2026-12-04 has none and shows its
 * shop's first (`shop` given), with `categoryFromShop: true` — to confirm on its next save.
 */
export const presentDutyFreeProduct = (p: IDutyFreeProduct, shop?: { categories?: unknown[]; category?: unknown } | null) => {
   const [category] = productCategories(p, shop)
   return {
      ...present(p, productFields),
      category: category ? String((category as any)?._id ?? category) : null,
      categoryFromShop: !p.category && Boolean(category),
   }
}
