import { geoPoint, Localized } from '../../model/shared.schema'
import { textOut } from '../../utils/clientContent'
import { FieldMap, presentList } from '../../utils/present'

/**
 * The town map (2026-11-09): one pin per place the office sells in a town.
 *
 * Of the listings, only a property stands somewhere: the admin's map picker and
 * the CSV pin columns are offered for properties alone, so activities, cars and
 * routes never carry a pin and are not kinds here.
 *
 * Since 2026-12-04 also every vehicle-sale parking (PARKING) — never named:
 * a generic name, its count of cars and a link to the town's cars for sale
 * (round 11: a parking is named only on an order) — and the transfer places
 * the office added by hand (OTHER: airports, stations, landmarks…).
 */
export const MAP_KINDS = ['HOTEL', 'RESTAURANT', 'PROPERTY', 'PARKING', 'OTHER'] as const
export type MapKind = (typeof MAP_KINDS)[number]

/** What a parking pin is called instead of its name, in the seven languages. */
export const PARKING_PIN_NAME: Localized = {
   fr: 'Parking — voitures à vendre',
   en: 'Parking — cars for sale',
   pt: 'Estacionamento — carros à venda',
   es: 'Estacionamiento — autos en venta',
   zh: '停车场 — 汽车出售',
   ar: 'موقف — سيارات للبيع',
   ru: 'Стоянка — автомобили на продажу',
}

/** A record as its collection stores it, tagged with what it is. */
export interface MapSource {
   kind: MapKind
   doc: any
   /** PARKING: its cars on sale now. */
   vehicleCount?: number
   /** PARKING: the town's cars for sale, e.g. /vehicles?city=Kinshasa. */
   link?: string
}

const isParking = (kind: MapKind) => kind === 'PARKING'

/**
 * An allow-list like every public DTO: a name, a position, a photo and what
 * the website needs to link to the page (the slug). Never a price, cost or
 * supplier; for a parking, nothing that tells which one it is.
 */
const mapItemFields: FieldMap<MapSource> = {
   id: ({ doc }) => doc._id.toString(),
   kind: ({ kind }) => kind,
   // A parking: never its own name, slug, photo or address.
   name: ({ kind, doc }) => textOut(isParking(kind) ? PARKING_PIN_NAME : doc.name ?? doc.title),
   slug: ({ kind, doc }) => (isParking(kind) || kind === 'OTHER' ? undefined : doc.slug),
   lat: ({ doc }) => doc.geo.lat,
   lng: ({ doc }) => doc.geo.lng,
   image: ({ kind, doc }) => (isParking(kind) ? undefined : doc.images?.[0]),
   subtitle: ({ kind, doc }) => (isParking(kind) ? undefined : doc.address || undefined),
   vehicleCount: ({ kind, vehicleCount }) => (isParking(kind) ? vehicleCount ?? 0 : undefined),
   link: ({ kind, link }) => (isParking(kind) ? link : undefined),
   // OTHER: what the place is (AIRPORT, STATION, LANDMARK…), as the office set it.
   placeKind: ({ kind, doc }) => (kind === 'OTHER' ? doc.kind : undefined),
}

/** Anything without both coordinates is dropped: a pin on nothing is no pin. */
export const presentMapItems = (rows: MapSource[]) =>
   presentList(
      rows.filter((r) => geoPoint(r.doc?.geo)),
      mapItemFields
   )
