import { Document, Schema } from 'mongoose'

/**
 * Hotels, restaurants, parkings, properties and suppliers are transfer pick-up
 * places too (services/transfers/placeSync). Any write to one schedules a
 * resync of the Places table a moment later. Required lazily: the sync reads
 * these models, so importing it here would be a cycle.
 *
 * `concerns`: on a schema shared by records that are not places (listings: only
 * a property is one), a saved or deleted document it says no to schedules
 * nothing. A query write (updateMany…) always schedules.
 */
const QUERY_WRITES = ['findOneAndUpdate', 'updateOne', 'updateMany', 'deleteMany', 'findOneAndDelete'] as const

export const keepTransferPlacesInStep = (schema: Schema, concerns?: (doc: any) => boolean) => {
   const schedule = function (this: unknown) {
      if (concerns && this instanceof Document && !concerns(this)) return
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require('../services/transfers/placeSync').scheduleTransferPlaceSync()
   }
   schema.post('save', schedule)
   schema.post('deleteOne', { document: true, query: true }, schedule)
   for (const op of QUERY_WRITES) schema.post(op, schedule)
}
