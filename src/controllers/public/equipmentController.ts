import { NextFunction, Request, Response } from 'express'
import { isValidObjectId, Types } from 'mongoose'

import { LISTING_STATUS, LOCALES } from '../../constants/domain.constants'
import {
   presentEquipmentCards,
   presentEquipmentCategories,
   presentEquipmentDetail,
   presentPublicContract,
   presentPublicInvoice,
   presentPublicIssue,
} from '../../dto/public/equipment.dto'
import { EquipmentIssue } from '../../model/equipmentIssueModel'
import { Equipment, EQUIPMENT_RATES, EquipmentCategory } from '../../model/equipmentModel'
import { Invoice } from '../../model/invoiceModel'
import { Order } from '../../model/orderModel'
import { contractOfOrder, signContract, withIssuer } from '../../services/contract.service'
import { canReportIssue, equipmentLineOf } from '../../services/equipment.service'
import { emailOffice } from '../../services/notifications/officeMail.service'
import { cleanText, removeStored, signedVisaLink, sniffAll, storeVisaFiles } from '../../services/visa.service'
import { equipmentOnPromotion } from '../../services/homePromotions.service'
import { nearFirst } from '../../services/similar.service'
import { uniqueNames } from '../../services/vehicleSale.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'
import { BY_NAME, pageInfo, pageOf } from './catalogueController'

/**
 * Equipment, public (round 13, 2026-12-04): the catalogue (published items
 * only; one with nothing available is still listed, `available: 0`), and the
 * signed-in customer's own booking — its contract, invoices and reported
 * problems, under /me/orders/:reference.
 */

const PUBLISHED = LISTING_STATUS.PUBLISHED
const escapeRx = (value: string) => value.replace(/\0/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const MODES = ['RENTAL', 'SALE']

/** GET /equipment/categories — active categories with published equipment, counted by mode. */
export const listCategories = catchAsync(async (_req: Request, res: Response) => {
   const [categories, counts] = await Promise.all([
      EquipmentCategory.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).limit(200).lean(),
      Equipment.aggregate([
         { $match: { status: PUBLISHED } },
         { $group: { _id: { category: '$category', mode: '$mode' }, n: { $sum: 1 } } },
      ]),
   ])
   const count = (id: unknown, mode: string) =>
      counts.find((c: any) => String(c._id.category) === String(id) && c._id.mode === mode)?.n ?? 0
   const items = categories
      .map((c) => ({ ...c, rentalCount: count(c._id, 'RENTAL'), saleCount: count(c._id, 'SALE') }))
      .filter((c) => c.rentalCount + c.saleCount > 0)
   return sendResponse(res, 200, 'Equipment categories', { items: presentEquipmentCategories(items) })
})

/** The card's "from" price in francs: a sale's price, a rental's cheapest offered rate (the website's `fromPrice`). */
const FROM_PRICE = {
   $cond: [
      { $eq: ['$mode', 'SALE'] },
      { $ifNull: ['$salePrice.CDF', 0] },
      {
         $ifNull: [
            { $min: { $filter: { input: EQUIPMENT_RATES.map((r) => ({ $ifNull: [`$${r.sell}.CDF`, 0] })), cond: { $gt: ['$$this', 0] } } } },
            0,
         ],
      },
   ],
}

const SORTS = ['recommended', 'price_asc', 'price_desc', 'name']

/**
 * GET /equipment?category=&city=&mode=RENTAL|SALE&q=&promo=true&sort=&page=&limit=
 * `sort`: recommended (newest first, the default), price_asc / price_desc (the
 * card's "from" price), name (A→Z, French). `_id` settles ties, so an item
 * never shows on two pages.
 */
export const listEquipment = catchAsync(async (req: Request, res: Response) => {
   const filter: Record<string, any> = { status: PUBLISHED }
   const category = typeof req.query.category === 'string' ? req.query.category.trim() : ''
   if (category) {
      if (!isValidObjectId(category)) throw new AppError('Category not found', 404)
      // An ObjectId, not the string: the price sort's aggregate does not cast.
      filter.category = new Types.ObjectId(category)
   }
   const city = typeof req.query.city === 'string' ? req.query.city.trim().slice(0, 80) : ''
   const and: Record<string, any>[] = []
   if (city) {
      // Any of its towns, not only the first (2026-12-28).
      const rx = new RegExp(`^\\s*${escapeRx(city)}\\s*$`, 'i')
      and.push({ $or: [{ city: rx }, { 'otherLocations.city': rx }] })
   }
   if (MODES.includes(String(req.query.mode))) filter.mode = String(req.query.mode)
   const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : ''
   if (q) filter.$or = LOCALES.map((l) => ({ [`name.${l}`]: new RegExp(escapeRx(q), 'i') }))
   if (req.query.promo === 'true') and.push(...equipmentOnPromotion())
   if (and.length) filter.$and = and
   const sort = SORTS.includes(String(req.query.sort)) ? String(req.query.sort) : 'recommended'
   const paging = pageOf(req.query)
   // The towns for the filter: of the current mode and category, whatever town or words are chosen.
   const townScope = { status: PUBLISHED, ...(filter.mode ? { mode: filter.mode } : {}), ...(filter.category ? { category: filter.category } : {}) }

   const page = async () => {
      if (sort === 'name') {
         return Equipment.find(filter).collation(BY_NAME).populate('category', 'name').sort({ 'name.fr': 1, _id: 1 }).skip(paging.skip).limit(paging.limit).lean()
      }
      if (sort === 'recommended') {
         return Equipment.find(filter).populate('category', 'name').sort({ createdAt: -1, _id: 1 }).skip(paging.skip).limit(paging.limit).lean()
      }
      // By price: the page's ids in order, then the items themselves.
      const ids = (
         await Equipment.aggregate([
            { $match: filter },
            // On demand (no price) comes last both ways.
            { $addFields: { fromPrice: FROM_PRICE } },
            { $addFields: { onDemand: { $cond: [{ $gt: ['$fromPrice', 0] }, 0, 1] } } },
            { $sort: { onDemand: 1, fromPrice: sort === 'price_asc' ? 1 : -1, _id: 1 } },
            { $skip: paging.skip },
            { $limit: paging.limit },
            { $project: { _id: 1 } },
         ])
      ).map((d) => String(d._id))
      const found = await Equipment.find({ _id: { $in: ids } }).populate('category', 'name').lean()
      return ids.map((id) => found.find((e) => String(e._id) === id)).filter(Boolean)
   }

   const [items, total, firstTowns, otherTowns] = await Promise.all([
      page(),
      Equipment.countDocuments(filter),
      Equipment.distinct('city', townScope),
      Equipment.distinct('otherLocations.city', townScope),
   ])
   return sendResponse(res, 200, 'Equipment', {
      items: presentEquipmentCards(items as any[]),
      ...pageInfo(total, paging),
      // Towns with published equipment of this mode and category, for the filter.
      cities: uniqueNames([...firstTowns, ...otherTowns]).sort((a, b) => a.localeCompare(b, 'fr')),
   })
})

/** GET /equipment/:slug — the page (also by id). Never the owner, the address or the pin. */
export const getEquipment = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const key = String(req.params.slug).toLowerCase().slice(0, 120)
   const item = await Equipment.findOne({
      status: PUBLISHED,
      ...(isValidObjectId(key) ? { $or: [{ _id: key }, { slug: key }] } : { slug: key }),
   })
      .populate('category', 'name')
      .lean()
   if (!item) return next(new AppError('Equipment not found', 404))
   // Under the page (2026-12-15): cards of the same mode, the same category's first.
   const category = (item.category as any)?._id ?? item.category
   const similar = await nearFirst(
      (filter, limit) =>
         Equipment.find(filter).populate('category', 'name').sort({ createdAt: -1, _id: 1 }).limit(limit).lean() as any,
      { status: PUBLISHED, mode: item.mode },
      [category ? { category } : null],
      item._id
   )
   return sendResponse(res, 200, 'Equipment', {
      equipment: presentEquipmentDetail(item),
      similar: presentEquipmentCards(similar),
   })
})

// ------------------------------------------------------ the customer's booking

/** The signed-in customer's order by reference; 404 for anyone else's. */
const ownOrder = async (req: Request) => {
   const order = await Order.findOne({
      reference: String(req.params.reference).toUpperCase().slice(0, 40),
      customer: (req as any).customer._id,
   })
   if (!order) throw new AppError('Order not found', 404)
   return order
}

/** GET /me/orders/:reference/contract — `{ contract }`, null until the booking is paid (or for one that takes none). */
export const myContract = catchAsync(async (req: Request, res: Response) => {
   const order = await ownOrder(req)
   return sendResponse(res, 200, 'OK', { contract: await withIssuer(presentPublicContract(await contractOfOrder(order._id))) })
})

/** POST /me/orders/:reference/contract/sign — `{ name, signature }`; the office is e-mailed. */
export const signMyContract = catchAsync(async (req: Request, res: Response) => {
   const order = await ownOrder(req)
   const contract = await contractOfOrder(order._id)
   if (!contract) throw new AppError('There is no contract to sign yet', 404, 'CONTRACT_NOT_FOUND')
   const signed = await signContract(contract, 'CLIENT', req.body ?? {}, {
      via: 'CUSTOMER',
      ip: req.ip,
      userAgent: req.get('User-Agent'),
   })
   void emailOffice('CONTRACT_SIGNED', order._id)
   return sendResponse(res, 200, 'Contract signed', { contract: await withIssuer(presentPublicContract(signed)) })
})

/** GET /me/orders/:reference/invoices — `{ items }`, newest first, void ones included (marked). */
export const myInvoices = catchAsync(async (req: Request, res: Response) => {
   const order = await ownOrder(req)
   const items = await Invoice.find({ order: order._id }).sort({ issuedAt: -1 }).limit(200).lean()
   return sendResponse(res, 200, 'OK', { items: items.map(presentPublicInvoice) })
})

/** GET /me/orders/:reference/invoices/:number — `{ invoice }`, for printing. */
export const myInvoice = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const order = await ownOrder(req)
   const invoice = await Invoice.findOne({ order: order._id, number: String(req.params.number).toUpperCase().slice(0, 40) }).lean()
   if (!invoice) return next(new AppError('Invoice not found', 404))
   return sendResponse(res, 200, 'OK', { invoice: await withIssuer(presentPublicInvoice(invoice)) })
})

const issueOut = async (req: Request, issue: any) =>
   presentPublicIssue(issue, await Promise.all((issue.photos ?? []).map((p: any) => signedVisaLink(req, p))))

/** GET /me/orders/:reference/issues — `{ items }`, newest first. */
export const myIssues = catchAsync(async (req: Request, res: Response) => {
   const order = await ownOrder(req)
   const issues = await EquipmentIssue.find({ order: order._id }).sort({ createdAt: -1 }).limit(50).lean()
   return sendResponse(res, 200, 'OK', { items: await Promise.all(issues.map((i) => issueOut(req, i))) })
})

export const MAX_ISSUE_PHOTOS = 5
const MAX_ISSUES_PER_ORDER = 20

/**
 * POST /me/orders/:reference/issues — multipart `description` (2000 at most),
 * `replacementRequested` ("true"), `photos` (up to five JPEG, PNG or WEBP,
 * sniffed). While the equipment booking is paid and open. The office is e-mailed.
 */
export const reportIssue = catchAsync(async (req: Request, res: Response) => {
   const files = ((req as any).files as Express.Multer.File[] | undefined) ?? []
   const description = cleanText(req.body?.description, 4000)
   if (!description) throw new AppError('Décrivez le problème.', 400, 'DESCRIPTION_REQUIRED')
   if (description.length > 2000) throw new AppError('La description est limitée à 2000 caractères.', 400, 'DESCRIPTION_TOO_LONG')
   if (files.length > MAX_ISSUE_PHOTOS) throw new AppError(`${MAX_ISSUE_PHOTOS} photos au plus.`, 400, 'TOO_MANY_PHOTOS')
   const order = await ownOrder(req)
   if (!canReportIssue(order)) {
      throw new AppError(
         'Un problème se signale pendant une réservation d’équipement payée et en cours.',
         409,
         'ISSUE_NOT_ALLOWED'
      )
   }
   if ((await EquipmentIssue.countDocuments({ order: order._id })) >= MAX_ISSUES_PER_ORDER) {
      throw new AppError('Trop de signalements sur cette réservation : appelez l’agence.', 409, 'TOO_MANY_ISSUES')
   }
   const sniffed = sniffAll(files)
   if (sniffed.some((f) => !f.mimeType.startsWith('image/'))) {
      throw new AppError('Les photos doivent être des images JPEG, PNG ou WEBP.', 400, 'FILE_TYPE_NOT_ALLOWED')
   }
   const stored = await storeVisaFiles(
      order.reference,
      sniffed.map((f) => ({ ...f, kind: 'PHOTO' })),
      'CUSTOMER',
      `orders/${order.reference.toLowerCase()}/issues`
   )
   const replacementRequested = req.body?.replacementRequested === true || req.body?.replacementRequested === 'true'
   let issue
   try {
      issue = await EquipmentIssue.create({
         order: order._id,
         equipment: equipmentLineOf(order)!.listingId,
         customer: order.customer,
         description,
         photos: stored.map((d) => ({ fileName: d.fileName, storageKey: d.storageKey, mimeType: d.mimeType, size: d.size })),
         replacementRequested,
         status: 'OPEN',
         timeline: [{ at: new Date(), event: 'REPORTED', actor: 'CUSTOMER' }],
      })
   } catch (err) {
      await removeStored(stored.map((d) => d.storageKey))
      throw err
   }
   // On the order's timeline (office side) too: what the office e-mail quotes.
   await Order.updateOne(
      { _id: order._id },
      {
         $push: {
            timeline: {
               at: new Date(),
               event: 'EQUIPMENT_ISSUE_REPORTED',
               detail: `${description.slice(0, 300)}${replacementRequested ? ' — replacement requested' : ''}${stored.length ? ` (${stored.length} photo(s))` : ''}`,
               actorEmail: 'customer',
            },
         },
      }
   )
   void emailOffice('ISSUE', order._id)
   return sendResponse(res, 201, 'Problem reported', { issue: await issueOut(req, issue) })
})
