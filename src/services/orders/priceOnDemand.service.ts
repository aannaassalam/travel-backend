import { ORDER_STATUS, PAYMENT_STATUS } from '../../constants/domain.constants'
import { getSettings } from '../../model/settingsModel'
import AppError from '../../utils/appError'
import { equipmentLineOf } from '../equipment.service'
import { cleanText } from '../visa.service'
import { cashDeadlineFor, PricedItem, priceInstallation, priceProcessingFee, scaled, settle } from './pricing.service'

/**
 * Equipment booked with no price (the client, 2026-12-28: "for some equipment
 * we need to evaluate the work to be performed before setting a price"):
 *
 *   booked at 0, units held, no deadline     priceStatus PENDING
 *   the office sets the price                priceStatus SET, the usual cash deadline starts
 *   paid                                     as any equipment booking: contract, installation or return
 *
 * The price can be set again until it is paid; the deadline then starts over.
 */

type RequestedOrder = { priceRequest?: { setAt?: Date | null } | null }

export const priceStatusOf = (o: RequestedOrder): 'PENDING' | 'SET' | undefined =>
   o.priceRequest ? (o.priceRequest.setAt ? 'SET' : 'PENDING') : undefined

/** Nothing is payable while the price is awaited: a 409 PRICE_PENDING. */
export const assertPriced = (o: RequestedOrder) => {
   if (priceStatusOf(o) === 'PENDING') {
      throw new AppError('The price of this booking has not been set yet', 409, 'PRICE_PENDING')
   }
}

const MAX_FRANCS = 1_000_000_000_000
const francs = (raw: unknown, label: string, required = false) => {
   if (raw === undefined || raw === null || raw === '') {
      if (required) throw new AppError(`${label} is required`, 400, 'PRICE_REQUIRED')
      return 0
   }
   const n = typeof raw === 'object' ? Number((raw as any).CDF) : Number(raw)
   if (!Number.isInteger(n) || n < 0 || n > MAX_FRANCS) throw new AppError(`${label} must be a whole number of francs`, 400, 'INVALID_PRICE')
   if (required && n === 0) throw new AppError(`${label} must be more than 0 FC`, 400, 'PRICE_REQUIRED')
   return n
}

/** The amounts the office typed: per unit, francs; the fee once. Throws a 400. */
export const parsePrice = (raw: any) => ({
   unitPrice: francs(raw?.unitPrice, 'The price', true),
   unitCost: francs(raw?.unitCost, 'The cost'),
   installationFee: francs(raw?.installationFee, 'The installation fee'),
   processingFee: francs(raw?.processingFee, 'Taxes and fees'),
   note: cleanText(raw?.note, 500) || undefined,
})

/**
 * Writes the price on the order (not saved): its lines, totals in the currency
 * the customer chose, the rates invoices use, and the cash deadline. Throws a
 * 409 when the booking has no price to set, is closed or is paid.
 */
export const applyPrice = async (order: any, price: ReturnType<typeof parsePrice>, by: string, now = new Date()) => {
   const line = equipmentLineOf(order) as any
   if (!order.priceRequest || !line) throw new AppError('This booking already has its price', 409, 'PRICE_NOT_REQUESTED')
   if (order.status !== ORDER_STATUS.SUBMITTED) throw new AppError('This booking is closed', 409, 'ORDER_CLOSED')
   if (![PAYMENT_STATUS.UNPAID, PAYMENT_STATUS.FAILED].includes(order.paymentStatus)) {
      throw new AppError('This booking is paid, or its payment is under way: its price can no longer change', 409, 'ORDER_PAID')
   }
   const sale = order.equipment.mode === 'SALE'
   const q = line.quantity
   const main: PricedItem = {
      vertical: line.vertical,
      listingId: line.listingId,
      listingLabel: line.listingLabel,
      quantity: q,
      unitSellPrice: price.unitPrice,
      unitCostPrice: price.unitCost,
      lineTotal: price.unitPrice * q,
      lineCost: price.unitCost * q,
      lineTotalByCurrency: scaled(price.unitPrice, q),
      processingFee: price.processingFee,
      feeItem: String(line.listingId),
      equipment: { mode: order.equipment.mode, rates: [], deposit: 0, installationFee: sale ? price.installationFee : 0 },
   }
   const install = priceInstallation(main)
   const fee = priceProcessingFee([main])
   const { chargedCurrency, chargedTotal, fxRate, totalBase } = settle(
      [main, ...(install ? [install] : []), ...(fee ? [fee] : [])],
      order.chargedCurrency
   )

   Object.assign(line, {
      unitSellPrice: main.unitSellPrice,
      unitCostPrice: main.unitCostPrice,
      lineTotal: main.lineTotal,
      lineCost: main.lineCost,
   })
   // The installation line of an earlier price goes; today's, if any, follows the equipment.
   order.items = [
      line,
      ...(install
         ? [
              {
                 vertical: install.vertical,
                 listingId: install.listingId,
                 listingLabel: install.listingLabel,
                 quantity: install.quantity,
                 unitSellPrice: install.unitSellPrice,
                 unitCostPrice: 0,
                 lineTotal: install.lineTotal,
                 lineCost: 0,
              },
           ]
         : []),
   ]
   Object.assign(order, {
      total: totalBase,
      chargedCurrency,
      chargedTotal,
      fxRate,
      processingFee: fee?.lineTotal,
      processingFeeCharged: fee ? fee.lineTotalByCurrency[chargedCurrency] ?? fee.lineTotal : undefined,
      cashDeadline: cashDeadlineFor(order.items, (await getSettings()).holdTtlCashHours, now.getTime()),
      cashReminderSentAt: undefined,
   })
   order.priceRequest.setAt = now
   order.priceRequest.setBy = by
   order.priceRequest.note = price.note
   order.markModified?.('priceRequest')
   return order
}
