import { availableOf, EQUIPMENT_RATES, equipmentCities, isPriceOnDemand } from '../../model/equipmentModel'
import { baseAmount, publicFee, toLocalized } from '../../model/shared.schema'
import { contractBodies } from '../../services/contract.service'
import { inAllCurrencies } from '../../services/fx.service'
import { FieldMap, present, presentList } from '../../utils/present'
import { promotionOf } from './catalogue.dto'

/**
 * Equipment, public side (round 13, 2026-12-04). §14.3: allow-lists with no
 * field for a cost, the owner, the collection address or pin (the town only —
 * the address reaches the customer on their paid order), the counters other
 * than `available`, or anything the office types for itself. Texts are
 * `{ lang: text }`, only the languages with text; prices per currency.
 */

const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString() : undefined)

/** The rates it is offered at, shortest first, each with its own promotion (display only). */
const ratesOf = (e: any) =>
   EQUIPMENT_RATES.filter((r) => baseAmount(e[r.sell]) > 0).map((r) => ({
      unit: r.unit,
      hours: r.hours,
      price: inAllCurrencies(e[r.sell]),
      promotion: promotionOf({ sellPrice: e[r.sell], promoCompareAtPrice: e[r.promo], promoEndsAt: e.promoEndsAt }),
   }))

const categoryFields: FieldMap<any> = {
   id: (c) => c._id.toString(),
   name: (c) => toLocalized(c.name),
   image: (c) => c.image || undefined,
   /** Published equipment in it, by mode. */
   rentalCount: (c) => c.rentalCount ?? 0,
   saleCount: (c) => c.saleCount ?? 0,
}

export const presentEquipmentCategories = (c: any[]) => presentList(c, categoryFields)

/** An equipment read with its category populated (or null). */
const cardFields: FieldMap<any> = {
   id: (e) => e._id.toString(),
   slug: (e) => e.slug,
   name: (e) => toLocalized(e.name),
   category: (e) => (e.category?._id ? { id: e.category._id.toString(), name: toLocalized(e.category.name) } : null),
   mode: (e) => e.mode,
   /** The town; the address comes with the paid booking. */
   city: (e) => e.city || undefined,
   /** Every town it can be had in, `city` first (2026-12-28); the customer picks one when booking. */
   cities: (e) => equipmentCities(e),
   /** No price typed: "Price on demand", set by the office after the booking. */
   priceOnDemand: (e) => isPriceOnDemand(e) || undefined,
   images: (e) => e.images ?? [],
   /** Units that can be booked now; 0 is still listed, as unavailable. */
   available: (e) => availableOf(e),
   rates: (e) => (e.mode === 'RENTAL' ? ratesOf(e) : undefined),
   salePrice: (e) => (e.mode === 'SALE' && baseAmount(e.salePrice) > 0 ? inAllCurrencies(e.salePrice) : undefined),
   salePromotion: (e) =>
      e.mode === 'SALE'
         ? promotionOf({ sellPrice: e.salePrice, promoCompareAtPrice: e.salePromoCompareAtPrice, promoEndsAt: e.promoEndsAt })
         : undefined,
   /** Per unit; absent when it is included in the price. */
   installationFee: (e) => (e.mode === 'SALE' ? publicFee(e.installationFee) : undefined),
   /** Per unit, shown and written into the contract, never charged online. */
   deposit: (e) => publicFee(e.deposit),
   /** "Taxes et frais", once per order; absent when none. */
   processingFee: (e) => publicFee(e.processingFee),
}

const detailFields: FieldMap<any> = {
   ...cardFields,
   description: (e) => toLocalized(e.description),
   specs: (e) => (e.specs ?? []).map((s: any) => ({ label: s.label, value: s.value })),
   videoUrl: (e) => e.videoUrl || undefined,
   installationNotes: (e) => (e.mode === 'SALE' ? toLocalized(e.installationNotes) : undefined),
}

export const presentEquipmentCards = (e: any[]) => presentList(e, cardFields)
export const presentEquipmentDetail = (e: any) => present(e, detailFields)

// ------------------------------------------------------ the customer's booking

/** The contract as the customer reads and signs it: both signatures (SVG paths) and names; nothing of the office's. */
export const presentPublicContract = (c: any) =>
   c
      ? {
           number: c.number,
           kind: c.kind,
           language: c.language,
           body: c.body,
           /** French for a reader in French, English for everyone else; one may be missing. */
           bodies: contractBodies(c),
           status: c.status,
           createdAt: iso(c.createdAt),
           client: c.client ? { name: c.client.name, signature: c.client.signature, signedAt: iso(c.client.signedAt), via: c.client.via, language: c.client.language ?? c.language } : undefined,
           agency: c.agency ? { name: c.agency.name, signature: c.agency.signature, signedAt: iso(c.agency.signedAt), language: c.agency.language ?? c.language } : undefined,
           voidReason: c.voidReason || undefined,
           orderCancelledAt: iso(c.orderCancelledAt),
        }
      : null

/** An invoice, for printing. Amounts in the minor units of `currency`. Not who in the office issued it. */
export const presentPublicInvoice = (i: any) => ({
   number: i.number,
   orderReference: i.orderReference,
   agency: { name: i.agency?.name ?? '', address: i.agency?.address ?? '' },
   client: { name: i.client?.name ?? '', phone: i.client?.phone ?? '' },
   period: i.period?.from ? { from: iso(i.period.from), to: iso(i.period.to) } : undefined,
   lines: (i.lines ?? []).map((l: any) => ({ label: l.label, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount })),
   processingFee: i.processingFee ?? 0,
   total: i.total,
   currency: i.currency,
   issuedAt: iso(i.issuedAt),
   status: i.status,
   voidReason: i.voidReason || undefined,
})

/** A problem the customer reported: `photoUrls` are short-lived signed links, in photo order; never a storage key. */
export const presentPublicIssue = (i: any, photoUrls: string[] = []) => ({
   id: i._id.toString(),
   description: i.description,
   replacementRequested: Boolean(i.replacementRequested),
   status: i.status,
   photos: (i.photos ?? []).map((p: any, n: number) => ({ fileName: p.fileName, mimeType: p.mimeType, size: p.size, url: photoUrls[n] })),
   resolution: i.resolution ? { kind: i.resolution.kind, note: i.resolution.note || undefined, at: iso(i.resolution.at) } : undefined,
   timeline: (i.timeline ?? []).map((t: any) => ({ at: iso(t.at), event: t.event, note: t.note || undefined })),
   createdAt: iso(i.createdAt),
})
