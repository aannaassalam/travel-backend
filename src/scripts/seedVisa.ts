/**
 * E-Visa for development: the default visa types and person types, and three
 * sample countries (France, Belgium, South Africa) with towns and offers,
 * published.
 *
 *   npm run seed:visa
 *
 * Adds the types and person types that are missing (by French name), and
 * writes the three countries by code (their towns and offers replaced). Never
 * touches applications.
 *
 * SAFETY: refuses to run against anything that is not a local database unless
 * SEED_CONFIRM=1 is set explicitly, as seed:restaurants.
 */
import dotenv from 'dotenv'
import mongoose from 'mongoose'

dotenv.config()

import { buildMongoUri } from '../config/db.config'
import { VisaCountry, VisaPersonType, VisaType } from '../model/visaModel'

const TYPES = [
   { fr: 'Tourisme', en: 'Tourist', descFr: 'Vacances, visite de la famille ou des amis.', descEn: 'Holidays, visiting family or friends.' },
   { fr: 'Affaires', en: 'Business', descFr: 'Réunions, salons, prospection.', descEn: 'Meetings, trade fairs, prospecting.' },
   { fr: 'Transit', en: 'Transit', descFr: "Escale dans le pays en route vers une autre destination.", descEn: 'A stopover on the way to another country.' },
   { fr: 'Études', en: 'Student', descFr: 'Inscription dans un établissement d’enseignement.', descEn: 'Enrolment at a school or university.' },
   { fr: 'Travail', en: 'Work', descFr: 'Contrat de travail ou mission salariée.', descEn: 'An employment contract or assignment.' },
   { fr: 'Médical', en: 'Medical', descFr: 'Soins ou traitement dans un établissement de santé.', descEn: 'Care or treatment at a medical facility.' },
   { fr: 'Visite familiale', en: 'Family visit', descFr: 'Visite à un membre de la famille résidant dans le pays.', descEn: 'Visiting a family member who lives there.' },
]

const PERSON_TYPES = [
   { fr: 'Adulte', en: 'Adult', isMinor: false, extraFr: '', extraEn: '' },
   {
      fr: 'Mineur (moins de 18 ans)',
      en: 'Minor (under 18)',
      isMinor: true,
      extraFr: "Autorisation parentale signée des deux parents, copie de leurs pièces d'identité et acte de naissance.",
      extraEn: "Parental consent signed by both parents, copies of their IDs, and the child's birth certificate.",
   },
   { fr: 'Étudiant', en: 'Student', isMinor: false, extraFr: "Attestation d'inscription et preuve de ressources.", extraEn: 'Proof of enrolment and of means of support.' },
   { fr: "Voyageur d'affaires", en: 'Business traveller', isMinor: false, extraFr: "Lettre de l'employeur et invitation de l'entreprise d'accueil.", extraEn: "Employer's letter and the host company's invitation." },
   { fr: 'Retraité', en: 'Retired', isMinor: false, extraFr: 'Justificatif de pension des trois derniers mois.', extraEn: 'Pension statements for the last three months.' },
   { fr: 'Diplomate / officiel', en: 'Diplomat / official', isMinor: false, extraFr: 'Note verbale du ministère.', extraEn: 'Note verbale from the ministry.' },
]

const BASIC_DOCS = {
   fr: "Passeport valide, 2 photos d'identité récentes, réservation d'hôtel, billet aller-retour, relevés bancaires des 3 derniers mois, assurance voyage.",
   en: 'Valid passport, 2 recent passport photos, hotel booking, return ticket, bank statements for the last 3 months, travel insurance.',
}

type Offer = { type: string; fee: number; embassy: number; days: number; validity: number; entries: 'SINGLE' | 'MULTIPLE' }

const COUNTRIES: {
   code: string
   fr: string
   en: string
   months: number
   notesFr: string
   notesEn: string
   towns: [string, string][]
   offers: Offer[]
}[] = [
   {
      code: 'FR',
      fr: 'France',
      en: 'France',
      months: 3,
      notesFr: "Visa Schengen. Le passeport doit être valable 3 mois après la fin du séjour. Rendez-vous de biométrie obligatoire au centre de dépôt.",
      notesEn: 'Schengen visa. The passport must be valid 3 months after the stay ends. A biometrics appointment at the application centre is required.',
      towns: [['Paris', 'Paris'], ['Lyon', 'Lyon'], ['Marseille', 'Marseille'], ['Nice', 'Nice']],
      offers: [
         { type: 'Tourisme', fee: 150_000, embassy: 260_000, days: 15, validity: 90, entries: 'SINGLE' },
         { type: 'Affaires', fee: 200_000, embassy: 260_000, days: 15, validity: 90, entries: 'MULTIPLE' },
         { type: 'Études', fee: 200_000, embassy: 150_000, days: 30, validity: 365, entries: 'MULTIPLE' },
      ],
   },
   {
      code: 'BE',
      fr: 'Belgique',
      en: 'Belgium',
      months: 3,
      notesFr: 'Visa Schengen. Le passeport doit être valable 3 mois après la fin du séjour.',
      notesEn: 'Schengen visa. The passport must be valid 3 months after the stay ends.',
      towns: [['Bruxelles', 'Brussels'], ['Anvers', 'Antwerp'], ['Liège', 'Liège']],
      offers: [
         { type: 'Tourisme', fee: 150_000, embassy: 260_000, days: 15, validity: 90, entries: 'SINGLE' },
         { type: 'Visite familiale', fee: 150_000, embassy: 260_000, days: 15, validity: 90, entries: 'SINGLE' },
         { type: 'Médical', fee: 180_000, embassy: 260_000, days: 10, validity: 90, entries: 'SINGLE' },
      ],
   },
   {
      code: 'ZA',
      fr: 'Afrique du Sud',
      en: 'South Africa',
      months: 1,
      notesFr: 'Le passeport doit avoir deux pages vierges et rester valable 30 jours après la fin du séjour.',
      notesEn: 'The passport needs two blank pages and must stay valid 30 days after the stay ends.',
      towns: [['Johannesburg', 'Johannesburg'], ['Le Cap', 'Cape Town'], ['Durban', 'Durban']],
      offers: [
         { type: 'Tourisme', fee: 120_000, embassy: 65_000, days: 10, validity: 90, entries: 'SINGLE' },
         { type: 'Affaires', fee: 150_000, embassy: 65_000, days: 10, validity: 90, entries: 'MULTIPLE' },
         { type: 'Transit', fee: 80_000, embassy: 65_000, days: 5, validity: 7, entries: 'SINGLE' },
      ],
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

   let added = 0
   for (const [i, t] of TYPES.entries()) {
      if (await VisaType.exists({ 'name.fr': t.fr })) continue
      await VisaType.create({ name: { fr: t.fr, en: t.en }, description: { fr: t.descFr, en: t.descEn }, sortOrder: i })
      added++
   }
   for (const [i, p] of PERSON_TYPES.entries()) {
      if (await VisaPersonType.exists({ 'name.fr': p.fr })) continue
      await VisaPersonType.create({
         name: { fr: p.fr, en: p.en },
         extraDocuments: { fr: p.extraFr, en: p.extraEn },
         isMinor: p.isMinor,
         sortOrder: i,
      })
      added++
   }

   const typeId = new Map((await VisaType.find()).map((t) => [t.name.fr, t._id]))
   for (const [i, c] of COUNTRIES.entries()) {
      await VisaCountry.findOneAndUpdate(
         { code: c.code },
         {
            $set: {
               name: { fr: c.fr, en: c.en },
               notes: { fr: c.notesFr, en: c.notesEn },
               passportValidityMonths: c.months,
               isActive: true,
               sortOrder: i,
               towns: c.towns.map(([fr, en]) => ({ name: { fr, en }, isActive: true })),
               offers: c.offers.map((o) => ({
                  visaType: typeId.get(o.type),
                  serviceFee: { CDF: o.fee },
                  embassyFee: { CDF: o.embassy },
                  processingDays: o.days,
                  validityDays: o.validity,
                  entries: o.entries,
                  requiredDocuments: BASIC_DOCS,
                  isActive: true,
               })),
            },
         },
         { upsert: true, runValidators: true, setDefaultsOnInsert: true }
      )
   }

   console.log(`visa lists: ${added} added; countries written: ${COUNTRIES.map((c) => c.code).join(', ')}`)
   await mongoose.disconnect()
}

run().catch((err) => {
   console.error(err.message)
   process.exit(1)
})
