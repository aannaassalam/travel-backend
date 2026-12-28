import { BASE_CURRENCY } from '../../constants/domain.constants'
import { textOut } from '../../utils/clientContent'
import { paymentAwaited } from '../../services/payments/maxicash.service'
import { priceStatusOf } from '../../services/orders/priceOnDemand.service'
import { FieldMap, present } from '../../utils/present'
import { presentPublicRide } from './transfer.dto'

/**
 * Public order serialiser. §14.3 rule 2: no shared base object with the admin
 * DTO — a separate field list, so a field added to the admin view can never
 * appear here by inheritance.
 *
 * Absent on purpose and permanently: `unitCostPrice`, `lineCost`,
 * `internalNotes`, the customer document, and the raw traveller document
 * numbers (which the schema already marks `select: false` and encrypts).
 * The order's own `_id` is absent too — the public reaches an order by
 * reference, and nothing else.
 */

/**
 * Per currency, the shape the site's money helpers expect: the francs (the
 * base), and what was charged when that is another currency, in its cents.
 */
const money = (base: number, currency?: string, charged?: number) => {
   const out: Record<string, number> = { [BASE_CURRENCY]: base ?? 0 }
   if (currency && currency !== BASE_CURRENCY && typeof charged === 'number') out[currency] = charged
   return out
}

/** Lines rented from a pick-up time to a return time. */
const HOURLY = new Set(['CAR', 'EQUIPMENT'])

const itemFields = (currency: string, orderTotalBase: number, chargedTotal: number) => {
   /** Split the charged total across lines in proportion to their francs. */
   const share = (lineBase: number) =>
      orderTotalBase ? Math.round((lineBase / orderTotalBase) * chargedTotal) : 0
   const map: FieldMap<any> = {
      vertical: (i) => i.vertical,
      listingId: (i) => i.listingId?.toString(),
      listingLabel: (i) => i.listingLabel,
      roomTypeId: (i) => i.roomTypeId?.toString(),
      startDate: (i) => i.startDate?.toISOString?.().slice(0, 10),
      endDate: (i) => i.endDate?.toISOString?.().slice(0, 10),
      /** A bus or flight: the time of the departure chosen, "HH:MM" as timetabled. */
      departureTime: (i) =>
         ['BUS', 'FLIGHT'].includes(i.vertical) && i.passengers
            ? i.startDate?.toISOString?.().slice(11, 16)
            : undefined,
      /** A car (or equipment) hired by the hour: the hours, and the pick-up and return times, "HH:MM". */
      rentalHours: (i) => i.rentalHours,
      pickupTime: (i) =>
         HOURLY.has(i.vertical) && i.rentalHours ? i.startDate?.toISOString?.().slice(11, 16) : undefined,
      returnTime: (i) =>
         HOURLY.has(i.vertical) && i.rentalHours ? i.endDate?.toISOString?.().slice(11, 16) : undefined,
      origin: (i) => i.origin,
      destination: (i) => i.destination,
      /** A vehicle for sale: its stock reference, the page it is at (`roomTypeId` is the vehicle). */
      stockRef: (i) => i.stockRef ?? undefined,
      quantity: (i) => i.quantity,
      passengers: (i) =>
         i.passengers
            ? { adults: i.passengers.adults, children: i.passengers.children, infants: i.passengers.infants }
            : undefined,
      baggage: (i) =>
         i.baggage ? { cabinKg: i.baggage.cabinKg, checkedKg: i.baggage.checkedKg } : undefined,
      unitSellPrice: (i) => money(i.unitSellPrice),
      lineTotal: (i) => money(i.lineTotal, currency, share(i.lineTotal)),
   }
   return map
}

/** §6.2: masked on read. The full number never reaches a public response. */
const mask = (t: any) => {
   const n = t.documentNumber
   if (typeof n !== 'string' || !n.length) return undefined
   return n.length <= 4 ? '••••' : `${'•'.repeat(Math.max(n.length - 4, 2))}${n.slice(-4)}`
}

const travellerFields: FieldMap<any> = {
   firstName: (t) => t.firstName,
   lastName: (t) => t.lastName,
   dateOfBirth: (t) => t.dateOfBirth?.toISOString?.().slice(0, 10),
   documentType: (t) => t.documentType,
   documentNumberMasked: mask,
   nationality: (t) => t.nationality,
}

/**
 * Where a restaurant order is going, as the customer needs to see it back.
 *
 * `fee` and `feeCharged` are included because the delivery charge is part of
 * the total and an unexplained gap between the food and the amount owed is the
 * kind of thing that turns into a doorstep argument with a driver. The zone id
 * is not published — it is an internal handle with nothing to say to a reader.
 */
const deliveryFields: FieldMap<any> = {
   address: (d) => d.address,
   // Localized (an order made before 2026-10-31 held a French string).
   zoneName: (d) => textOut(d.zoneName),
   fee: (d) => d.fee,
   feeCharged: (d) => d.feeCharged,
   etaMinutes: (d) => d.etaMinutes,
   notes: (d) => d.notes,
   // Duty Free: OFFICE is collected and paid at the office, not delivered.
   pointKind: (d) => d.pointKind,
}

/** Where a vehicle for sale is collected: the parking as the customer was told it (the line's listingId is the same parking). */
const pickupFields: FieldMap<any> = {
   parkingId: (p) => p.parkingId?.toString(),
   // (absent on an equipment collection place, which has no name or hours)
   name: (p) => (p.name ? textOut(p.name) : undefined),
   city: (p) => p.city,
   address: (p) => p.address,
   phone: (p) => p.phone,
   openingHours: (p) => (p.openingHours ? textOut(p.openingHours) : undefined),
   geo: (p) => (typeof p.geo?.lat === 'number' ? { lat: p.geo.lat, lng: p.geo.lng } : undefined),
}

/**
 * Equipment (2026-12-04): where rented equipment is collected is the town
 * until the booking is PAID, then the address and the pin. Owner data never
 * reaches an order at all.
 */
const pickupShown = (o: any) =>
   (o.items ?? []).some((i: any) => i.vertical === 'EQUIPMENT') && o.paymentStatus !== 'PAID'
      ? { city: o.pickup.city }
      : o.pickup

/** An equipment sale: where and when it is to be installed, as the customer asked. */
const installationFields: FieldMap<any> = {
   address: (x) => x.address,
   city: (x) => x.city || undefined,
   preferredDate: (x) => x.preferredDate?.toISOString?.().slice(0, 10),
   notes: (x) => x.notes || undefined,
}

/** An equipment order: rented or sold, the deposit (francs, all units; never charged online), and when it came back or was installed. */
const equipmentFields: FieldMap<any> = {
   mode: (x) => x.mode,
   deposit: (x) => (x.deposit > 0 ? x.deposit : undefined),
   returnedAt: (x) => x.returnedAt?.toISOString?.(),
   installedAt: (x) => x.installedAt?.toISOString?.(),
}

const consentFields: FieldMap<any> = {
   policyVersionLabel: (c) => c.policyVersionLabel,
   textShown: (c) => c.textShown,
   locale: (c) => c.locale,
   acceptedAt: (c) => c.acceptedAt?.toISOString?.() ?? c.acceptedAt,
}

/**
 * What the customer's "progress" is made of. Office-side entries — internal
 * notes, stock released, a document withdrawn — are not theirs to read.
 */
const CUSTOMER_EVENTS = new Set([
   'ORDER_CREATED',
   'PRICE_REQUESTED',
   'PRICE_SET',
   'PAYMENT_STARTED',
   'PAYMENT_RECEIVED',
   'PAYMENT_FAILED',
   'PAYMENT_METHOD_CHANGED',
   'CASH_RECEIVED',
   'STATUS_CONFIRMED',
   'STATUS_COMPLETED',
   'STATUS_CANCELLED',
   'AUTO_CANCELLED',
   'DOCUMENTS_ISSUED',
])

const timelineFields: FieldMap<any> = {
   at: (t) => t.at?.toISOString?.() ?? t.at,
   event: (t) => t.event,
   // `detail` and `reason` are internal: they carry operator notes.
}

/**
 * Last four digits only. The holder of the reference booked this order, so
 * confirming which handset the SMS went to is useful — but the full number is
 * PII and has no business travelling to a client that already knows it.
 */
const maskPhone = (p?: string) => {
   if (typeof p !== 'string' || p.length < 4) return undefined
   return `${'•'.repeat(Math.max(p.length - 4, 3))}${p.slice(-4)}`
}

/**
 * What the customer should be holding: the newest version of each kind. A
 * re-issued ticket supersedes the old one, which stays on the order for support
 * and is not offered for download. Never the storage key.
 */
export const currentDocuments = (documents: any[] = []) => {
   const latest = new Map<string, any>()
   for (const d of documents) {
      const seen = latest.get(d.kind)
      if (!seen || (d.version ?? 1) > (seen.version ?? 1)) latest.set(d.kind, d)
   }
   return [...latest.values()]
}

/** `ride`: the order's Ride when it is a transfer (callers load it; see transfers/rideLookup). */
export const presentOrder = (o: any, ride?: any) => {
   const currency = o.chargedCurrency ?? BASE_CURRENCY
   const items = (o.items ?? []).map((i: any) => ({
      ...present(i, itemFields(currency, o.total ?? 0, o.chargedTotal ?? 0)),
      // A transfer line carries its ride: the points, the status, the driver once assigned.
      ...(ride && i.vertical === 'TRANSFER' ? { ride: presentPublicRide(ride) } : {}),
   }))
   return {
      reference: o.reference,
      // Populated only when the caller asked for it; absent otherwise.
      contactPhoneMasked: maskPhone(o.customer?.phone),
      status: o.status,
      paymentStatus: o.paymentStatus,
      fulfilmentStatus: o.fulfilmentStatus,
      items,
      travellers: (o.travellers ?? []).map((t: any) => present(t, travellerFields)),
      total: money(o.total ?? 0, currency, o.chargedTotal ?? 0),
      chargedCurrency: currency,
      chargedTotal: o.chargedTotal ?? 0,
      fxRate: o.fxRate ?? 1,
      paymentMethod: o.paymentMethod,
      // Equipment booked without a price: PENDING until the office sets it (total 0 meanwhile), then SET.
      priceStatus: priceStatusOf(o),
      // A payment may already have been made and is not confirmed yet: the
      // screens say "being confirmed" and do not offer to pay again. Nothing
      // else of the provider's side of an order is a client's to read.
      paymentAwaited: paymentAwaited(o) ? true : undefined,
      // (none once cancelled: the screens would still say "pay before…")
      cashDeadline: o.status === 'CANCELLED' ? undefined : o.cashDeadline?.toISOString?.(),
      // The number the customer quotes when paying cash at the office. It is
      // the order reference, which they already hold — not a new secret.
      cashReference: o.paymentMethod === 'CASH' ? o.reference : undefined,
      delivery: o.delivery ? present(o.delivery, deliveryFields) : undefined,
      // Part of the total: francs, and in `chargedCurrency` as `delivery.feeCharged`. Absent when none.
      processingFee: o.processingFee || undefined,
      processingFeeCharged: o.processingFee ? o.processingFeeCharged : undefined,
      pickup: o.pickup ? present(pickupShown(o), pickupFields) : undefined,
      installation: o.installation?.address ? present(o.installation, installationFields) : undefined,
      equipment: o.equipment?.mode ? present(o.equipment, equipmentFields) : undefined,
      consent: o.consent ? present(o.consent, consentFields) : undefined,
      documents: currentDocuments(o.documents).map((d: any) => ({
         id: d._id?.toString(),
         kind: d.kind,
         fileName: d.fileName,
         issuedAt: d.uploadedAt?.toISOString?.(),
      })),
      timeline: (o.timeline ?? [])
         .filter((t: any) => CUSTOMER_EVENTS.has(t.event))
         .map((t: any) => present(t, timelineFields)),
      travelDate: o.travelDate?.toISOString?.(),
      createdAt: o.createdAt?.toISOString?.(),
   }
}
