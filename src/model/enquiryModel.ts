import mongoose, { Document, Schema, Types } from 'mongoose'
import { VERTICALS } from '../constants/domain.constants'
import { LocalizedText, localizedText } from './shared.schema'

/**
 * §7: property is enquiry-driven and request-to-book is the recovery path for
 * thin inventory. Together a meaningful share of revenue — so this is a small
 * CRM, not a contact-form inbox.
 */

export const ENQUIRY_STAGES = {
   NEW: 'NEW',
   CONTACTED: 'CONTACTED',
   QUALIFIED: 'QUALIFIED',
   QUOTED: 'QUOTED',
   WON: 'WON',
   LOST: 'LOST',
} as const
export type EnquiryStage = (typeof ENQUIRY_STAGES)[keyof typeof ENQUIRY_STAGES]

export const ENQUIRY_KINDS = {
   PROPERTY: 'PROPERTY',
   REQUEST_TO_BOOK: 'REQUEST_TO_BOOK',
   /** The contact page's "Write to us": about nothing in the catalogue, so no vertical. */
   CONTACT: 'CONTACT',
} as const

/** §15: free text where an enum belongs destroys reporting within weeks. */
export const LOSS_REASONS = {
   PRICE: 'PRICE',
   NO_AVAILABILITY: 'NO_AVAILABILITY',
   UNRESPONSIVE: 'UNRESPONSIVE',
   CHOSE_COMPETITOR: 'CHOSE_COMPETITOR',
   NOT_SERIOUS: 'NOT_SERIOUS',
   OTHER: 'OTHER',
} as const

export interface IEnquiry extends Document {
   _id: Types.ObjectId
   reference: string
   kind: string
   stage: EnquiryStage
   vertical: string
   customerName: string
   phone: string
   email?: string
   message: string
   listingId?: Types.ObjectId
   listingLabel?: string
   /** A bus or flight request: the day and time asked for ("YYYY-MM-DD", "HH:MM"), and who travels. */
   trip?: { date: string; time: string; adults: number; children: number; infants: number }
   source: string
   /** §7: SLA timer runs from creation until first contact. */
   firstContactAt?: Date
   lossReason?: string
   contactLog: any
   /** Whole francs, like every price. */
   quotedAmount?: number
   /** 'CDF' on every quote made since prices are francs; absent on one still in USD cents. */
   quotedCurrency?: string
   quoteExpiresAt?: Date
   convertedOrder?: Types.ObjectId
   createdAt: Date
   updatedAt: Date
}

const enquirySchema = new Schema<IEnquiry>(
   {
      reference: { type: String, required: true, unique: true, index: true },
      kind: {
         type: String,
         enum: Object.values(ENQUIRY_KINDS),
         default: ENQUIRY_KINDS.PROPERTY,
         index: true,
      },
      stage: {
         type: String,
         enum: Object.values(ENQUIRY_STAGES),
         default: ENQUIRY_STAGES.NEW,
         index: true,
      },
      vertical: {
         type: String,
         enum: Object.values(VERTICALS),
         // A contact message has none: the admin then shows it as "General".
         default: function (this: IEnquiry) {
            return this.kind === ENQUIRY_KINDS.CONTACT ? undefined : VERTICALS.PROPERTY
         },
      },
      customerName: { type: String, required: true, trim: true },
      phone: { type: String, required: true, trim: true, index: true },
      email: { type: String, lowercase: true, trim: true },
      message: { type: String, default: '' },
      listingId: Schema.Types.ObjectId,
      listingLabel: String,
      trip: {
         type: new Schema(
            {
               date: String,
               time: String,
               adults: { type: Number, min: 1 },
               children: { type: Number, min: 0 },
               infants: { type: Number, min: 0 },
            },
            { _id: false }
         ),
         default: undefined,
      },
      source: { type: String, default: 'WEB' },
      firstContactAt: Date,
      lossReason: { type: String, enum: Object.values(LOSS_REASONS) },
      contactLog: {
         type: [
            {
               at: { type: Date, default: Date.now },
               kind: { type: String, enum: ['CALL', 'NOTE', 'QUOTE', 'VIEWING'] },
               detail: String,
               actorEmail: String,
            },
         ],
         default: [],
      },
      /** Whole francs — same money model as everything else. */
      quotedAmount: Number,
      /**
       * No default on purpose: a quote typed in USD cents before 2026-10-24 has
       * none, which is how scripts/migrateCdfBase knows to convert it once.
       */
      quotedCurrency: String,
      quoteExpiresAt: Date,
      convertedOrder: { type: Schema.Types.ObjectId, ref: 'Order' },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const Enquiry = mongoose.model<IEnquiry>('Enquiry', enquirySchema)

// ---------------------------------------------------------------------------

/**
 * §11 notification templates. One per event per channel, its wording in each
 * language the office typed (2026-10-31; a template saved before holds one
 * string, read as French). A customer gets their order's language, then
 * English, then French (notify.service); drivers and the office get French.
 *
 * §11 is explicit that notification content must NOT contain sensitive data —
 * no passport numbers, no full payment details, no permanent document links.
 * SMS is unencrypted in transit and persists on handsets indefinitely, so that
 * rule is enforced on save rather than left to whoever writes the copy.
 */
export const NOTIFICATION_EVENTS = {
   ORDER_CONFIRMED: 'ORDER_CONFIRMED',
   PAYMENT_RECEIVED: 'PAYMENT_RECEIVED',
   CASH_DEADLINE_REMINDER: 'CASH_DEADLINE_REMINDER',
   DOCUMENTS_ISSUED: 'DOCUMENTS_ISSUED',
   ORDER_CANCELLED: 'ORDER_CANCELLED',
   /** The office marked the booking completed: one of the few customer texts left (2026-10-26). */
   ORDER_COMPLETED: 'ORDER_COMPLETED',
   ENQUIRY_RECEIVED: 'ENQUIRY_RECEIVED',
   QUOTE_SENT: 'QUOTE_SENT',
   /** Transfers: to the customer as their ride moves, to the driver when given one, to the office on an alert. */
   /** A cash ride's booking text: the fare is paid to the driver, not at a counter (replaces ORDER_CONFIRMED). */
   TRANSFER_BOOKED: 'TRANSFER_BOOKED',
   TRANSFER_ASSIGNED: 'TRANSFER_ASSIGNED',
   TRANSFER_STARTED: 'TRANSFER_STARTED',
   TRANSFER_COMPLETED: 'TRANSFER_COMPLETED',
   DRIVER_RIDE_ASSIGNED: 'DRIVER_RIDE_ASSIGNED',
   /** To the driver a ride was taken off (cancelled, unassigned, given to another): do not go. */
   DRIVER_RIDE_REMOVED: 'DRIVER_RIDE_REMOVED',
   DRIVER_WELCOME: 'DRIVER_WELCOME',
   TRANSFER_ALERT: 'TRANSFER_ALERT',
   /** E-Visa (2026-11-06), to the customer: SMS + push, or push only (services/visa.service VISA_STATUS_EVENTS). */
   VISA_RECEIVED: 'VISA_RECEIVED',
   VISA_INFO_REQUESTED: 'VISA_INFO_REQUESTED',
   VISA_PAYMENT_RECEIVED: 'VISA_PAYMENT_RECEIVED',
   VISA_LODGED: 'VISA_LODGED',
   VISA_APPOINTMENT: 'VISA_APPOINTMENT',
   VISA_APPROVED: 'VISA_APPROVED',
   VISA_REFUSED: 'VISA_REFUSED',
   VISA_CANCELLED: 'VISA_CANCELLED',
   /** Recruitment (2026-11-27), push only: to the candidate, then to the recruiter. */
   JOB_APPLICATION_RECEIVED: 'JOB_APPLICATION_RECEIVED',
   JOB_APPLICATION_STATUS: 'JOB_APPLICATION_STATUS',
   RECRUITER_STATUS: 'RECRUITER_STATUS',
   JOB_POSTING_STATUS: 'JOB_POSTING_STATUS',
   JOB_CANDIDATES_TO_EVALUATE: 'JOB_CANDIDATES_TO_EVALUATE',
   /** Equipment and car rentals (2026-12-04), push only: the contract is ready to sign; the office moved a reported problem. */
   CONTRACT_READY: 'CONTRACT_READY',
   EQUIPMENT_ISSUE_UPDATE: 'EQUIPMENT_ISSUE_UPDATE',
   /** Equipment booked without a price (2026-12-28), push only (an e-mail goes too, see customerMail.service): the office set it. */
   PRICE_SET: 'PRICE_SET',
} as const

/** §11: a documented variable list, validated on save. */
export const TEMPLATE_VARIABLES = [
   'customer_name',
   'order_ref',
   'amount',
   'currency',
   'departure_date',
   'listing_title',
   'deadline',
   /**
    * The customer's link to their own order. This is what lets a GUEST track a
    * booking: the reference is the read capability, so possession of the link
    * is the authorisation - no account, no password, nothing to remember.
    */
   'order_link',
   /** Transfers: the ride as the customer, the driver and the office each see it. */
   'driver_name',
   'driver_phone',
   'vehicle',
   'pickup',
   'dropoff',
   'customer_phone',
   /** The driver portal's ride page for a driver; the admin's ride page for the office. */
   'ride_link',
   'alert_by',
   /** A Google Maps link to where the alert was raised, or "non partagée". */
   'alert_location',
   /** E-Visa: the application's reference, its country, and an appointment the office recorded. */
   'visa_ref',
   'visa_country',
   'appointment_date',
   'appointment_place',
   /** Recruitment: the posting's title and reference, and the status in the reader's words. */
   'job_title',
   'job_ref',
   'job_status',
] as const

/**
 * SMS and push. Kept beside the schema enum below because the two must agree —
 * and the controller has to check this list by hand, since a field used in an
 * upsert filter is never validated by mongoose.
 */
export const NOTIFICATION_CHANNELS = ['SMS', 'PUSH'] as const
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]

export interface INotificationTemplate extends Document {
   event: string
   channel: string
   subject: LocalizedText
   body: LocalizedText
   isActive: boolean
   updatedAt: Date
}

const notificationTemplateSchema = new Schema<INotificationTemplate>(
   {
      event: {
         type: String,
         enum: Object.values(NOTIFICATION_EVENTS),
         required: true,
         index: true,
      },
      /**
       * SMS and push only. Email was removed because this market reaches
       * customers on a handset — and every extra channel is another template
       * per event per locale for the office to keep correct, for an address
       * most customers never gave us.
       */
      channel: {
         type: String,
         enum: NOTIFICATION_CHANNELS,
         required: true,
      },
      subject: localizedText(),
      body: localizedText({ required: true }),
      isActive: { type: Boolean, default: true },
   },
   { timestamps: true, optimisticConcurrency: true }
)

notificationTemplateSchema.index({ event: 1, channel: 1 }, { unique: true })

export const NotificationTemplate = mongoose.model<INotificationTemplate>(
   'NotificationTemplate',
   notificationTemplateSchema
)

/** Delivery log (§11) — support must answer "was it delivered?" in one search. */
export interface INotificationLog extends Document {
   event: string
   channel: string
   recipient: string
   order?: Types.ObjectId
   status: string
   /** What was actually sent. Support is asked what the customer read, not
    *  only whether something left the building. */
   body?: string
   providerMessage?: string
   costMinor?: number
   createdAt: Date
}

const notificationLogSchema = new Schema<INotificationLog>(
   {
      event: { type: String, required: true, index: true },
      channel: { type: String, required: true },
      recipient: { type: String, required: true, index: true },
      order: { type: Schema.Types.ObjectId, ref: 'Order', index: true },
      status: {
         type: String,
         // SKIPPED: not texted by rule (customers get SMS only for a new or a
         // completed booking) and no app to push to — so nothing reached them.
         enum: ['QUEUED', 'SENT', 'DELIVERED', 'FAILED', 'SKIPPED'],
         default: 'QUEUED',
      },
      body: { type: String, maxlength: 1000 },
      providerMessage: String,
      costMinor: Number,
      createdAt: { type: Date, default: Date.now },
   },
   { versionKey: false }
)

export const NotificationLog = mongoose.model<INotificationLog>(
   'NotificationLog',
   notificationLogSchema
)
