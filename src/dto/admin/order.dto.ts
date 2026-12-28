import { ICustomer } from '../../model/customerModel.admin'
import { IOrder } from '../../model/orderModel'
import { orderStage } from '../../services/orders/orderStage'
import { priceStatusOf } from '../../services/orders/priceOnDemand.service'
import { lineCost } from '../../utils/orderMath'
import {
   FieldMap,
   maskDocumentNumber,
   maskPhone,
   present,
   presentList,
} from '../../utils/present'

/**
 * §8: phone numbers masked by default in LIST views, revealed on the detail
 * screen. A screenshot of a customer list should not be a customer database.
 */
const customerListFields: FieldMap<ICustomer> = {
   id: (c) => c._id.toString(),
   fullName: (c) => [c.firstName, c.lastName].filter(Boolean).join(' '),
   phoneMasked: (c) => maskPhone(c.phone),
   city: (c) => c.city,
   isBlocked: (c) => c.isBlocked,
   noShowCount: (c) => c.noShowCount,
   createdAt: (c) => c.createdAt,
}

export const presentCustomerList = (c: ICustomer[]) =>
   presentList(c, customerListFields)

/** Detail view — full phone, still no internal-only surprises. */
const customerDetailFields: FieldMap<ICustomer> = {
   ...customerListFields,
   phone: (c) => c.phone,
   email: (c) => c.email,
   firstName: (c) => c.firstName,
   lastName: (c) => c.lastName,
   locale: (c) => c.locale,
   internalNotes: (c) => c.internalNotes,
   version: (c) => (c as any).__v,
}

export const presentCustomer = (c: ICustomer) =>
   present(c, customerDetailFields)

// ---------------------------------------------------------------------------

const orderListFields: FieldMap<IOrder> = {
   id: (o) => o._id.toString(),
   reference: (o) => o.reference,
   status: (o) => o.status,
   // Where it is in the office's workflow: what the panel shows and acts on.
   stage: (o) => orderStage(o),
   paymentStatus: (o) => o.paymentStatus,
   fulfilmentStatus: (o) => o.fulfilmentStatus,
   total: (o) => o.total,
   // What `total` is in, which the panel labels it with: francs on an order
   // made or converted since prices are francs (`baseCurrency`). The stored
   // `currency` stays 'USD' on a dollar-era order even once it is converted.
   currency: (o) => o.baseCurrency ?? o.currency,
   chargedTotal: (o) => o.chargedTotal,
   chargedCurrency: (o) => o.chargedCurrency,
   paymentMethod: (o) => o.paymentMethod,
   // What was booked (hotel room, flight, meal…), each kind once, in line order.
   verticals: (o) => [...new Set((o.items ?? []).map((i) => i.vertical))],
   /** Equipment booked without a price: PENDING until the office sets it, then SET. Absent on any other booking. */
   priceStatus: (o) => priceStatusOf(o as any),
   cashDeadline: (o) => o.cashDeadline,
   travelDate: (o) => o.travelDate,
   customer: (o: any) =>
      o.customer && typeof o.customer === 'object'
         ? {
              id: o.customer._id?.toString(),
              fullName: [o.customer.firstName, o.customer.lastName]
                 .filter(Boolean)
                 .join(' '),
              phoneMasked: maskPhone(o.customer.phone),
           }
         : undefined,
   createdAt: (o) => o.createdAt,
}

export const presentOrderList = (o: IOrder[]) => presentList(o, orderListFields)

/**
 * §6.2 order detail. Traveller document numbers are masked here; unmasking is a
 * separate, reason-required, logged endpoint (§14.5).
 */
/** Who to call about a line: its hotel's or listing's supplier, as recorded under Suppliers. */
export interface SupplierContact {
   id: string
   name: string
   phone?: string
   email?: string
   contactName?: string
   address?: string
}

const orderDetailFields = (suppliers?: Map<string, SupplierContact>): FieldMap<IOrder> => ({
   ...orderListFields,
   customer: (o: any) =>
      o.customer && typeof o.customer === 'object'
         ? {
              id: o.customer._id?.toString(),
              fullName: [o.customer.firstName, o.customer.lastName]
                 .filter(Boolean)
                 .join(' '),
              phone: o.customer.phone,
              email: o.customer.email,
           }
         : undefined,
   channel: (o) => o.channel,
   fxRate: (o) => o.fxRate,
   items: (o) =>
      o.items?.map((i: any) => ({
         id: i._id?.toString(),
         vertical: i.vertical,
         listingId: i.listingId?.toString(),
         listingLabel: i.listingLabel,
         startDate: i.startDate,
         endDate: i.endDate,
         // A car hired by the hour; its dates then carry the pick-up and return times.
         rentalHours: i.rentalHours ?? undefined,
         quantity: i.quantity,
         // A bus or flight: the route, the seats by fare and (flights) the bags.
         origin: i.origin,
         destination: i.destination,
         passengers: i.passengers ?? undefined,
         baggage: i.baggage ?? undefined,
         // As sold; a line from before the field was national.
         tripScope: ['FLIGHT', 'BUS'].includes(i.vertical) ? (i.tripScope ?? 'NATIONAL') : undefined,
         // A transfer line names its ride, so the booking page can link to it.
         rideId: i.vertical === 'TRANSFER' ? i.listingId?.toString() : undefined,
         // A vehicle for sale: the vehicle (listingId is its parking) and its stock reference.
         vehicleId: i.vertical === 'VEHICLE_SALE' ? i.roomTypeId?.toString() : undefined,
         stockRef: i.stockRef ?? undefined,
         supplier: suppliers?.get(String(i.listingId)),
         unitSellPrice: i.unitSellPrice,
         // Admin surface only — §2.1's exact example of what must never leak.
         unitCostPrice: i.unitCostPrice,
         margin: i.lineTotal - lineCost(i),
         lineTotal: i.lineTotal
      })),
   travellers: (o) =>
      o.travellers?.map((t: any) => ({
         id: t._id?.toString(),
         firstName: t.firstName,
         lastName: t.lastName,
         dateOfBirth: t.dateOfBirth,
         documentType: t.documentType,
         documentNumberMasked: maskDocumentNumber(t.documentNumber),
         nationality: t.nationality
      })),
   /**
    * Restaurant orders only. The operator dispatching a driver needs the
    * address and the note more than anything else on this record, so it is
    * published whole rather than summarised — including the internal zone id,
    * which the public DTO deliberately omits.
    */
   delivery: (o) => (o as any).delivery ?? undefined,
   /** Processing fees, in the total: francs, and in `chargedCurrency`. Absent when none. */
   processingFee: (o) => o.processingFee || undefined,
   processingFeeCharged: (o) => (o.processingFee ? o.processingFeeCharged : undefined),
   /** An international bus or flight: when the customer confirmed the visa. */
   visaConfirmedAt: (o) => o.visaConfirmedAt ?? undefined,
   /** Vehicle-for-sale orders only: the parking it is collected at, as the customer was told. */
   pickup: (o) => {
      const p = (o as any).pickup
      return p
         ? {
              parkingId: p.parkingId?.toString(),
              name: p.name,
              city: p.city,
              address: p.address,
              phone: p.phone,
              openingHours: p.openingHours,
              geo: p.geo?.lat !== undefined ? { lat: p.geo.lat, lng: p.geo.lng } : undefined,
           }
         : undefined
   },
   /** An equipment sale: where and when to install it. */
   installation: (o) => {
      const x = (o as any).installation
      return x?.address
         ? { address: x.address, city: x.city, preferredDate: x.preferredDate, notes: x.notes }
         : undefined
   },
   /** The price asked for: when, when and by whom it was set, and the equipment's own fees to suggest (francs). */
   priceRequest: (o) => {
      const x = (o as any).priceRequest
      return x
         ? {
              requestedAt: x.requestedAt,
              setAt: x.setAt ?? undefined,
              setBy: x.setBy || undefined,
              note: x.note || undefined,
              suggestedInstallationFee: x.suggestedInstallationFee ?? 0,
              suggestedProcessingFee: x.suggestedProcessingFee ?? 0,
           }
         : undefined
   },
   /** An equipment order: RENTAL or SALE, where its units stand (BOOKED, RENTED, RETURNED, SOLD, RELEASED), the agreed rates and deposit (francs). */
   equipment: (o) => {
      const x = (o as any).equipment
      return x?.mode
         ? {
              mode: x.mode,
              stock: x.stock,
              rates: (x.rates ?? []).map((r: any) => ({ hours: r.hours, sell: r.sell })),
              deposit: x.deposit ?? 0,
              returnedAt: x.returnedAt,
              installedAt: x.installedAt,
           }
         : undefined
   },
   consent: (o) =>
      o.consent
         ? {
              policyVersionLabel: o.consent.policyVersionLabel,
              locale: o.consent.locale,
              acceptedAt: o.consent.acceptedAt,
              ip: o.consent.ip,
              textShown: o.consent.textShown
           }
         : undefined,
   documents: (o) =>
      o.documents?.map((d: any) => ({
         id: d._id?.toString(),
         kind: d.kind,
         fileName: d.fileName,
         // Admin surface only: exchanged for a short-lived link, never a URL.
         storageKey: d.storageKey,
         version: d.version,
         uploadedAt: d.uploadedAt,
         uploadedBy: d.uploadedBy
      })),
   timeline: (o) =>
      o.timeline?.map((t: any) => ({
         at: t.at,
         event: t.event,
         detail: t.detail,
         reason: t.reason,
         actorEmail: t.actorEmail
      })),
   internalNotes: (o) => o.internalNotes,
   cancellationReason: (o) => o.cancellationReason,
   version: (o) => (o as any).__v,
})

export const presentOrder = (o: IOrder, suppliers?: Map<string, SupplierContact>) =>
   present(o, orderDetailFields(suppliers))
