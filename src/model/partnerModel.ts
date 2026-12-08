import mongoose, { Document, Schema, Types } from 'mongoose'

/**
 * A partner the office shows off: a logo in the "Our partners" section of the
 * website's homepage and the app's Explore screen, linking to their website
 * when they have one. Public by design — unlike a supplier, nothing here is
 * internal.
 */
export interface IPartner extends Document {
   _id: Types.ObjectId
   name: string
   /**
    * The address the panel's logo upload answered with (checked on save: partnerController).
    * Required to show on the homepage; optional (blank) for a company kept off it (2026-12-04).
    */
   logo: string
   /** http(s) only, or blank. */
   website: string
   /** Lowest first; ties by name. */
   sortOrder: number
   /** Switched off: kept in the panel, gone from the website and the app. */
   isActive: boolean
   /** Recruitment (2026-11-27): the kind of company, shown on its postings instead of its name. */
   companyType?: Types.ObjectId
   /** Offered to recruiters and in job forms. */
   recruits: boolean
   /** In the homepage's "Our partners": off for a company added only for recruitment. */
   showOnHomepage: boolean
   /** The office's contacts at the company: never public. */
   phone?: string
   email?: string
   address?: string
   createdAt: Date
   updatedAt: Date
}

const partnerSchema = new Schema<IPartner>(
   {
      name: { type: String, required: true, trim: true, maxlength: 120 },
      logo: {
         type: String,
         default: '',
         maxlength: 500,
         required: [
            function (this: IPartner) {
               return this.showOnHomepage !== false
            },
            'Upload the partner’s logo to show it on the homepage',
         ],
      },
      website: { type: String, default: '', trim: true, maxlength: 500 },
      sortOrder: { type: Number, default: 0 },
      isActive: { type: Boolean, default: true },
      companyType: { type: Schema.Types.ObjectId, ref: 'CompanyType' },
      recruits: { type: Boolean, default: false, index: true },
      showOnHomepage: { type: Boolean, default: true },
      phone: { type: String, trim: true, maxlength: 40 },
      email: { type: String, trim: true, lowercase: true, maxlength: 200 },
      address: { type: String, trim: true, maxlength: 300 },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const Partner = mongoose.model<IPartner>('Partner', partnerSchema)
