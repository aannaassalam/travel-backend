import { BASE_CURRENCY } from '../../constants/domain.constants'
import { publicFee, toLocalized } from '../../model/shared.schema'
import { inAllCurrencies } from '../../services/fx.service'
import { textOut } from '../../utils/clientContent'
import { FieldMap, maskDocumentNumber, present } from '../../utils/present'

/**
 * E-Visa, public surface. An explicit allow-list (§14.3), separate from the
 * admin one: never the passport number (masked only), never a storage key,
 * never the office's notes, who acted, or the customer record.
 */

const day = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : undefined)
const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : undefined)

/** What the customer sees happen. The office's own entries (notes, removals) are not theirs. */
const CUSTOMER_EVENTS = new Set([
   'APPLICATION_SUBMITTED',
   'PAYMENT_RECEIVED',
   'DOCUMENTS_RECEIVED',
   'OFFICE_DOCUMENTS_ADDED',
   'DOCUMENTS_PURGED',
   'STATUS_IN_REVIEW',
   'STATUS_INFO_REQUESTED',
   'STATUS_LODGED',
   'STATUS_APPOINTMENT',
   'STATUS_APPROVED',
   'STATUS_REFUSED',
   'STATUS_COMPLETED',
   'STATUS_CANCELLED',
])

const applicationFields: FieldMap<any> = {
   id: (a) => String(a._id),
   reference: (a) => a.reference,
   status: (a) => a.status,
   paymentStatus: (a) => a.paymentStatus,
   /** What is owed: in the currency chosen (its minor units), and the francs it stands for. */
   fee: (a) => ({ [BASE_CURRENCY]: a.fee, chargedCurrency: a.chargedCurrency, chargedTotal: a.chargedTotal }),
   /** Paid at the embassy, shown only: per currency at today's rates; absent when none. */
   embassyFee: (a) => publicFee(a.embassyFee),
   country: (a) => ({ code: a.countryCode, name: textOut(a.countryName) }),
   townName: (a) => textOut(a.townName),
   visaTypeName: (a) => textOut(a.visaTypeName),
   personTypeName: (a) => textOut(a.personTypeName),
   departureDate: (a) => day(a.departureDate),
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
   documents: (a) =>
      (a.documents ?? []).map((d: any) => ({
         id: String(d._id),
         kind: d.kind,
         fileName: d.fileName,
         uploadedAt: iso(d.uploadedAt),
         fromOffice: d.uploadedBy !== 'CUSTOMER',
      })),
   infoRequest: (a) => (a.infoRequest?.message ? { message: a.infoRequest.message, at: iso(a.infoRequest.at) } : undefined),
   /** Wall-clock, as written: "2026-11-20T10:30:00.000Z" reads 10:30 wherever the reader is. */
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
   // The code only: the office's note is its own.
   cancellation: (a) => (a.cancellation?.reasonCode ? { reasonCode: a.cancellation.reasonCode } : undefined),
   rush: (a) => Boolean(a.rush),
   minor: (a) => Boolean(a.minor),
   processingDays: (a) => a.processingDays,
   documentsPurgedAt: (a) => iso(a.documentsPurgedAt),
   createdAt: (a) => iso(a.createdAt),
   timeline: (a) =>
      (a.timeline ?? []).filter((t: any) => CUSTOMER_EVENTS.has(t.event)).map((t: any) => ({ event: t.event, at: iso(t.at) })),
}

export const presentPublicApplication = (a: any) => present(a, applicationFields)

// ------------------------------------------------------------- catalogue

/** Only what can be applied for: active towns, and active offers of an active visa type (populated). */
export const presentCatalogueCountry = (c: any) => {
   const towns = (c.towns ?? []).filter((t: any) => t.isActive)
   const offers = (c.offers ?? []).filter((o: any) => o.isActive && o.visaType?.isActive)
   if (!towns.length || !offers.length) return null
   return {
      id: String(c._id),
      code: c.code,
      name: textOut(c.name),
      notes: textOut(c.notes),
      passportValidityMonths: c.passportValidityMonths ?? 0,
      towns: towns.map((t: any) => ({ id: String(t._id), name: textOut(t.name) })),
      offers: offers.map((o: any) => ({
         id: String(o._id),
         visaType: { id: String(o.visaType._id), name: textOut(o.visaType.name), description: textOut(o.visaType.description) },
         serviceFee: inAllCurrencies(o.serviceFee),
         embassyFee: publicFee(o.embassyFee),
         processingDays: o.processingDays,
         validityDays: o.validityDays ?? undefined,
         entries: o.entries,
         requiredDocuments: textOut(o.requiredDocuments),
      })),
   }
}

export const presentPersonType = (p: any) => ({
   id: String(p._id),
   name: textOut(p.name),
   description: textOut(p.description),
   extraDocuments: textOut(p.extraDocuments),
   isMinor: Boolean(p.isMinor),
})

/** The sentence ticked at submit, in every language: the snapshot stores the one shown. */
export const VISA_CONSENT = toLocalized({
   fr: "Nos frais de service couvrent la préparation et le dépôt de votre demande ; la décision appartient à l'ambassade et les frais ne sont pas remboursés une fois la demande déposée.",
   en: 'Our service fee covers preparing and lodging your application; the decision belongs to the embassy and the fee is not refunded once the application is lodged.',
   pt: 'A nossa taxa de serviço cobre a preparação e a apresentação do seu pedido; a decisão cabe à embaixada e a taxa não é reembolsada depois de o pedido ser apresentado.',
   es: 'Nuestra tarifa de servicio cubre la preparación y la presentación de su solicitud; la decisión corresponde a la embajada y la tarifa no se reembolsa una vez presentada la solicitud.',
   zh: '我们的服务费用于准备和递交您的申请；签证结果由大使馆决定，申请递交后服务费不予退还。',
   ar: 'تغطي رسوم الخدمة لدينا إعداد طلبك وتقديمه؛ ويعود القرار إلى السفارة، ولا تُستردّ الرسوم بعد تقديم الطلب.',
   ru: 'Наш сервисный сбор покрывает подготовку и подачу вашего заявления; решение принимает посольство, и сбор не возвращается после подачи заявления.',
})
