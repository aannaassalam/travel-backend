import mongoose, { Document, Schema, Types } from 'mongoose'
import { Localized, localizedField } from './shared.schema'

/**
 * The office's saved pick-up and drop-off points of a city — the airport, the
 * big hotels, the station — offered first when a customer types a place, so
 * the usual ride needs no map and no typing at all.
 */
export const PLACE_KINDS = ['AIRPORT', 'HOTEL', 'STATION', 'PORT', 'LANDMARK', 'RESTAURANT', 'PARKING', 'PROPERTY', 'AGENCY', 'OTHER'] as const
export type PlaceKind = (typeof PLACE_KINDS)[number]

/**
 * A place copied automatically from the catalogue (2026-11-09): every
 * published hotel, restaurant and vehicle-sale parking with a map position is
 * a pick-up and drop-off point too — and since 2026-12-04 every published
 * property (PROPERTY) and active supplier (SUPPLIER, kind AGENCY) with a town
 * and a position. Its name and position follow the record
 * (services/transfers/placeSync); the office may only switch it off or order it.
 */
export const PLACE_SOURCES = ['HOTEL', 'RESTAURANT', 'PARKING', 'PROPERTY', 'SUPPLIER'] as const
export type PlaceSource = (typeof PLACE_SOURCES)[number]

export interface ITransferPlace extends Document {
   _id: Types.ObjectId
   city: string
   name: Localized
   kind: PlaceKind
   lat: number
   lng: number
   isActive: boolean
   sortOrder: number
   source?: { kind: PlaceSource; id: Types.ObjectId }
   createdAt: Date
   updatedAt: Date
}

const transferPlaceSchema = new Schema<ITransferPlace>(
   {
      city: { type: String, required: true, trim: true },
      name: localizedField({ required: true }),
      kind: { type: String, enum: PLACE_KINDS, default: 'OTHER' },
      lat: { type: Number, required: true, min: -90, max: 90 },
      lng: { type: Number, required: true, min: -180, max: 180 },
      isActive: { type: Boolean, default: true },
      sortOrder: { type: Number, default: 0 },
      source: {
         type: new Schema({ kind: { type: String, enum: PLACE_SOURCES, required: true }, id: { type: Schema.Types.ObjectId, required: true } }, { _id: false }),
         default: undefined,
      },
   },
   { timestamps: true, optimisticConcurrency: true }
)

transferPlaceSchema.index({ city: 1, isActive: 1, sortOrder: 1 })
// One place per catalogue record; the office's own places have no source.
transferPlaceSchema.index(
   { 'source.kind': 1, 'source.id': 1 },
   { unique: true, partialFilterExpression: { 'source.id': { $exists: true } } }
)

export const TransferPlace = mongoose.model<ITransferPlace>('TransferPlace', transferPlaceSchema)
