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
   inCategory,
   shopCategories,
} from '../../model/dutyFreeModel'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { pageInfo, pageOf } from './catalogueController'

/**
 * Duty Free, public: customers browse categories, not shops. A category lists
 * the published products of every published shop in it — a shop in several
 * categories under each, a shop from before 2026-11-27 under its one
 * `category`. Only PUBLISHED shops and products are ever seen.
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

/** GET /duty-free/categories — active categories with at least one product on sale, in the office's order. */
export const listCategories = catchAsync(async (_req: Request, res: Response) => {
   const shops = await DutyFreeShop.find({ status: PUBLISHED }).select('categories category').lean()
   const rows = await DutyFreeProduct.aggregate([
      { $match: { shop: { $in: shops.map((s) => s._id) }, status: PUBLISHED } },
      { $group: { _id: '$shop', n: { $sum: 1 } } },
   ])
   const byShop = new Map(rows.map((r: any) => [String(r._id), r.n as number]))
   const counts = new Map<string, number>()
   for (const s of shops) {
      for (const c of new Set(shopCategories(s).map(String))) {
         counts.set(c, (counts.get(c) ?? 0) + (byShop.get(String(s._id)) ?? 0))
      }
   }
   const categories = await DutyFreeCategory.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).limit(200).lean()
   const items = categories
      .map((c) => ({ ...c, productCount: counts.get(String(c._id)) ?? 0 }))
      .filter((c) => c.productCount > 0)
   return sendResponse(res, 200, 'Duty Free categories', { items: presentDutyFreeCategories(items) })
})

/**
 * GET /duty-free/products?category=<slug|id>&q=&promo=true&ids=a,b&page=&limit=
 *
 * `ids`: those products, whatever their category — what checkout refreshes
 * prices and fees from. Out-of-stock products are listed (greyed), except on
 * the promotions list.
 */
export const listProducts = catchAsync(async (req: Request, res: Response) => {
   let shopFilter: Record<string, unknown> = { status: PUBLISHED }
   const wanted = typeof req.query.category === 'string' ? req.query.category.trim().slice(0, 80) : ''
   let category = null
   if (wanted) {
      category = await DutyFreeCategory.findOne({
         isActive: true,
         ...(isValidObjectId(wanted) ? { $or: [{ _id: wanted }, { slug: wanted.toLowerCase() }] } : { slug: wanted.toLowerCase() }),
      }).lean()
      if (!category) throw new AppError('Category not found', 404)
      shopFilter = { ...shopFilter, ...inCategory(category._id) }
   }
   const shops = await DutyFreeShop.find(shopFilter).select('name slug city processingFee').lean()
   const shopById = new Map(shops.map((s) => [String(s._id), s]))

   const filter: Record<string, any> = { shop: { $in: shops.map((s) => s._id) }, status: PUBLISHED }
   const ids = listOf(req.query.ids, 50).filter((id) => isValidObjectId(id))
   if (req.query.ids !== undefined) filter._id = { $in: ids }
   const q = String(req.query.q ?? '').trim().slice(0, 80)
   if (q) {
      const rx = new RegExp(escapeRx(q), 'i')
      filter.$or = LOCALES.map((l) => ({ [`name.${l}`]: rx }))
   }
   if (req.query.promo === 'true') {
      filter.isAvailable = true
      filter.$and = livePromotionClauses()
   }

   const paging = pageOf(req.query)
   const [items, total] = await Promise.all([
      DutyFreeProduct.find(filter).sort({ sortOrder: 1, createdAt: -1, _id: 1 }).skip(paging.skip).limit(paging.limit).lean(),
      DutyFreeProduct.countDocuments(filter),
   ])
   return sendResponse(res, 200, 'Duty Free products', {
      items: presentDutyFreeProducts(items.map((p) => ({ ...p, shop: shopById.get(String(p.shop)) }))),
      ...pageInfo(total, paging),
      ...(category ? { category: presentDutyFreeCategory(category) } : {}),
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
