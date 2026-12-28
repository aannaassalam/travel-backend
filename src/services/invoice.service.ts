import { customerLocale, ORDER_STATUS, VERTICALS } from '../constants/domain.constants'
import { Customer } from '../model/customerModel.admin'
import { Invoice, InvoiceCounter } from '../model/invoiceModel'
import { Listing } from '../model/listingModel'
import { getSettings } from '../model/settingsModel'
import AppError from '../utils/appError'
import { clientNameOf, equipmentLineOf } from './equipment.service'
import { convert } from './fx.service'
import { carRates, planBlocks } from './orders/rental.service'
import { parseDay, parseWallClock } from './visa.service'

/**
 * Invoices of equipment and car bookings (round 13, 2026-12-04).
 *
 * A rental is invoiced by period: the office picks one inside the rental and
 * it is priced with the same blocks as the booking (planBlocks over the
 * period's hours, times the quantity) at the rates agreed when it was booked
 * (`order.equipment.rates`; a car, its current rates). A sale is invoiced once,
 * from its lines. Amounts are in the order's charged currency at the order's
 * own rate, in its minor units, as `order.chargedTotal`. The processing fee
 * goes on the first invoice of the order.
 *
 * Numbers "FAC-YYYY-NNNNN" are gapless per year: everything that can refuse
 * is checked before a number is taken, and the counter is one atomic $inc.
 * ponytail: a crash between taking a number and writing the invoice still
 * leaves a gap; one transaction around both would close it.
 */

const HOUR_MS = 3_600_000

/** The next number of the year, taken once and for good. */
export const nextInvoiceNumber = async (now = new Date()) => {
   const year = now.getUTCFullYear()
   const c: any = await InvoiceCounter.findOneAndUpdate({ _id: `FAC-${year}` }, { $inc: { seq: 1 } }, { upsert: true, new: true })
   return `FAC-${year}-${String(c.seq).padStart(5, '0')}`
}

/** "1 jour", "2 semaines", "6 heures" / "1 day", "2 weeks", "6 hours": a block's length in words. */
export const blockName = (hours: number, lang: 'fr' | 'en') => {
   const [n, fr, en] =
      hours % 720 === 0 ? [hours / 720, 'mois', 'month'] : hours % 168 === 0 ? [hours / 168, 'semaine', 'week'] : hours % 24 === 0 ? [hours / 24, 'jour', 'day'] : [hours, 'heure', 'hour']
   const word = lang === 'fr' ? fr : en
   return `${n} ${word}${n > 1 && word !== 'mois' ? 's' : ''}`
}

type Line = { label: string; quantity: number; unitPrice: number; amount: number }

/** A rental period priced by blocks, one line per block length. Pure. */
export const rentalLines = (
   rates: { hours: number; sell: number }[],
   hours: number,
   qty: number,
   item: string,
   toCharged: (cdf: number) => number,
   lang: 'fr' | 'en'
): Line[] =>
   planBlocks(rates.map((r) => ({ hours: r.hours, base: r.sell })), hours).map((b) => {
      const unitPrice = toCharged(rates.find((r) => r.hours === b.hours)!.sell)
      const quantity = b.count * qty
      return { label: `${item} — ${blockName(b.hours, lang)}`, quantity, unitPrice, amount: unitPrice * quantity }
   })

/** A period as the office types it: "YYYY-MM-DDTHH:MM" (wall clock) or a day. */
const periodEnd = (raw: unknown) => parseWallClock(raw) ?? parseDay(raw)

/**
 * Issues an invoice for an order (`from`/`to` for a rental). 400 for a bad or
 * out-of-rental period, 409 for an order that takes none, a cancelled one, a
 * period overlapping an issued invoice, or a second invoice of a sale.
 */
export const issueInvoice = async (order: any, input: { from?: unknown; to?: unknown }, issuedBy: string) => {
   if (order.status === ORDER_STATUS.CANCELLED) throw new AppError('This booking was cancelled', 409, 'ORDER_CANCELLED')
   const eqLine = equipmentLineOf(order)
   const carLine = eqLine ? null : (order.items ?? []).find((i: any) => i.vertical === VERTICALS.CAR)
   if (!eqLine && !carLine) throw new AppError('Invoices are made for equipment and car bookings', 409, 'INVOICE_NOT_APPLICABLE')

   const [customer, settings, issued] = await Promise.all([
      Customer.findById(order.customer).select('firstName lastName phone locale').lean(),
      getSettings(),
      Invoice.find({ order: order._id, status: 'ISSUED' }).select('period').lean(),
   ])
   const lang: 'fr' | 'en' = customerLocale(order.consent?.locale, (customer as any)?.locale) === 'en' ? 'en' : 'fr'
   const currency = order.chargedCurrency || 'CDF'
   const rate = { [currency]: order.fxRate || 1 }
   const toCharged = (cdf: number) => convert(cdf, currency, rate as any) ?? cdf

   let lines: Line[]
   let period: { from: Date; to: Date } | undefined
   // Sold, or priced by the office as a whole (2026-12-28): one invoice for the agreed lines, no rate to cut a period with.
   if (eqLine && (order.equipment?.mode === 'SALE' || order.priceRequest)) {
      if (issued.length) throw new AppError('This booking already has its invoice; void it to issue another', 409, 'INVOICE_EXISTS')
      if (eqLine.startDate && eqLine.endDate) period = { from: new Date(eqLine.startDate), to: new Date(eqLine.endDate) }
      lines = order.items
         .filter((i: any) => i.vertical === VERTICALS.EQUIPMENT)
         .map((i: any) => {
            const unitPrice = toCharged(i.unitSellPrice)
            return { label: i.listingLabel, quantity: i.quantity, unitPrice, amount: unitPrice * i.quantity }
         })
   } else {
      const line = eqLine ?? carLine
      const from = periodEnd(input.from)
      const to = periodEnd(input.to)
      if (!from || !to || to <= from) {
         throw new AppError('Choose a period: from and to, "YYYY-MM-DDTHH:MM" or a day, to after from', 400, 'INVALID_PERIOD')
      }
      if (!line.startDate || !line.endDate || from < new Date(line.startDate) || to > new Date(line.endDate)) {
         throw new AppError('The period must lie inside the rental', 400, 'PERIOD_OUTSIDE_RENTAL')
      }
      if (issued.some((i: any) => i.period && i.period.from < to && i.period.to > from)) {
         throw new AppError('An issued invoice already covers part of this period', 409, 'INVOICE_OVERLAP')
      }
      const rates = eqLine
         ? order.equipment?.rates ?? []
         : carRates(await Listing.findById(carLine.listingId).lean()).map((r) => ({ hours: r.hours, sell: r.sell }))
      const hours = Math.ceil((to.getTime() - from.getTime()) / HOUR_MS)
      lines = rentalLines(rates, hours, line.quantity, line.listingLabel, toCharged, lang)
      if (!lines.length) throw new AppError('This rental has no rates to price the period with', 409, 'NO_RATES')
      period = { from, to }
   }

   const processingFee = issued.length ? 0 : order.processingFee ? order.processingFeeCharged ?? order.processingFee : 0
   const office = settings.offices?.find((o: any) => o.isPrimary) ?? settings.offices?.[0]
   const number = await nextInvoiceNumber()
   return Invoice.create({
      number,
      order: order._id,
      orderReference: order.reference,
      agency: { name: settings.companyName || 'Flexi Agency', address: [office?.streetAddress, office?.city].filter(Boolean).join(', ') },
      client: {
         name: clientNameOf(order, customer),
         phone: (customer as any)?.phone ?? '',
      },
      period,
      lines,
      processingFee,
      total: lines.reduce((s, l) => s + l.amount, 0) + processingFee,
      currency,
      issuedAt: new Date(),
      issuedBy,
      status: 'ISSUED',
   })
}
