import mongoose, { Document, Schema, Types } from 'mongoose'

/**
 * Rental and sale contracts (round 13, 2026-12-04): one per paid EQUIPMENT or
 * CAR booking, signed on screen by the client (website, app, or the office's
 * screen) and by the agency (admin). The text is rendered once from the
 * template and frozen; a signature is an SVG path `d` drawn in a 600×200 box.
 * See services/contract.service.
 */

export const CONTRACT_KINDS = ['EQUIPMENT_RENTAL', 'EQUIPMENT_SALE', 'CAR_RENTAL'] as const
export type ContractKind = (typeof CONTRACT_KINDS)[number]

export const CONTRACT_STATUS = {
   AWAITING_SIGNATURES: 'AWAITING_SIGNATURES',
   CLIENT_SIGNED: 'CLIENT_SIGNED',
   AGENCY_SIGNED: 'AGENCY_SIGNED',
   SIGNED: 'SIGNED',
   VOID: 'VOID',
} as const
export type ContractStatus = (typeof CONTRACT_STATUS)[keyof typeof CONTRACT_STATUS]

// ------------------------------------------------------------------ templates

/** The office's wording for a kind; without one, the default in constants/contract.defaults. */
export interface IContractTemplate extends Document {
   kind: ContractKind
   body: { fr: string; en: string }
   version: number
   updatedBy?: string
   updatedAt: Date
}

const templateSchema = new Schema<IContractTemplate>(
   {
      kind: { type: String, enum: CONTRACT_KINDS, required: true, unique: true },
      body: { fr: { type: String, required: true }, en: { type: String, default: '' } },
      version: { type: Number, default: 1 },
      updatedBy: String,
   },
   { timestamps: true }
)

export const ContractTemplate = mongoose.model<IContractTemplate>('ContractTemplate', templateSchema, 'contracttemplates')

// ------------------------------------------------------------------ contracts

export interface IContract extends Document {
   _id: Types.ObjectId
   order: Types.ObjectId
   kind: ContractKind
   /** "CTR-YYMM-NNNN". */
   number: string
   language: 'fr' | 'en'
   /** The rendered text, frozen. */
   body: string
   /**
    * The same contract in French and in English (the client, 2026-12-28): who
    * reads the site in French sees the French one, everyone else the English.
    * `body` is one of the two. English is missing when the office's own wording
    * has none.
    */
   bodies?: { fr?: string; en?: string }
   /** 0 = the default wording in code. */
   templateVersion: number
   status: ContractStatus
   /** True for the one contract that counts on its order; a voided one is false. */
   isCurrent: boolean
   client?: {
      name: string
      signature: string
      signedAt: Date
      ip?: string
      userAgent?: string
      via: 'CUSTOMER' | 'OFFICE'
      /** The version on screen when they signed. */
      language?: 'fr' | 'en'
   }
   agency?: { name: string; signature: string; signedAt: Date; adminEmail?: string; language?: 'fr' | 'en' }
   voidReason?: string
   voidedAt?: Date
   /** A SIGNED contract whose order was cancelled afterwards stays as it is, marked. */
   orderCancelledAt?: Date
   createdAt: Date
   updatedAt: Date
}

const contractSchema = new Schema<IContract>(
   {
      order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
      kind: { type: String, enum: CONTRACT_KINDS, required: true },
      number: { type: String, required: true, unique: true },
      language: { type: String, enum: ['fr', 'en'], default: 'fr' },
      body: { type: String, required: true },
      bodies: { fr: String, en: String },
      templateVersion: { type: Number, default: 0 },
      status: {
         type: String,
         enum: Object.values(CONTRACT_STATUS),
         default: CONTRACT_STATUS.AWAITING_SIGNATURES,
         index: true,
      },
      isCurrent: { type: Boolean, default: true },
      client: new Schema(
         {
            name: String,
            signature: String,
            signedAt: Date,
            ip: String,
            userAgent: String,
            via: { type: String, enum: ['CUSTOMER', 'OFFICE'] },
            language: { type: String, enum: ['fr', 'en'] },
         },
         { _id: false }
      ),
      agency: new Schema(
         { name: String, signature: String, signedAt: Date, adminEmail: String, language: { type: String, enum: ['fr', 'en'] } },
         { _id: false }
      ),
      voidReason: String,
      voidedAt: Date,
      orderCancelledAt: Date,
   },
   { timestamps: true }
)

// One current contract per order: two payments confirmed at the same moment cannot make two.
contractSchema.index({ order: 1 }, { unique: true, partialFilterExpression: { isCurrent: true }, name: 'one_current_per_order' })

export const Contract = mongoose.model<IContract>('Contract', contractSchema, 'contracts')
