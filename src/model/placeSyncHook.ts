import { Schema } from 'mongoose'

/**
 * Hotels, restaurants and parkings are transfer pick-up places too
 * (services/transfers/placeSync). Any write to one schedules a resync of the
 * Places table a moment later. Required lazily: the sync reads these models,
 * so importing it here would be a cycle.
 */
const QUERY_WRITES = ['findOneAndUpdate', 'updateOne', 'updateMany', 'deleteMany', 'findOneAndDelete'] as const

export const keepTransferPlacesInStep = (schema: Schema) => {
   const schedule = () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require('../services/transfers/placeSync').scheduleTransferPlaceSync()
   }
   schema.post('save', schedule)
   schema.post('deleteOne', { document: true, query: true }, schedule)
   for (const op of QUERY_WRITES) schema.post(op, schedule)
}
