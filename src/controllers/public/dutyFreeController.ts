import { Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'

import { LISTING_STATUS, LOCALES } from '../../constants/domain.constants'
import {
   presentDutyFreeCategories,
   presentDutyFreeCategory,
   presentDutyFreePoints,
   presentDutyFreeProducts,
} from '../../dto/public/dutyFree.dto'
import { livePromotionClauses } from '../../model/listingModel'
import {
   DutyFreeCategory,
   DutyFreePoint,
   DutyFreeProduct,
   DutyFreeShop,
} from '../../model/dutyFreeModel'
import { resolveLocalized, toLocalized } from '../../model/shared.schema'
import { wholeName } from '../../services/similar.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { pageInfo, pageOf } from './catalogueController'

/**
 * Duty Free, public: customers browse categories, not shops. A product is
 * listed under its one category; the shops of a category are those with
 * products in it. Only PUBLISHED shops and products are ever seen.
 */

const PUBLISHED = LISTING_STATUS.PUBLISHED

const escapeRx = (value: string) => value.replace(/\0/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Comma- or repeat-separated values from the query string, capped. */
const listOf = (raw: unknown, max: number) =>
   (Array.isArray(raw) ? raw : [raw])
      .flatMap((v) => (typeof v === 'string' ? v.split(',') : []))
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, max)

/** The published shops, with what a product card needs. ponytail: all of them; a few dozen. */
const publishedShops = () => DutyFreeShop.find({ status: PUBLISHED }).select('name slug city processingFee').lean()

/** Published products of these shops matching `match`, counted per shop and category. */
const countByShopAndCategory = async (shopIds: unknown[], match: Record<string, unknown> = {}) =>
   (await DutyFreeProduct.aggregate([
      { $match: { shop: { $in: shopIds }, status: PUBLISHED, ...match } },
      { $group: { _id: { shop: '$shop', category: '$category' }, n: { $sum: 1 } } },
   ])) as { _id: { shop: unknown; category: unknown }; n: number }[]

/** GET /duty-free/categories — active categories with at least one product on sale, in the office's order. */
export const listCategories = catchAsync(async (_req: Request, res: Response) => {
   const shops = await publishedShops()
   const counts = new Map<string, number>()
   for (const r of await countByShopAndCategory(shops.map((s) => s._id))) {
      const c = String(r._id.category)
      counts.set(c, (counts.get(c) ?? 0) + r.n)
   }
   const categories = await DutyFreeCategory.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).limit(200).lean()
   const items = categories
      .map((c) => ({ ...c, productCount: counts.get(String(c._id)) ?? 0 }))
      .filter((c) => c.productCount > 0)
   return sendResponse(res, 200, 'Duty Free categories', { items: presentDutyFreeCategories(items) })
})

/**
 * GET /duty-free/products?category=<slug|id>&shop=<id|slug>&q=&promo=true&ids=a,b&page=&limit=
 *
 * `category`: its products; the answer then also carries
 * `shops` — each published shop with products in it, and how many, whatever
 * `shop` says. `shop` narrows to that shop's. `ids`: those products, whatever
 * their category — what checkout refreshes prices and fees from.
 * Out-of-stock products are listed (greyed), except on the promotions list.
 */
export const listProducts = catchAsync(async (req: Request, res: Response) => {
   const wanted = typeof req.query.category === 'string' ? req.query.category.trim().slice(0, 80) : ''
   let category = null
   if (wanted) {
      category = await DutyFreeCategory.findOne({
         isActive: true,
         ...(isValidObjectId(wanted) ? { $or: [{ _id: wanted }, { slug: wanted.toLowerCase() }] } : { slug: wanted.toLowerCase() }),
      }).lean()
      if (!category) throw new AppError('Category not found', 404)
   }
   const [shops, allCategories] = await Promise.all([
      publishedShops(),
      DutyFreeCategory.find().select('name').limit(500).lean(),
   ])
   const shopById = new Map(shops.map((s) => [String(s._id), s]))
   const categoryById = new Map(allCategories.map((c) => [String(c._id), c]))
   // The town filter (2026-12-15): the shops of that town only, as the products and the shop choices.
   const town = typeof req.query.city === 'string' ? req.query.city.trim().slice(0, 80) : ''
   const inTown = (s: { city?: string }) => !town || wholeName(town).test(s.city ?? '')
   const shopIds = shops.filter(inTown).map((s) => s._id)

   const and: Record<string, unknown>[] = []
   let facet: { id: string; name: unknown; count: number }[] | undefined
   let towns: { city: string; count: number }[] | undefined
   if (category) {
      const inIt = { category: category._id }
      and.push(inIt)
      const perShop = new Map<string, number>()
      // Every published shop counted, so each town stays offered whichever is chosen.
      for (const r of await countByShopAndCategory(shops.map((s) => s._id), inIt)) {
         perShop.set(String(r._id.shop), (perShop.get(String(r._id.shop)) ?? 0) + r.n)
      }
      const perTown = new Map<string, { city: string; count: number }>()
      for (const s of shops) {
         const n = perShop.get(String(s._id))
         const city = s.city?.trim()
         if (!n || !city) continue
         const t = perTown.get(city.toLowerCase()) ?? { city, count: 0 }
         t.count += n
         perTown.set(city.toLowerCase(), t)
      }
      towns = [...perTown.values()].sort((a, b) => a.city.localeCompare(b.city, 'fr'))
      facet = shops
         .filter(inTown)
         .filter((s) => perShop.get(String(s._id)))
         .map((s) => ({ id: String(s._id), name: toLocalized(s.name), count: perShop.get(String(s._id))! }))
         .sort((a, b) => resolveLocalized(a.name as any).localeCompare(resolveLocalized(b.name as any), 'fr'))
   }
   const oneShop = typeof req.query.shop === 'string' ? req.query.shop.trim().slice(0, 80) : ''
   if (oneShop) and.push({ shop: shops.find((s) => String(s._id) === oneShop || s.slug === oneShop.toLowerCase())?._id ?? null })

   const filter: Record<string, any> = { shop: { $in: shopIds }, status: PUBLISHED }
   const ids = listOf(req.query.ids, 50).filter((id) => isValidObjectId(id))
   if (req.query.ids !== undefined) filter._id = { $in: ids }
   const q = String(req.query.q ?? '').trim().slice(0, 80)
   if (q) {
      const rx = new RegExp(escapeRx(q), 'i')
      and.push({ $or: LOCALES.map((l) => ({ [`name.${l}`]: rx })) })
   }
   if (req.query.promo === 'true') {
      filter.isAvailable = true
      and.push(...livePromotionClauses())
   }
   if (and.length) filter.$and = and

   const paging = pageOf(req.query)
   const [items, total] = await Promise.all([
      DutyFreeProduct.find(filter).sort({ sortOrder: 1, createdAt: -1, _id: 1 }).skip(paging.skip).limit(paging.limit).lean(),
      DutyFreeProduct.countDocuments(filter),
   ])
   return sendResponse(res, 200, 'Duty Free products', {
      items: presentDutyFreeProducts(
         items.map((p) => {
            const shop = shopById.get(String(p.shop))
            return { ...p, shop, category: categoryById.get(String(p.category)) ?? null }
         })
      ),
      ...pageInfo(total, paging),
      ...(category ? { category: presentDutyFreeCategory(category), shops: facet, cities: towns } : {}),
   })
})

/**
 * GET /duty-free/points?shops=a,b (or ?city=Kinshasa) — the active delivery
 * points of the shops' towns, plus those with no town. With no town to go
 * by, or none of the towns having a point, every active point.
 */
export const listPoints = catchAsync(async (req: Request, res: Response) => {
   const shopIds = listOf(req.query.shops, 20).filter((id) => isValidObjectId(id))
   const shopCities = shopIds.length
      ? (await DutyFreeShop.find({ _id: { $in: shopIds } }).select('city').lean()).map((s) => s.city)
      : []
   const towns = new Set([...listOf(req.query.city, 10), ...shopCities].map((c) => (c ?? '').trim().toLowerCase()).filter(Boolean))
   const points = await DutyFreePoint.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).limit(200).lean()
   const served = points.filter((p) => !p.city || towns.has(p.city.trim().toLowerCase()))
   const inTown = towns.size && served.some((p) => p.city) ? served : points
   return sendResponse(res, 200, 'Duty Free delivery points', { items: presentDutyFreePoints(inTown) })
})
