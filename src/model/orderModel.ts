import mongoose, { Document, Schema, Types } from 'mongoose'
import { decryptField, encryptField } from '../utils/fieldCrypto'
import {
   BASE_CURRENCY,
   CANCELLATION_REASONS,
   CURRENCIES,
   FULFILMENT_STATUS,
   FulfilmentStatus,
   ORDER_STATUS,
   OrderStatus,
   PAYMENT_METHOD,
   PAYMENT_STATUS,
   PaymentStatus,
   VERTICALS,
} from '../constants/domain.constants'

/**
 * Orders. Three independent status axes (§6.2) because they genuinely move
 * independently: an order can be CONFIRMED + PAID + DOCUMENTS_PENDING, which is
 * exactly the "needs action" case the dashboard surfaces.
 */

/** §6.2: masked by default; unmasking is reason-required and logged (§14.5). */
const travellerSchema = new Schema(
   {
      firstName: String,
      lastName: String,
      dateOfBirth: Date,
      documentType: { type: String, enum: ['PASSPORT', 'ID', 'OTHER'] },
      documentNumber: {
         type: String,
         select: false,
         // §14.5: encrypted at rest with a separate key. Applied at the schema
         // so no controller can write a plaintext passport number by accident.
         set: encryptField,
         get: decryptField,
      },
      nationality: String,
      /** §14.5: purge N days after travel completes (default 90). */
      documentPurgeAfter: Date,
   },
   { _id: true, toObject: { getters: true }, toJSON: { getters: true } }
)

const orderItemSchema = new Schema(
   {
      vertical: { type: String, enum: Object.values(VERTICALS), required: true },
      // Not a hard ref: items must resolve even after a listing is archived.
      listingId: { type: Schema.Types.ObjectId, required: true },
      listingLabel: { type: String, required: true },
      roomTypeId: Schema.Types.ObjectId,
      /** For a bus or flight: the departure the customer chose, date and time. */
      startDate: Date,
      endDate: Date,
      quantity: { type: Number, required: true, min: 1 },
      /**
       * Bus and flight seats by fare: `quantity` is their sum. Each pays its own
       * price (adult 12+, child 2–12, baby under 2), so the line's total is not
       * one unit price times the quantity.
       */
      passengers: {
         type: {
            _id: false,
            adults: { type: Number, min: 0 },
            children: { type: Number, min: 0 },
            infants: { type: Number, min: 0 },
         },
         default: undefined,
      },
      /** Flights: the weights the customer declared, in kg, for the airline. */
      baggage: {
         type: { _id: false, cabinKg: { type: Number, min: 0 }, checkedKg: { type: Number, min: 0 } },
         default: undefined,
      },
      /** The route's departure point and destination, as sold. */
      origin: String,
      destination: String,
      /** A bus or flight: NATIONAL or INTERNATIONAL, as the route was when sold. */
      tripScope: { type: String, enum: ['NATIONAL', 'INTERNATIONAL'] },
      /**
       * A car hired by the hour: the hours from pick-up (`startDate`) to return
       * (`endDate`), both times as written. Absent on a car booked by the day
       * (older app builds), whose dates are days.
       */
      rentalHours: { type: Number, min: 1 },
      /** A vehicle for sale: its stock reference (the vehicle itself is `roomTypeId`). */
      stockRef: String,
      /** Whole francs, the base. Snapshotted so later price edits never
       *  retroactively change what a customer was charged. */
      unitSellPrice: { type: Number, required: true },
      unitCostPrice: { type: Number, required: true },
      lineTotal: { type: Number, required: true },
      /** Snapshotted alongside lineTotal so margin never drifts (see orderMath). */
      lineCost: { type: Number },
   },
   { _id: true }
)

/**
 * Where a restaurant order is going.
 *
 * Only restaurant orders carry this — a flight has no address to deliver to.
 * The zone and fee are snapshotted rather than referenced, for the same reason
 * every price on an order is: the office re-drawing its zones next month must
 * not retroactively change what this customer agreed to pay.
 *
 * `fee` is the base (francs) that reporting sums; `feeCharged` is that fee in
 * the currency actually charged, converted per unit like the food (§5).
 */
const deliverySchema = new Schema(
   {
      address: { type: String, required: true, trim: true },
      zoneId: Schema.Types.ObjectId,
      /** The zone's name in every language it had (Localized); an order made before 2026-10-31 holds the French string. */
      zoneName: Schema.Types.Mixed,
      fee: { type: Number, default: 0, min: 0 },
      feeCharged: { type: Number, default: 0, min: 0 },
      etaMinutes: Number,
      /** "Second gate, ask for Papa Jean" — the thing that gets a driver there. */
      notes: String,
      /**
       * Duty Free: the kind of point chosen (OFFICE, AIRPORT, HOTEL…). OFFICE is
       * collected and paid at the office; the others are delivered. Absent on meals.
       */
      pointKind: String,
   },
   { _id: false }
)

/**
 * Where a vehicle for sale is collected: its parking as the customer was told
 * it, snapshotted like `delivery` so a later edit of the parking does not
 * change it. Names and hours in every language they had.
 */
const pickupSchema = new Schema(
   {
      parkingId: Schema.Types.ObjectId,
      name: Schema.Types.Mixed,
      city: String,
      address: String,
      phone: String,
      openingHours: Schema.Types.Mixed,
      geo: { type: { _id: false, lat: Number, lng: Number }, default: undefined },
   },
   { _id: false }
)

/** Equipment bought with installation (2026-12-04): where and when the customer wants it installed. */
const installationSchema = new Schema(
   {
      address: { type: String, required: true, trim: true },
      city: String,
      /** The day asked for, 00:00 UTC. */
      preferredDate: Date,
      notes: String,
   },
   { _id: false }
)

/**
 * Equipment orders (2026-12-04), office side: RENTAL or SALE, where the order's
 * units stand (BOOKED → RENTED → RETURNED, or BOOKED → SOLD, or RELEASED when
 * cancelled; each move is one conditional update, see equipment.service), and
 * what was agreed when it was booked — the rates the invoices are priced with
 * and the deposit the contract states (francs, all units).
 */
const orderEquipmentSchema = new Schema(
   {
      mode: { type: String, enum: ['RENTAL', 'SALE'] },
      stock: { type: String, enum: ['BOOKED', 'RENTED', 'RETURNED', 'SOLD', 'RELEASED'] },
      rates: { type: [{ _id: false, hours: Number, sell: Number }], default: undefined },
      deposit: Number,
      returnedAt: Date,
      installedAt: Date,
   },
   { _id: false }
)

/**
 * Equipment booked with no price (2026-12-28): the office evaluates the work,
 * then sets the price (services/orders/priceOnDemand.service). PENDING until
 * `setAt`; nothing can be paid before. Francs. Absent on every other booking.
 */
const priceRequestSchema = new Schema(
   {
      requestedAt: { type: Date, required: true },
      setAt: Date,
      setBy: String,
      note: String,
      /** The e-mail typed at checkout, to send the price to. */
      email: String,
      /** The equipment's own fees when it was booked, suggested to the office. */
      suggestedInstallationFee: { type: Number, default: 0 },
      suggestedProcessingFee: { type: Number, default: 0 },
   },
   { _id: false }
)

/**
 * §6.2 / §9.3: the consent record is what defends a chargeback. It stores the
 * exact text shown, not a pointer that could later be edited — §10 keeps policy
 * versions immutable for the same reason.
 */
const consentSchema = new Schema(
   {
      policyVersionId: { type: Schema.Types.ObjectId, ref: 'PolicyVersion' },
      policyVersionLabel: String,
      textShown: String,
      locale: String,
      acceptedAt: Date,
      ip: String,
      userAgent: String,
   },
   { _id: false }
)

const timelineSchema = new Schema(
   {
      at: { type: Date, default: Date.now },
      event: { type: String, required: true },
      detail: String,
      /** §6.3: every manual override requires a reason. */
      reason: String,
      actorEmail: String,
   },
   { _id: true }
)

export interface IOrder extends Document {
   _id: Types.ObjectId
   reference: string
   /** §4.6: set by the public checkout so a retried POST replays, never duplicates. */
   idempotencyKey?: string
   /**
    * §BUG-009: who the key belongs to — the signed-in customer id, else the
    * normalised contact phone. A replay only returns this order to the SAME
    * caller; another caller reusing the key is refused, never handed this order.
    */
   idempotencyScope?: string
   /** Rate-plan documents holding stock for this order, so payment commits exactly what was held. */
   heldRatePlanIds?: Types.ObjectId[]
   /** Set by whoever turned this order's hold into a sale — see `commitOrderStock`. */
   stockCommittedAt?: Date
   status: OrderStatus
   paymentStatus: PaymentStatus
   fulfilmentStatus: FulfilmentStatus
   customer: Types.ObjectId
   items: any
   travellers: any
   /**
    * The base when the order was made: 'USD' on one from before francs, also
    * after scripts/migrateCdfBase turned its amounts into francs. Not what
    * `total` is in (that is the base, `baseCurrency`), nor the customer's
    * choice (`chargedCurrency`).
    */
   currency: string
   /**
    * 'CDF' on every order made since prices are francs. Absent on an order
    * still in USD cents, which is how scripts/migrateCdfBase finds those.
    */
   baseCurrency?: string
   /**
    * `total` is whole francs (the base); `chargedTotal` is what they actually
    * paid, in the minor units of `chargedCurrency` (cents for USD and EUR).
    */
   total: number
   chargedCurrency: string
   chargedTotal: number
   /** Francs per 1 unit of `chargedCurrency` when the order was made (1 for CDF). */
   fxRate: number
   paymentMethod: string
   /** The instrument: MOBILE_MONEY | CARD | WALLET | BANK_TRANSFER | CASH. */
   paymentRail?: string
   /** Provider-side state. Never returned to a client — see presentOrder. */
   payment?: {
      provider: string
      /** MaxiCash's LogID for the attempt now open: the checkout session, not the payment. */
      transactionId?: string
      merchantTransactionId?: string
      /** MaxiCash's own number for the payment, when its notification gives one: what the office looks it up by. */
      providerPaymentId?: string
      paymentUrl?: string
      /** Provider method that actually settled it: OM, MPESA, VISA… */
      providerMethod?: string
      lastStatus?: string
      lastCheckedAt?: Date
      lastAskedAt?: Date
      initializedAt?: Date
      /** Every time a payment was opened at the provider, newest last. See the schema. */
      attempts?: {
         logId: string
         notifyHash: string
         successHash: string
         failureHash: string
         startedAt: Date
      }[]
      /** The customer's browser came back from the provider: when, and by which address. */
      returnedAt?: Date
      returnOutcome?: 'SUCCESS' | 'FAILURE'
      lastNotification?: { at: Date; params: Record<string, string> }
      lastReturn?: { at: Date; params: Record<string, string> }
   }
   channel: string
   /** §6.1: cash orders auto-release at this deadline. */
   cashDeadline?: Date
   /** §6.1: set when the deadline reminder goes out, so it goes out once. */
   cashReminderSentAt?: Date
   /** Restaurant orders only; see deliverySchema. */
   delivery?: any
   /**
    * Processing fees (2026-11-05): each item's fee once, in the total. Francs
    * (the base), and in `chargedCurrency` as `delivery.feeCharged` is. Absent when none.
    */
   processingFee?: number
   processingFeeCharged?: number
   /** Vehicle-for-sale orders, and equipment rentals (collection place); see pickupSchema. */
   pickup?: any
   /** Equipment sales; see installationSchema. */
   installation?: any
   /** Equipment orders; see orderEquipmentSchema. */
   equipment?: any
   /** Equipment booked without a price; see priceRequestSchema. */
   priceRequest?: any
   /** An international bus or flight: when the customer confirmed every traveller holds a visa (or needs none). */
   visaConfirmedAt?: Date
   consent?: any
   documents: any
   timeline: any
   internalNotes: string
   cancellationReason?: string
   cancelledAt?: Date
   confirmedAt?: Date
   paidAt?: Date
   travelDate?: Date
   createdAt: Date
   updatedAt: Date
}

const orderSchema = new Schema<IOrder>(
   {
      // §3: the reference read out over the phone is the primary navigation key.
      reference: { type: String, required: true, unique: true, index: true },
      /**
       * §4.6. Sparse because admin-created orders have no key — a plain unique
       * index would let exactly one of them exist and reject every one after.
       */
      idempotencyKey: { type: String, unique: true, sparse: true, index: true },
      /** §BUG-009: scopes a replay to its original caller. */
      idempotencyScope: { type: String },
      heldRatePlanIds: { type: [Schema.Types.ObjectId], default: undefined },
      stockCommittedAt: { type: Date },
      status: {
         type: String,
         enum: Object.values(ORDER_STATUS),
         default: ORDER_STATUS.DRAFT,
         index: true,
      },
      paymentStatus: {
         type: String,
         enum: Object.values(PAYMENT_STATUS),
         default: PAYMENT_STATUS.UNPAID,
         index: true,
      },
      fulfilmentStatus: {
         type: String,
         enum: Object.values(FULFILMENT_STATUS),
         default: FULFILMENT_STATUS.NOT_STARTED,
         index: true,
      },
      customer: {
         type: Schema.Types.ObjectId,
         ref: 'PlatformCustomer',
         required: true,
         index: true,
      },
      items: { type: [orderItemSchema], default: [] },
      travellers: { type: [travellerSchema], default: [] },
      currency: { type: String, default: BASE_CURRENCY },
      // No default on purpose: one would be filled into an order still in
      // dollars the first time this code saved it, and the conversion would
      // then pass it by.
      baseCurrency: { type: String, enum: CURRENCIES },
      total: { type: Number, required: true, default: 0 },
      chargedCurrency: { type: String, enum: CURRENCIES, default: BASE_CURRENCY },
      chargedTotal: { type: Number, default: 0 },
      fxRate: { type: Number, default: 1 },
      paymentMethod: {
         type: String,
         enum: Object.values(PAYMENT_METHOD),
         default: PAYMENT_METHOD.ONLINE,
      },
      paymentRail: {
         type: String,
         enum: ['MOBILE_MONEY', 'CARD', 'WALLET', 'BANK_TRANSFER', 'CASH'],
      },
      /**
       * Everything the provider gave us for this order.
       *
       * Nothing here is a secret. MaxiCash signs nothing, so what proves a
       * call is its is the address it was told to call — and of each such
       * address only the SHA-256 of its token is kept (`attempts`), which
       * cannot be turned back into the address. It is still absent from the
       * public DTO, which is an explicit allow-list.
       */
      payment: {
         provider: { type: String },
         transactionId: { type: String, index: true, sparse: true },
         merchantTransactionId: { type: String, index: true, sparse: true },
         providerPaymentId: { type: String, index: true, sparse: true },
         paymentUrl: { type: String },
         /**
          * The provider's own method code for the rail that actually paid —
          * `OM`, `MPESA`, `VISA`. Read back from the status check, because the
          * customer chooses on the provider's page, not ours.
          */
         providerMethod: { type: String },
         lastStatus: { type: String },
         lastCheckedAt: { type: Date },
         /** When MaxiCash was last asked about this order (see `askMaxicash`): the pace of asking. */
         lastAskedAt: { type: Date },
         initializedAt: { type: Date },
         /**
          * One entry each time a payment is opened at the provider, with that
          * attempt's own three addresses (as hashes; see maxicash.service).
          * The earlier ones stay good: a customer who goes back and starts
          * again may still finish on the first page, and that payment must
          * find its order.
          */
         attempts: {
            type: [
               {
                  _id: false,
                  logId: String,
                  notifyHash: String,
                  successHash: String,
                  failureHash: String,
                  startedAt: Date,
               },
            ],
            default: undefined,
         },
         returnedAt: { type: Date },
         returnOutcome: { type: String, enum: ['SUCCESS', 'FAILURE'] },
         /** What the provider last sent, as it arrived — until its format is known for certain. */
         lastNotification: { type: Schema.Types.Mixed },
         lastReturn: { type: Schema.Types.Mixed },
      },
      channel: { type: String, enum: ['WEB', 'IOS', 'ANDROID', 'ADMIN'], default: 'WEB' },
      cashDeadline: { type: Date, index: true },
      cashReminderSentAt: Date,
      delivery: deliverySchema,
      processingFee: { type: Number, min: 0 },
      processingFeeCharged: { type: Number, min: 0 },
      pickup: pickupSchema,
      installation: installationSchema,
      equipment: orderEquipmentSchema,
      priceRequest: priceRequestSchema,
      visaConfirmedAt: Date,
      consent: consentSchema,
      documents: {
         type: [
            {
               kind: { type: String, enum: ['ETICKET', 'VOUCHER', 'INVOICE'] },
               fileName: String,
               storageKey: String,
               version: { type: Number, default: 1 },
               uploadedAt: { type: Date, default: Date.now },
               uploadedBy: String,
            },
         ],
         default: [],
      },
      timeline: { type: [timelineSchema], default: [] },
      internalNotes: { type: String, default: '' },
      cancellationReason: {
         type: String,
         enum: Object.values(CANCELLATION_REASONS),
      },
      cancelledAt: Date,
      confirmedAt: Date,
      paidAt: Date,
      travelDate: { type: Date, index: true },
   },
   { timestamps: true, optimisticConcurrency: true }
)

/** §6.1 "Needs action": paid but no documents issued. */
orderSchema.index({ paymentStatus: 1, fulfilmentStatus: 1 })
/** How a call from the payment provider finds its order: by the address it was given. */
orderSchema.index({ 'payment.attempts.notifyHash': 1 }, { sparse: true })
orderSchema.index({ 'payment.attempts.successHash': 1 }, { sparse: true })
orderSchema.index({ 'payment.attempts.failureHash': 1 }, { sparse: true })

export const Order = mongoose.model<IOrder>('Order', orderSchema)
