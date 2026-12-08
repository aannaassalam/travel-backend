/**
 * Domain vocabulary. §15 lists "free-text where an enum belongs" as something
 * that destroys reporting within weeks — every status, category and type in the
 * system resolves to one of these.
 */

export const VERTICALS = {
   FLIGHT: 'FLIGHT',
   BUS: 'BUS',
   CAR: 'CAR',
   HOTEL: 'HOTEL',
   ACTIVITY: 'ACTIVITY',
   PROPERTY: 'PROPERTY',
   RESTAURANT: 'RESTAURANT',
   /** A ride with a driver (transfers). No listing: the order line names its Ride. */
   TRANSFER: 'TRANSFER',
   /** A vehicle bought whole, collected at its parking. The line names the parking, the vehicle in `roomTypeId`. */
   VEHICLE_SALE: 'VEHICLE_SALE',
   /** Duty Free products, delivered to a point. The line names the shop, the product in `roomTypeId`. */
   DUTY_FREE: 'DUTY_FREE',
   /** Equipment rented or sold with installation (2026-12-04). The line names the equipment; one line per order. */
   EQUIPMENT: 'EQUIPMENT',
} as const
export type Vertical = (typeof VERTICALS)[keyof typeof VERTICALS]

/**
 * Menu sections. An enum, not free text: §15 is explicit that free text where
 * an enum belongs destroys reporting, and "Entrées"/"Entrees"/"Starters" typed
 * by three different people is exactly that. Display names are localised on the
 * client; this is the stable key.
 */
export const MENU_SECTIONS = {
   STARTER: 'STARTER',
   MAIN: 'MAIN',
   SIDE: 'SIDE',
   DESSERT: 'DESSERT',
   DRINK: 'DRINK',
} as const
export type MenuSection = (typeof MENU_SECTIONS)[keyof typeof MENU_SECTIONS]

/** §5.1 persistent status column. */
/**
 * Where a piece of inventory stands. The office chooses between two:
 *
 *   INACTIVE   created, or taken down again — not on the website, not bookable
 *   PUBLISHED  on the website and bookable
 *
 * The other three are outcomes, never choices. EXPIRED is set by the nightly
 * job once a departure has passed; SOLD_OUT keeps a full listing visible but
 * unbookable; ARCHIVED is this system's delete (§5.1 — nothing is ever removed,
 * because orders point at the inventory they sold).
 *
 * INACTIVE replaced an older DRAFT / PAUSED pair that meant the same thing to
 * the person looking at it. `normaliseLegacyStatuses` rewrites those on boot.
 */
export const LISTING_STATUS = {
   INACTIVE: 'INACTIVE',
   PUBLISHED: 'PUBLISHED',
   EXPIRED: 'EXPIRED',
   SOLD_OUT: 'SOLD_OUT',
   ARCHIVED: 'ARCHIVED',
} as const
/** What the DRAFT / PAUSED pair was stored as, for the one-off rewrite. */
export const LEGACY_INACTIVE_STATUSES = ['DRAFT', 'PAUSED'] as const
export type ListingStatus = (typeof LISTING_STATUS)[keyof typeof LISTING_STATUS]

/**
 * Money model. Prices are entered and stored in Congolese francs (the client's
 * decision, 2026-10-24); USD and EUR are worked out at read time from the
 * office's rates (fx.service).
 *
 * Stored as integers. CDF has no minor unit, so a franc amount is whole francs;
 * a USD or EUR amount (a charged total, a converted price) is cents — 12.34 USD
 * is 1234. Floats lose cents, and §0 is explicit that a wrong decimal on a hotel
 * rate costs real money that a no-refund policy makes painful to unwind.
 */
export const BASE_CURRENCY = 'CDF'
export const CURRENCIES = ['CDF', 'USD', 'EUR'] as const
export type Currency = (typeof CURRENCIES)[number]

export const ORDER_STATUS = {
   DRAFT: 'DRAFT',
   SUBMITTED: 'SUBMITTED',
   CONFIRMED: 'CONFIRMED',
   CANCELLED: 'CANCELLED',
   COMPLETED: 'COMPLETED',
} as const
export type OrderStatus = (typeof ORDER_STATUS)[keyof typeof ORDER_STATUS]

export const PAYMENT_STATUS = {
   UNPAID: 'UNPAID',
   PENDING: 'PENDING',
   PAID: 'PAID',
   FAILED: 'FAILED',
   REVERSED: 'REVERSED',
} as const
export type PaymentStatus = (typeof PAYMENT_STATUS)[keyof typeof PAYMENT_STATUS]

export const FULFILMENT_STATUS = {
   NOT_STARTED: 'NOT_STARTED',
   DOCUMENTS_PENDING: 'DOCUMENTS_PENDING',
   DOCUMENTS_ISSUED: 'DOCUMENTS_ISSUED',
   DELIVERED: 'DELIVERED',
} as const
export type FulfilmentStatus =
   (typeof FULFILMENT_STATUS)[keyof typeof FULFILMENT_STATUS]

export const PAYMENT_METHOD = {
   ONLINE: 'ONLINE',
   CASH: 'CASH',
} as const

/**
 * How the money actually moves.
 *
 * `paymentMethod` says only whether we collect it ourselves (CASH) or a
 * provider does (ONLINE); the rail is the specific instrument.
 *
 * For an online payment the instrument is chosen on MaxiCash's own page —
 * card, mobile money or its wallet — and its guide gives no way to choose it
 * from here. So an online order carries no rail, and the four names below are
 * only still accepted from an app build that sends one: each means "online".
 *
 * CASH stays offline by definition: it is money handed over at the counter.
 */
export const PAYMENT_RAIL = {
   MOBILE_MONEY: 'MOBILE_MONEY',
   CARD: 'CARD',
   WALLET: 'WALLET',
   BANK_TRANSFER: 'BANK_TRANSFER',
   CASH: 'CASH',
} as const
export type PaymentRail = (typeof PAYMENT_RAIL)[keyof typeof PAYMENT_RAIL]

/** Rails MaxiCash settles for us. Everything else is collected off-platform. */
export const ONLINE_RAILS: PaymentRail[] = [
   PAYMENT_RAIL.MOBILE_MONEY,
   PAYMENT_RAIL.CARD,
   PAYMENT_RAIL.WALLET,
   PAYMENT_RAIL.BANK_TRANSFER,
]

/** Rails the office reconciles by hand, against the order reference. */
export const OFFLINE_RAILS: PaymentRail[] = [PAYMENT_RAIL.CASH]

/**
 * The switch for online payment. Off unless ONLINE_PAYMENTS_ENABLED is exactly
 * 'true': a missing variable must never open a payment path nobody meant to
 * enable. While it is off every booking is a cash booking and any other
 * method is refused.
 *
 * (Cash only from 2026-10-02 to 2026-10-13, when the owner asked for MaxiCash
 * back.) The website and the app do not carry a switch of their own: they ask
 * `GET /payments/options`, so this one decides for all three.
 *
 * Read at call time, not import time, so a restart with a new value is
 * honoured without rebuilding.
 */
export const onlinePaymentsEnabled = () => process.env.ONLINE_PAYMENTS_ENABLED === 'true'

/**
 * §6.3: allow-listed transitions only, enforced server-side. Anything not
 * listed here is refused rather than quietly written.
 */
export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
   DRAFT: ['SUBMITTED', 'CANCELLED'],
   // No manual "confirm" (2026-11-06): confirming the payment confirms the booking.
   SUBMITTED: ['CANCELLED'],
   CONFIRMED: ['COMPLETED', 'CANCELLED'],
   CANCELLED: [],
   COMPLETED: [],
}

/** §6.4: fixed list. Cancellation is operational, never financial. */
export const CANCELLATION_REASONS = {
   CASH_DEADLINE_EXPIRED: 'CASH_DEADLINE_EXPIRED',
   CUSTOMER_REQUEST: 'CUSTOMER_REQUEST',
   CANNOT_DELIVER: 'CANNOT_DELIVER',
   FRAUD_OR_DUPLICATE: 'FRAUD_OR_DUPLICATE',
   OTHER: 'OTHER',
} as const

export const MEAL_PLANS = {
   ROOM_ONLY: 'ROOM_ONLY',
   BREAKFAST: 'BREAKFAST',
   HALF_BOARD: 'HALF_BOARD',
   FULL_BOARD: 'FULL_BOARD',
   ALL_INCLUSIVE: 'ALL_INCLUSIVE',
} as const

/**
 * The languages content can be typed in and the sites are shown in (zh, ar, ru
 * added 2026-10-31). Messages to customers (e-mail, SMS, the consent text)
 * exist in French and English only: other languages get the English ones.
 */
export const LOCALES = ['fr', 'en', 'pt', 'es', 'zh', 'ar', 'ru'] as const
/**
 * §2.3: admin UI in French by default. Also the language a plain text from
 * before languages is in (what the office typed) — not a customer's language.
 */
export const DEFAULT_LOCALE = 'fr'
/** A customer whose language is unknown is written to in French (2026-11-06; English before). */
export const UNKNOWN_CUSTOMER_LOCALE = 'fr'

/** One of the seven languages, or undefined: anything else a client sends is ignored. */
export const knownLocale = (value: unknown) =>
   (LOCALES as readonly unknown[]).includes(value) ? (value as (typeof LOCALES)[number]) : undefined

/** The language to write to a customer in: the first known of these, else French. */
export const customerLocale = (...candidates: unknown[]) =>
   candidates.map(knownLocale).find(Boolean) ?? UNKNOWN_CUSTOMER_LOCALE
