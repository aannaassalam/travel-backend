import mongoose, { Document, Schema, Types } from 'mongoose'
import { CURRENCIES } from '../constants/domain.constants'
import { decryptField, encryptField } from '../utils/fieldCrypto'
import { Localized, LocalizedText, localizedField, localizedText, Money, moneyField } from './shared.schema'

/**
 * E-Visa Application (2026-11-06): the office prepares and lodges a visa
 * application for a customer, for a service fee per country + visa type.
 *
 *   VisaType, VisaPersonType   the office's global lists
 *   VisaCountry                towns and offers (a visa type with its fees) per country
 *   VisaApplication            one traveller, one trip, moved through VISA_STATUS by the office
 *
 * The fee is paid like a booking: cash or mobile money at the office, confirmed
 * there. Passport scans are private files, deleted some days after the
 * application closes (services/visa.service purgeVisaDocuments).
 */

export const VISA_STATUS = {
   SUBMITTED: 'SUBMITTED',
   IN_REVIEW: 'IN_REVIEW',
   INFO_REQUESTED: 'INFO_REQUESTED',
   LODGED: 'LODGED',
   APPOINTMENT: 'APPOINTMENT',
   APPROVED: 'APPROVED',
   REFUSED: 'REFUSED',
   COMPLETED: 'COMPLETED',
   CANCELLED: 'CANCELLED',
} as const
export type VisaStatus = (typeof VISA_STATUS)[keyof typeof VISA_STATUS]

/** Every move the office may make; anything else is refused (services/visa.service applyMove). */
export const VISA_TRANSITIONS: Record<VisaStatus, VisaStatus[]> = {
   SUBMITTED: ['IN_REVIEW', 'INFO_REQUESTED', 'CANCELLED'],
   IN_REVIEW: ['INFO_REQUESTED', 'LODGED', 'CANCELLED'],
   INFO_REQUESTED: ['IN_REVIEW', 'CANCELLED'],
   LODGED: ['APPOINTMENT', 'APPROVED', 'REFUSED'],
   // APPOINTMENT → APPOINTMENT: rescheduled.
   APPOINTMENT: ['APPOINTMENT', 'APPROVED', 'REFUSED'],
   APPROVED: ['COMPLETED'],
   // The passport handed back.
   REFUSED: ['COMPLETED'],
   COMPLETED: [],
   CANCELLED: [],
}

export const CLOSED_VISA_STATUSES: VisaStatus[] = ['COMPLETED', 'CANCELLED']
/** What the customer may still cancel, and send documents to. */
export const CUSTOMER_EDITABLE_STATUSES: VisaStatus[] = ['SUBMITTED', 'IN_REVIEW', 'INFO_REQUESTED']

export const VISA_CANCEL_REASONS = ['CUSTOMER_REQUEST', 'NOT_PAID', 'INCOMPLETE', 'DUPLICATE', 'OTHER'] as const

export const VISA_DOCUMENT_KINDS = ['PASSPORT', 'HOTEL', 'INVITATION', 'PHOTO', 'OTHER', 'VISA'] as const
export type VisaDocumentKind = (typeof VISA_DOCUMENT_KINDS)[number]
/** What a customer may send; the issued visa is the office's. Also what the retention job deletes. */
export const CUSTOMER_DOCUMENT_KINDS: VisaDocumentKind[] = ['PASSPORT', 'HOTEL', 'INVITATION', 'PHOTO', 'OTHER']

export const VISA_ENTRIES = ['SINGLE', 'MULTIPLE'] as const

// ------------------------------------------------------------- the lists

export interface IVisaType extends Document {
   _id: Types.ObjectId
   name: Localized
   description: Localized
   sortOrder: number
   isActive: boolean
}

const visaTypeSchema = new Schema<IVisaType>(
   {
      name: localizedField({ required: true }),
      description: localizedField(),
      sortOrder: { type: Number, default: 0 },
      isActive: { type: Boolean, default: true },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const VisaType = mongoose.model<IVisaType>('VisaType', visaTypeSchema, 'visatypes')

export interface IVisaPersonType extends Document {
   _id: Types.ObjectId
   name: Localized
   description: Localized
   /** What this kind of traveller brings on top: a minor's parental consent and birth certificate. */
   extraDocuments: Localized
   isMinor: boolean
   sortOrder: number
   isActive: boolean
}

const visaPersonTypeSchema = new Schema<IVisaPersonType>(
   {
      name: localizedField({ required: true }),
      description: localizedField(),
      extraDocuments: localizedField(),
      isMinor: { type: Boolean, default: false },
      sortOrder: { type: Number, default: 0 },
      isActive: { type: Boolean, default: true },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const VisaPersonType = mongoose.model<IVisaPersonType>('VisaPersonType', visaPersonTypeSchema, 'visapersontypes')

// --------------------------------------------------------------- country

export interface IVisaTown {
   _id: Types.ObjectId
   name: LocalizedText
   isActive: boolean
}

export interface IVisaOffer {
   _id: Types.ObjectId
   visaType: Types.ObjectId
   /** Ours, charged: whole francs. */
   serviceFee: Money
   /** The embassy's, shown only (paid there): whole francs. */
   embassyFee: Money
   processingDays: number
   validityDays?: number
   entries: (typeof VISA_ENTRIES)[number]
   requiredDocuments: LocalizedText
   isActive: boolean
}

export interface IVisaCountry extends Document {
   _id: Types.ObjectId
   /** ISO 3166-1 alpha-2, upper case. */
   code: string
   name: Localized
   /** General requirements shown to customers. */
   notes: Localized
   /** The passport must be valid this many months after the stay ends; 0 = no rule. */
   passportValidityMonths: number
   /** On the website: only through publish (which checks publishBlockers) and deactivate. */
   isActive: boolean
   sortOrder: number
   towns: Types.DocumentArray<IVisaTown & Types.Subdocument>
   offers: Types.DocumentArray<IVisaOffer & Types.Subdocument>
   createdAt: Date
   updatedAt: Date
   publishBlockers(): string[]
}

const visaCountrySchema = new Schema<IVisaCountry>(
   {
      code: { type: String, required: true, unique: true, uppercase: true, trim: true, match: /^[A-Z]{2}$/ },
      name: localizedField({ required: true }),
      notes: localizedField(),
      passportValidityMonths: { type: Number, default: 6, min: 0, max: 60 },
      isActive: { type: Boolean, default: false, index: true },
      sortOrder: { type: Number, default: 0 },
      towns: {
         type: [
            new Schema(
               { name: localizedText({ required: true }), isActive: { type: Boolean, default: true } },
               { _id: true }
            ),
         ],
         default: [],
      },
      offers: {
         type: [
            new Schema(
               {
                  visaType: { type: Schema.Types.ObjectId, ref: 'VisaType', required: true },
                  serviceFee: moneyField({ required: true }),
                  embassyFee: moneyField(),
                  processingDays: { type: Number, required: true, min: 0, max: 365 },
                  validityDays: { type: Number, min: 1, max: 3650 },
                  entries: { type: String, enum: VISA_ENTRIES, default: 'SINGLE' },
                  requiredDocuments: localizedText(),
                  isActive: { type: Boolean, default: true },
               },
               { _id: true }
            ),
         ],
         default: [],
      },
   },
   { timestamps: true, optimisticConcurrency: true }
)

/** What a customer choosing this country must find: a name, a town, a visa to apply for. */
export const countryBlockers = (c: { name?: Localized; towns?: { isActive?: boolean }[]; offers?: { isActive?: boolean }[] }) => {
   const blockers: string[] = []
   if (!c.name?.fr) blockers.push('French name is required')
   if (!(c.towns ?? []).some((t) => t.isActive)) blockers.push('At least one active town is required')
   if (!(c.offers ?? []).some((o) => o.isActive)) blockers.push('At least one active visa offer is required')
   return blockers
}

visaCountrySchema.methods.publishBlockers = function (): string[] {
   return countryBlockers(this)
}

export const VisaCountry = mongoose.model<IVisaCountry>('VisaCountry', visaCountrySchema, 'visacountries')

// ----------------------------------------------------------- application

export interface IVisaDocument {
   _id: Types.ObjectId
   kind: VisaDocumentKind
   fileName: string
   storageKey: string
   mimeType: string
   size: number
   uploadedAt: Date
   /** 'CUSTOMER', or the office member's e-mail. */
   uploadedBy: string
}

export interface IVisaApplication extends Document {
   _id: Types.ObjectId
   /** "EV-YYMM-XXXX": what the customer quotes at the office. */
   reference: string
   idempotencyKey?: string
   customer: Types.ObjectId
   contactName: string
   phone: string
   email?: string
   firstName: string
   lastName: string
   dateOfBirth: Date
   nationality: string
   /** Encrypted at rest, select:false, masked on every read; see unmaskPassport. */
   passportNumber?: string
   passportExpiry: Date
   country: Types.ObjectId
   countryCode: string
   countryName: Localized
   townId: Types.ObjectId
   townName: Localized
   departureDate: Date
   returnDate: Date
   stayFrom: Date
   stayTo: Date
   purpose: string
   stayAddress: string
   invitationLetter: boolean
   bookingReference?: string
   visaType: Types.ObjectId
   visaTypeName: Localized
   offerId: Types.ObjectId
   personType: Types.ObjectId
   personTypeName: Localized
   processingDays: number
   /** Whole francs (the base). */
   fee: number
   chargedCurrency: string
   /** In `chargedCurrency`'s minor units (cents for USD and EUR, francs for CDF). */
   chargedTotal: number
   /** Francs per 1 unit of `chargedCurrency` (1 for CDF). */
   fxRate: number
   /** Whole francs, informative: paid at the embassy. */
   embassyFee: number
   paymentStatus: 'UNPAID' | 'PAID'
   paidAt?: Date
   paymentMethod: 'CASH'
   documents: Types.DocumentArray<IVisaDocument & Types.Subdocument>
   status: VisaStatus
   infoRequest?: { message: string; at: Date; by: string }
   appointment?: { at: Date; place?: string }
   decision?: {
      outcome: 'APPROVED' | 'REFUSED'
      at: Date
      reason?: string
      visaNumber?: string
      validFrom?: Date
      validTo?: Date
   }
   cancellation?: { reasonCode: string; note?: string; at: Date; by: string }
   /** When it became COMPLETED or CANCELLED: the retention clock. */
   closedAt?: Date
   rush: boolean
   minor: boolean
   consent?: { textShown: string; locale?: string; acceptedAt: Date; ip?: string; userAgent?: string }
   timeline: { _id?: Types.ObjectId; at: Date; event: string; detail?: string; reason?: string; actorEmail?: string }[]
   internalNotes: string
   documentsPurgedAt?: Date
   createdAt: Date
   updatedAt: Date
}

/** A nested record, absent until set. */
const record = (fields: Record<string, unknown>) => ({ type: new Schema(fields, { _id: false }), default: undefined })

const visaApplicationSchema = new Schema<IVisaApplication>(
   {
      reference: { type: String, required: true, unique: true },
      // Sparse: only the public create sets one.
      idempotencyKey: { type: String, unique: true, sparse: true },
      customer: { type: Schema.Types.ObjectId, ref: 'PlatformCustomer', required: true, index: true },
      contactName: { type: String, default: '' },
      phone: { type: String, default: '' },
      email: String,
      firstName: { type: String, required: true },
      lastName: { type: String, required: true },
      dateOfBirth: { type: Date, required: true },
      nationality: { type: String, required: true },
      passportNumber: {
         type: String,
         select: false,
         // §14.5, as an order traveller's documentNumber: encrypted with a separate key.
         set: encryptField,
         get: decryptField,
      },
      passportExpiry: { type: Date, required: true },
      country: { type: Schema.Types.ObjectId, ref: 'VisaCountry', required: true, index: true },
      countryCode: { type: String, required: true },
      countryName: { type: Schema.Types.Mixed, default: {} },
      townId: { type: Schema.Types.ObjectId, required: true },
      townName: { type: Schema.Types.Mixed, default: {} },
      departureDate: { type: Date, required: true },
      returnDate: { type: Date, required: true },
      stayFrom: { type: Date, required: true },
      stayTo: { type: Date, required: true },
      purpose: { type: String, default: '' },
      stayAddress: { type: String, default: '' },
      invitationLetter: { type: Boolean, default: false },
      bookingReference: String,
      visaType: { type: Schema.Types.ObjectId, ref: 'VisaType', required: true },
      visaTypeName: { type: Schema.Types.Mixed, default: {} },
      offerId: { type: Schema.Types.ObjectId, required: true },
      personType: { type: Schema.Types.ObjectId, ref: 'VisaPersonType', required: true },
      personTypeName: { type: Schema.Types.Mixed, default: {} },
      processingDays: { type: Number, default: 0 },
      fee: { type: Number, required: true, min: 0 },
      chargedCurrency: { type: String, enum: CURRENCIES, default: 'CDF' },
      chargedTotal: { type: Number, required: true, min: 0 },
      fxRate: { type: Number, default: 1 },
      embassyFee: { type: Number, default: 0, min: 0 },
      paymentStatus: { type: String, enum: ['UNPAID', 'PAID'], default: 'UNPAID', index: true },
      paidAt: Date,
      paymentMethod: { type: String, enum: ['CASH'], default: 'CASH' },
      documents: {
         type: [
            new Schema(
               {
                  kind: { type: String, enum: VISA_DOCUMENT_KINDS, required: true },
                  fileName: String,
                  storageKey: { type: String, required: true },
                  mimeType: String,
                  size: Number,
                  uploadedAt: { type: Date, default: Date.now },
                  uploadedBy: String,
               },
               { _id: true }
            ),
         ],
         default: [],
      },
      status: { type: String, enum: Object.values(VISA_STATUS), default: VISA_STATUS.SUBMITTED, index: true },
      infoRequest: record({ message: String, at: Date, by: String }),
      appointment: record({ at: Date, place: String }),
      decision: record({
         outcome: { type: String, enum: ['APPROVED', 'REFUSED'] },
         at: Date,
         reason: String,
         visaNumber: String,
         validFrom: Date,
         validTo: Date,
      }),
      cancellation: record({ reasonCode: { type: String, enum: VISA_CANCEL_REASONS }, note: String, at: Date, by: String }),
      closedAt: { type: Date, index: true },
      rush: { type: Boolean, default: false },
      minor: { type: Boolean, default: false },
      consent: record({ textShown: String, locale: String, acceptedAt: Date, ip: String, userAgent: String }),
      timeline: {
         type: [
            new Schema(
               { at: { type: Date, default: Date.now }, event: { type: String, required: true }, detail: String, reason: String, actorEmail: String },
               { _id: true }
            ),
         ],
         default: [],
      },
      internalNotes: { type: String, default: '' },
      documentsPurgedAt: Date,
   },
   { timestamps: true, optimisticConcurrency: true }
)

visaApplicationSchema.index({ status: 1, createdAt: -1 })

export const VisaApplication = mongoose.model<IVisaApplication>('VisaApplication', visaApplicationSchema, 'visaapplications')
