/**
 * Self-check for the E-Visa rules: dates, passport validity, the minor rule,
 * rush, the status machine, payment, ownership, file sniffing, what the
 * public DTO leaves out, and the retention job.
 *
 *   npm run check:visa
 *
 * No framework, no database, no server: the models' lookups are replaced the
 * way scripts/checkCatalogue.ts does, and storage is an in-memory fake.
 */
import assert from 'assert'

import { Types } from 'mongoose'

import { addMyVisaDocuments, cancelMyVisaApplication, createVisaApplication, getMyVisaApplication } from '../controllers/public/visaController'
import { confirmPayment, transitionApplication } from '../controllers/admin/visaController'
import { presentPublicApplication } from '../dto/public/visa.dto'
import AuditLog from '../model/auditLogModel'
import { Customer } from '../model/customerModel.admin'
import { NotificationLog, NotificationTemplate } from '../model/enquiryModel'
import { Order } from '../model/orderModel'
import * as settingsModel from '../model/settingsModel'
import SettingsModel from '../model/settingsModel'
import { VISA_STATUS, VISA_TRANSITIONS, VisaApplication, VisaCountry, VisaPersonType, VisaType } from '../model/visaModel'
import { refreshRates } from '../services/fx.service'
import { __setStorage } from '../services/storage'
import {
   addMonths,
   applyMove,
   applyPayment,
   checkAge,
   checkPassportValidity,
   checkTripDates,
   isRush,
   parseDay,
   parseWallClock,
   purgeVisaDocuments,
   sniffFile,
   VISA_STATUS_EVENTS,
} from '../services/visa.service'
import { asClient } from '../utils/clientContent'

let failures = 0
const check = async (name: string, fn: () => unknown) => {
   try {
      await asClient(true, fn)
      console.log(`  ✓ ${name}`)
   } catch (err: any) {
      failures += 1
      console.error(`  ✗ ${name}\n      ${err.message}`)
   }
}

/** The error code thrown, or null when accepted. */
const refusal = (fn: () => unknown) => {
   try {
      fn()
   } catch (err: any) {
      return err.code ?? err.statusCode ?? 'thrown'
   }
   return null
}

const d = (s: string) => parseDay(s)!
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)

// ---------------------------------------------------------- the fakes
const stored = new Map<string, { mimeType: string; size: number }>()
const removed: string[] = []
let keyN = 0
__setStorage({
   name: 'fake',
   save: async (input, opts) => {
      const key = `private/${opts.folder}/${++keyN}-${input.originalName}`
      assert.strictEqual(opts.visibility, 'private', 'a visa file was stored publicly')
      stored.set(key, { mimeType: input.mimeType, size: input.size })
      return { key, originalName: input.originalName, mimeType: input.mimeType, size: input.size, visibility: 'private' }
   },
   signedUrl: async (key, ttl) => `https://files.test/${key}?ttl=${ttl}`,
   read: async () => {
      throw new Error('not in a check')
   },
   remove: async (key) => {
      removed.push(key)
      stored.delete(key)
   },
})

/** A thenable query: awaitable as is, or after .select/.sort/.limit/.populate. */
const query = (value: unknown) => {
   const p: any = Promise.resolve(value)
   for (const m of ['select', 'sort', 'limit', 'populate']) p[m] = () => p
   return p
}

/** Calls a handler; resolves with { status, body } or the error passed to next. */
const call = (handler: any, req: Record<string, any>) =>
   new Promise<any>((resolve) => {
      let status = 200
      const res: any = { set: () => res, status: (s: number) => ((status = s), res), json: (body: any) => resolve({ status, body }) }
      handler({ header: () => undefined, get: () => '', ip: '127.0.0.1', params: {}, body: {}, ...req }, res, (err: any) =>
         resolve({ error: err })
      )
   })

const PDF = Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj\n')
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 ')])
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>')
const file = (buffer: Buffer, originalname: string): any => ({ buffer, originalname, size: buffer.length, mimetype: 'application/pdf' })

const main = async () => {
   console.log('\nE-Visa self-check\n')

   console.log('Dates')
   const today = d('2026-11-06')
   const trip = (o: Record<string, string> = {}) => {
      const t = { departureDate: '2026-12-01', returnDate: '2026-12-20', stayFrom: '2026-12-02', stayTo: '2026-12-19', ...o }
      return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, d(v)])) as any
   }
   await check('one SMS per application: only the decision (approved or refused) is texted', () => {
      const texted = Object.entries(VISA_STATUS_EVENTS)
         .filter(([, m]) => m?.sms)
         .map(([status]) => status)
         .sort()
      assert.deepStrictEqual(texted, ['APPROVED', 'REFUSED'])
   })

   await check('a trip in order is accepted; same-day bounds are fine', () => {
      assert.strictEqual(refusal(() => checkTripDates(trip(), today)), null)
      const tight = trip({ departureDate: '2026-11-06', stayFrom: '2026-11-06', stayTo: '2026-11-06', returnDate: '2026-11-06' })
      assert.strictEqual(refusal(() => checkTripDates(tight, today)), null)
   })
   await check('departure in the past, return before departure, a stay outside the trip are refused', () => {
      assert.strictEqual(refusal(() => checkTripDates(trip({ departureDate: '2026-11-05' }), today)), 'DEPARTURE_IN_PAST')
      assert.strictEqual(refusal(() => checkTripDates(trip({ returnDate: '2026-11-30' }), today)), 'RETURN_BEFORE_DEPARTURE')
      assert.strictEqual(refusal(() => checkTripDates(trip({ stayFrom: '2026-11-30' }), today)), 'STAY_OUTSIDE_TRIP')
      assert.strictEqual(refusal(() => checkTripDates(trip({ stayTo: '2026-12-21' }), today)), 'STAY_OUTSIDE_TRIP')
      assert.strictEqual(refusal(() => checkTripDates(trip({ stayFrom: '2026-12-10', stayTo: '2026-12-09' }), today)), 'STAY_OUTSIDE_TRIP')
   })
   await check('only real YYYY-MM-DD days parse; appointment times are wall-clock as written', () => {
      assert.strictEqual(parseDay('2026-02-31'), null)
      assert.strictEqual(parseDay('2026-2-3'), null)
      assert.strictEqual(parseDay({ $gt: '' }), null)
      assert.strictEqual(parseWallClock('2026-11-20T10:30')!.toISOString(), '2026-11-20T10:30:00.000Z')
      assert.strictEqual(parseWallClock('2026-11-20T10:30:00.000Z')!.toISOString(), '2026-11-20T10:30:00.000Z')
      assert.strictEqual(parseWallClock('2026-11-20'), null)
      assert.strictEqual(parseWallClock('2026-11-20T25:00'), null)
   })

   console.log('\nPassport validity')
   await check('expiry must reach the end of the stay plus the months, month ends clamped', () => {
      assert.strictEqual(addMonths(d('2027-08-31'), 6).toISOString().slice(0, 10), '2028-02-29')
      assert.strictEqual(addMonths(d('2026-12-19'), 6).toISOString().slice(0, 10), '2027-06-19')
      assert.strictEqual(refusal(() => checkPassportValidity(d('2027-06-19'), d('2026-12-19'), 6)), null)
      let message = ''
      try {
         checkPassportValidity(d('2027-06-18'), d('2026-12-19'), 6)
      } catch (err: any) {
         assert.strictEqual(err.code, 'PASSPORT_EXPIRES_TOO_SOON')
         message = err.message
      }
      assert.ok(message.includes('2027-06-19'), `the needed date is not in the message: ${message}`)
      // 0 months: no rule.
      assert.strictEqual(refusal(() => checkPassportValidity(d('2026-01-01'), d('2026-12-19'), 0)), null)
   })

   console.log('\nMinor and rush')
   await check('a minor person type needs a traveller under 18 on the departure day', () => {
      assert.strictEqual(checkAge(d('2008-12-02'), d('2026-12-01'), true), true) // 17, a day short of 18
      assert.strictEqual(refusal(() => checkAge(d('2008-12-01'), d('2026-12-01'), true)), 'NOT_A_MINOR') // 18 that day
      // Any type: an under-18 traveller is flagged a minor; an adult is not.
      assert.strictEqual(checkAge(d('2015-01-01'), d('2026-12-01'), false), true)
      assert.strictEqual(checkAge(d('1990-01-01'), d('2026-12-01'), false), false)
   })
   await check('rush: leaving sooner than today + processing days', () => {
      assert.strictEqual(isRush(d('2026-11-11'), 10, today), true)
      assert.strictEqual(isRush(d('2026-11-16'), 10, today), false)
      assert.strictEqual(isRush(d('2026-11-15'), 10, today), true)
      assert.strictEqual(isRush(d('2026-11-06'), 0, today), false)
   })

   console.log('\nStatus machine')
   const app = (over: Record<string, unknown> = {}): any => ({
      status: 'SUBMITTED',
      paymentStatus: 'UNPAID',
      documents: [],
      timeline: [],
      ...over,
   })
   /** Everything a move might need, so only the allow-list decides. */
   const full = (to: string) => ({
      to,
      infoMessage: 'Send a bank statement',
      appointmentAt: '2026-11-20T10:30',
      refusalReason: 'Insufficient funds',
      confirmHandedOver: true,
      cancelReasonCode: 'OTHER',
      cancelNote: 'Duplicate request',
   })
   await check('exactly the allow-listed moves pass, every other pair is refused', () => {
      const all = Object.values(VISA_STATUS)
      const expected: Record<string, string[]> = {
         SUBMITTED: ['IN_REVIEW', 'INFO_REQUESTED', 'CANCELLED'],
         IN_REVIEW: ['INFO_REQUESTED', 'LODGED', 'CANCELLED'],
         INFO_REQUESTED: ['IN_REVIEW', 'CANCELLED'],
         LODGED: ['APPOINTMENT', 'APPROVED', 'REFUSED'],
         APPOINTMENT: ['APPOINTMENT', 'APPROVED', 'REFUSED'],
         APPROVED: ['COMPLETED'],
         REFUSED: ['COMPLETED'],
         COMPLETED: [],
         CANCELLED: [],
      }
      assert.deepStrictEqual(VISA_TRANSITIONS, expected)
      for (const from of all) {
         for (const to of all) {
            const a = app({ status: from, paymentStatus: 'PAID' })
            const r = refusal(() => applyMove(a, full(to), 'office@test'))
            if (expected[from].includes(to)) {
               assert.strictEqual(r, null, `${from} → ${to} should pass`)
               assert.strictEqual(a.status, to)
               assert.strictEqual(a.timeline.at(-1).event, `STATUS_${to}`)
               assert.strictEqual(a.timeline.at(-1).actorEmail, 'office@test')
            } else {
               assert.strictEqual(r, 'TRANSITION_NOT_ALLOWED', `${from} → ${to} should be refused`)
               assert.strictEqual(a.status, from)
            }
         }
      }
   })
   await check('LODGED needs the payment confirmed', () => {
      const a = app({ status: 'IN_REVIEW' })
      assert.strictEqual(refusal(() => applyMove(a, { to: 'LODGED' }, 'o')), 'VISA_UNPAID')
      assert.strictEqual(a.status, 'IN_REVIEW')
      assert.strictEqual(applyPayment(a, 'o'), true)
      assert.strictEqual(refusal(() => applyMove(a, { to: 'LODGED' }, 'o')), null)
   })
   await check('COMPLETED from APPROVED needs a VISA file or "handed over"; from REFUSED nothing', () => {
      assert.strictEqual(refusal(() => applyMove(app({ status: 'APPROVED' }), { to: 'COMPLETED' }, 'o')), 'VISA_DOCUMENT_REQUIRED')
      // A passport scan is not the visa.
      assert.strictEqual(
         refusal(() => applyMove(app({ status: 'APPROVED', documents: [{ kind: 'PASSPORT' }] }), { to: 'COMPLETED' }, 'o')),
         'VISA_DOCUMENT_REQUIRED'
      )
      const withVisa = app({ status: 'APPROVED', documents: [{ kind: 'VISA' }] })
      assert.strictEqual(refusal(() => applyMove(withVisa, { to: 'COMPLETED' }, 'o')), null)
      assert.ok(withVisa.closedAt instanceof Date, 'no retention clock')
      assert.strictEqual(refusal(() => applyMove(app({ status: 'APPROVED' }), { to: 'COMPLETED', confirmHandedOver: true }, 'o')), null)
      assert.strictEqual(refusal(() => applyMove(app({ status: 'REFUSED' }), { to: 'COMPLETED' }, 'o')), null)
   })
   await check('each move takes what it needs: a message, a time, a reason, a code and a note', () => {
      assert.strictEqual(refusal(() => applyMove(app(), { to: 'INFO_REQUESTED', infoMessage: '  ' }, 'o')), 'MESSAGE_REQUIRED')
      assert.strictEqual(refusal(() => applyMove(app({ status: 'LODGED' }), { to: 'APPOINTMENT' }, 'o')), 'APPOINTMENT_REQUIRED')
      assert.strictEqual(refusal(() => applyMove(app({ status: 'LODGED' }), { to: 'REFUSED' }, 'o')), 'REASON_REQUIRED')
      assert.strictEqual(refusal(() => applyMove(app(), { to: 'CANCELLED', cancelNote: 'x' }, 'o')), 'REASON_CODE_REQUIRED')
      assert.strictEqual(refusal(() => applyMove(app(), { to: 'CANCELLED', cancelReasonCode: 'OTHER' }, 'o')), 'NOTE_REQUIRED')
      // Moving on along the way needs no note.
      assert.strictEqual(refusal(() => applyMove(app(), { to: 'IN_REVIEW' }, 'o')), null)
      const appt = app({ status: 'LODGED' })
      const message = applyMove(appt, { to: 'APPOINTMENT', appointmentAt: '2026-11-20T10:30', appointmentPlace: 'VFS Gombe' }, 'o')
      assert.deepStrictEqual(appt.appointment, { at: new Date('2026-11-20T10:30:00.000Z'), place: 'VFS Gombe' })
      // One SMS per application (2026-11-09): the decision; the appointment is app only.
      assert.deepStrictEqual(message, { event: 'VISA_APPOINTMENT', sms: false })
   })
   await check('an approval with its validity the wrong way round is refused', () => {
      assert.strictEqual(
         refusal(() => applyMove(app({ status: 'LODGED' }), { to: 'APPROVED', validFrom: '2026-12-01', validTo: '2026-11-01' }, 'o')),
         'INVALID_DATE'
      )
   })
   await check('the payment: once, a second click changes nothing, a closed application is refused', () => {
      const a = app({ status: 'LODGED' })
      assert.strictEqual(applyPayment(a, 'o', 'Cash at Gombe'), true)
      assert.strictEqual(a.paymentStatus, 'PAID')
      assert.strictEqual(applyPayment(a, 'o'), false)
      assert.strictEqual(a.timeline.filter((t: any) => t.event === 'PAYMENT_RECEIVED').length, 1, 'paid twice')
      assert.strictEqual(refusal(() => applyPayment(app({ status: 'CANCELLED' }), 'o')), 'VISA_CLOSED')
      // REFUSED is still open: the service fee is owed whatever the embassy decided.
      assert.strictEqual(applyPayment(app({ status: 'REFUSED' }), 'o'), true)
   })

   console.log('\nFiles')
   await check('PDF, JPEG, PNG and WEBP pass by their bytes; an HTML page named .pdf does not', () => {
      assert.deepStrictEqual(sniffFile(PDF), { mimeType: 'application/pdf', ext: '.pdf' })
      assert.strictEqual(sniffFile(JPEG)?.mimeType, 'image/jpeg')
      assert.strictEqual(sniffFile(PNG)?.mimeType, 'image/png')
      assert.strictEqual(sniffFile(WEBP)?.mimeType, 'image/webp')
      assert.strictEqual(sniffFile(HTML), null)
      assert.strictEqual(sniffFile(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')), null)
      assert.strictEqual(sniffFile(Buffer.alloc(0)), null)
   })

   // -------------------------------------------- the customer's side, end to end
   ;(SettingsModel as any).findOne = () => ({ select: () => ({ lean: async () => ({ exchangeRates: { USD: 2_850, EUR: 3_100 } }) }) })
   await refreshRates()
   ;(settingsModel as any).getSettings = async () => ({ visaDocumentRetentionDays: 90 })
   ;(AuditLog as any).create = async (doc: any) => doc
   ;(NotificationLog as any).create = async () => undefined
   ;(NotificationTemplate as any).find = async () => []
   ;(Customer as any).findById = async () => null
   ;(VisaApplication as any).findById = async () => null // the messages after a submit: nothing to send in a check
   ;(VisaApplication as any).exists = async () => null

   const mine = { _id: new Types.ObjectId(), firstName: 'Aline', lastName: 'K', phone: '+243810000042' }
   const other = { _id: new Types.ObjectId(), firstName: 'Bob', lastName: 'M', phone: '+243810000099' }
   const tourist = VisaType.hydrate({ _id: new Types.ObjectId(), name: { fr: 'Tourisme', en: 'Tourist' }, isActive: true })
   const minorType = VisaPersonType.hydrate({ _id: new Types.ObjectId(), name: { fr: 'Mineur' }, isMinor: true, isActive: true })
   const adultType = VisaPersonType.hydrate({ _id: new Types.ObjectId(), name: { fr: 'Adulte' }, isMinor: false, isActive: true })
   const france = VisaCountry.hydrate({
      _id: new Types.ObjectId(),
      code: 'FR',
      name: { fr: 'France' },
      passportValidityMonths: 3,
      isActive: true,
      towns: [
         { _id: new Types.ObjectId(), name: { fr: 'Paris' }, isActive: true },
         { _id: new Types.ObjectId(), name: { fr: 'Lyon' }, isActive: false },
      ],
      offers: [
         {
            _id: new Types.ObjectId(),
            visaType: tourist._id,
            serviceFee: { CDF: 100_000 },
            embassyFee: { CDF: 260_000 },
            processingDays: 15,
            entries: 'SINGLE',
            isActive: true,
         },
      ],
   })
   ;(VisaCountry as any).findOne = async (f: any) => (String(f._id) === String(france._id) && f.isActive ? france : null)
   ;(VisaType as any).findOne = async (f: any) => (String(f._id) === String(tourist._id) ? tourist : null)
   ;(VisaPersonType as any).findOne = async (f: any) => [adultType, minorType].find((p) => String(p._id) === String(f._id)) ?? null
   ;(Order as any).exists = async (f: any) => (f.reference === 'FA-MINE1-23456' && String(f.customer) === String(mine._id) ? { _id: 1 } : null)

   const apps: any[] = []
   ;(VisaApplication as any).create = async (doc: any) => {
      const a: any = new VisaApplication(doc)
      await a.validate()
      a.save = async () => a
      apps.push(a)
      return a
   }
   ;(VisaApplication as any).findOne = (f: any) =>
      query(apps.find((a) => Object.entries(f).every(([k, v]) => String(a[k]) === String(v))) ?? null)

   const form = (over: Record<string, string> = {}) => ({
      countryId: String(france._id),
      townId: String(france.towns[0]._id),
      offerId: String(france.offers[0]._id),
      personTypeId: String(adultType._id),
      departureDate: inDays(30),
      returnDate: inDays(45),
      stayFrom: inDays(30),
      stayTo: inDays(44),
      purpose: 'Tourisme à Paris',
      stayAddress: '12 rue de Rivoli, Paris',
      invitationLetter: 'false',
      firstName: 'Aline',
      lastName: 'Kabila',
      dateOfBirth: '1990-04-12',
      nationality: 'cd',
      passportNumber: 'OP 1234567',
      passportExpiry: inDays(400),
      currency: 'USD',
      locale: 'en',
      acceptedTerms: 'true',
      ...over,
   })
   let keyCount = 0
   const submit = (body: Record<string, string>, files: Record<string, any[]> = { passport: [file(PDF, 'passport.pdf')] }, who: any = mine, key = `k-${++keyCount}`) =>
      call(createVisaApplication, { header: (h: string) => (h === 'Idempotency-Key' ? key : undefined), body, files, customer: who })

   console.log('\nSubmitting an application')
   let first: any
   await check('a full form: 201, the fee converted at the office rate, the passport stored privately as what it is', async () => {
      const out = await submit(form(), { passport: [file(PDF, 'passeport.html')], hotel: [file(JPEG, 'hotel.jpg')] })
      assert.ok(!out.error, out.error?.message)
      assert.strictEqual(out.status, 201)
      first = out.body.application
      assert.match(first.reference, /^EV-\d{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
      // 100 000 FC at 2 850 FC per dollar: 35.09 → 3 509 cents, rounded up as orders are.
      assert.deepStrictEqual(first.fee, { CDF: 100_000, chargedCurrency: 'USD', chargedTotal: 3_509 })
      assert.deepStrictEqual(first.embassyFee, { CDF: 260_000, USD: 9_123, EUR: 8_388 })
      assert.strictEqual(first.status, 'SUBMITTED')
      assert.strictEqual(first.paymentStatus, 'UNPAID')
      assert.strictEqual(first.traveller.passportNumberMasked, '•••••4567')
      assert.strictEqual(first.traveller.nationality, 'CD')
      assert.strictEqual(first.rush, false)
      assert.strictEqual(first.minor, false)
      assert.deepStrictEqual(first.documents.map((x: any) => [x.kind, x.fileName, x.fromOffice]), [
         ['PASSPORT', 'passeport.pdf', false],
         ['HOTEL', 'hotel.jpg', false],
      ])
      const doc = apps[0]
      assert.strictEqual(doc.passportNumber, 'OP1234567')
      assert.ok(doc.documents.every((x: any) => x.storageKey.startsWith(`private/visas/${first.reference.toLowerCase()}/`)))
      assert.strictEqual(doc.documents[0].mimeType, 'application/pdf')
      assert.ok(doc.consent.textShown.startsWith('Our service fee covers'), 'the English sentence was not kept')
      assert.strictEqual(doc.fxRate, 2_850)
   })
   await check('the same key again: the same application, not a second one; another customer: 409', async () => {
      const again = await submit(form(), undefined, mine, 'k-1')
      assert.strictEqual(again.status, 200)
      assert.strictEqual(again.body.application.reference, first.reference)
      assert.strictEqual(apps.length, 1)
      const stranger = await submit(form(), undefined, other, 'k-1')
      assert.strictEqual(stranger.error?.code, 'IDEMPOTENCY_KEY_USED')
   })
   await check('refused before anything is stored: no key, no terms, no passport, a fake PDF, a passport too short-lived', async () => {
      const before = stored.size
      const noKey = await call(createVisaApplication, { body: form(), files: {}, customer: mine })
      assert.strictEqual(noKey.error?.code, 'IDEMPOTENCY_KEY_REQUIRED')
      assert.strictEqual((await submit(form({ acceptedTerms: 'false' }))).error?.code, 'TERMS_REQUIRED')
      assert.strictEqual((await submit(form(), {})).error?.code, 'PASSPORT_REQUIRED')
      assert.strictEqual((await submit(form(), { passport: [file(HTML, 'passport.pdf')] })).error?.code, 'FILE_TYPE_NOT_ALLOWED')
      const short = await submit(form({ passportExpiry: inDays(60) }))
      assert.strictEqual(short.error?.code, 'PASSPORT_EXPIRES_TOO_SOON')
      assert.strictEqual((await submit(form({ departureDate: inDays(-1) }))).error?.code, 'DEPARTURE_IN_PAST')
      assert.strictEqual(
         (await submit(form(), { passport: [file(PDF, 'p.pdf')], invitation: [file(PDF, 'i.pdf')] })).error?.code,
         'INVITATION_NOT_EXPECTED'
      )
      assert.strictEqual(stored.size, before, 'a refused submit left files behind')
      assert.strictEqual(apps.length, 1)
   })
   await check('the choices must be active and belong together; a booking reference must be theirs', async () => {
      assert.strictEqual((await submit(form({ townId: String(france.towns[1]._id) }))).error?.code, 'CHOICE_UNAVAILABLE')
      assert.strictEqual((await submit(form({ offerId: String(new Types.ObjectId()) }))).error?.code, 'CHOICE_UNAVAILABLE')
      assert.strictEqual((await submit(form({ countryId: { $ne: null } as any }))).error?.code, 'CHOICE_UNAVAILABLE')
      assert.strictEqual((await submit(form({ bookingReference: 'FA-THEIR-S0000' }))).error?.code, 'BOOKING_NOT_FOUND')
      const ok = await submit(form({ bookingReference: 'fa-mine1-23456' }))
      assert.ok(!ok.error, ok.error?.message)
      assert.strictEqual(ok.body.application.bookingReference, 'FA-MINE1-23456')
   })
   await check('a minor type for an adult is refused; a minor leaving in 5 days is flagged minor and rush', async () => {
      assert.strictEqual((await submit(form({ personTypeId: String(minorType._id) }))).error?.code, 'NOT_A_MINOR')
      const kid = await submit(
         form({
            personTypeId: String(minorType._id),
            dateOfBirth: '2015-06-01',
            departureDate: inDays(5),
            stayFrom: inDays(5),
            stayTo: inDays(10),
            returnDate: inDays(10),
            currency: 'CDF',
         })
      )
      assert.ok(!kid.error, kid.error?.message)
      assert.strictEqual(kid.body.application.minor, true)
      assert.strictEqual(kid.body.application.rush, true)
      assert.deepStrictEqual(kid.body.application.fee, { CDF: 100_000, chargedCurrency: 'CDF', chargedTotal: 100_000 })
   })

   console.log("\nThe customer's own applications")
   await check("someone else's application is a 404, theirs is read back", async () => {
      const ref = first.reference
      const theirs = await call(getMyVisaApplication, { params: { reference: ref }, customer: other })
      assert.strictEqual(theirs.error?.statusCode, 404)
      const own = await call(getMyVisaApplication, { params: { reference: ref.toLowerCase() }, customer: mine })
      assert.strictEqual(own.body.application.reference, ref)
      const cancel = await call(cancelMyVisaApplication, { params: { reference: ref }, customer: other })
      assert.strictEqual(cancel.error?.statusCode, 404)
      assert.strictEqual(apps[0].status, 'SUBMITTED')
   })
   await check('sending documents answers a request: back to review, documents received last; a fake file is refused', async () => {
      const a = apps[0]
      a.status = 'INFO_REQUESTED'
      const bad = await call(addMyVisaDocuments, {
         params: { reference: a.reference },
         customer: mine,
         files: [file(HTML, 'statement.pdf')],
         body: { kinds: '["OTHER"]' },
      })
      assert.strictEqual(bad.error?.code, 'FILE_TYPE_NOT_ALLOWED')
      assert.strictEqual(a.status, 'INFO_REQUESTED')
      const wrongKind = await call(addMyVisaDocuments, {
         params: { reference: a.reference },
         customer: mine,
         files: [file(PDF, 'visa.pdf')],
         body: { kinds: '["VISA"]' },
      })
      assert.strictEqual(wrongKind.error?.code, 'INVALID_KINDS', 'a customer attached a "visa"')
      const out = await call(addMyVisaDocuments, {
         params: { reference: a.reference },
         customer: mine,
         files: [file(PNG, 'statement.png')],
         body: { kinds: '["OTHER"]' },
      })
      assert.ok(!out.error, out.error?.message)
      assert.strictEqual(a.status, 'IN_REVIEW')
      assert.strictEqual(a.timeline.at(-1).event, 'DOCUMENTS_RECEIVED')
      assert.strictEqual(a.documents.length, 3)
   })
   await check('the customer may cancel while under review, not once lodged', async () => {
      const a = apps[1]
      a.status = 'LODGED'
      const late = await call(cancelMyVisaApplication, { params: { reference: a.reference }, customer: mine, body: {} })
      assert.strictEqual(late.error?.code, 'VISA_NOT_CANCELLABLE')
      a.status = 'IN_REVIEW'
      const ok = await call(cancelMyVisaApplication, { params: { reference: a.reference }, customer: mine, body: { note: 'Trip off' } })
      assert.ok(!ok.error, ok.error?.message)
      assert.strictEqual(a.status, 'CANCELLED')
      assert.deepStrictEqual(ok.body.application.cancellation, { reasonCode: 'CUSTOMER_REQUEST' })
      assert.ok(a.closedAt instanceof Date)
   })

   console.log('\nThe office')
   const office = (handler: any, a: any, body: Record<string, unknown>) => {
      ;(VisaApplication as any).findById = () => query(a)
      a.populate = async () => a
      return call(handler, { params: { id: String(a._id) }, body, admin: { email: 'office@test' } })
   }
   await check('lodging an unpaid application is a 409; once paid it goes through, and a second payment changes nothing', async () => {
      const a = apps[0]
      a.status = 'IN_REVIEW'
      const early = await office(transitionApplication, a, { to: 'LODGED' })
      assert.strictEqual(early.error?.code, 'VISA_UNPAID')
      const paid = await office(confirmPayment, a, { reason: 'Cash, receipt 42' })
      assert.ok(!paid.error, paid.error?.message)
      assert.strictEqual(paid.body.application.paymentStatus, 'PAID')
      const again = await office(confirmPayment, a, {})
      assert.strictEqual(again.status, 200)
      assert.strictEqual(a.timeline.filter((t: any) => t.event === 'PAYMENT_RECEIVED').length, 1)
      const lodged = await office(transitionApplication, a, { to: 'LODGED' })
      assert.ok(!lodged.error, lodged.error?.message)
      assert.strictEqual(lodged.body.application.status, 'LODGED')
      assert.deepStrictEqual(lodged.body.application.allowedTransitions, ['APPOINTMENT', 'APPROVED', 'REFUSED'])
   })
   ;(VisaApplication as any).findById = async () => null

   console.log('\nWhat the public sees')
   await check('never the passport number, a storage key, the office notes or who acted', () => {
      const a = apps[0]
      a.internalNotes = 'LEAKED note'
      a.infoRequest = { message: 'Send a statement', at: new Date(), by: 'LEAKED@office' }
      a.cancellation = { reasonCode: 'OTHER', note: 'LEAKED reason', at: new Date(), by: 'LEAKED@office' }
      a.timeline.push({ at: new Date(), event: 'NOTE_ADDED', detail: 'LEAKED', actorEmail: 'LEAKED@office' })
      const out = JSON.stringify(presentPublicApplication(a))
      for (const bad of ['OP1234567', 'storageKey', 'private/visas', 'LEAKED', 'internalNotes', 'passportNumber"', 'customer', 'idempotency', 'consent']) {
         assert.ok(!out.includes(bad), `the public application carries "${bad}": ${out}`)
      }
      assert.ok(out.includes('••••4567'))
   })

   console.log('\nRetention')
   await check('closed long enough: every file but the issued visa is deleted, once', async () => {
      const a: any = new VisaApplication({
         reference: 'EV-2601-OLD1',
         status: 'COMPLETED',
         closedAt: new Date(Date.now() - 91 * 86_400_000),
         documents: [
            { kind: 'PASSPORT', storageKey: 'private/visas/ev-2601-old1/p.pdf', uploadedBy: 'CUSTOMER' },
            { kind: 'PHOTO', storageKey: 'private/visas/ev-2601-old1/ph.jpg', uploadedBy: 'CUSTOMER' },
            { kind: 'VISA', storageKey: 'private/visas/ev-2601-old1/visa.pdf', uploadedBy: 'office@test' },
         ],
         timeline: [],
      })
      a.save = async () => a
      let asked: any
      ;(VisaApplication as any).find = (f: any) => ((asked = f), { limit: async () => [a] })
      removed.length = 0
      const out = await purgeVisaDocuments()
      assert.deepStrictEqual(out, { applications: 1, files: 2 })
      assert.deepStrictEqual(removed.sort(), ['private/visas/ev-2601-old1/p.pdf', 'private/visas/ev-2601-old1/ph.jpg'])
      assert.deepStrictEqual(a.documents.map((x: any) => x.kind), ['VISA'])
      assert.ok(a.documentsPurgedAt instanceof Date)
      assert.strictEqual(a.timeline.at(-1).event, 'DOCUMENTS_PURGED')
      // Only closed ones, past the retention, not done before.
      assert.deepStrictEqual(asked.status, { $in: ['COMPLETED', 'CANCELLED'] })
      assert.deepStrictEqual(asked.documentsPurgedAt, { $exists: false })
      assert.ok(Math.abs(asked.closedAt.$lt.getTime() - (Date.now() - 90 * 86_400_000)) < 5_000)
   })

   console.log(failures === 0 ? '\nAll E-Visa checks passed.\n' : `\n${failures} E-Visa check(s) FAILED.\n`)
   process.exit(failures === 0 ? 0 : 1)
}

void main()
