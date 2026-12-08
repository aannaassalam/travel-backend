/**
 * Duty Free for development: 4 categories, 3 shops in Kinshasa, 11 products
 * and the 6 default delivery points (Our office, Airport, Bus terminal, Hotel,
 * Restaurant, Other). Each product names its category (2026-12-04) — the
 * Parfumerie also sells a chocolate box, under Chocolats — except Douceurs de
 * Gombe's three, left as products from before are: no category of their own,
 * listed under their shop's (the shops keep their legacy categories for that).
 *
 *   npm run seed:dutyfree
 *
 * Touches only `dutyfreecategories`, `dutyfreeshops`, `dutyfreeproducts` and
 * `dutyfreepoints`, each emptied first.
 *
 * SAFETY: refuses to run against anything that is not a local database unless
 * SEED_CONFIRM=1 is set explicitly, as seed:restaurants.
 */
import dotenv from 'dotenv'
import mongoose from 'mongoose'

dotenv.config()

import { buildMongoUri } from '../config/db.config'
import { LISTING_STATUS } from '../constants/domain.constants'
import { DutyFreeCategory, DutyFreePoint, DutyFreeProduct, DutyFreeShop } from '../model/dutyFreeModel'

/** Placeholder pictures already in the website (public/img). */
const IMAGES = ['/img/banner-1.svg', '/img/banner-2.svg']

const CATEGORIES = [
   { slug: 'parfums', fr: 'Parfums', en: 'Perfumes' },
   { slug: 'alcools', fr: 'Alcools et spiritueux', en: 'Wines and spirits' },
   { slug: 'chocolats', fr: 'Chocolats et confiseries', en: 'Chocolates and sweets' },
   { slug: 'electronique', fr: 'Électronique', en: 'Electronics' },
]

const SHOPS = [
   { slug: 'boutique-parfums-ndjili', fr: 'Parfumerie N’djili', en: 'N’djili Perfumes', categories: ['parfums'], address: 'Aéroport de N’djili, hall des départs', phone: '+243810002201', fee: 2_000 },
   { slug: 'cave-du-fleuve', fr: 'La Cave du Fleuve', en: 'River Cellar', categories: ['alcools', 'chocolats'], address: '25, boulevard du 30 Juin, Gombe', phone: '+243810002202', fee: 3_000 },
   { slug: 'douceurs-de-gombe', fr: 'Douceurs de Gombe', en: 'Gombe Sweets', categories: ['chocolats'], address: '8, avenue de la Paix, Gombe', phone: '+243810002203', fee: 0 },
]

/** `cat`: its category's slug; none = a product from before 2026-12-04 (its shop's categories). */
type Product = { shop: number; cat?: string; fr: string; en: string; descFr: string; descEn: string; sell: number; cost: number; was?: number; out?: boolean }

const PRODUCTS: Product[] = [
   { shop: 0, cat: 'parfums', fr: 'Eau de parfum 100 ml', en: 'Eau de parfum 100 ml', descFr: 'Notes boisées et ambrées, flacon vaporisateur.', descEn: 'Woody and amber notes, spray bottle.', sell: 285_000, cost: 210_000, was: 320_000 },
   { shop: 0, cat: 'parfums', fr: 'Eau de toilette 50 ml', en: 'Eau de toilette 50 ml', descFr: 'Fraîche et florale, pour tous les jours.', descEn: 'Fresh and floral, for every day.', sell: 142_500, cost: 99_000 },
   { shop: 0, cat: 'parfums', fr: 'Coffret soin visage', en: 'Face care gift set', descFr: 'Crème de jour, sérum et lotion.', descEn: 'Day cream, serum and toner.', sell: 199_500, cost: 140_000 },
   { shop: 1, cat: 'alcools', fr: 'Whisky single malt 70 cl', en: 'Single malt whisky 70 cl', descFr: 'Vieilli 12 ans en fût de chêne.', descEn: 'Aged 12 years in oak casks.', sell: 171_000, cost: 120_000 },
   { shop: 1, cat: 'alcools', fr: 'Champagne brut 75 cl', en: 'Brut champagne 75 cl', descFr: 'Fines bulles, à servir frais.', descEn: 'Fine bubbles, serve chilled.', sell: 228_000, cost: 165_000, was: 256_500 },
   { shop: 1, cat: 'alcools', fr: 'Vin rouge de Bordeaux', en: 'Bordeaux red wine', descFr: 'Une bouteille de 75 cl.', descEn: 'One 75 cl bottle.', sell: 85_500, cost: 57_000 },
   { shop: 1, cat: 'alcools', fr: 'Gin artisanal 50 cl', en: 'Craft gin 50 cl', descFr: 'Notes d’agrumes et de poivre.', descEn: 'Citrus and pepper notes.', sell: 114_000, cost: 80_000, out: true },
   { shop: 0, cat: 'chocolats', fr: 'Coffret de truffes', en: 'Truffle gift box', descFr: '16 truffes au cacao pur.', descEn: '16 pure cocoa truffles.', sell: 71_250, cost: 47_000 },
   { shop: 2, fr: 'Boîte de chocolats assortis', en: 'Assorted chocolates box', descFr: '24 pralinés et ganaches.', descEn: '24 pralines and ganaches.', sell: 57_000, cost: 38_000 },
   { shop: 2, fr: 'Tablette chocolat noir 70 %', en: 'Dark chocolate bar 70%', descFr: 'Cacao de l’Ituri, 100 g.', descEn: 'Ituri cocoa, 100 g.', sell: 14_300, cost: 8_500 },
   { shop: 2, fr: 'Coffret de bonbons', en: 'Sweets gift box', descFr: 'Fruits confits et nougats.', descEn: 'Candied fruit and nougat.', sell: 28_500, cost: 17_000 },
]

/** The six defaults; the office adds others towns' points from the panel. */
const POINTS = [
   { kind: 'OFFICE', fr: 'Notre agence', en: 'Our office', fee: 0, eta: 60, address: 'Flexi Agency, Gombe, Kinshasa' },
   { kind: 'AIRPORT', fr: 'Aéroport', en: 'Airport', fee: 15_000, eta: 90 },
   { kind: 'BUS_TERMINAL', fr: 'Gare routière', en: 'Bus terminal', fee: 8_500, eta: 90 },
   { kind: 'HOTEL', fr: 'Hôtel', en: 'Hotel', fee: 8_500, eta: 75 },
   { kind: 'RESTAURANT', fr: 'Restaurant', en: 'Restaurant', fee: 8_500, eta: 75 },
   { kind: 'OTHER', fr: 'Autre adresse', en: 'Other address', fee: 11_500, eta: 120 },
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

   await Promise.all([DutyFreeCategory, DutyFreeShop, DutyFreeProduct, DutyFreePoint].map((m: any) => m.deleteMany({})))

   const categories = await DutyFreeCategory.insertMany(
      CATEGORIES.map((c, i) => ({ name: { fr: c.fr, en: c.en }, slug: c.slug, image: IMAGES[i % IMAGES.length], sortOrder: i }))
   )
   const categoryId = new Map(categories.map((c) => [c.slug, c._id]))

   const shops = await DutyFreeShop.insertMany(
      SHOPS.map((s) => ({
         name: { fr: s.fr, en: s.en },
         description: { fr: `${s.fr}, à Kinshasa.`, en: `${s.en}, in Kinshasa.` },
         slug: s.slug,
         categories: s.categories.map((c) => categoryId.get(c)),
         city: 'Kinshasa',
         address: s.address,
         phone: s.phone,
         images: IMAGES,
         processingFee: { CDF: s.fee },
         status: LISTING_STATUS.PUBLISHED,
      }))
   )

   // A running promotion ends in 30 days.
   const promoEnds = new Date(Date.now() + 30 * 86_400_000)
   promoEnds.setUTCHours(0, 0, 0, 0)

   await DutyFreeProduct.insertMany(
      PRODUCTS.map((p, i) => ({
         shop: shops[p.shop]._id,
         ...(p.cat ? { category: categoryId.get(p.cat) } : {}),
         name: { fr: p.fr, en: p.en },
         description: { fr: p.descFr, en: p.descEn },
         sellPrice: { CDF: p.sell },
         costPrice: { CDF: p.cost },
         ...(p.was ? { promoCompareAtPrice: { CDF: p.was }, promoEndsAt: promoEnds } : {}),
         images: [IMAGES[i % IMAGES.length], IMAGES[(i + 1) % IMAGES.length]],
         isAvailable: !p.out,
         sortOrder: i,
         status: LISTING_STATUS.PUBLISHED,
      }))
   )

   await DutyFreePoint.insertMany(
      POINTS.map((p, i) => ({
         name: { fr: p.fr, en: p.en },
         city: 'Kinshasa',
         kind: p.kind,
         address: p.address ?? '',
         fee: { CDF: p.fee },
         etaMinutes: p.eta,
         sortOrder: i,
      }))
   )

   console.log(
      `seeded Duty Free: categories ${categories.length} (${CATEGORIES.length - 1} with products), shops ${shops.length}, products ${PRODUCTS.length}, points ${POINTS.length}`
   )
   await mongoose.disconnect()
}

run().catch((err) => {
   console.error(err.message)
   process.exit(1)
})
