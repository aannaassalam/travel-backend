import { NextFunction, Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'

import { CURRENCIES, customerLocale, knownLocale } from '../../constants/domain.constants'
import {
   presentCatalogueCountry,
   presentPersonType,
   presentPublicApplication,
   VISA_CONSENT,
} from '../../dto/public/visa.dto'
import { NOTIFICATION_EVENTS } from '../../model/enquiryModel'
import { Order } from '../../model/orderModel'
import { baseAmount, resolveLocalized, toLocalized } from '../../model/shared.schema'
import {
   CUSTOMER_DOCUMENT_KINDS,
   CUSTOMER_EDITABLE_STATUSES,
   VISA_STATUS,
   VisaApplication,
   VisaCountry,
   VisaPersonType,
   VisaType,
} from '../../model/visaModel'
import { PricedItem, settle } from '../../services/orders/pricing.service'
import { inAllCurrencies } from '../../services/fx.service'
import {
   checkAge,
   checkPassportValidity,
   checkTripDates,
   cleanText,
   freshVisaReference,
   isRush,
   MAX_VISA_FILES,
   parseDay,
   removeStored,
   signedVisaLink,
   sniffAll,
   storeVisaFiles,
   VISA_LINK_SECONDS,
} from '../../services/visa.service'
import { emailOfficeVisa, notifyVisa } from '../../services/visaNotify.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { textOut } from '../../utils/clientContent'
import { sendResponse } from '../../utils/response'

/**
 * E-Visa, the customer's side: the catalogue (no sign-in), and their own
 * applications (signed in: a passport is involved). What the client is
 * trusted with: which country, town, visa and person type, the trip and the
 * traveller. Never the fee, the status or whether the choices are on offer.
 */

// ----------------------------------------------------------- GET /visa/catalogue

export const getVisaCatalogue = catchAsync(async (_req: Request, res: Response) => {
   const [countries, personTypes] = await Promise.all([
      VisaCountry.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).populate('offers.visaType').limit(300),
      VisaPersonType.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).limit(100),
   ])
   return sendResponse(res, 200, 'OK', {
      countries: countries.map(presentCatalogueCountry).filter(Boolean),
      personTypes: personTypes.map(presentPersonType),
      /** The sentence the customer ticks, as stored with the application. */
      consent: textOut(VISA_CONSENT),
   })
})

// ------------------------------------------------------ the customer's own

const me = (req: Request) => (req as any).customer

/** Their own application by reference, else a 404 — whether or not someone else's exists. */
const ownApplication = async (req: Request, withPassport = false) => {
   const query = VisaApplication.findOne({
      reference: cleanText(req.params.reference, 20).toUpperCase(),
      customer: me(req)._id,
   })
   const app = await (withPassport ? query.select('+passportNumber') : query)
   if (!app) throw new AppError('Application not found', 404, 'NOT_FOUND')
   return app
}

export const myVisaApplications = catchAsync(async (req: Request, res: Response) => {
   const apps = await VisaApplication.find({ customer: me(req)._id })
      .sort({ _id: -1 })
      .limit(100)
      .select('+passportNumber')
   return sendResponse(res, 200, 'OK', { items: apps.map(presentPublicApplication) })
})

export const getMyVisaApplication = catchAsync(async (req: Request, res: Response) => {
   return sendResponse(res, 200, 'OK', { application: presentPublicApplication(await ownApplication(req, true)) })
})

// ------------------------------------------------ POST /me/visa-applications

const EMAIL_RX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

const required = (body: any, field: string, label: string, max: number) => {
   const v = cleanText(body?.[field], max + 1)
   if (!v) throw new AppError(`${label} is required`, 400, 'FIELD_REQUIRED')
   if (v.length > max) throw new AppError(`${label} is limited to ${max} characters`, 400, 'FIELD_TOO_LONG')
   return v
}

const dayField = (body: any, field: string, label: string) => {
   const d = parseDay(body?.[field])
   if (!d) throw new AppError(`${label}: give a date as YYYY-MM-DD`, 400, 'INVALID_DATE')
   return d
}

/** Each uploaded box's single file, by field name. */
const filesOf = (req: Request) => ((req as any).files ?? {}) as Record<string, Express.Multer.File[]>

/**
 * POST /me/visa-applications (multipart/form-data). One traveller per
 * application; `Idempotency-Key` makes a retried submit return the first
 * application instead of a second one.
 */
export const createVisaApplication = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const key = cleanText(req.header('Idempotency-Key'), 200)
   if (!key) return next(new AppError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED'))
   const customer = me(req)

   const replay = await VisaApplication.findOne({ idempotencyKey: key }).select('+passportNumber')
   if (replay) {
      // A key is a replay only for the customer who spent it.
      if (String(replay.customer) !== String(customer._id)) {
         return next(new AppError('Idempotency key already used', 409, 'IDEMPOTENCY_KEY_USED'))
      }
      return sendResponse(res, 200, 'Application already submitted', { application: presentPublicApplication(replay) })
   }

   const body = req.body ?? {}
   if (body.acceptedTerms !== 'true') {
      return next(new AppError('Accept the terms of the service fee to submit', 400, 'TERMS_REQUIRED'))
   }

   // --- the traveller, as in the passport
   const firstName = required(body, 'firstName', 'First name', 80)
   const lastName = required(body, 'lastName', 'Last name', 80)
   const dateOfBirth = dayField(body, 'dateOfBirth', 'Date of birth')
   const nationality = cleanText(body.nationality, 3).toUpperCase()
   if (!/^[A-Z]{2}$/.test(nationality)) {
      return next(new AppError('Nationality: a two-letter country code', 400, 'INVALID_NATIONALITY'))
   }
   const passportNumber = cleanText(body.passportNumber, 40).replace(/[\s-]/g, '').toUpperCase()
   if (!/^[A-Z0-9]{5,20}$/.test(passportNumber)) {
      return next(new AppError('Passport number: 5 to 20 letters and digits', 400, 'INVALID_PASSPORT_NUMBER'))
   }
   const passportExpiry = dayField(body, 'passportExpiry', 'Passport expiry date')
   if (dateOfBirth > new Date() || dateOfBirth.getUTCFullYear() < 1900) {
      return next(new AppError('The date of birth is not valid', 400, 'INVALID_DATE'))
   }

   // --- the trip
   const trip = {
      departureDate: dayField(body, 'departureDate', 'Departure date'),
      returnDate: dayField(body, 'returnDate', 'Return date'),
      stayFrom: dayField(body, 'stayFrom', 'Start of stay'),
      stayTo: dayField(body, 'stayTo', 'End of stay'),
   }
   checkTripDates(trip)
   const purpose = required(body, 'purpose', 'Reason for travel', 500)
   const stayAddress = required(body, 'stayAddress', 'Address during the stay', 300)
   if (!['true', 'false'].includes(body.invitationLetter)) {
      return next(new AppError('Say whether a letter of invitation is available', 400, 'FIELD_REQUIRED'))
   }
   const invitationLetter = body.invitationLetter === 'true'
   const email = cleanText(body.email, 201).toLowerCase()
   if (email && (email.length > 200 || !EMAIL_RX.test(email))) {
      return next(new AppError('That email address is not valid', 400, 'INVALID_EMAIL'))
   }
   const currency = cleanText(body.currency, 3).toUpperCase() || 'CDF'
   if (!(CURRENCIES as readonly string[]).includes(currency)) {
      return next(new AppError('Currency must be CDF, USD or EUR', 400, 'CURRENCY_UNSUPPORTED'))
   }
   const served = knownLocale(body.locale)

   // --- the choices: active, and belonging together
   const unavailable = new AppError(
      'That country, town, visa type or person type is not available. Reload the page and choose again.',
      400,
      'CHOICE_UNAVAILABLE'
   )
   const ids = ['countryId', 'townId', 'offerId', 'personTypeId'].map((f) => cleanText(body[f], 24))
   if (!ids.every((id) => isValidObjectId(id))) return next(unavailable)
   const [countryId, townId, offerId, personTypeId] = ids
   const [country, personType] = await Promise.all([
      VisaCountry.findOne({ _id: countryId, isActive: true }),
      VisaPersonType.findOne({ _id: personTypeId, isActive: true }),
   ])
   const town = country?.towns.find((t) => String(t._id) === townId && t.isActive)
   const offer = country?.offers.find((o) => String(o._id) === offerId && o.isActive)
   const visaType = offer ? await VisaType.findOne({ _id: offer.visaType, isActive: true }) : null
   if (!country || !town || !offer || !visaType || !personType) return next(unavailable)

   checkPassportValidity(passportExpiry, trip.stayTo, country.passportValidityMonths ?? 0)
   const minor = checkAge(dateOfBirth, trip.departureDate, personType.isMinor)

   // --- the files: the passport required, the invitation only with a letter; each sniffed
   const boxes = filesOf(req)
   if (!boxes.passport?.length) return next(new AppError('Attach the passport', 400, 'PASSPORT_REQUIRED'))
   if (boxes.invitation?.length && !invitationLetter) {
      return next(new AppError('An invitation file is only taken with a letter of invitation', 400, 'INVITATION_NOT_EXPECTED'))
   }
   const sniffed = (['passport', 'hotel', 'invitation', 'photo'] as const).flatMap((box) =>
      sniffAll(boxes[box] ?? []).map((f) => ({ ...f, kind: box.toUpperCase() }))
   )

   // --- a Flexi booking for the trip: one of theirs
   const bookingReference = cleanText(body.bookingReference, 41).toUpperCase() || undefined
   if (bookingReference && (bookingReference.length > 40 || !(await Order.exists({ reference: bookingReference, customer: customer._id })))) {
      return next(new AppError('That booking reference is not one of your bookings', 400, 'BOOKING_NOT_FOUND'))
   }

   // --- the money, as an order settles it: the francs, and the currency chosen at today's rate
   const fee = baseAmount(offer.serviceFee)
   const { chargedCurrency, chargedTotal, fxRate } = settle(
      [{ lineTotal: fee, lineTotalByCurrency: inAllCurrencies(fee) } as PricedItem],
      currency
   )

   const reference = await freshVisaReference()
   const documents = await storeVisaFiles(reference, sniffed, 'CUSTOMER')
   let app
   try {
      app = await VisaApplication.create({
         reference,
         idempotencyKey: key,
         customer: customer._id,
         contactName: [customer.firstName, customer.lastName].filter(Boolean).join(' ').slice(0, 160),
         phone: customer.phone,
         email: email || customer.email || undefined,
         firstName,
         lastName,
         dateOfBirth,
         nationality,
         passportNumber,
         passportExpiry,
         country: country._id,
         countryCode: country.code,
         countryName: toLocalized(country.name),
         townId: town._id,
         townName: toLocalized(town.name),
         ...trip,
         purpose,
         stayAddress,
         invitationLetter,
         bookingReference,
         visaType: visaType._id,
         visaTypeName: toLocalized(visaType.name),
         offerId: offer._id,
         personType: personType._id,
         personTypeName: toLocalized(personType.name),
         processingDays: offer.processingDays ?? 0,
         fee,
         chargedCurrency,
         chargedTotal,
         fxRate,
         embassyFee: baseAmount(offer.embassyFee),
         paymentStatus: 'UNPAID',
         paymentMethod: 'CASH',
         documents,
         status: VISA_STATUS.SUBMITTED,
         rush: isRush(trip.departureDate, offer.processingDays ?? 0),
         minor,
         consent: {
            textShown: resolveLocalized(VISA_CONSENT, customerLocale(served)),
            locale: served,
            acceptedAt: new Date(),
            ip: req.ip,
            userAgent: req.header('User-Agent')?.slice(0, 300),
         },
         timeline: [
            { at: new Date(), event: 'APPLICATION_SUBMITTED', detail: `${documents.length} file(s): ${documents.map((d) => d.kind).join(', ')}` },
         ],
      })
   } catch (err) {
      // No application, no files: a passport scan must not outlive the attempt.
      await removeStored(documents.map((d) => d.storageKey))
      throw err
   }

   // Not texted (2026-11-09): the visa's one SMS is the decision.
   void notifyVisa(NOTIFICATION_EVENTS.VISA_RECEIVED, app._id, { office: 'NEW' })
   return sendResponse(res, 201, 'Application submitted', { application: presentPublicApplication(app) })
})

// -------------------------------------- POST /me/visa-applications/:ref/documents

/** Enough for any application; stops one account filling the storage. */
const MAX_DOCUMENTS_PER_APPLICATION = 30

/**
 * More documents from the customer (`files` + `kinds`, a JSON list in file
 * order), while the office can still use them. Answering a request moves the
 * application back to review; the office is e-mailed.
 */
export const addMyVisaDocuments = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const files = ((req as any).files as Express.Multer.File[] | undefined) ?? []
   if (!files.length) return next(new AppError('Choose a file to send', 400, 'FILE_REQUIRED'))
   if (files.length > MAX_VISA_FILES) return next(new AppError(`Send at most ${MAX_VISA_FILES} files at a time`, 400))
   let kinds: unknown
   try {
      kinds = JSON.parse(String(req.body?.kinds ?? ''))
   } catch {
      return next(new AppError('kinds must be a JSON list, one kind per file', 400, 'INVALID_KINDS'))
   }
   if (!Array.isArray(kinds) || kinds.length !== files.length || kinds.some((k) => !CUSTOMER_DOCUMENT_KINDS.includes(k))) {
      return next(new AppError(`kinds: one of ${CUSTOMER_DOCUMENT_KINDS.join(', ')} per file, in order`, 400, 'INVALID_KINDS'))
   }

   const app = await ownApplication(req, true)
   if (!CUSTOMER_EDITABLE_STATUSES.includes(app.status)) {
      return next(new AppError('This application no longer takes documents', 409, 'VISA_LOCKED'))
   }
   if (kinds.includes('INVITATION') && !app.invitationLetter) {
      return next(new AppError('An invitation file is only taken with a letter of invitation', 400, 'INVITATION_NOT_EXPECTED'))
   }
   if (app.documents.length + files.length > MAX_DOCUMENTS_PER_APPLICATION) {
      return next(new AppError('This application has as many files as it can take. Call the office.', 409, 'TOO_MANY_DOCUMENTS'))
   }
   const sniffed = sniffAll(files).map((f, i) => ({ ...f, kind: String(kinds[i]) }))
   const stored = await storeVisaFiles(app.reference, sniffed, 'CUSTOMER')

   const now = new Date()
   try {
      for (const d of stored) app.documents.push(d)
      if (app.status === VISA_STATUS.INFO_REQUESTED) {
         app.status = VISA_STATUS.IN_REVIEW
         app.timeline.push({ at: now, event: 'STATUS_IN_REVIEW', detail: 'The customer answered the request' })
      }
      // Last, so the dashboard's "to review" sees it.
      app.timeline.push({ at: now, event: 'DOCUMENTS_RECEIVED', detail: stored.map((d) => d.kind).join(', ') })
      await app.save()
   } catch (err) {
      await removeStored(stored.map((d) => d.storageKey))
      throw err
   }

   // The office only: the customer knows what they just sent.
   void emailOfficeVisa('DOCUMENTS', app._id)
   return sendResponse(res, 200, files.length === 1 ? 'Document sent' : `${files.length} documents sent`, {
      application: presentPublicApplication(app),
   })
})

// ------------------------------------------ POST /me/visa-applications/:ref/cancel

export const cancelMyVisaApplication = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const app = await ownApplication(req, true)
   if (!CUSTOMER_EDITABLE_STATUSES.includes(app.status)) {
      return next(new AppError('This application can no longer be cancelled here. Call the office.', 409, 'VISA_NOT_CANCELLABLE'))
   }
   const now = new Date()
   const note = cleanText(req.body?.note, 1000) || undefined
   app.status = VISA_STATUS.CANCELLED
   app.cancellation = { reasonCode: 'CUSTOMER_REQUEST', note, at: now, by: 'CUSTOMER' }
   app.closedAt = now
   app.timeline.push({ at: now, event: 'STATUS_CANCELLED', detail: 'CUSTOMER_REQUEST', reason: note, actorEmail: 'customer' })
   await app.save()
   return sendResponse(res, 200, 'Application cancelled', { application: presentPublicApplication(app) })
})

// ------------------------------ POST /me/visa-applications/:ref/documents/:id/link

export const myVisaDocumentLink = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const app = await ownApplication(req)
   const doc = app.documents.find((d) => String(d._id) === String(req.params.documentId))
   if (!doc?.storageKey) return next(new AppError('Document not found', 404, 'NOT_FOUND'))
   return sendResponse(res, 200, 'OK', {
      url: await signedVisaLink(req, doc),
      fileName: doc.fileName,
      expiresInSeconds: VISA_LINK_SECONDS,
   })
})
