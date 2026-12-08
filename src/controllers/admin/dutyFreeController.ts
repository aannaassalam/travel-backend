import { NextFunction, Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'
import slugify from 'slugify'

import { LISTING_STATUS, LOCALES } from '../../constants/domain.constants'
import {
   presentDutyFreeCategory,
   presentDutyFreePoint,
   presentDutyFreeProduct,
   presentDutyFreeShop,
} from '../../dto/admin/dutyFree.dto'
import {
   DUTY_FREE_POINT_KINDS,
   DutyFreeCategory,
   DutyFreePoint,
   DutyFreeProduct,
   DutyFreeShop,
   IDutyFreeCategory,
   IDutyFreePoint,
   IDutyFreeProduct,
   IDutyFreeShop,
   inCategory,
   productCategories,
} from '../../model/dutyFreeModel'
import { baseAmount, parseFee, parseMoney } from '../../model/shared.schema'
import {
   archiveDoc,
   confirmOverOpenBookings,
   createDoc,
   deactivateDoc,
   deleteDoc,
   listStatusFilter,
   paginate,
   sortBy,
   updateDoc,
} from '../../services/adminCrud.service'
import { applyPromotion, touchesPromotion } from '../../services/promotion.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { uniqueSlug } from '../../utils/uniqueSlug'
import { images, localizedIn, sortOrder, text } from './vehicleSaleController'

/**
 * Duty Free, admin side: categories and delivery points (the office's lists),
 * shops and their products. Inventory permissions and the shared write path
 * (adminCrud: audit log, version/409), as restaurants and their dishes.
 * Status moves only through publish / deactivate / archive, never a body.
 */

const ENTITY = {
   CATEGORY: 'DutyFreeCategory',
   POINT: 'DutyFreePoint',
   SHOP: 'DutyFreeShop',
   PRODUCT: 'DutyFreeProduct',
}

const notFound = (what: string) => new AppError(`${what} not found`, 404)

const searchRx = (v: unknown) => {
   const term = typeof v === 'string' ? v.replace(/\0/g, '').trim().slice(0, 80) : ''
   return term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : undefined
}

// ================================================================ categories

/** Only what the body carries is checked; French name required on create. */
const categoryInput = (raw: any, creating: boolean) => {
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 120, true)
   if (raw.image !== undefined) body.image = text(raw.image, 'Cover photo', 1000)
   if (raw.sortOrder !== undefined) body.sortOrder = sortOrder(raw.sortOrder)
   if (raw.isActive !== undefined) body.isActive = Boolean(raw.isActive)
   return body
}

export const listCategories = catchAsync(async (_req: Request, res: Response) => {
   const [items, all] = await Promise.all([
      DutyFreeCategory.find().sort({ sortOrder: 1, 'name.fr': 1 }).limit(500),
      // Every shop, one archived before too: it reads as inactive, and its products still name the category.
      // ponytail: counted here over every shop; a $group on the database once there are thousands.
      DutyFreeShop.find().select('categories category').lean(),
   ])
   const shops = new Map<string, number>()
   for (const cats of (await derivedCategories(all)).values()) for (const c of cats) shops.set(c, (shops.get(c) ?? 0) + 1)
   return sendResponse(res, 200, 'OK', {
      items: items.map((c) => ({ ...presentDutyFreeCategory(c), shopCount: shops.get(String(c._id)) ?? 0 })),
   })
})

export const createCategory = catchAsync(async (req: Request, res: Response) => {
   const body = categoryInput(req.body ?? {}, true)
   const typed = typeof req.body?.slug === 'string' && req.body.slug.trim() ? req.body.slug : body.name.fr
   body.slug = await uniqueSlug(DutyFreeCategory, [slugify(String(typed), { lower: true, strict: true }).slice(0, 60)])
   const category = await createDoc<IDutyFreeCategory>(req, DutyFreeCategory, body, { entityType: ENTITY.CATEGORY })
   return sendResponse(res, 201, 'Category added', { category: presentDutyFreeCategory(category) })
})

/** The slug is fixed once made: the website's category pages are reached by it. */
export const updateCategory = catchAsync(async (req: Request, res: Response) => {
   const body = categoryInput(req.body ?? {}, false)
   const category = await updateDoc<IDutyFreeCategory>(req, DutyFreeCategory, req.params.id, body, {
      entityType: ENTITY.CATEGORY,
   })
   return sendResponse(res, 200, 'Category saved', { category: presentDutyFreeCategory(category) })
})

/** Refused while a product names it, or a shop (legacy) is in it — archived ones too: they still name it. */
export const deleteCategory = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!isValidObjectId(req.params.id)) return next(notFound(ENTITY.CATEGORY))
   const [products, shops] = await Promise.all([
      DutyFreeProduct.countDocuments({ category: req.params.id }),
      DutyFreeShop.countDocuments(inCategory(req.params.id)),
   ])
   if (products || shops) {
      const what = [products && `${products} product(s)`, shops && `${shops} shop(s)`].filter(Boolean).join(' and ')
      throw new AppError(`${what} in this category. Move them first.`, 409, 'IN_USE')
   }
   await deleteDoc(req, DutyFreeCategory, { _id: req.params.id }, { entityType: ENTITY.CATEGORY })
   return sendResponse(res, 200, 'Category deleted', {})
})

// ============================================================ delivery points

const pointInput = (raw: any, creating: boolean) => {
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 120, true)
   if (creating || raw.kind !== undefined) {
      if (!(DUTY_FREE_POINT_KINDS as readonly string[]).includes(raw.kind)) {
         throw new AppError(`The kind must be one of ${DUTY_FREE_POINT_KINDS.join(', ')}`, 400)
      }
      body.kind = raw.kind
   }
   if (raw.city !== undefined) body.city = text(raw.city, 'Town', 80)
   if (raw.address !== undefined) body.address = text(raw.address, 'Address', 300)
   // Whole francs; a blank box is 0 (free), below 0 is refused. For OTHER: the cost whatever the address.
   if (creating || raw.fee !== undefined) body.fee = parseFee(raw.fee) ?? { CDF: 0 }
   if (raw.etaMinutes !== undefined) {
      const n = Number(raw.etaMinutes)
      if (raw.etaMinutes === '' || raw.etaMinutes === null || !Number.isInteger(n) || n < 0 || n > 10_080) {
         throw new AppError('The delivery time must be a whole number of minutes, from 0 to 10080', 400)
      }
      body.etaMinutes = n
   }
   if (raw.sortOrder !== undefined) body.sortOrder = sortOrder(raw.sortOrder)
   if (raw.isActive !== undefined) body.isActive = Boolean(raw.isActive)
   return body
}

export const listPoints = catchAsync(async (_req: Request, res: Response) => {
   const items = await DutyFreePoint.find().sort({ city: 1, sortOrder: 1, 'name.fr': 1 }).limit(500)
   return sendResponse(res, 200, 'OK', { items: items.map(presentDutyFreePoint) })
})

export const createPoint = catchAsync(async (req: Request, res: Response) => {
   const point = await createDoc<IDutyFreePoint>(req, DutyFreePoint, pointInput(req.body ?? {}, true), {
      entityType: ENTITY.POINT,
   })
   return sendResponse(res, 201, 'Delivery point added', { point: presentDutyFreePoint(point) })
})

export const updatePoint = catchAsync(async (req: Request, res: Response) => {
   const point = await updateDoc<IDutyFreePoint>(req, DutyFreePoint, req.params.id, pointInput(req.body ?? {}, false), {
      entityType: ENTITY.POINT,
   })
   return sendResponse(res, 200, 'Delivery point saved', { point: presentDutyFreePoint(point) })
})

/** Orders keep their own copy of the point; the office is told first about open ones. */
export const deletePoint = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!isValidObjectId(req.params.id)) return next(notFound(ENTITY.POINT))
   await confirmOverOpenBookings(req, { 'delivery.zoneId': req.params.id }, 'this delivery point')
   await deleteDoc(req, DutyFreePoint, { _id: req.params.id }, { entityType: ENTITY.POINT })
   return sendResponse(res, 200, 'Delivery point deleted', {})
})

// ===================================================================== shops

/** What the body may set; slug, status and createdBy never. Only what it carries is checked. */
const shopInput = async (raw: any, creating: boolean) => {
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 120, true)
   if (raw.description !== undefined) body.description = localizedIn(raw.description, 'Description', 4000)
   // Since 2026-12-04 the panel no longer sends them (a product has its category). A page
   // still open from before may: each must be from the list. A legacy single `category` too.
   const asked = raw.categories ?? (raw.category !== undefined ? [raw.category] : undefined)
   if (asked !== undefined) {
      const ids = [...new Set((Array.isArray(asked) ? asked : []).map(String))]
      const known = ids.length <= 50 && ids.every((id) => isValidObjectId(id))
         ? await DutyFreeCategory.countDocuments({ _id: { $in: ids } })
         : -1
      if (known !== ids.length) throw new AppError('Categories: choose each from the list', 400)
      // Saving them drops a legacy single `category` (the model's pre-save).
      body.categories = ids
   }
   if (creating || raw.city !== undefined) body.city = text(raw.city, 'Town', 80, true)
   if (raw.address !== undefined) body.address = text(raw.address, 'Address', 300)
   if (raw.phone !== undefined) body.phone = text(raw.phone, 'Phone', 40)
   if (raw.images !== undefined) body.images = images(raw.images)
   // Once per order for this shop, whatever the products; blank is 0.
   if (creating || raw.processingFee !== undefined) body.processingFee = parseFee(raw.processingFee) ?? { CDF: 0 }
   return body
}

/**
 * The categories each shop's products are in (all its products, as `productCount`): their own,
 * and the shop's legacy ones for a product with none.
 */
const derivedCategories = async (shops: { _id: unknown; categories?: unknown[]; category?: unknown }[]) => {
   const rows = await DutyFreeProduct.aggregate([
      { $match: { shop: { $in: shops.map((s) => s._id) } } },
      { $group: { _id: '$shop', cats: { $addToSet: { $ifNull: ['$category', null] } } } },
   ])
   const byShop = new Map(rows.map((r: any) => [String(r._id), r.cats as unknown[]]))
   return new Map(
      shops.map((s) => [
         String(s._id),
         [...new Set((byShop.get(String(s._id)) ?? []).flatMap((c) => productCategories({ category: c }, s)).map(String))],
      ])
   )
}

/** One shop as the panel reads it: with the categories its products are in. */
const shopOut = async (shop: IDutyFreeShop) => presentDutyFreeShop(shop, (await derivedCategories([shop])).get(String(shop._id)))

/** Products of each shop, all of them: one archived before reads as inactive and is listed with them. */
const productCounts = async (ids: unknown[]) => {
   const rows = await DutyFreeProduct.aggregate([
      { $match: { shop: { $in: ids } } },
      { $group: { _id: '$shop', n: { $sum: 1 } } },
   ])
   return new Map(rows.map((r: any) => [String(r._id), r.n as number]))
}

export const listShops = catchAsync(async (req: Request, res: Response) => {
   const { status, city, category } = req.query
   const filter: Record<string, any> = listStatusFilter(status)
   if (city) filter.city = String(city)
   const and: Record<string, unknown>[] = []
   // Shops with products in it, or (legacy) in it themselves.
   if (category && isValidObjectId(category)) {
      and.push({ $or: [{ _id: { $in: await DutyFreeProduct.distinct('shop', { category: String(category) }) } }, inCategory(String(category))] })
   }
   const rx = searchRx(req.query.q)
   if (rx) and.push({ $or: [...LOCALES.map((l) => ({ [`name.${l}`]: rx })), { city: rx }, { slug: rx }] })
   if (and.length) filter.$and = and
   const { items, ...paging } = await paginate<IDutyFreeShop>(DutyFreeShop, filter, req, {
      ...sortBy(req.query.sort, { name: 'name.fr', city: 'city', status: 'status', updated: 'updatedAt' }),
   })
   const [counts, cats] = await Promise.all([productCounts(items.map((s) => s._id)), derivedCategories(items)])
   return sendResponse(res, 200, 'OK', {
      items: items.map((s) => ({ ...presentDutyFreeShop(s, cats.get(String(s._id))), productCount: counts.get(String(s._id)) ?? 0 })),
      ...paging,
   })
})

/** The shop with its products: the edit screen is one page. */
export const getShop = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const shop = isValidObjectId(req.params.id) ? await DutyFreeShop.findById(req.params.id) : null
   if (!shop) return next(notFound(ENTITY.SHOP))
   const products = await DutyFreeProduct.find({ shop: shop._id }).sort({ sortOrder: 1, createdAt: 1 })
   return sendResponse(res, 200, 'OK', {
      shop: await shopOut(shop),
      products: products.map((p) => presentDutyFreeProduct(p, shop)),
   })
})

export const createShop = catchAsync(async (req: Request, res: Response) => {
   const body = await shopInput(req.body ?? {}, true)
   body.slug = await uniqueSlug(DutyFreeShop, [body.name.fr, body.city])
   body.createdBy = (req as any).admin._id
   const shop = await createDoc<IDutyFreeShop>(req, DutyFreeShop, body, { entityType: ENTITY.SHOP })
   return sendResponse(res, 201, 'Shop created', { shop: await shopOut(shop) })
})

export const updateShop = catchAsync(async (req: Request, res: Response) => {
   const body = await shopInput(req.body ?? {}, false)
   const shop = await updateDoc<IDutyFreeShop>(req, DutyFreeShop, req.params.id, body, { entityType: ENTITY.SHOP })
   return sendResponse(res, 200, 'Shop updated', { shop: await shopOut(shop) })
})

/** Server-side blockers, and at least one published product (it lives on another collection). */
export const publishShop = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const shop = isValidObjectId(req.params.id) ? await DutyFreeShop.findById(req.params.id) : null
   if (!shop) return next(notFound(ENTITY.SHOP))
   const blockers = shop.publishBlockers()
   if (!(await DutyFreeProduct.countDocuments({ shop: shop._id, status: LISTING_STATUS.PUBLISHED }))) {
      blockers.push('publish at least one product first')
   }
   if (blockers.length) return next(new AppError(`Cannot publish: ${blockers.join('; ')}`, 400))
   const updated = await updateDoc<IDutyFreeShop>(req, DutyFreeShop, req.params.id, { status: LISTING_STATUS.PUBLISHED }, {
      entityType: ENTITY.SHOP,
   })
   return sendResponse(res, 200, 'Shop published', { shop: await shopOut(updated) })
})

/** Off the website; its products stay as they are (the public reaches them only through a published shop). */
export const deactivateShop = catchAsync(async (req: Request, res: Response) => {
   const shop = await deactivateDoc<IDutyFreeShop>(req, DutyFreeShop, req.params.id, { entityType: ENTITY.SHOP })
   return sendResponse(res, 200, 'Shop deactivated', { shop: await shopOut(shop) })
})

/** Archiving the shop archives its products, as a restaurant's menu goes with it. */
export const archiveShop = catchAsync(async (req: Request, res: Response) => {
   const shop = await archiveDoc<IDutyFreeShop>(req, DutyFreeShop, req.params.id, { entityType: ENTITY.SHOP })
   await DutyFreeProduct.updateMany({ shop: shop._id }, { $set: { status: LISTING_STATUS.ARCHIVED } })
   return sendResponse(res, 200, 'Shop archived', { shop: await shopOut(shop) })
})

/** For good, with its products. Orders keep their own copy of what was sold. */
export const deleteShop = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!isValidObjectId(req.params.id)) return next(notFound(ENTITY.SHOP))
   await confirmOverOpenBookings(req, { 'items.listingId': req.params.id }, 'this shop')
   const products = await DutyFreeProduct.find({ shop: req.params.id }).lean()
   await deleteDoc(req, DutyFreeShop, { _id: req.params.id }, {
      entityType: ENTITY.SHOP,
      snapshot: (before) => ({ ...before, products }),
      reason: `Deleted with ${products.length} product(s)`,
      withIt: () => DutyFreeProduct.deleteMany({ shop: req.params.id }),
   })
   return sendResponse(res, 200, 'Shop deleted', {})
})

// ================================================================== products

/** §BUG-010: shop and status never from the body; prices and promotion parsed on their own. */
const productInput = (raw: any, creating: boolean) => {
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 160, true)
   if (raw.description !== undefined) body.description = localizedIn(raw.description, 'Description', 4000)
   if (raw.images !== undefined) body.images = images(raw.images)
   // Checked by the schema: only the address the video upload answered with.
   if (raw.videoUrl !== undefined) body.videoUrl = text(raw.videoUrl, 'Video', 1000)
   if (raw.sortOrder !== undefined) body.sortOrder = sortOrder(raw.sortOrder)
   if (raw.isAvailable !== undefined) body.isAvailable = Boolean(raw.isAvailable)
   return body
}

/** A product's category: one from the list — required on create; on an edit, never blank when sent. */
const categoryRef = async (raw: unknown) => {
   const id = typeof raw === 'string' ? raw.trim() : raw && typeof raw === 'object' ? String((raw as any).id ?? (raw as any)._id ?? '') : ''
   if (!isValidObjectId(id) || !(await DutyFreeCategory.exists({ _id: id }))) {
      throw new AppError('Category: choose one from the list', 400, 'CATEGORY_REQUIRED')
   }
   return id
}

/** A product as the panel reads it: a legacy one (no category) shows its shop's, to confirm. */
const productOut = async (req: Request, product: IDutyFreeProduct) =>
   presentDutyFreeProduct(product, product.category ? null : await DutyFreeShop.findById(req.params.id).select('categories category').lean())

/** The product, only if it belongs to the shop in the URL. */
const ownProduct = (req: Request) =>
   isValidObjectId(req.params.productId) && isValidObjectId(req.params.id)
      ? DutyFreeProduct.findOne({ _id: req.params.productId, shop: req.params.id })
      : null

export const createProduct = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const shop = isValidObjectId(req.params.id) ? await DutyFreeShop.findById(req.params.id) : null
   if (!shop) return next(notFound(ENTITY.SHOP))
   const data: Record<string, any> = {
      ...productInput(req.body ?? {}, true),
      shop: shop._id,
      category: await categoryRef(req.body?.category),
      costPrice: parseMoney(req.body?.costPrice),
      sellPrice: parseMoney(req.body?.sellPrice),
   }
   applyPromotion(req.body ?? {}, data)
   const product = await createDoc<IDutyFreeProduct>(req, DutyFreeProduct, data, { entityType: ENTITY.PRODUCT })
   return sendResponse(res, 201, 'Product created', { product: presentDutyFreeProduct(product, shop) })
})

export const updateProduct = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const current = await ownProduct(req)
   if (!current) return next(notFound(ENTITY.PRODUCT))
   const patch: Record<string, any> = productInput(req.body ?? {}, false)
   if (req.body?.category !== undefined) patch.category = await categoryRef(req.body.category)
   // A blank price box (`{}`) leaves that price as it is: both are required.
   const cost = parseMoney(req.body?.costPrice)
   if (cost?.CDF !== undefined) patch.costPrice = cost
   const sell = parseMoney(req.body?.sellPrice)
   if (sell?.CDF !== undefined) {
      if (!(sell.CDF > 0)) return next(new AppError('The sell price must be more than 0 FC', 400))
      patch.sellPrice = sell
   }
   if (touchesPromotion(req.body ?? {})) applyPromotion(req.body, patch, current)
   const product = await updateDoc<IDutyFreeProduct>(req, DutyFreeProduct, req.params.productId, patch, {
      entityType: ENTITY.PRODUCT,
   })
   return sendResponse(res, 200, 'Product updated', { product: await productOut(req, product) })
})

export const publishProduct = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const product = await ownProduct(req)
   if (!product) return next(notFound(ENTITY.PRODUCT))
   const blockers: string[] = []
   if (!product.name?.fr) blockers.push('French name is required')
   if (!(baseAmount(product.sellPrice) > 0)) blockers.push('A sell price in francs is required')
   if (blockers.length) return next(new AppError(`Cannot publish: ${blockers.join('; ')}`, 400))
   const updated = await updateDoc<IDutyFreeProduct>(req, DutyFreeProduct, req.params.productId, { status: LISTING_STATUS.PUBLISHED }, {
      entityType: ENTITY.PRODUCT,
   })
   return sendResponse(res, 200, 'Product published', { product: await productOut(req, updated) })
})

export const deactivateProduct = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!(await ownProduct(req))) return next(notFound(ENTITY.PRODUCT))
   const product = await deactivateDoc<IDutyFreeProduct>(req, DutyFreeProduct, req.params.productId, {
      entityType: ENTITY.PRODUCT,
   })
   return sendResponse(res, 200, 'Product deactivated', { product: await productOut(req, product) })
})

export const archiveProduct = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!(await ownProduct(req))) return next(notFound(ENTITY.PRODUCT))
   const product = await archiveDoc<IDutyFreeProduct>(req, DutyFreeProduct, req.params.productId, {
      entityType: ENTITY.PRODUCT,
   })
   return sendResponse(res, 200, 'Product archived', { product: await productOut(req, product) })
})

export const deleteProduct = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!isValidObjectId(req.params.productId)) return next(notFound(ENTITY.PRODUCT))
   await confirmOverOpenBookings(req, { 'items.roomTypeId': req.params.productId }, 'this product')
   await deleteDoc(req, DutyFreeProduct, { _id: req.params.productId, shop: req.params.id }, {
      entityType: ENTITY.PRODUCT,
   })
   return sendResponse(res, 200, 'Product deleted', {})
})
