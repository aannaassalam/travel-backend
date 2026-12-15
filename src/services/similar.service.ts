/** How many similar items an item page shows under it (the client, 2026-12-15). */
export const SIMILAR_MAX = 8

/**
 * The items shown under an item: others of `base`, never `self`. Those
 * matching the first of `near` come first (the most alike), then the next,
 * then any other of `base`. A null level is skipped. `find` reads one batch
 * with whatever sort and populate the module's cards need.
 */
export const nearFirst = async <T extends { _id: unknown }>(
   find: (filter: Record<string, any>, limit: number) => Promise<T[]>,
   base: Record<string, any>,
   near: (Record<string, any> | null)[],
   self: unknown,
   limit = SIMILAR_MAX
): Promise<T[]> => {
   const out: T[] = []
   for (const level of [...near, {}]) {
      if (out.length >= limit) break
      if (!level) continue
      const seen = { _id: { $nin: [self, ...out.map((d) => d._id)] } }
      out.push(...(await find({ $and: [base, level, seen] }, limit - out.length)))
   }
   return out
}

/** A whole name in any case, spaces around ignored: a pick from a list, not a search. */
export const wholeName = (value: string) =>
   new RegExp(`^\\s*${value.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')
