import { availableOf, EQUIPMENT_RATES, isPriceOnDemand } from '../../model/equipmentModel'
import { everyLocale, geoPoint } from '../../model/shared.schema'
import { contractBodies } from '../../services/contract.service'
import { FieldMap, present } from '../../utils/present'

/**
 * Equipment, admin side (round 13, 2026-12-04): everything the office keeps —
 * costs, the owner and their phone, the collection address and pin, the stock
 * counters. Texts in every language ('' when empty), as the panel edits them.
 * Never a storage key: a photo comes with a short-lived link.
 */

const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString() : undefined)
const cdf = (m: any) => ({ CDF: typeof m === 'number' ? m : m?.CDF ?? 0 })

export const presentAdminEquipmentCategory = (c: any) => ({
   id: c._id.toString(),
   name: everyLocale(c.name),
   image: c.image ?? '',
   sortOrder: c.sortOrder ?? 0,
   isActive: c.isActive !== false,
   equipmentCount: c.equipmentCount,
   version: c.__v,
})

const counters = (e: any) => ({
   totalUnits: e.totalUnits ?? 0,
   bookedUnits: e.bookedUnits ?? 0,
   rentedUnits: e.rentedUnits ?? 0,
   maintenanceUnits: e.maintenanceUnits ?? 0,
   soldUnits: e.soldUnits ?? 0,
   available: availableOf(e),
})

const equipmentFields: FieldMap<any> = {
   id: (e) => e._id.toString(),
   slug: (e) => e.slug,
   name: (e) => everyLocale(e.name),
   description: (e) => everyLocale(e.description),
   category: (e) =>
      e.category?._id
         ? { id: e.category._id.toString(), name: everyLocale(e.category.name) }
         : e.category
           ? { id: String(e.category) }
           : null,
   mode: (e) => e.mode,
   images: (e) => e.images ?? [],
   videoUrl: (e) => e.videoUrl ?? '',
   specs: (e) => (e.specs ?? []).map((s: any) => ({ label: s.label, value: s.value })),
   ...Object.fromEntries(EQUIPMENT_RATES.flatMap((r) => [r.sell, r.cost, r.promo].map((f) => [f, (e: any) => cdf(e[f])]))),
   promoEndsAt: (e) => (e.promoEndsAt ? iso(e.promoEndsAt)!.slice(0, 10) : null),
   deposit: (e) => cdf(e.deposit),
   salePrice: (e) => cdf(e.salePrice),
   saleCostPrice: (e) => cdf(e.saleCostPrice),
   salePromoCompareAtPrice: (e) => cdf(e.salePromoCompareAtPrice),
   installationFee: (e) => cdf(e.installationFee),
   installationNotes: (e) => everyLocale(e.installationNotes),
   processingFee: (e) => cdf(e.processingFee),
   stock: (e) => counters(e),
   // Office only: the owner's name and phone, from its supplier record.
   owner: (e) =>
      e.owner?._id
         ? { id: e.owner._id.toString(), name: e.owner.name, phone: e.owner.phone || undefined }
         : e.owner
           ? { id: String(e.owner) }
           : null,
   city: (e) => e.city ?? '',
   pickupAddress: (e) => e.pickupAddress ?? '',
   geo: (e) => geoPoint(e.geo) ?? null,
   otherLocations: (e) =>
      (e.otherLocations ?? []).map((l: any) => ({ city: l.city, address: l.address ?? '', geo: geoPoint(l.geo) ?? null })),
   priceOnDemand: (e) => isPriceOnDemand(e),
   status: (e) => e.status,
   createdAt: (e) => iso(e.createdAt),
   updatedAt: (e) => iso(e.updatedAt),
   version: (e) => e.__v,
}

export const presentAdminEquipment = (e: any) => present(e, equipmentFields)

export const presentStockMove = (m: any) => ({
   id: m._id.toString(),
   at: iso(m.at),
   kind: m.kind,
   count: m.count,
   order: m.order?._id ? { id: m.order._id.toString(), reference: m.order.reference } : m.order ? { id: String(m.order) } : undefined,
   note: m.note || undefined,
   actor: m.actor,
})

/** The whole record, for the office: who signed, from where, by which admin. */
export const presentAdminContract = (c: any) =>
   c
      ? {
           id: c._id.toString(),
           order: String(c.order?._id ?? c.order),
           number: c.number,
           kind: c.kind,
           language: c.language,
           body: c.body,
           bodies: contractBodies(c),
           templateVersion: c.templateVersion,
           status: c.status,
           client: c.client
              ? {
                   name: c.client.name,
                   signature: c.client.signature,
                   signedAt: iso(c.client.signedAt),
                   via: c.client.via,
                   language: c.client.language ?? c.language,
                   ip: c.client.ip,
                   userAgent: c.client.userAgent,
                }
              : undefined,
           agency: c.agency
              ? { name: c.agency.name, signature: c.agency.signature, signedAt: iso(c.agency.signedAt), adminEmail: c.agency.adminEmail, language: c.agency.language ?? c.language }
              : undefined,
           voidReason: c.voidReason || undefined,
           voidedAt: iso(c.voidedAt),
           orderCancelledAt: iso(c.orderCancelledAt),
           createdAt: iso(c.createdAt),
        }
      : null

export const presentAdminInvoice = (i: any) => ({
   id: i._id.toString(),
   number: i.number,
   order: String(i.order?._id ?? i.order),
   orderReference: i.orderReference,
   agency: { name: i.agency?.name ?? '', address: i.agency?.address ?? '' },
   client: { name: i.client?.name ?? '', phone: i.client?.phone ?? '' },
   period: i.period?.from ? { from: iso(i.period.from), to: iso(i.period.to) } : undefined,
   lines: (i.lines ?? []).map((l: any) => ({ label: l.label, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount })),
   processingFee: i.processingFee ?? 0,
   total: i.total,
   currency: i.currency,
   issuedAt: iso(i.issuedAt),
   issuedBy: i.issuedBy,
   status: i.status,
   voidReason: i.voidReason || undefined,
   voidedAt: iso(i.voidedAt),
   voidedBy: i.voidedBy || undefined,
})

/** An issue with its order, equipment and customer populated; `photoUrls`: signed links in photo order. */
export const presentAdminIssue = (i: any, photoUrls: string[] = []) => ({
   id: i._id.toString(),
   order: i.order?._id
      ? { id: i.order._id.toString(), reference: i.order.reference, status: i.order.status }
      : { id: String(i.order) },
   equipment: i.equipment?._id ? { id: i.equipment._id.toString(), name: everyLocale(i.equipment.name) } : { id: String(i.equipment) },
   customer: i.customer?._id
      ? {
           id: i.customer._id.toString(),
           name: [i.customer.firstName, i.customer.lastName].filter(Boolean).join(' '),
           phone: i.customer.phone,
        }
      : { id: String(i.customer) },
   description: i.description,
   replacementRequested: Boolean(i.replacementRequested),
   status: i.status,
   photos: (i.photos ?? []).map((p: any, n: number) => ({ fileName: p.fileName, mimeType: p.mimeType, size: p.size, url: photoUrls[n] })),
   resolution: i.resolution
      ? { kind: i.resolution.kind, note: i.resolution.note || undefined, at: iso(i.resolution.at), by: i.resolution.by }
      : undefined,
   timeline: (i.timeline ?? []).map((t: any) => ({ at: iso(t.at), event: t.event, note: t.note || undefined, actor: t.actor })),
   createdAt: iso(i.createdAt),
   updatedAt: iso(i.updatedAt),
})
