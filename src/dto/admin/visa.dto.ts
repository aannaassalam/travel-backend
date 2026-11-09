import { baseAmount, everyLocale, toLocalized } from '../../model/shared.schema'
import { VISA_TRANSITIONS } from '../../model/visaModel'
import { FieldMap, maskDocumentNumber, present } from '../../utils/present'

/**
 * E-Visa, admin surface: the public view's fields (written again here, never
 * shared, §14.3) plus the customer, the office's notes, the whole timeline
 * with who acted, and what the office may do next. Texts per language as
 * `{ fr, en, … }`. Still never the passport number (masked; unmasking is its
 * own logged call) nor a storage key: files open through their own link.
 */

const day = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : undefined)
const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : undefined)

const customerOf = (a: any) => {
   const c = a.customer
   if (!c?._id) return { id: c ? String(c) : undefined, name: a.contactName, phone: a.phone, email: a.email }
   return {
      id: String(c._id),
      name: [c.firstName, c.lastName].filter(Boolean).join(' ') || a.contactName,
      phone: c.phone || a.phone,
      email: c.email || a.email || undefined,
   }
}

/** One row of the applications list. */
const rowFields: FieldMap<any> = {
   id: (a) => String(a._id),
   reference: (a) => a.reference,
   traveller: (a) => ({ firstName: a.firstName, lastName: a.lastName }),
   country: (a) => ({ code: a.countryCode, name: toLocalized(a.countryName) }),
   townName: (a) => toLocalized(a.townName),
   visaTypeName: (a) => toLocalized(a.visaTypeName),
   personTypeName: (a) => toLocalized(a.personTypeName),
   status: (a) => a.status,
   paymentStatus: (a) => a.paymentStatus,
   fee: (a) => ({ CDF: a.fee, chargedCurrency: a.chargedCurrency, chargedTotal: a.chargedTotal }),
   departureDate: (a) => day(a.departureDate),
   rush: (a) => Boolean(a.rush),
   minor: (a) => Boolean(a.minor),
   customer: customerOf,
   createdAt: (a) => iso(a.createdAt),
}

const detailFields: FieldMap<any> = {
   ...rowFields,
   embassyFee: (a) => ({ CDF: a.embassyFee ?? 0 }),
   fxRate: (a) => a.fxRate,
   paidAt: (a) => iso(a.paidAt),
   paymentMethod: (a) => a.paymentMethod,
   returnDate: (a) => day(a.returnDate),
   stayFrom: (a) => day(a.stayFrom),
   stayTo: (a) => day(a.stayTo),
   purpose: (a) => a.purpose,
   stayAddress: (a) => a.stayAddress,
   invitationLetter: (a) => Boolean(a.invitationLetter),
   bookingReference: (a) => a.bookingReference || undefined,
   traveller: (a) => ({
      firstName: a.firstName,
      lastName: a.lastName,
      dateOfBirth: day(a.dateOfBirth),
      nationality: a.nationality,
      passportNumberMasked: maskDocumentNumber(a.passportNumber),
      passportExpiry: day(a.passportExpiry),
   }),
   contact: (a) => ({ name: a.contactName, phone: a.phone, email: a.email || undefined }),
   processingDays: (a) => a.processingDays,
   documents: (a) =>
      (a.documents ?? []).map((d: any) => ({
         id: String(d._id),
         kind: d.kind,
         fileName: d.fileName,
         mimeType: d.mimeType,
         size: d.size,
         uploadedAt: iso(d.uploadedAt),
         uploadedBy: d.uploadedBy,
         fromOffice: d.uploadedBy !== 'CUSTOMER',
      })),
   infoRequest: (a) => (a.infoRequest?.message ? { message: a.infoRequest.message, at: iso(a.infoRequest.at), by: a.infoRequest.by } : undefined),
   appointment: (a) => (a.appointment?.at ? { at: iso(a.appointment.at), place: a.appointment.place || undefined } : undefined),
   decision: (a) =>
      a.decision?.outcome
         ? {
              outcome: a.decision.outcome,
              at: iso(a.decision.at),
              reason: a.decision.reason || undefined,
              visaNumber: a.decision.visaNumber || undefined,
              validFrom: day(a.decision.validFrom),
              validTo: day(a.decision.validTo),
           }
         : undefined,
   cancellation: (a) =>
      a.cancellation?.reasonCode
         ? { reasonCode: a.cancellation.reasonCode, note: a.cancellation.note, at: iso(a.cancellation.at), by: a.cancellation.by }
         : undefined,
   consent: (a) => (a.consent ? { textShown: a.consent.textShown, locale: a.consent.locale, acceptedAt: iso(a.consent.acceptedAt) } : undefined),
   internalNotes: (a) => a.internalNotes ?? '',
   timeline: (a) =>
      (a.timeline ?? []).map((t: any) => ({
         at: iso(t.at),
         event: t.event,
         detail: t.detail,
         reason: t.reason,
         actorEmail: t.actorEmail,
      })),
   /** The statuses the office may move it to now (the server checks again). */
   allowedTransitions: (a) => VISA_TRANSITIONS[a.status as keyof typeof VISA_TRANSITIONS] ?? [],
   closedAt: (a) => iso(a.closedAt),
   documentsPurgedAt: (a) => iso(a.documentsPurgedAt),
   updatedAt: (a) => iso(a.updatedAt),
   version: (a) => a.__v,
}

export const presentVisaRow = (a: any) => present(a, rowFields)
/** `bookingOrderId`: the order behind `bookingReference`, for a link to its booking page. */
export const presentVisaApplication = (a: any, bookingOrderId?: string) => ({
   ...present(a, detailFields),
   ...(bookingOrderId ? { bookingOrderId } : {}),
})

// --------------------------------------------------------------- the lists

export const presentVisaType = (t: any, usage = 0) => ({
   id: String(t._id),
   name: everyLocale(t.name),
   description: everyLocale(t.description),
   sortOrder: t.sortOrder ?? 0,
   isActive: Boolean(t.isActive),
   usage,
   version: t.__v,
})

export const presentPersonType = (p: any, usage = 0) => ({
   id: String(p._id),
   name: everyLocale(p.name),
   description: everyLocale(p.description),
   extraDocuments: everyLocale(p.extraDocuments),
   isMinor: Boolean(p.isMinor),
   sortOrder: p.sortOrder ?? 0,
   isActive: Boolean(p.isActive),
   usage,
   version: p.__v,
})

export const presentCountry = (c: any, applicationCount = 0) => ({
   id: String(c._id),
   code: c.code,
   name: everyLocale(c.name),
   notes: everyLocale(c.notes),
   passportValidityMonths: c.passportValidityMonths ?? 0,
   isActive: Boolean(c.isActive),
   sortOrder: c.sortOrder ?? 0,
   towns: (c.towns ?? []).map((t: any) => ({ id: String(t._id), name: everyLocale(t.name), isActive: Boolean(t.isActive) })),
   offers: (c.offers ?? []).map((o: any) => ({
      id: String(o._id),
      // The id, whether or not the type was read alongside.
      visaType: String(o.visaType?._id ?? o.visaType),
      visaTypeName: o.visaType?._id ? everyLocale(o.visaType.name) : undefined,
      serviceFee: { CDF: baseAmount(o.serviceFee) },
      embassyFee: { CDF: baseAmount(o.embassyFee) },
      processingDays: o.processingDays,
      validityDays: o.validityDays ?? null,
      entries: o.entries,
      requiredDocuments: everyLocale(o.requiredDocuments),
      isActive: Boolean(o.isActive),
   })),
   publishBlockers: typeof c.publishBlockers === 'function' ? c.publishBlockers() : [],
   applicationCount,
   version: c.__v,
   createdAt: iso(c.createdAt),
   updatedAt: iso(c.updatedAt),
})
