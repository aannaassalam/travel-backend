import mongoose, { Document, Schema, Types } from 'mongoose'

/**
 * Invoices of an equipment or car booking (round 13, 2026-12-04): for a period
 * of a rental, or the lines of a sale. Numbered "FAC-YYYY-NNNNN", gapless per
 * year from `InvoiceCounter`; a voided invoice keeps its number for good.
 *
 * Amounts are in the minor units of `currency`, the order's charged currency
 * (whole francs for CDF, cents for USD and EUR), as `order.chargedTotal`.
 */

export interface IInvoice extends Document {
   _id: Types.ObjectId
   number: string
   order: Types.ObjectId
   /** Copied at issue, so a printed invoice reads the same later. */
   orderReference: string
   agency: { name: string; address: string }
   client: { name: string; phone: string }
   /** A rental's period; absent on a sale. */
   period?: { from: Date; to: Date }
   lines: { label: string; quantity: number; unitPrice: number; amount: number }[]
   processingFee: number
   total: number
   currency: string
   issuedAt: Date
   issuedBy: string
   status: 'ISSUED' | 'VOID'
   voidReason?: string
   voidedAt?: Date
   voidedBy?: string
}

const invoiceSchema = new Schema<IInvoice>({
   number: { type: String, required: true, unique: true },
   order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
   orderReference: String,
   agency: { name: String, address: String },
   client: { name: String, phone: String },
   period: new Schema({ from: Date, to: Date }, { _id: false }),
   lines: [{ _id: false, label: String, quantity: Number, unitPrice: Number, amount: Number }],
   processingFee: { type: Number, default: 0 },
   total: { type: Number, required: true },
   currency: { type: String, required: true },
   issuedAt: { type: Date, default: Date.now },
   issuedBy: String,
   status: { type: String, enum: ['ISSUED', 'VOID'], default: 'ISSUED' },
   voidReason: String,
   voidedAt: Date,
   voidedBy: String,
})

export const Invoice = mongoose.model<IInvoice>('Invoice', invoiceSchema, 'invoices')

/** One document per year ("FAC-2026"), its `seq` the last number given. */
const counterSchema = new Schema({ _id: String, seq: { type: Number, default: 0 } })

export const InvoiceCounter = mongoose.model('InvoiceCounter', counterSchema, 'invoicecounters')
