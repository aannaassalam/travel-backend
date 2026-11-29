import crypto from 'crypto'
import { NextFunction, Request, Response } from 'express'
import multer from 'multer'

import AuditLog from '../model/auditLogModel'
import { NOTIFICATION_EVENTS } from '../model/enquiryModel'
import { getSettings } from '../model/settingsModel'
import {
   CLOSED_VISA_STATUSES,
   CUSTOMER_DOCUMENT_KINDS,
   VISA_CANCEL_REASONS,
   VISA_STATUS,
   VISA_TRANSITIONS,
   VisaApplication,
   VisaStatus,
} from '../model/visaModel'
import AppError from '../utils/appError'
import type { NotificationEvent } from './notifications/notify.service'
import { storage } from './storage'

/**
 * E-Visa rules, in one place so the controllers, the scheduled job and the
 * self-check (scripts/checkVisa.ts) all apply the same ones. The website and
 * the app mirror the date rules for instant feedback; these decide.
 */

const DAY_MS = 86_400_000

// ------------------------------------------------------------------ dates

/** "YYYY-MM-DD" → that day at 00:00 UTC, as every date here is stored; null when it is not a real day. */
export const parseDay = (raw: unknown): Date | null => {
   if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null
   const d = new Date(`${raw}T00:00:00.000Z`)
   // 2026-02-31 parses, as the 3rd of March.
   return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(raw) ? d : null
}

/** Today in Kinshasa (UTC+1), at 00:00 UTC. */
export const todayDay = (now = Date.now()) => new Date(`${new Date(now + 3_600_000).toISOString().slice(0, 10)}T00:00:00.000Z`)

export const isoDay = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : undefined)

/** `months` later, on the same day of the month, or its last day when that month is shorter (31 Aug + 6 = 28/29 Feb). */
export const addMonths = (d: Date, months: number) => {
   const y = d.getUTCFullYear()
   const m = d.getUTCMonth() + months
   const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
   return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last)))
}

/** Whole years from `dob` to `at`. */
export const ageAt = (dob: Date, at: Date) => {
   let age = at.getUTCFullYear() - dob.getUTCFullYear()
   const before =
      at.getUTCMonth() < dob.getUTCMonth() ||
      (at.getUTCMonth() === dob.getUTCMonth() && at.getUTCDate() < dob.getUTCDate())
   if (before) age -= 1
   return age
}

export interface TripDates {
   departureDate: Date
   returnDate: Date
   stayFrom: Date
   stayTo: Date
}

/** departure ≥ today · return ≥ departure · departure ≤ stayFrom ≤ stayTo ≤ return. Throws a 400. */
export const checkTripDates = (t: TripDates, today = todayDay()) => {
   if (t.departureDate < today) {
      throw new AppError('The departure date cannot be in the past', 400, 'DEPARTURE_IN_PAST')
   }
   if (t.returnDate < t.departureDate) {
      throw new AppError('The return date cannot be before the departure date', 400, 'RETURN_BEFORE_DEPARTURE')
   }
   if (t.stayFrom < t.departureDate || t.stayTo < t.stayFrom || t.stayTo > t.returnDate) {
      throw new AppError(
         'The stay must start on or after the departure, end on or after its start, and end by the return date',
         400,
         'STAY_OUTSIDE_TRIP'
      )
   }
}

/** The day the passport must still be valid on, or null when the country has no rule (0 months). */
export const passportNeededUntil = (stayTo: Date, months: number) => (months > 0 ? addMonths(stayTo, months) : null)

export const checkPassportValidity = (expiry: Date, stayTo: Date, months: number) => {
   const needed = passportNeededUntil(stayTo, months)
   if (needed && expiry < needed) {
      throw new AppError(
         `The passport must be valid until at least ${isoDay(needed)} (${months} month${months === 1 ? '' : 's'} after the end of the stay)`,
         400,
         'PASSPORT_EXPIRES_TOO_SOON'
      )
   }
}

/** A minor person type needs a traveller under 18 on the departure day. Returns whether the traveller is a minor. */
export const checkAge = (dob: Date, departure: Date, personTypeIsMinor: boolean) => {
   const minor = ageAt(dob, departure) < 18
   if (personTypeIsMinor && !minor) {
      throw new AppError('This person type is for travellers under 18 on the departure date', 400, 'NOT_A_MINOR')
   }
   return minor
}

/** Leaving sooner than the processing takes: allowed, flagged to the office. */
export const isRush = (departure: Date, processingDays: number, today = todayDay()) =>
   departure.getTime() < today.getTime() + processingDays * DAY_MS

/**
 * A wall-clock time, "YYYY-MM-DDTHH:MM" (seconds, milliseconds and a Z
 * allowed and dropped), stored as written with no zone like every other time
 * here. Null when it is not one.
 */
export const parseWallClock = (raw: unknown): Date | null => {
   const m = String(raw ?? '').match(/^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d{1,3})?)?Z?$/)
   if (!m || !parseDay(m[1])) return null
   return new Date(`${m[1]}T${m[2]}:${m[3]}:00.000Z`)
}

// ----------------------------------------------------------------- reference

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // Crockford base32: no I, L, O, U

/** "EV-YYMM-XXXX": the month it was made, and four random characters, as order references are made. */
export const makeVisaReference = (now = new Date()) => {
   const bytes = crypto.randomBytes(4)
   const tail = Array.from(bytes, (b) => ALPHABET[b % 32]).join('')
   return `EV-${now.toISOString().slice(2, 4)}${now.toISOString().slice(5, 7)}-${tail}`
}

/** A reference no application has yet. The unique index is the backstop for a race. */
export const freshVisaReference = async () => {
   for (let attempt = 0; attempt < 5; attempt++) {
      const ref = makeVisaReference()
      if (!(await VisaApplication.exists({ reference: ref }))) return ref
   }
   throw new AppError('Could not allocate an application reference. Try again.', 503)
}

// ---------------------------------------------------------------------- files

export const MAX_VISA_FILE_BYTES = 10 * 1024 * 1024
export const MAX_VISA_FILES = 5

/**
 * What a file really is, from its first bytes: the name and type the sender
 * gave are only what they say. PDF, JPEG, PNG and WEBP only; anything else —
 * an HTML page renamed .pdf — is null.
 */
export const sniffFile = (buf: Buffer): { mimeType: string; ext: string } | null => {
   if (!buf || buf.length < 4) return null
   if (buf.length >= 5 && buf.toString('latin1', 0, 5) === '%PDF-') return { mimeType: 'application/pdf', ext: '.pdf' }
   if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mimeType: 'image/jpeg', ext: '.jpg' }
   if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
      return { mimeType: 'image/png', ext: '.png' }
   }
   if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
      return { mimeType: 'image/webp', ext: '.webp' }
   }
   return null
}

/**
 * Bytes in memory, hard limits, nothing written until the controller has
 * sniffed each file. Field names are the caller's (`.fields`/`.array`).
 * Never logs a file's content.
 */
const visaMulter = multer({
   storage: multer.memoryStorage(),
   // A browser sends a file's name as UTF-8 ("Reçu.pdf").
   defParamCharset: 'utf8',
   limits: { fileSize: MAX_VISA_FILE_BYTES, files: MAX_VISA_FILES, fields: 40, fieldSize: 8 * 1024, parts: 50 },
})

/** The create form: one file per box. */
export const visaApplicationUpload = visaMulter.fields([
   { name: 'passport', maxCount: 1 },
   { name: 'hotel', maxCount: 1 },
   { name: 'invitation', maxCount: 1 },
   { name: 'photo', maxCount: 1 },
])
/** More documents later, from the customer or the office: `files` + `kinds`. */
export const visaDocumentsUpload = visaMulter.array('files', MAX_VISA_FILES)

/** multer's refusals as plain 400s; a body cut short is the sender's mistake too. */
export const visaUploadErrors = (err: any, _req: Request, _res: Response, next: NextFunction) => {
   if (err instanceof multer.MulterError) {
      const message =
         err.code === 'LIMIT_FILE_SIZE'
            ? `Each file must be ${MAX_VISA_FILE_BYTES / 1024 / 1024} MB or less`
            : err.code === 'LIMIT_FILE_COUNT'
              ? `Send at most ${MAX_VISA_FILES} files at a time`
              : err.code === 'LIMIT_UNEXPECTED_FILE'
                ? `Unexpected file field: ${err.field}`
                : err.message
      return next(new AppError(message, 400, err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'UPLOAD_REFUSED'))
   }
   if (!(err instanceof AppError) && !err?.syscall) {
      return next(new AppError('The upload did not arrive whole. Try again.', 400))
   }
   next(err)
}

/** Each file sniffed, before any is stored: all accepted, or a 400 naming the first that is not. */
export const sniffAll = (files: Express.Multer.File[]) =>
   files.map((file) => {
      const kind = sniffFile(file.buffer)
      if (!kind) {
         throw new AppError(
            `${String(file.originalname).slice(0, 80)} is not a PDF, JPEG, PNG or WEBP file`,
            400,
            'FILE_TYPE_NOT_ALLOWED'
         )
      }
      return { file, ...kind }
   })

/**
 * Stores sniffed files privately under visas/<reference>, named with the
 * extension of what they are. Returns the document entries; on a failure the
 * ones already stored are removed and the error rethrown.
 */
export const storeVisaFiles = async (
   reference: string,
   files: { file: Express.Multer.File; mimeType: string; ext: string; kind: string }[],
   uploadedBy: string,
   // Recruitment stores a candidate's files the same way, under candidates/<profileId>.
   folder = `visas/${reference.toLowerCase()}`
) => {
   const docs: Record<string, any>[] = []
   try {
      for (const { file, mimeType, ext, kind } of files) {
         const base = String(file.originalname || kind.toLowerCase()).replace(/\.[^.]*$/, '').slice(0, 100) || kind.toLowerCase()
         const stored = await storage().save(
            { buffer: file.buffer, originalName: `${base}${ext}`, mimeType, size: file.size },
            { folder, visibility: 'private' }
         )
         docs.push({
            kind,
            fileName: `${base}${ext}`,
            storageKey: stored.key,
            mimeType,
            size: file.size,
            uploadedAt: new Date(),
            uploadedBy,
         })
      }
      return docs
   } catch (err) {
      await removeStored(docs.map((d) => d.storageKey))
      throw err
   }
}

/** A file already gone is not an error: the record is what matters. */
export const removeStored = async (keys: string[]) => {
   for (const key of keys) await storage().remove(key).catch(() => undefined)
}

/** Short-lived link to one private file, as a full URL (the local driver answers with a path on this API). */
export const VISA_LINK_SECONDS = 900
export const signedVisaLink = async (req: Request, doc: { storageKey: string; fileName?: string }) => {
   const link = await storage().signedUrl(doc.storageKey, VISA_LINK_SECONDS, doc.fileName)
   const base = (process.env.API_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')
   return /^https?:\/\//.test(link) ? link : `${base}${link}`
}

// --------------------------------------------------------------- the office

/** Free text from a form: a string, NUL stripped, trimmed, capped; '' for anything else. */
export const cleanText = (raw: unknown, max: number) =>
   typeof raw === 'string' ? raw.replace(/\0/g, '').trim().slice(0, max) : ''

export interface MoveInput {
   to?: string
   note?: string
   infoMessage?: string
   appointmentAt?: string
   appointmentPlace?: string
   refusalReason?: string
   visaNumber?: string
   validFrom?: string
   validTo?: string
   confirmHandedOver?: boolean
   cancelReasonCode?: string
   cancelNote?: string
}

/**
 * The customer event each status sends, and whether it may be texted (SMS +
 * push) or is push only. One SMS per application (2026-11-09): the decision.
 */
export const VISA_STATUS_EVENTS: Partial<Record<VisaStatus, { event: NotificationEvent; sms: boolean }>> = {
   INFO_REQUESTED: { event: NOTIFICATION_EVENTS.VISA_INFO_REQUESTED, sms: false },
   LODGED: { event: NOTIFICATION_EVENTS.VISA_LODGED, sms: false },
   APPOINTMENT: { event: NOTIFICATION_EVENTS.VISA_APPOINTMENT, sms: false },
   APPROVED: { event: NOTIFICATION_EVENTS.VISA_APPROVED, sms: true },
   REFUSED: { event: NOTIFICATION_EVENTS.VISA_REFUSED, sms: true },
   CANCELLED: { event: NOTIFICATION_EVENTS.VISA_CANCELLED, sms: false },
}

/**
 * One move by the office: checked against VISA_TRANSITIONS and its own
 * conditions, then applied to `app` (not saved). Throws an AppError when
 * refused. Pure but for the clock.
 */
export const applyMove = (app: any, body: MoveInput, actor: string, now = new Date()) => {
   const to = String(body?.to ?? '') as VisaStatus
   const from = app.status as VisaStatus
   if (!(VISA_TRANSITIONS[from] ?? []).includes(to)) {
      throw new AppError(`Cannot move an application from ${from} to ${to || 'nothing'}`, 400, 'TRANSITION_NOT_ALLOWED')
   }
   const note = cleanText(body.note, 1000) || undefined
   let detail: string | undefined
   let reason = note

   switch (to) {
      case VISA_STATUS.INFO_REQUESTED: {
         const message = cleanText(body.infoMessage, 1000)
         if (!message) throw new AppError('Write what the customer should send or answer', 400, 'MESSAGE_REQUIRED')
         app.infoRequest = { message, at: now, by: actor }
         detail = message
         break
      }
      case VISA_STATUS.LODGED:
         if (app.paymentStatus !== 'PAID') {
            throw new AppError('Confirm the payment before lodging the application', 409, 'VISA_UNPAID')
         }
         break
      case VISA_STATUS.APPOINTMENT: {
         const at = parseWallClock(body.appointmentAt)
         if (!at) throw new AppError('Give the appointment date and time', 400, 'APPOINTMENT_REQUIRED')
         const place = cleanText(body.appointmentPlace, 200) || undefined
         if (from === VISA_STATUS.APPOINTMENT) detail = 'Rescheduled'
         app.appointment = { at, place }
         detail = [detail, at.toISOString().slice(0, 16).replace('T', ' '), place].filter(Boolean).join(' · ')
         break
      }
      case VISA_STATUS.APPROVED: {
         const visaNumber = cleanText(body.visaNumber, 60) || undefined
         const validFrom = body.validFrom ? parseDay(body.validFrom) : undefined
         const validTo = body.validTo ? parseDay(body.validTo) : undefined
         if (validFrom === null || validTo === null) throw new AppError('Validity dates must be YYYY-MM-DD', 400, 'INVALID_DATE')
         if (validFrom && validTo && validTo < validFrom) {
            throw new AppError('The visa cannot end before it starts', 400, 'INVALID_DATE')
         }
         app.decision = { outcome: 'APPROVED', at: now, visaNumber, validFrom, validTo }
         break
      }
      case VISA_STATUS.REFUSED: {
         const refusal = cleanText(body.refusalReason, 1000)
         if (!refusal) throw new AppError('Give the reason the embassy refused the visa', 400, 'REASON_REQUIRED')
         app.decision = { outcome: 'REFUSED', at: now, reason: refusal }
         reason = refusal
         break
      }
      case VISA_STATUS.COMPLETED:
         if (from === VISA_STATUS.APPROVED) {
            const visaAttached = (app.documents ?? []).some((d: any) => d.kind === 'VISA')
            if (!visaAttached && body.confirmHandedOver !== true) {
               throw new AppError(
                  'Attach the visa, or confirm it was handed over, before completing',
                  409,
                  'VISA_DOCUMENT_REQUIRED'
               )
            }
            detail = visaAttached ? 'Visa attached' : 'Visa handed over'
         } else {
            detail = 'Passport returned'
         }
         app.closedAt = now
         break
      case VISA_STATUS.CANCELLED: {
         const code = String(body.cancelReasonCode ?? '')
         if (!(VISA_CANCEL_REASONS as readonly string[]).includes(code)) {
            throw new AppError(`A reason code is required: ${VISA_CANCEL_REASONS.join(', ')}`, 400, 'REASON_CODE_REQUIRED')
         }
         const cancelNote = cleanText(body.cancelNote, 1000)
         if (!cancelNote) throw new AppError('A note is required to cancel', 400, 'NOTE_REQUIRED')
         app.cancellation = { reasonCode: code, note: cancelNote, at: now, by: actor }
         app.closedAt = now
         detail = code
         reason = cancelNote
         break
      }
   }

   app.status = to
   app.timeline.push({ at: now, event: `STATUS_${to}`, detail, reason, actorEmail: actor })
   return VISA_STATUS_EVENTS[to] ?? null
}

/**
 * The office confirming the service fee was paid (cash or mobile money at the
 * office). True when it changed something; false when it was already paid —
 * a second click changes nothing. A closed application is refused.
 */
export const applyPayment = (app: any, actor: string, note?: string, now = new Date()) => {
   if (app.paymentStatus === 'PAID') return false
   if (CLOSED_VISA_STATUSES.includes(app.status)) {
      throw new AppError('This application is closed: its payment cannot be recorded', 409, 'VISA_CLOSED')
   }
   app.paymentStatus = 'PAID'
   app.paidAt = now
   app.timeline.push({ at: now, event: 'PAYMENT_RECEIVED', reason: cleanText(note, 500) || undefined, actorEmail: actor })
   return true
}

/** Applications the office should look at: new ones, and those the customer has just sent documents to. */
export const visaToReviewFilter = () => ({
   $or: [
      { status: VISA_STATUS.SUBMITTED },
      {
         status: VISA_STATUS.IN_REVIEW,
         $expr: { $eq: [{ $arrayElemAt: ['$timeline.event', -1] }, 'DOCUMENTS_RECEIVED'] },
      },
   ],
})

// ----------------------------------------------------------------- retention

/**
 * Deletes the files of applications closed (COMPLETED or CANCELLED) for
 * `visaDocumentRetentionDays` days: everything but the issued visa. Sets
 * `documentsPurgedAt` and a timeline entry. Run nightly (scheduledJobs);
 * DISABLE_CRON stops it with the rest.
 */
export const purgeVisaDocuments = async (now = Date.now()) => {
   const settings = await getSettings()
   const days = settings.visaDocumentRetentionDays ?? 90
   const due = await VisaApplication.find({
      status: { $in: CLOSED_VISA_STATUSES },
      closedAt: { $lt: new Date(now - days * DAY_MS) },
      documentsPurgedAt: { $exists: false },
   }).limit(200)

   let files = 0
   for (const app of due) {
      const gone = app.documents.filter((d) => CUSTOMER_DOCUMENT_KINDS.includes(d.kind))
      await removeStored(gone.map((d) => d.storageKey))
      for (const d of gone) app.documents.pull(d._id)
      app.documentsPurgedAt = new Date(now)
      app.timeline.push({
         at: new Date(now),
         event: 'DOCUMENTS_PURGED',
         detail: `${gone.length} file(s) deleted after ${days} days`,
         actorEmail: 'system',
      })
      await app.save()
      files += gone.length
   }
   if (due.length) {
      await AuditLog.create({
         actorEmail: 'system',
         action: 'VISA_DOCUMENTS_PURGED',
         entityType: 'ScheduledJob',
         after: { applications: due.length, files, retentionDays: days },
         ip: 'internal',
         userAgent: 'cron',
      })
   }
   return { applications: due.length, files }
}
