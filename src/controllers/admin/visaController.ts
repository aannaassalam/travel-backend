import { NextFunction, Request, Response } from 'express'
import { isValidObjectId, Model } from 'mongoose'

import { AUDIT_ACTIONS } from '../../constants/admin.constants'
import { LOCALES } from '../../constants/domain.constants'
import {
   presentCountry,
   presentPersonType,
   presentVisaApplication,
   presentVisaRow,
   presentVisaType,
} from '../../dto/admin/visa.dto'
import { NOTIFICATION_EVENTS } from '../../model/enquiryModel'
import { Order } from '../../model/orderModel'
import { Localized, localizedMatch, parseLocalized, parseMoney } from '../../model/shared.schema'
import {
   CLOSED_VISA_STATUSES,
   countryBlockers,
   IVisaCountry,
   VISA_DOCUMENT_KINDS,
   VISA_ENTRIES,
   VISA_STATUS,
   VisaApplication,
   VisaCountry,
   VisaPersonType,
   VisaType,
} from '../../model/visaModel'
import { createDoc, deleteDoc, paginate, sortBy, updateDoc } from '../../services/adminCrud.service'
import { recordAudit } from '../../services/auditLog.service'
import {
   applyMove,
   applyPayment,
   cleanText,
   MAX_VISA_FILES,
   removeStored,
   signedVisaLink,
   sniffAll,
   storeVisaFiles,
   VISA_LINK_SECONDS,
} from '../../services/visa.service'
import { notifyVisa } from '../../services/visaNotify.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { sendResponse } from '../../utils/response'

/**
 * E-Visa, the office's side. Configuration (types, person types, countries
 * with their towns and offers) is inventory; applications are operations,
 * moved only through allow-listed transitions (services/visa.service). Every
 * write is audited.
 */

const notFound = (what: string) => new AppError(`${what} not found`, 404)
const actor = (req: Request) => (req as any).admin?.email ?? 'office'

// ------------------------------------------------------------ input checks

const localizedIn = (raw: unknown, label: string, max: number, frRequired = false): Localized => {
   const out = parseLocalized(raw, label, max)
   if (frRequired && !out.fr) throw new AppError(`${label}: the French text is required`, 400)
   return out
}

const whole = (raw: unknown, label: string, min: number, max: number) => {
   const n = Number(raw)
   if (raw === '' || raw === null || !Number.isInteger(n) || n < min || n > max) {
      throw new AppError(`${label} must be a whole number from ${min} to ${max}`, 400)
   }
   return n
}

const sortOrder = (raw: unknown) => {
   const n = raw === '' || raw === null ? NaN : Number(raw)
   if (!Number.isFinite(n)) throw new AppError('The order must be a number', 400)
   return n
}

const searchRx = (v: unknown) => {
   const term = cleanText(v, 80)
   return term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : undefined
}

const anId = (raw: unknown) => (raw && isValidObjectId(String(raw)) ? String(raw) : undefined)

// ================================================== visa types, person types

/** A list entry's shared fields; only what the body carries is checked. */
const listEntry = (raw: any, creating: boolean, extra: (body: Record<string, any>) => void) => {
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 120, true)
   if (raw.description !== undefined) body.description = localizedIn(raw.description, 'Description', 2000)
   if (raw.sortOrder !== undefined) body.sortOrder = sortOrder(raw.sortOrder)
   if (raw.isActive !== undefined) body.isActive = Boolean(raw.isActive)
   extra(body)
   return body
}

const typeInput = (raw: any, creating: boolean) => listEntry(raw ?? {}, creating, () => undefined)
const personTypeInput = (raw: any, creating: boolean) =>
   listEntry(raw ?? {}, creating, (body) => {
      if (raw?.extraDocuments !== undefined) body.extraDocuments = localizedIn(raw.extraDocuments, 'Extra documents', 2000)
      if (raw?.isMinor !== undefined) body.isMinor = Boolean(raw.isMinor)
   })

/** How many countries (offers) and applications name each type. */
const typeUsage = async () => {
   const [offers, apps] = await Promise.all([
      VisaCountry.aggregate([{ $unwind: '$offers' }, { $group: { _id: '$offers.visaType', n: { $sum: 1 } } }]),
      VisaApplication.aggregate([{ $group: { _id: '$visaType', n: { $sum: 1 } } }]),
   ])
   const out = new Map<string, number>()
   for (const r of [...offers, ...apps]) out.set(String(r._id), (out.get(String(r._id)) ?? 0) + r.n)
   return out
}

const personTypeUsage = async () => {
   const rows = await VisaApplication.aggregate([{ $group: { _id: '$personType', n: { $sum: 1 } } }])
   return new Map(rows.map((r: any) => [String(r._id), r.n as number]))
}

const listOf = (model: Model<any>, present: (d: any, usage: number) => unknown, usage: () => Promise<Map<string, number>>) =>
   catchAsync(async (_req: Request, res: Response) => {
      const [items, used] = await Promise.all([model.find().sort({ sortOrder: 1, 'name.fr': 1 }).limit(500), usage()])
      return sendResponse(res, 200, 'OK', { items: items.map((d: any) => present(d, used.get(String(d._id)) ?? 0)) })
   })

/** 409 while something still uses it: deactivate it instead. */
const refuseInUse = (count: number, what: string) => {
   if (count) {
      throw new AppError(`${count} visa offer(s) or application(s) use this ${what}. Deactivate it instead.`, 409, 'IN_USE')
   }
}

export const listTypes = listOf(VisaType, presentVisaType, typeUsage)

export const createType = catchAsync(async (req: Request, res: Response) => {
   const type = await createDoc(req, VisaType, typeInput(req.body, true), { entityType: 'VisaType' })
   return sendResponse(res, 201, 'Visa type added', { type: presentVisaType(type) })
})

export const updateType = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!anId(req.params.id)) return next(notFound('Visa type'))
   const type = await updateDoc(req, VisaType, req.params.id, typeInput(req.body, false), { entityType: 'VisaType' })
   return sendResponse(res, 200, 'Visa type saved', { type: presentVisaType(type) })
})

export const deleteType = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!anId(req.params.id)) return next(notFound('Visa type'))
   const id = req.params.id
   refuseInUse(
      (await VisaCountry.countDocuments({ 'offers.visaType': id })) + (await VisaApplication.countDocuments({ visaType: id })),
      'visa type'
   )
   await deleteDoc(req, VisaType, { _id: id }, { entityType: 'VisaType' })
   return sendResponse(res, 200, 'Visa type deleted', {})
})

export const listPersonTypes = listOf(VisaPersonType, presentPersonType, personTypeUsage)

export const createPersonType = catchAsync(async (req: Request, res: Response) => {
   const personType = await createDoc(req, VisaPersonType, personTypeInput(req.body, true), { entityType: 'VisaPersonType' })
   return sendResponse(res, 201, 'Person type added', { personType: presentPersonType(personType) })
})

export const updatePersonType = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!anId(req.params.id)) return next(notFound('Person type'))
   const personType = await updateDoc(req, VisaPersonType, req.params.id, personTypeInput(req.body, false), {
      entityType: 'VisaPersonType',
   })
   return sendResponse(res, 200, 'Person type saved', { personType: presentPersonType(personType) })
})

export const deletePersonType = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!anId(req.params.id)) return next(notFound('Person type'))
   refuseInUse(await VisaApplication.countDocuments({ personType: req.params.id }), 'person type')
   await deleteDoc(req, VisaPersonType, { _id: req.params.id }, { entityType: 'VisaPersonType' })
   return sendResponse(res, 200, 'Person type deleted', {})
})

// =============================================================== countries

/** Towns as sent, a full replacement; an existing town keeps its id. */
const parseTowns = (raw: unknown) => {
   if (!Array.isArray(raw) || raw.length > 100) throw new AppError('Towns: a list of 100 at most', 400)
   return raw.map((t: any, i) => ({
      ...(anId(t?.id) ? { _id: String(t.id) } : {}),
      name: localizedIn(t?.name, `Town ${i + 1}`, 120, true),
      isActive: t?.isActive === undefined ? true : Boolean(t.isActive),
   }))
}

/** Offers as sent, a full replacement: a visa type from the list, a service fee above 0 FC. */
const parseOffers = async (raw: unknown) => {
   if (!Array.isArray(raw) || raw.length > 30) throw new AppError('Visa offers: a list of 30 at most', 400)
   const typeIds = [...new Set(raw.map((o: any) => String(o?.visaType ?? '')))]
   if (typeIds.some((id) => !isValidObjectId(id)) || (await VisaType.countDocuments({ _id: { $in: typeIds } })) !== typeIds.length) {
      throw new AppError('Visa offers: choose each visa type from the list', 400)
   }
   return raw.map((o: any, i) => {
      const label = `Offer ${i + 1}`
      const serviceFee = parseMoney(o?.serviceFee)
      if (!(serviceFee?.CDF > 0)) throw new AppError(`${label}: the service fee must be more than 0 FC`, 400)
      const embassyFee = parseMoney(o?.embassyFee)
      if ((embassyFee?.CDF ?? 0) < 0) throw new AppError(`${label}: the embassy fee cannot be below 0 FC`, 400)
      const entries = o?.entries ?? 'SINGLE'
      if (!(VISA_ENTRIES as readonly string[]).includes(entries)) throw new AppError(`${label}: entries must be SINGLE or MULTIPLE`, 400)
      return {
         ...(anId(o?.id) ? { _id: String(o.id) } : {}),
         visaType: String(o.visaType),
         serviceFee,
         embassyFee: { CDF: embassyFee?.CDF ?? 0 },
         processingDays: whole(o?.processingDays, `${label}: processing days`, 0, 365),
         validityDays:
            o?.validityDays === undefined || o?.validityDays === null || o?.validityDays === ''
               ? undefined
               : whole(o.validityDays, `${label}: validity days`, 1, 3650),
         entries,
         requiredDocuments: localizedIn(o?.requiredDocuments, `${label}: required documents`, 4000),
         isActive: o?.isActive === undefined ? true : Boolean(o.isActive),
      }
   })
}

/** What the body may set: never isActive (publish / deactivate). Only what it carries is checked. */
const countryInput = async (raw: any, creating: boolean) => {
   const body: Record<string, any> = {}
   if (creating || raw.code !== undefined) {
      const code = cleanText(raw.code, 3).toUpperCase()
      if (!/^[A-Z]{2}$/.test(code)) throw new AppError('Code: the two-letter ISO country code (FR, BE, ZA…)', 400)
      body.code = code
   }
   if (creating || raw.name !== undefined) body.name = localizedIn(raw.name, 'Name', 120, true)
   if (raw.notes !== undefined) body.notes = localizedIn(raw.notes, 'Notes', 6000)
   if (raw.passportValidityMonths !== undefined) {
      body.passportValidityMonths = whole(raw.passportValidityMonths, 'Passport validity (months)', 0, 60)
   }
   if (raw.sortOrder !== undefined) body.sortOrder = sortOrder(raw.sortOrder)
   if (raw.towns !== undefined) body.towns = parseTowns(raw.towns)
   if (raw.offers !== undefined) body.offers = await parseOffers(raw.offers)
   return body
}

const applicationCounts = async (ids: unknown[]) => {
   const rows = await VisaApplication.aggregate([{ $match: { country: { $in: ids } } }, { $group: { _id: '$country', n: { $sum: 1 } } }])
   return new Map(rows.map((r: any) => [String(r._id), r.n as number]))
}

const findCountry = (id: string) =>
   anId(id) ? VisaCountry.findById(id).populate('offers.visaType', 'name') : Promise.resolve(null)

/** Read again with its types' names, and how many applications it has. */
const countryOut = async (id: unknown) => {
   const c = await findCountry(String(id))
   return presentCountry(c, (await applicationCounts([c._id])).get(String(c._id)) ?? 0)
}

export const listCountries = catchAsync(async (req: Request, res: Response) => {
   const filter: Record<string, any> = {}
   if (req.query.active === 'true') filter.isActive = true
   if (req.query.active === 'false') filter.isActive = false
   const rx = searchRx(req.query.q)
   if (rx) filter.$or = [{ code: rx }, ...LOCALES.map((l) => ({ [`name.${l}`]: rx }))]
   const { items, ...paging } = await paginate<IVisaCountry>(VisaCountry, filter, req, {
      populate: 'offers.visaType',
      ...sortBy(req.query.sort, { code: 'code', name: 'name.fr', order: 'sortOrder', active: 'isActive', updated: 'updatedAt' }),
   })
   const counts = await applicationCounts(items.map((c) => c._id))
   return sendResponse(res, 200, 'OK', {
      items: items.map((c) => presentCountry(c, counts.get(String(c._id)) ?? 0)),
      ...paging,
   })
})

export const getCountry = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!(await findCountry(req.params.id))) return next(notFound('Country'))
   return sendResponse(res, 200, 'OK', { country: await countryOut(req.params.id) })
})

export const createCountry = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const body = await countryInput(req.body ?? {}, true)
   if (await VisaCountry.exists({ code: body.code })) {
      return next(new AppError(`${body.code} is already in the list`, 409, 'DUPLICATE_CODE'))
   }
   const country = await createDoc<IVisaCountry>(req, VisaCountry, body, { entityType: 'VisaCountry' })
   return sendResponse(res, 201, 'Country created', { country: await countryOut(country._id) })
})

export const updateCountry = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const current = anId(req.params.id) ? await VisaCountry.findById(req.params.id) : null
   if (!current) return next(notFound('Country'))
   const body = await countryInput(req.body ?? {}, false)
   if (body.code && (await VisaCountry.exists({ code: body.code, _id: { $ne: req.params.id } }))) {
      return next(new AppError(`${body.code} is already in the list`, 409, 'DUPLICATE_CODE'))
   }
   // Taken off the website when the edit leaves it nothing to apply for.
   const after = { name: body.name ?? current.name, towns: body.towns ?? current.towns, offers: body.offers ?? current.offers }
   if (current.isActive && countryBlockers(after).length) body.isActive = false
   await updateDoc<IVisaCountry>(req, VisaCountry, req.params.id, body, { entityType: 'VisaCountry' })
   return sendResponse(res, 200, body.isActive === false ? 'Country saved and taken off the website' : 'Country saved', {
      country: await countryOut(req.params.id),
   })
})

/** On the website: the same blockers the form shows, checked here. */
export const publishCountry = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const country = anId(req.params.id) ? await VisaCountry.findById(req.params.id) : null
   if (!country) return next(notFound('Country'))
   const blockers = country.publishBlockers()
   if (blockers.length) return next(new AppError(`Cannot publish: ${blockers.join('; ')}`, 400, 'PUBLISH_BLOCKED'))
   await updateDoc(req, VisaCountry, req.params.id, { isActive: true }, { entityType: 'VisaCountry' })
   return sendResponse(res, 200, 'Country published', { country: await countryOut(req.params.id) })
})

export const deactivateCountry = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!anId(req.params.id)) return next(notFound('Country'))
   await updateDoc(req, VisaCountry, req.params.id, { isActive: false }, { entityType: 'VisaCountry' })
   return sendResponse(res, 200, 'Country deactivated', { country: await countryOut(req.params.id) })
})

/** For good, and only while no application names it: those keep pointing at it. */
export const deleteCountry = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!anId(req.params.id)) return next(notFound('Country'))
   const used = await VisaApplication.countDocuments({ country: req.params.id })
   if (used) {
      return next(
         new AppError(`${used} application(s) are for this country: deactivate it instead.`, 409, 'IN_USE')
      )
   }
   await deleteDoc(req, VisaCountry, { _id: req.params.id }, { entityType: 'VisaCountry' })
   return sendResponse(res, 200, 'Country deleted', {})
})

// ============================================================ applications

const OPEN = { $nin: CLOSED_VISA_STATUSES }

export const VISA_QUEUES: Record<string, () => Record<string, any>> = {
   new: () => ({ status: VISA_STATUS.SUBMITTED }),
   'in-review': () => ({ status: VISA_STATUS.IN_REVIEW }),
   'info-requested': () => ({ status: VISA_STATUS.INFO_REQUESTED }),
   'awaiting-payment': () => ({ status: OPEN, paymentStatus: 'UNPAID' }),
   lodged: () => ({ status: { $in: [VISA_STATUS.LODGED, VISA_STATUS.APPOINTMENT] } }),
   decided: () => ({ status: { $in: [VISA_STATUS.APPROVED, VISA_STATUS.REFUSED] } }),
   completed: () => ({ status: VISA_STATUS.COMPLETED }),
   cancelled: () => ({ status: VISA_STATUS.CANCELLED }),
   all: () => ({}),
}

export const listApplications = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const queue = String(req.query.queue || 'all')
   const build = Object.hasOwn(VISA_QUEUES, queue) ? VISA_QUEUES[queue] : undefined
   if (!build) return next(new AppError(`Unknown queue: ${queue}`, 400))
   const filter: Record<string, any> = build()
   // The reference, the traveller's name, the customer's phone (a local "0 81…" too).
   const q = cleanText(req.query.q, 80)
   const rx = searchRx(q)
   if (rx) {
      const phones = [rx]
      if (/^0\d+$/.test(q)) phones.push(searchRx(`+243${q.slice(1)}`)!)
      filter.$or = [
         { reference: rx },
         { firstName: rx },
         { lastName: rx },
         { contactName: rx },
         ...phones.map((phone) => ({ phone })),
         ...localizedMatch('countryName', rx),
      ]
   }
   const { items, ...paging } = await paginate(VisaApplication, filter, req, {
      sort: { _id: -1 },
      ...sortBy(req.query.sort, {
         reference: 'reference',
         traveller: ['lastName', 'firstName'],
         country: 'countryCode',
         status: 'status',
         payment: 'paymentStatus',
         departure: 'departureDate',
         created: 'createdAt',
      }),
      populate: 'customer',
   })
   return sendResponse(res, 200, 'OK', { items: items.map(presentVisaRow), ...paging })
})

export const queueCounts = catchAsync(async (_req: Request, res: Response) => {
   const entries = await Promise.all(
      Object.entries(VISA_QUEUES).map(async ([key, build]) => [key, await VisaApplication.countDocuments(build())])
   )
   return sendResponse(res, 200, 'OK', Object.fromEntries(entries))
})

const loadApplication = async (id: string, withPassport = true) => {
   if (!anId(id)) throw notFound('Application')
   const query = VisaApplication.findById(id)
   const app = await (withPassport ? query.select('+passportNumber') : query)
   if (!app) throw notFound('Application')
   return app
}

/** The detail, with the customer read alongside and the order behind a booking reference. */
const detailOf = async (app: any) => {
   await app.populate('customer', 'firstName lastName phone email')
   const order = app.bookingReference
      ? await Order.findOne({ reference: app.bookingReference, customer: app.customer?._id ?? app.customer }).select('_id')
      : null
   return presentVisaApplication(app, order ? String(order._id) : undefined)
}

export const getApplication = catchAsync(async (req: Request, res: Response) => {
   return sendResponse(res, 200, 'OK', { application: await detailOf(await loadApplication(req.params.id)) })
})

const audit = (req: Request, app: any, before: unknown, reason?: string) =>
   recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: 'VisaApplication',
      entityId: String(app._id),
      before,
      after: app.toObject(),
      reason,
   })

/** POST /visa/applications/:id/transition — allow-listed moves only (services/visa.service applyMove). */
export const transitionApplication = catchAsync(async (req: Request, res: Response) => {
   const app = await loadApplication(req.params.id)
   const before = app.toObject()
   const message = applyMove(app, req.body ?? {}, actor(req))
   await app.save()
   await audit(req, app, before, app.timeline[app.timeline.length - 1]?.reason)
   if (message) void notifyVisa(message.event, app._id, { sms: message.sms })
   return sendResponse(res, 200, `Application ${app.status.toLowerCase().replace(/_/g, ' ')}`, {
      application: await detailOf(app),
   })
})

/** POST /visa/applications/:id/payment — the service fee paid at the office. A second click changes nothing. */
export const confirmPayment = catchAsync(async (req: Request, res: Response) => {
   const app = await loadApplication(req.params.id)
   const before = app.toObject()
   const note = cleanText(req.body?.reason ?? req.body?.note, 500) || undefined
   if (!applyPayment(app, actor(req), note)) {
      return sendResponse(res, 200, 'Payment already recorded', { application: await detailOf(app) })
   }
   await app.save()
   await audit(req, app, before, note)
   void notifyVisa(NOTIFICATION_EVENTS.VISA_PAYMENT_RECEIVED, app._id)
   return sendResponse(res, 200, 'Payment recorded', { application: await detailOf(app) })
})

/** POST /visa/applications/:id/documents — the office attaches files (`files` + `kinds` JSON list, or one `kind`). */
export const attachDocuments = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const files = ((req as any).files as Express.Multer.File[] | undefined) ?? []
   if (!files.length) return next(new AppError('Choose a file to attach', 400, 'FILE_REQUIRED'))
   if (files.length > MAX_VISA_FILES) return next(new AppError(`Attach at most ${MAX_VISA_FILES} files at a time`, 400))
   let kinds: unknown[]
   if (req.body?.kinds !== undefined) {
      try {
         kinds = JSON.parse(String(req.body.kinds))
      } catch {
         return next(new AppError('kinds must be a JSON list', 400, 'INVALID_KINDS'))
      }
      if (!Array.isArray(kinds) || kinds.length !== files.length) {
         return next(new AppError('kinds must name one kind per file, in order', 400, 'INVALID_KINDS'))
      }
   } else {
      kinds = files.map(() => req.body?.kind)
   }
   if (kinds.some((k) => !(VISA_DOCUMENT_KINDS as readonly unknown[]).includes(k))) {
      return next(new AppError(`kind must be one of ${VISA_DOCUMENT_KINDS.join(', ')}`, 400, 'INVALID_KINDS'))
   }
   const app = await loadApplication(req.params.id)
   if (app.status === VISA_STATUS.CANCELLED) {
      return next(new AppError('A cancelled application takes no documents', 409, 'VISA_CLOSED'))
   }
   const sniffed = sniffAll(files).map((f, i) => ({ ...f, kind: String(kinds[i]) }))
   const before = app.toObject()
   const stored = await storeVisaFiles(app.reference, sniffed, actor(req))
   try {
      for (const d of stored) app.documents.push(d)
      app.timeline.push({
         at: new Date(),
         event: 'OFFICE_DOCUMENTS_ADDED',
         detail: stored.map((d) => `${d.kind} — ${d.fileName}`).join(', '),
         actorEmail: actor(req),
      })
      await app.save()
   } catch (err) {
      await removeStored(stored.map((d) => d.storageKey))
      throw err
   }
   await audit(req, app, before)
   return sendResponse(res, 200, files.length === 1 ? 'Document attached' : `${files.length} documents attached`, {
      application: await detailOf(app),
   })
})

/** DELETE /visa/applications/:id/documents/:docId — a file the office attached, taken back; refused once completed. */
export const removeDocument = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const app = await loadApplication(req.params.id)
   const doc = app.documents.find((d) => String(d._id) === String(req.params.docId))
   if (!doc) return next(new AppError('Document not found', 404))
   if (doc.uploadedBy === 'CUSTOMER') {
      return next(new AppError('A file the customer sent cannot be removed here', 409, 'CUSTOMER_DOCUMENT'))
   }
   if (app.status === VISA_STATUS.COMPLETED) {
      return next(new AppError('Documents on a completed application cannot be removed', 409, 'VISA_CLOSED'))
   }
   const before = app.toObject()
   const { storageKey, kind, fileName } = doc
   app.documents.pull(doc._id)
   const reason = cleanText(req.body?.reason, 500) || undefined
   app.timeline.push({ at: new Date(), event: 'DOCUMENT_REMOVED', detail: `${kind} — ${fileName}`, reason, actorEmail: actor(req) })
   await app.save()
   await removeStored([storageKey])
   await audit(req, app, before, reason)
   return sendResponse(res, 200, 'Document removed', { application: await detailOf(app) })
})

/** POST /visa/applications/:id/documents/:docId/link — 15 minutes, audited. */
export const documentLink = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const app = await loadApplication(req.params.id, false)
   const doc = app.documents.find((d) => String(d._id) === String(req.params.docId))
   if (!doc?.storageKey) return next(new AppError('Document not found', 404))
   await recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: 'VisaApplication',
      entityId: String(app._id),
      reason: `signed download link issued: ${doc.kind} — ${doc.fileName}`,
   })
   return sendResponse(res, 200, 'Link generated', {
      url: await signedVisaLink(req, doc),
      fileName: doc.fileName,
      expiresInSeconds: VISA_LINK_SECONDS,
   })
})

/** POST /visa/applications/:id/notes — never shown to the customer. As a booking's: the note box, kept whole. */
export const addNote = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (typeof req.body?.note !== 'string') return next(new AppError('note must be text', 400))
   const note = req.body.note.replace(/\0/g, '').slice(0, 4000)
   const app = await loadApplication(req.params.id)
   const before = app.toObject()
   app.internalNotes = note
   app.timeline.push({ at: new Date(), event: 'NOTE_ADDED', detail: note.slice(0, 500), actorEmail: actor(req) })
   await app.save()
   await audit(req, app, before)
   return sendResponse(res, 200, 'Note saved', { application: await detailOf(app) })
})

/** POST /visa/applications/:id/unmask-passport — orders:write (at the route); a logged sensitive read. */
export const unmaskPassport = catchAsync(async (req: Request, res: Response) => {
   const app = await loadApplication(req.params.id)
   await recordAudit(req, {
      action: AUDIT_ACTIONS.PASSPORT_UNMASKED,
      entityType: 'VisaApplication',
      entityId: String(app._id),
      reason: 'Passport number viewed',
   })
   return sendResponse(res, 200, 'Passport number revealed', { passportNumber: app.passportNumber ?? null })
})
