import { Types } from 'mongoose'
import { customerLocale, ORDER_STATUS, PAYMENT_STATUS, VERTICALS } from '../constants/domain.constants'
import { CONTRACT_TEMPLATE_DEFAULTS } from '../constants/contract.defaults'
import { Contract, CONTRACT_KINDS, CONTRACT_STATUS, ContractKind, ContractTemplate, IContract } from '../model/contractModel'
import { Customer } from '../model/customerModel.admin'
import { NOTIFICATION_EVENTS } from '../model/enquiryModel'
import { Listing } from '../model/listingModel'
import { Order } from '../model/orderModel'
import { getSettings } from '../model/settingsModel'
import AppError from '../utils/appError'
import { Equipment } from '../model/equipmentModel'
import { clientNameOf, equipmentLineOf } from './equipment.service'
import { money, notifyOrder } from './notifications/notify.service'
import { cleanText } from './visa.service'

/**
 * Contracts of equipment and car rentals, and equipment sales (round 13,
 * 2026-12-04). Made when the booking is paid, from the office's template (or
 * the default), rendered once and frozen; signed on screen by the client and
 * by the agency, in either order. Once both have signed it is locked.
 */

export const CONTRACT_PLACEHOLDERS = [
   'agency_name',
   'agency_address',
   'contract_number',
   'date',
   'client_name',
   'client_phone',
   'item',
   'quantity',
   'start',
   'end',
   'duration',
   'total',
   'deposit',
   'collection_address',
   'installation_address',
   'order_reference',
   'vehicle',
] as const
type Vars = Partial<Record<(typeof CONTRACT_PLACEHOLDERS)[number], string>>

/** The contract a booking takes, or null when it takes none. */
export const contractKindOf = (order: { items?: any[]; equipment?: any }): ContractKind | null => {
   if (equipmentLineOf(order)) return order.equipment?.mode === 'SALE' ? 'EQUIPMENT_SALE' : 'EQUIPMENT_RENTAL'
   if ((order.items ?? []).some((i: any) => i?.vertical === VERTICALS.CAR)) return 'CAR_RENTAL'
   return null
}

export const isContractKind = (v: unknown): v is ContractKind => (CONTRACT_KINDS as readonly unknown[]).includes(v)

/** {{name}} → its value; unknown or missing ones render empty. */
export const renderContract = (body: string, vars: Vars) =>
   body
      .replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, key: string) => (vars as Record<string, string | undefined>)[key] ?? '')
      // A blank value (no office address entered yet) must not leave "Flexi Agency, , ci-après".
      .replace(/,[ \t]*,/g, ',')

/** Names used in a template that are not placeholders. */
export const unknownPlaceholders = (body: string) =>
   [...body.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)]
      .map((m) => m[1])
      .filter((k) => !(CONTRACT_PLACEHOLDERS as readonly string[]).includes(k))

// ---------------------------------------------------------------- signatures

/** The box a signature is drawn in; coordinates must fall inside it (1 px of slack for rounding). */
export const SIGNATURE_BOX = { width: 600, height: 200 }
const ARGS: Record<string, number> = { M: 2, L: 2, Q: 4, C: 6, Z: 0 }
const TOKEN = /[MLQCZ]|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?/g
/** "Two strokes' worth" of drawing, in coordinate pairs: one continuous stroke is fine; a tap is not a signature. */
export const MIN_SIGNATURE_POINTS = 10

/**
 * A signature as the pads send it: an SVG path `d` drawn in the 600×200 box,
 * absolute M, L, Q, C and Z commands with numbers only, at most 30 000
 * characters, with at least 10 coordinate pairs (one stroke or several).
 * Returns it trimmed; anything else is a 400 INVALID_SIGNATURE.
 */
export const parseSignature = (raw: unknown): string => {
   const bad = (why: string) => new AppError(`Signature: ${why}`, 400, 'INVALID_SIGNATURE')
   if (typeof raw !== 'string' || !raw.trim()) throw bad('draw it in the box')
   const d = raw.trim()
   if (d.length > 30_000) throw bad('too long (30 000 characters at most)')
   if (d.replace(TOKEN, ' ').replace(/[\s,]+/g, '') !== '') throw bad('only M, L, Q, C and Z commands with numbers')
   const tokens = d.match(TOKEN) ?? []
   if (tokens[0] !== 'M') throw bad('a path starts with M')
   let points = 0
   let cmd = ''
   let nums: number[] = []
   const flush = () => {
      if (!cmd) return
      const need = ARGS[cmd]
      if (need === 0 ? nums.length !== 0 : nums.length === 0 || nums.length % need !== 0) {
         throw bad(`${cmd} takes ${need ? `${need} numbers (or a multiple)` : 'no numbers'}`)
      }
      for (let i = 0; i < nums.length; i += 2) {
         const [x, y] = [nums[i], nums[i + 1]]
         if (!(x >= -1 && x <= SIGNATURE_BOX.width + 1 && y >= -1 && y <= SIGNATURE_BOX.height + 1)) {
            throw bad(`a point (${x}, ${y}) is outside the ${SIGNATURE_BOX.width}×${SIGNATURE_BOX.height} box`)
         }
         points++
      }
   }
   for (const t of tokens) {
      if (ARGS[t] !== undefined) {
         flush()
         cmd = t
         nums = []
      } else {
         nums.push(Number(t))
      }
   }
   flush()
   if (points < MIN_SIGNATURE_POINTS) throw bad('too short: sign with your name or initials')
   return d
}

// ------------------------------------------------------------------- the text

const longDay = (d: Date, lang: 'fr' | 'en') =>
   new Intl.DateTimeFormat(lang === 'fr' ? 'fr-FR' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d)

/** A wall-clock time as written: "5 décembre 2026 à 08:00" / "5 December 2026, 08:00". */
const when = (d: Date | undefined, lang: 'fr' | 'en') =>
   d ? `${longDay(d, lang)}${lang === 'fr' ? ' à ' : ', '}${new Date(d).toISOString().slice(11, 16)}` : ''

/** "3 jours et 4 heures" / "3 days and 4 hours". */
export const durationText = (hours: number, lang: 'fr' | 'en') => {
   const days = Math.floor(hours / 24)
   const rest = hours % 24
   const word = (n: number, fr: string, en: string) => `${n} ${lang === 'fr' ? fr : en}${n > 1 ? 's' : ''}`
   const parts = [days && word(days, 'jour', 'day'), rest && word(rest, 'heure', 'hour')].filter(Boolean)
   return parts.join(lang === 'fr' ? ' et ' : ' and ') || ''
}

/** The values a contract is rendered with. Pure, so the self-check can read it. */
export const contractVars = (
   o: {
      reference: string
      items?: any[]
      equipment?: any
      pickup?: any
      installation?: any
      chargedTotal: number
      chargedCurrency: string
   },
   ctx: {
      number: string
      lang: 'fr' | 'en'
      now?: Date
      agency: { name: string; address: string }
      client: { name: string; phone: string }
      /** A car rental's listing: its make, model, deposit and pick-up places. */
      car?: any
      /** The item's name in this language; the booking's own label (French) without it. */
      item?: string
   }
): Vars => {
   const { lang } = ctx
   const kind = contractKindOf(o)
   const line = kind === 'CAR_RENTAL' ? (o.items ?? []).find((i: any) => i.vertical === VERTICALS.CAR) : equipmentLineOf(o)
   const qty = line?.quantity ?? 1
   const start = line?.startDate ? new Date(line.startDate) : undefined
   const end = line?.endDate ? new Date(line.endDate) : undefined
   const hours = line?.rentalHours ?? (start && end ? Math.ceil((end.getTime() - start.getTime()) / 3_600_000) : 0)
   const carAttrs = ctx.car?.attributes ?? {}
   const deposit = kind === 'CAR_RENTAL' ? (Number(carAttrs.deposit) || 0) * qty : Number(o.equipment?.deposit) || 0
   const vehicle = [carAttrs.make, carAttrs.model, carAttrs.year].filter(Boolean).join(' ')
   const join = (...parts: unknown[]) => parts.filter((p) => typeof p === 'string' && p.trim()).join(', ')
   return {
      agency_name: ctx.agency.name,
      agency_address: ctx.agency.address,
      contract_number: ctx.number,
      date: longDay(ctx.now ?? new Date(), lang),
      client_name: ctx.client.name,
      client_phone: ctx.client.phone,
      item: ctx.item || (line?.listingLabel ?? ''),
      quantity: String(qty),
      start: when(start, lang),
      end: when(end, lang),
      duration: hours ? durationText(hours, lang) : '',
      total: money(o.chargedTotal, o.chargedCurrency),
      // No deposit is "0 FC": "a security deposit of none is handed to the Seller" was printed.
      deposit: money(Math.max(deposit, 0)),
      collection_address:
         kind === 'CAR_RENTAL'
            ? (carAttrs.pickupLocations ?? []).filter(Boolean).join(' / ') || ctx.car?.city || ''
            : join(o.pickup?.address, o.pickup?.city),
      installation_address: join(o.installation?.address, o.installation?.city),
      order_reference: o.reference,
      vehicle: kind === 'CAR_RENTAL' ? vehicle || line?.listingLabel || '' : '',
   }
}

/** The office's wording for a kind, or the default (version 0). */
export const templateFor = async (kind: ContractKind) => {
   const stored = await ContractTemplate.findOne({ kind }).lean()
   return stored
      ? { body: { fr: stored.body.fr, en: stored.body.en ?? '' }, version: stored.version, isDefault: false, updatedAt: stored.updatedAt }
      : { body: CONTRACT_TEMPLATE_DEFAULTS[kind], version: 0, isDefault: true, updatedAt: undefined }
}

// --------------------------------------------------------------- the record

/** "CTR-YYMM-NNNN": the month it was made and four random digits, as job and visa references are made. */
export const makeContractNumber = (now = new Date()) =>
   `CTR-${now.toISOString().slice(2, 4)}${now.toISOString().slice(5, 7)}-${String(Math.floor(Math.random() * 10_000)).padStart(4, '0')}`

const freshContractNumber = async () => {
   for (let attempt = 0; attempt < 10; attempt++) {
      const n = makeContractNumber()
      if (!(await Contract.exists({ number: n }))) return n
   }
   throw new AppError('Could not allocate a contract number. Try again.', 503)
}

/**
 * A booking's contract in French and, when the wording has it, in English,
 * from a template: the same numbers, dates and parties, the item by its name
 * in each language.
 */
const renderBodies = async (order: any, kind: ContractKind, template: { body: { fr: string; en?: string } }, number: string, now = new Date()) => {
   const carLine = kind === 'CAR_RENTAL' ? order.items.find((i: any) => i.vertical === VERTICALS.CAR) : null
   const eqLine = equipmentLineOf(order)
   const [customer, settings, car, equipment] = await Promise.all([
      Customer.findById(order.customer).select('firstName lastName phone locale').lean(),
      getSettings(),
      carLine ? Listing.findById(carLine.listingId).select('attributes city').lean() : null,
      eqLine ? Equipment.findById(eqLine.listingId).select('name').lean() : null,
   ])
   const office = primaryOffice(settings)
   const ctx = {
      number,
      now,
      agency: {
         name: settings.companyName || 'Flexi Agency',
         address: [office?.streetAddress, office?.city].filter(Boolean).join(', '),
      },
      client: {
         name: clientNameOf(order, customer),
         phone: (customer as any)?.phone ?? '',
      },
      car,
   }
   const render = (lang: 'fr' | 'en') =>
      renderContract(
         template.body[lang]!,
         contractVars(order, { ...ctx, lang, item: lang === 'en' ? (equipment as any)?.name?.en?.trim() || undefined : undefined })
      )
   return { fr: render('fr'), en: template.body.en?.trim() ? render('en') : undefined, customer }
}

/**
 * Renders and stores a contract for a paid booking, in both languages; `body`
 * is the one of the customer's language when it is English, else the French.
 * The caller has checked there is no current one (the unique index is the backstop).
 */
export const generateContract = async (order: any) => {
   const kind = contractKindOf(order)
   if (!kind) throw new AppError('This booking takes no contract', 409, 'CONTRACT_NOT_APPLICABLE')
   const template = await templateFor(kind)
   const number = await freshContractNumber()
   const { fr, en, customer } = await renderBodies(order, kind, template, number)
   const lang: 'fr' | 'en' = customerLocale(order.consent?.locale, (customer as any)?.locale) === 'en' && en ? 'en' : 'fr'
   return Contract.create({
      order: order._id,
      kind,
      number,
      language: lang,
      body: lang === 'en' ? en : fr,
      bodies: { fr, en },
      templateVersion: template.version,
      status: CONTRACT_STATUS.AWAITING_SIGNATURES,
      isCurrent: true,
   })
}

/**
 * A contract from before both languages were kept gets the missing one now, as
 * of the day it was made — only while the wording it was made from is still
 * the current one: a text that never went with it must not appear beside a
 * signature. Its own text is never touched. A failure leaves it as it is.
 */
const withBothLanguages = async (contract: IContract) => {
   if (contract.bodies?.fr && contract.bodies?.en) return contract
   try {
      const template = await templateFor(contract.kind)
      const other = contract.language === 'en' ? 'fr' : 'en'
      if (contract.bodies?.[other] || template.version !== contract.templateVersion || !template.body[other]?.trim()) return contract
      const order = await Order.findById(contract.order)
      if (!order) return contract
      const made = await renderBodies(order, contract.kind, template, contract.number, contract.createdAt)
      const bodies = { [contract.language]: contract.body, [other]: made[other] }
      await Contract.updateOne({ _id: contract._id }, { $set: { bodies } })
      contract.set('bodies', bodies)
   } catch (err) {
      console.error(`[contract] ${contract.number}: second language not made:`, (err as Error).message)
   }
   return contract
}

/** The contract that counts on an order: the current one, else the newest (voided) one; in both languages. */
export const contractOfOrder = async (orderId: unknown) => {
   const contract =
      (await Contract.findOne({ order: orderId, isCurrent: true })) ?? (await Contract.findOne({ order: orderId }).sort({ createdAt: -1 }))
   return contract && withBothLanguages(contract)
}

/** What a contract is shown in: the languages it has, its own always. */
export const contractBodies = (c: { language: 'fr' | 'en'; body: string; bodies?: { fr?: string; en?: string } }) => ({
   fr: c.bodies?.fr || (c.language === 'fr' ? c.body : undefined),
   en: c.bodies?.en || (c.language === 'en' ? c.body : undefined),
})

/**
 * Paid: its contract, made now if it has none. Never throws (a payment must
 * not fail over a contract) and tells the customer once, by push. Two callers
 * at the same moment make one: the second hits the unique index and stops.
 */
export const ensureContract = async (orderId: Types.ObjectId): Promise<IContract | null> => {
   try {
      const order = await Order.findById(orderId)
      if (!order || order.paymentStatus !== PAYMENT_STATUS.PAID || order.status === ORDER_STATUS.CANCELLED) return null
      if (!contractKindOf(order)) return null
      const have = await Contract.findOne({ order: order._id, isCurrent: true })
      if (have) return have
      const made = await generateContract(order)
      await Order.updateOne(
         { _id: order._id },
         { $push: { timeline: { at: new Date(), event: 'CONTRACT_GENERATED', detail: made.number, actorEmail: 'system' } } }
      )
      void notifyOrder(NOTIFICATION_EVENTS.CONTRACT_READY, order._id)
      return made
   } catch (err: any) {
      if (err?.code !== 11000) console.error(`[contract] for order ${orderId} not made:`, err?.message)
      return null
   }
}

/**
 * The booking was cancelled: a contract not signed by both is voided; a
 * signed one stays as it is, marked with the cancellation.
 */
export const voidContractsOnCancel = async (order: { _id: unknown; items?: any[]; equipment?: any }) => {
   if (!contractKindOf(order)) return
   const now = new Date()
   await Contract.updateMany(
      { order: order._id, isCurrent: true, status: { $ne: CONTRACT_STATUS.SIGNED } },
      { $set: { status: CONTRACT_STATUS.VOID, isCurrent: false, voidReason: 'Booking cancelled', voidedAt: now } }
   )
   await Contract.updateMany(
      { order: order._id, isCurrent: true, status: CONTRACT_STATUS.SIGNED },
      { $set: { orderCancelledAt: now } }
   )
}

/** Voids a contract nobody has signed yet (the office regenerating it). False when someone signed meanwhile. */
export const voidUnsigned = async (id: unknown, reason: string) =>
   (
      await Contract.updateOne(
         { _id: id, status: CONTRACT_STATUS.AWAITING_SIGNATURES },
         { $set: { status: CONTRACT_STATUS.VOID, isCurrent: false, voidReason: reason, voidedAt: new Date() } }
      )
   ).modifiedCount === 1

export type SignSide = 'CLIENT' | 'AGENCY'

/** The status after `side` signs, or the code refusing it. */
export const statusAfterSigning = (c: { status: string; client?: unknown; agency?: unknown }, side: SignSide) => {
   if (c.status === CONTRACT_STATUS.VOID) return { refused: 'CONTRACT_VOID' as const }
   if (side === 'CLIENT' ? c.client : c.agency) return { refused: 'CONTRACT_ALREADY_SIGNED' as const }
   const other = side === 'CLIENT' ? c.agency : c.client
   return { status: other ? CONTRACT_STATUS.SIGNED : side === 'CLIENT' ? CONTRACT_STATUS.CLIENT_SIGNED : CONTRACT_STATUS.AGENCY_SIGNED }
}

/**
 * One side signs: `name` (required, 120 at most) and the drawn signature.
 * Refused with a 409 when the contract is void, that side has signed, or the
 * contract changed under the request (both sides signing at the same instant).
 */
export const signContract = async (
   contract: IContract,
   side: SignSide,
   input: { name: unknown; signature: unknown; language?: unknown },
   who: { via?: 'CUSTOMER' | 'OFFICE'; ip?: string; userAgent?: string; adminEmail?: string }
) => {
   const name = cleanText(input.name, 120)
   if (!name) throw new AppError('Type the name of the person signing', 400, 'NAME_REQUIRED')
   const signature = parseSignature(input.signature)
   const next = statusAfterSigning(contract, side)
   if ('refused' in next) {
      throw new AppError(
         next.refused === 'CONTRACT_VOID' ? 'This contract was cancelled' : 'This contract is already signed on that side',
         409,
         next.refused
      )
   }
   const signedAt = new Date()
   // The version they had on screen, when it is one this contract has.
   const language = (input.language === 'fr' || input.language === 'en') && contractBodies(contract)[input.language] ? input.language : contract.language
   const block =
      side === 'CLIENT'
         ? { client: { name, signature, signedAt, ip: who.ip, userAgent: who.userAgent?.slice(0, 300), via: who.via ?? 'CUSTOMER', language } }
         : { agency: { name, signature, signedAt, adminEmail: who.adminEmail, language } }
   const updated = await Contract.findOneAndUpdate(
      { _id: contract._id, status: contract.status },
      { $set: { status: next.status, ...block } },
      { new: true }
   )
   if (!updated) throw new AppError('This contract changed meanwhile. Reload it.', 409, 'CONTRACT_CHANGED')
   await Order.updateOne(
      { _id: contract.order },
      {
         $push: {
            timeline: {
               at: signedAt,
               event: side === 'CLIENT' ? 'CONTRACT_CLIENT_SIGNED' : 'CONTRACT_AGENCY_SIGNED',
               detail: `${contract.number}, ${name}${side === 'CLIENT' ? ` (${who.via === 'OFFICE' ? "on the office's screen" : 'website or app'})` : ''}`,
               actorEmail: who.adminEmail ?? 'customer',
            },
         },
      }
   )
   return updated
}

// ------------------------------------------------------------------- issuer

/** The office contracts and invoices name: the primary one, else the first. */
const primaryOffice = (settings: any) => settings?.offices?.find((o: any) => o.isPrimary) ?? settings?.offices?.[0]

/**
 * Who issues contracts and invoices, as printed at their top right beside the
 * logo (the client, 2026-12-11): the company name, then the address, phone and
 * e-mail of the office marked as the default ("Principal") in Settings →
 * Offices — only those, never the support contact (the user, 2026-12-11) —
 * and the legal lines (RCCM, Id. Nat., N° Impôt…). Today's settings, not a
 * copy kept with the document, so a contract made before the lines were typed
 * shows them too.
 */
export const issuerOf = (settings: any) => {
   const office = primaryOffice(settings)
   return {
      name: settings?.companyName || 'Flexi Agency',
      address: [office?.streetAddress, office?.city].filter(Boolean).join(', '),
      phone: office?.phone || '',
      email: office?.email || '',
      legal: String(settings?.legalInfo ?? '')
         .split('\n')
         .map((line) => line.trim())
         .filter(Boolean),
   }
}

/** A presented contract or invoice with `issuer`; null stays null. */
export const withIssuer = async <T extends object>(doc: T | null) => (doc ? { ...doc, issuer: issuerOf(await getSettings()) } : null)
