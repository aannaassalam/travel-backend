import { geoPoint } from '../../model/shared.schema'
import { textOut } from '../../utils/clientContent'
import { FieldMap, presentList } from '../../utils/present'

/**
 * The town map (2026-11-09): one pin per place the office sells in a town.
 *
 * Of the listings, only a property stands somewhere: the admin's map picker and
 * the CSV pin columns are offered for properties alone, so activities, cars and
 * routes never carry a pin and are not kinds here.
 */
// No PARKING (2026-11-27): a vehicle-sale parking is not shown before an order.
export const MAP_KINDS = ['HOTEL', 'RESTAURANT', 'PROPERTY'] as const
export type MapKind = (typeof MAP_KINDS)[number]

/** A record as its collection stores it, tagged with what it is. */
export interface MapSource {
   kind: MapKind
   doc: any
}

/**
 * An allow-list like every public DTO: a name, a position, a photo and what
 * the website needs to link to the page (the slug). Never a price, cost or
 * supplier.
 */
const mapItemFields: FieldMap<MapSource> = {
   id: ({ doc }) => doc._id.toString(),
   kind: ({ kind }) => kind,
   name: ({ doc }) => textOut(doc.name ?? doc.title),
   slug: ({ doc }) => doc.slug,
   lat: ({ doc }) => doc.geo.lat,
   lng: ({ doc }) => doc.geo.lng,
   image: ({ doc }) => doc.images?.[0],
   subtitle: ({ doc }) => doc.address || undefined,
}

/** Anything without both coordinates is dropped: a pin on nothing is no pin. */
export const presentMapItems = (rows: MapSource[]) =>
   presentList(
      rows.filter((r) => geoPoint(r.doc?.geo)),
      mapItemFields
   )
