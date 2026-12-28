import mongoose, { Document, Schema, Types } from 'mongoose'
import { Localized } from './shared.schema'

/**
 * E-mails telling customers what is new (the client, 2026-12-28); see
 * services/announcement.service.
 *
 *   AnnouncedItem  every published record already seen, so each is news once
 *   Announcement   one grouped e-mail: its items, and how far its sending got
 */

export const ANNOUNCED_KINDS = [
   'JOB',
   'HOTEL',
   'ACTIVITY',
   'FLIGHT',
   'BUS',
   'CAR',
   'RESTAURANT',
   'GIFT',
   'VEHICLE_SALE',
   'PROPERTY',
   'EQUIPMENT_RENTAL',
   'EQUIPMENT_SALE',
] as const
export type AnnouncedKind = (typeof ANNOUNCED_KINDS)[number]

export interface IAnnouncedItem extends Document {
   kind: AnnouncedKind | 'START'
   ref: Types.ObjectId
   seenAt: Date
   /** WAITING for the next e-mail, SENT in one, or SKIPPED: already online when this began, or published while the e-mails were off. */
   state: 'WAITING' | 'SENT' | 'SKIPPED'
}

const announcedItemSchema = new Schema<IAnnouncedItem>({
   kind: { type: String, required: true },
   ref: { type: Schema.Types.ObjectId, required: true, unique: true },
   seenAt: { type: Date, default: Date.now },
   state: { type: String, enum: ['WAITING', 'SENT', 'SKIPPED'], required: true, index: true },
})

export const AnnouncedItem = mongoose.model<IAnnouncedItem>('AnnouncedItem', announcedItemSchema, 'announceditems')

export interface IAnnouncement extends Document {
   _id: Types.ObjectId
   items: { kind: AnnouncedKind; label: Localized; city?: string; image?: string; path: string }[]
   status: 'SENDING' | 'SENT'
   /** Customers it goes to, counted when it started. */
   recipients: number
   sent: number
   failed: number
   /** The last customer written to: where a sending cut short goes on from. */
   lastCustomer?: Types.ObjectId
   /** The process sending it renews this; past it, another may take over. */
   lockedUntil?: Date
   createdAt: Date
   finishedAt?: Date
}

const announcementSchema = new Schema<IAnnouncement>(
   {
      items: {
         type: [{ _id: false, kind: String, label: Schema.Types.Mixed, city: String, image: String, path: String }],
         default: [],
      },
      status: { type: String, enum: ['SENDING', 'SENT'], default: 'SENDING', index: true },
      recipients: { type: Number, default: 0 },
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      lastCustomer: Schema.Types.ObjectId,
      lockedUntil: Date,
      finishedAt: Date,
   },
   { timestamps: true }
)

export const Announcement = mongoose.model<IAnnouncement>('Announcement', announcementSchema, 'announcements')
