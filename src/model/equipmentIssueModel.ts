import mongoose, { Document, Schema, Types } from 'mongoose'

/**
 * A problem a customer reports on equipment they rented or bought (round 13,
 * 2026-12-04), with up to five photos — private files, sniffed like the visa
 * ones, reached only through short-lived signed links.
 */

export const ISSUE_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'REJECTED'] as const
export type IssueStatus = (typeof ISSUE_STATUSES)[number]
export const ISSUE_RESOLUTIONS = ['REPLACED', 'REPAIRED', 'NO_ACTION'] as const

export interface IEquipmentIssue extends Document {
   _id: Types.ObjectId
   order: Types.ObjectId
   equipment: Types.ObjectId
   customer: Types.ObjectId
   description: string
   photos: { fileName: string; storageKey: string; mimeType: string; size: number }[]
   replacementRequested: boolean
   status: IssueStatus
   resolution?: { kind: (typeof ISSUE_RESOLUTIONS)[number]; note: string; at: Date; by: string }
   timeline: { at: Date; event: string; note?: string; actor: string }[]
   createdAt: Date
   updatedAt: Date
}

const issueSchema = new Schema<IEquipmentIssue>(
   {
      order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
      equipment: { type: Schema.Types.ObjectId, ref: 'Equipment', required: true, index: true },
      customer: { type: Schema.Types.ObjectId, ref: 'PlatformCustomer', required: true },
      description: { type: String, required: true, maxlength: 2000 },
      photos: [{ _id: false, fileName: String, storageKey: String, mimeType: String, size: Number }],
      replacementRequested: { type: Boolean, default: false },
      status: { type: String, enum: ISSUE_STATUSES, default: 'OPEN', index: true },
      resolution: new Schema(
         { kind: { type: String, enum: ISSUE_RESOLUTIONS }, note: String, at: Date, by: String },
         { _id: false }
      ),
      timeline: [{ _id: false, at: { type: Date, default: Date.now }, event: String, note: String, actor: String }],
   },
   { timestamps: true }
)

export const EquipmentIssue = mongoose.model<IEquipmentIssue>('EquipmentIssue', issueSchema, 'equipmentissues')
