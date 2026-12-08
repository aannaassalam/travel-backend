/**
 * Equipment for development (round 13, 2026-12-04): the eight default
 * categories, two owners (suppliers with a phone), and eight items rented or
 * sold in Kinshasa, Lubumbashi and Kolwezi, with stock from 1 to 10, a
 * collection address and a pin. The 20 kVA generator has 10 units: book 9 and
 * the site shows 1.
 *
 *   npm run seed:equipment
 *
 * Empties `equipmentcategories`, `equipment` and `equipmentstockmoves`; adds
 * the two owners to `suppliers` when missing (by name). Orders, contracts,
 * invoices and problems are left alone.
 *
 * SAFETY: refuses to run against anything that is not a local database unless
 * SEED_CONFIRM=1 is set explicitly, as the other seeds.
 */
import dotenv from 'dotenv'
import mongoose from 'mongoose'

dotenv.config()

import { buildMongoUri } from '../config/db.config'
import { LISTING_STATUS } from '../constants/domain.constants'
import { Equipment, EquipmentCategory, EquipmentStockMove } from '../model/equipmentModel'
import { Supplier } from '../model/supplierModel'

/** Placeholder pictures already in the website (public/img). */
const IMAGES = ['/img/banner-1.svg', '/img/banner-2.svg']

const CATEGORIES = [
   { key: 'generators', fr: 'Groupes électrogènes', en: 'Generators' },
   { key: 'lighting', fr: 'Éclairage de chantier', en: 'Site lighting' },
   { key: 'compressors', fr: 'Compresseurs', en: 'Compressors' },
   { key: 'scaffolding', fr: 'Échafaudages', en: 'Scaffolding' },
   { key: 'solar', fr: 'Énergie solaire', en: 'Solar power' },
   { key: 'lifting', fr: 'Engins de levage', en: 'Lifting equipment' },
   { key: 'tools', fr: 'Outillage', en: 'Tools' },
   { key: 'cooling', fr: 'Climatisation', en: 'Air conditioning' },
]

const OWNERS = [
   { name: 'Kasaï Équipements SARL', phone: '+243810003301', contactName: 'Jean-Paul Mbuyi', address: '45, avenue Kabambare, Kinshasa' },
   { name: 'Katanga Power SPRL', phone: '+243990003302', contactName: 'Mireille Kalenga', address: '12, avenue Lumumba, Lubumbashi' },
]

type Item = {
   cat: string
   owner: number
   fr: string
   en: string
   descFr: string
   descEn: string
   mode: 'RENTAL' | 'SALE'
   city: string
   address: string
   geo: { lat: number; lng: number }
   units: number
   specs: [string, string][]
   /** Francs: hour, day, week, month (0 = not offered); cost is 60 % of each. */
   rates?: [number, number, number, number]
   /** An old price on the day rate (or the sale price): a running promotion. */
   was?: number
   sale?: number
   install?: number
   notesFr?: string
   notesEn?: string
   deposit?: number
   fee: number
}

const ITEMS: Item[] = [
   {
      cat: 'generators', owner: 0, mode: 'RENTAL', city: 'Kinshasa', units: 10,
      fr: 'Groupe électrogène 20 kVA', en: '20 kVA generator',
      descFr: 'Groupe diesel insonorisé, idéal pour chantiers, événements et secours.', descEn: 'Soundproofed diesel generator, for building sites, events and back-up.',
      address: '45, avenue Kabambare, Limete', geo: { lat: -4.3532, lng: 15.3449 },
      specs: [['Puissance', '20 kVA'], ['Carburant', 'Diesel'], ['Autonomie', '10 h à 75 %'], ['Niveau sonore', '68 dB à 7 m']],
      rates: [25_000, 150_000, 850_000, 2_900_000], was: 180_000, deposit: 300_000, fee: 5_000,
   },
   {
      cat: 'generators', owner: 1, mode: 'RENTAL', city: 'Lubumbashi', units: 4,
      fr: 'Groupe électrogène 100 kVA', en: '100 kVA generator',
      descFr: 'Groupe industriel sur remorque pour sites miniers et grands chantiers.', descEn: 'Trailer-mounted industrial generator for mines and large sites.',
      address: '12, avenue Lumumba, centre-ville', geo: { lat: -11.6609, lng: 27.4794 },
      specs: [['Puissance', '100 kVA'], ['Carburant', 'Diesel'], ['Réservoir', '300 L']],
      rates: [0, 450_000, 2_600_000, 9_000_000], deposit: 1_000_000, fee: 10_000,
   },
   {
      cat: 'lighting', owner: 0, mode: 'RENTAL', city: 'Kinshasa', units: 6,
      fr: 'Tour d’éclairage LED mobile', en: 'Mobile LED light tower',
      descFr: 'Mât télescopique de 9 m, quatre projecteurs LED, sur remorque.', descEn: '9 m telescopic mast, four LED floodlights, on a trailer.',
      address: '45, avenue Kabambare, Limete', geo: { lat: -4.3532, lng: 15.3449 },
      specs: [['Hauteur du mât', '9 m'], ['Éclairage', '4 × 320 W LED'], ['Autonomie', '60 h']],
      rates: [0, 120_000, 700_000, 2_200_000], deposit: 200_000, fee: 5_000,
   },
   {
      cat: 'compressors', owner: 1, mode: 'RENTAL', city: 'Kolwezi', units: 3,
      fr: 'Compresseur d’air mobile 7 bar', en: 'Mobile air compressor, 7 bar',
      descFr: 'Compresseur diesel pour marteaux-piqueurs et outils pneumatiques.', descEn: 'Diesel compressor for breakers and pneumatic tools.',
      address: 'Route de Likasi, zone industrielle', geo: { lat: -10.7148, lng: 25.4667 },
      specs: [['Pression', '7 bar'], ['Débit', '5 m³/min']],
      rates: [30_000, 180_000, 1_000_000, 0], deposit: 400_000, fee: 5_000,
   },
   {
      cat: 'scaffolding', owner: 0, mode: 'RENTAL', city: 'Kinshasa', units: 8,
      fr: 'Échafaudage de façade (lot de 50 m²)', en: 'Façade scaffolding (50 m² set)',
      descFr: 'Lot complet : cadres, planchers, garde-corps et socles réglables.', descEn: 'Complete set: frames, decks, guard rails and adjustable bases.',
      address: '45, avenue Kabambare, Limete', geo: { lat: -4.3532, lng: 15.3449 },
      specs: [['Surface', '50 m²'], ['Hauteur max.', '12 m']],
      rates: [0, 60_000, 300_000, 1_000_000], deposit: 250_000, fee: 0,
   },
   {
      cat: 'lifting', owner: 1, mode: 'RENTAL', city: 'Kolwezi', units: 1,
      fr: 'Mini-pelle 1,8 t', en: '1.8 t mini excavator',
      descFr: 'Mini-pelle sur chenilles, livrée avec trois godets.', descEn: 'Tracked mini excavator, with three buckets.',
      address: 'Route de Likasi, zone industrielle', geo: { lat: -10.7148, lng: 25.4667 },
      specs: [['Poids', '1,8 t'], ['Profondeur de fouille', '2,4 m']],
      rates: [0, 650_000, 3_800_000, 0], deposit: 2_000_000, fee: 10_000,
   },
   {
      cat: 'solar', owner: 1, mode: 'SALE', city: 'Lubumbashi', units: 5,
      fr: 'Kit solaire 3 kW avec batteries', en: '3 kW solar kit with batteries',
      descFr: 'Six panneaux, onduleur hybride et deux batteries lithium : une maison ou un petit commerce.', descEn: 'Six panels, a hybrid inverter and two lithium batteries: a house or a small shop.',
      address: '12, avenue Lumumba, centre-ville', geo: { lat: -11.6609, lng: 27.4794 },
      specs: [['Puissance', '3 kWc'], ['Stockage', '2 × 2,4 kWh'], ['Garantie', '2 ans']],
      sale: 8_500_000, install: 450_000, notesFr: 'Installation sous 72 h après paiement.', notesEn: 'Installed within 72 h of payment.', fee: 15_000,
   },
   {
      cat: 'cooling', owner: 0, mode: 'SALE', city: 'Kinshasa', units: 10,
      fr: 'Climatiseur split 18 000 BTU', en: '18,000 BTU split air conditioner',
      descFr: 'Inverter, classe A++, unité extérieure et intérieure.', descEn: 'Inverter, A++ class, outdoor and indoor units.',
      address: '45, avenue Kabambare, Limete', geo: { lat: -4.3532, lng: 15.3449 },
      specs: [['Puissance', '18 000 BTU'], ['Classe', 'A++']],
      sale: 2_300_000, was: 2_600_000, install: 150_000, notesFr: 'Pose et mise en service le jour convenu.', notesEn: 'Fitted and started on the agreed day.', fee: 5_000,
   },
]

const run = async () => {
   const uri = buildMongoUri()
   const isLocal = /(localhost|127\.0\.0\.1)/.test(uri)
   if (!isLocal && process.env.SEED_CONFIRM !== '1') {
      console.error(
         'Refusing to seed a non-local database.\n' +
            'Point MONGODB_URI at a local instance, or set SEED_CONFIRM=1 if you really mean it.'
      )
      process.exit(1)
   }

   await mongoose.connect(uri)
   console.log('connected:', mongoose.connection.name)

   await Promise.all([EquipmentCategory, Equipment, EquipmentStockMove].map((m: any) => m.deleteMany({})))

   const categories = await EquipmentCategory.insertMany(
      CATEGORIES.map((c, i) => ({ name: { fr: c.fr, en: c.en }, image: IMAGES[i % IMAGES.length], sortOrder: i }))
   )
   const categoryId = new Map(CATEGORIES.map((c, i) => [c.key, categories[i]._id]))

   // Straight to the collection: no transfer-place resync for a supplier with no pin.
   const owners = []
   for (const o of OWNERS) {
      const found = await Supplier.collection.findOne({ name: o.name })
      if (found) owners.push(found._id)
      else {
         const now = new Date()
         const r = await Supplier.collection.insertOne({ ...o, email: '', notes: '', isActive: true, city: '', documents: [], createdAt: now, updatedAt: now, __v: 0 })
         owners.push(r.insertedId)
      }
   }

   // A running promotion ends in 30 days.
   const promoEnds = new Date(Date.now() + 30 * 86_400_000)
   promoEnds.setUTCHours(0, 0, 0, 0)
   const cdf = (n: number) => ({ CDF: n })
   const RATE_FIELDS = ['hour', 'day', 'week', 'month'] as const

   const items = await Equipment.insertMany(
      ITEMS.map((it) => ({
         name: { fr: it.fr, en: it.en },
         description: { fr: it.descFr, en: it.descEn },
         slug: `${it.fr}-${it.city}`
            .normalize('NFD')
            .replace(/[̀-ͯ]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/(^-|-$)/g, ''),
         category: categoryId.get(it.cat),
         mode: it.mode,
         images: IMAGES,
         specs: it.specs.map(([label, value]) => ({ label, value })),
         ...(it.rates
            ? Object.fromEntries(
                 RATE_FIELDS.flatMap((f, i) => [
                    [`${f}SellPrice`, cdf(it.rates![i])],
                    [`${f}CostPrice`, cdf(Math.round(it.rates![i] * 0.6))],
                 ])
              )
            : {}),
         ...(it.mode === 'RENTAL' && it.was ? { dayPromoCompareAtPrice: cdf(it.was), promoEndsAt: promoEnds } : {}),
         ...(it.sale
            ? {
                 salePrice: cdf(it.sale),
                 saleCostPrice: cdf(Math.round(it.sale * 0.7)),
                 installationFee: cdf(it.install ?? 0),
                 installationNotes: { fr: it.notesFr ?? '', en: it.notesEn ?? '' },
              }
            : {}),
         ...(it.mode === 'SALE' && it.was ? { salePromoCompareAtPrice: cdf(it.was), promoEndsAt: promoEnds } : {}),
         deposit: cdf(it.deposit ?? 0),
         processingFee: cdf(it.fee),
         totalUnits: it.units,
         owner: owners[it.owner],
         city: it.city,
         pickupAddress: it.address,
         geo: it.geo,
         status: LISTING_STATUS.PUBLISHED,
      }))
   )
   await EquipmentStockMove.insertMany(
      items.map((e) => ({ equipment: e._id, kind: 'ADDED', count: e.totalUnits, actor: 'SYSTEM', note: 'Seed' }))
   )

   console.log(
      `seeded equipment: categories ${categories.length}, owners ${owners.length}, items ${items.length} (${ITEMS.filter((i) => i.mode === 'RENTAL').length} rented, ${ITEMS.filter((i) => i.mode === 'SALE').length} sold)`
   )
   await mongoose.disconnect()
   process.exit(0)
}

run().catch((err) => {
   console.error(err.message)
   process.exit(1)
})
