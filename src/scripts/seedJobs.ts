/**
 * Recruitment data for the local test stack.
 *
 *   npm run seed:jobs
 *
 * Touches only the recruitment collections (company types, job categories,
 * recruiters, candidate profiles, postings, applications), plus two partners
 * and four customers it gives a password to, so a tester can sign in.
 *
 * SAFETY: refuses any database but the local throwaway one on
 * 127.0.0.1:27117. No override: it writes passwords onto customers.
 */
import dotenv from 'dotenv'
import mongoose from 'mongoose'

dotenv.config()

import { buildMongoUri } from '../config/db.config'
import { hashPassword } from '../middleware/customerAuth'
import { Customer } from '../model/customerModel.admin'
import {
   CandidateProfile,
   CompanyType,
   JobApplication,
   JobCategory,
   JobPosting,
   Recruiter,
} from '../model/jobModel'
import { Partner } from '../model/partnerModel'
import { toLocalized } from '../model/shared.schema'
import { freshJobReference } from '../services/jobs.service'
import { storage } from '../services/storage'

/** Local test logins only. */
export const SEED_PASSWORD = 'Jobs-Local-2026!'

const COMPANY_TYPES: [string, string][] = [
   ['Entreprise minière', 'Mining'],
   ['Service public', 'Public service'],
   ['ONG / organisation internationale', 'NGO / international organisation'],
   ['Banque / finance', 'Bank / finance'],
   ['Télécoms', 'Telecoms'],
   ['Pétrole et gaz', 'Oil & gas'],
   ['Construction', 'Construction'],
   ['Transport / logistique', 'Transport / logistics'],
   ['Santé', 'Health'],
   ['Éducation', 'Education'],
   ['Hôtellerie / restauration', 'Hotels / hospitality'],
   ['Commerce / distribution', 'Trade / retail'],
   ['Agriculture', 'Agriculture'],
   ['Technologie', 'Technology'],
   ['Autre', 'Other'],
]

const CATEGORIES: [string, string][] = [
   ['Ingénieur des mines', 'Mining engineer'],
   ['Géologue', 'Geologist'],
   ['Conducteur d’engins lourds', 'Heavy equipment operator'],
   ['Mécanicien', 'Mechanic'],
   ['Électricien', 'Electrician'],
   ['Chauffeur', 'Driver'],
   ['Comptable', 'Accountant'],
   ['Assistant(e) administratif(ve)', 'Administrative assistant'],
   ['Chargé(e) des ressources humaines', 'HR officer'],
   ['Technicien informatique', 'IT technician'],
   ['Infirmier(ère) / agent de santé', 'Nurse / health worker'],
   ['Cuisinier / hôtellerie', 'Cook / hospitality'],
   ['Agent de sécurité', 'Security guard'],
   ['Logisticien', 'Logistics officer'],
   ['Enseignant', 'Teacher'],
]

// A 1×1 PNG: the partners' logo, stored the way the logo upload stores one.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

const DAY = 86_400_000
const daysFromNow = (n: number) => new Date(Math.floor(Date.now() / DAY) * DAY + n * DAY)

const seed = async () => {
   const uri = buildMongoUri()
   if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):27117\//.test(uri)) {
      console.error('seed:jobs refuses this database: only the local test one on 127.0.0.1:27117.')
      process.exit(1)
   }
   await mongoose.connect(uri)
   console.log('connected:', mongoose.connection.name)

   await Promise.all([CompanyType, JobCategory, Recruiter, CandidateProfile, JobPosting, JobApplication].map((m: any) => m.deleteMany({})))

   const types = await CompanyType.insertMany(COMPANY_TYPES.map(([fr, en], i) => ({ name: { fr, en }, sortOrder: i })))
   const cats = await JobCategory.insertMany(CATEGORIES.map(([fr, en], i) => ({ name: { fr, en }, sortOrder: i })))
   const type = (en: string) => types.find((t) => t.name.en === en)!
   const cat = (en: string) => cats.find((c) => c.name.en === en)!

   // --- two partners that recruit: existing ones, or two made for it (off the homepage)
   let partners = await Partner.find().sort({ sortOrder: 1 }).limit(2)
   if (partners.length < 2) {
      const stored = await storage().save({ buffer: PNG, originalName: 'logo.png', mimeType: 'image/png', size: PNG.length }, { folder: 'partners', visibility: 'public' })
      const logo = stored.url ?? `${(process.env.STORAGE_PUBLIC_URL || '').replace(/\/$/, '')}/${stored.key}`
      partners = await Partner.create([
         { name: 'Minière du Lualaba SA', logo, showOnHomepage: false, sortOrder: 90 },
         { name: 'Banque Kivu Finance', logo, showOnHomepage: false, sortOrder: 91 },
      ])
   }
   const [mine, bank] = partners
   await Partner.updateOne({ _id: mine._id }, { $set: { recruits: true, companyType: type('Mining')._id, phone: '+243990000101', email: 'rh@lualaba-mining.example', address: 'Avenue de la Mine 1, Kolwezi' } })
   await Partner.updateOne({ _id: bank._id }, { $set: { recruits: true, companyType: type('Bank / finance')._id, phone: '+243990000102', email: 'rh@kivu-finance.example', address: 'Boulevard du 30 Juin 40, Kinshasa' } })
   // A company added only for recruitment (2026-12-04): no logo, off the homepage.
   await Partner.deleteMany({ name: 'Hôtellerie du Fleuve SARL' })
   const hotelCo = await Partner.create({ name: 'Hôtellerie du Fleuve SARL', showOnHomepage: false, recruits: true, companyType: type('Hotels / hospitality')._id, phone: '+243990000103', email: 'rh@hotellerie-fleuve.example', address: 'Avenue des Aviateurs 12, Gombe', sortOrder: 92 })

   // --- customers with a password (local only)
   const password = await hashPassword(SEED_PASSWORD)
   const account = async (phone: string, firstName: string, lastName: string) =>
      Customer.findOneAndUpdate(
         { phone },
         { $set: { firstName, lastName, hasAccount: true, password, phoneVerifiedAt: new Date(), locale: 'fr' } },
         { upsert: true, new: true }
      )
   const jean = await account('+243810000001', 'Jean', 'Mukendi')
   const aline = await account('+243810000002', 'Aline', 'Kabeya')
   const patrick = await account('+243810000003', 'Patrick', 'Ilunga')
   await account('+243810000020', 'Sarah', 'Mbuyi')

   const jeanRecruiter = await Recruiter.create({ customer: jean._id, company: mine._id, position: 'Responsable RH', status: 'APPROVED', decision: { at: new Date(), by: 'seed' } })
   await Recruiter.create({ customer: aline._id, company: bank._id, position: 'Chargée de recrutement', status: 'PENDING', note: 'Je recrute pour notre agence de Goma.' })

   // --- twelve candidates
   const fr = (l: number) => ({ language: 'Français', speaking: l, writing: l - 10 })
   const people: [string, string, string, string, string, number, string, 'UNEMPLOYED' | 'EMPLOYED'][] = [
      ['Patrick', 'Ilunga', 'Mécanicien poids lourds', 'Mechanic', 'VOCATIONAL', 8, 'Kolwezi', 'UNEMPLOYED'],
      ['Grace', 'Mbala', 'Ingénieure des mines', 'Mining engineer', 'BAC5', 6, 'Lubumbashi', 'UNEMPLOYED'],
      ['Didier', 'Nsimba', 'Géologue d’exploration', 'Geologist', 'BAC5', 10, 'Kolwezi', 'EMPLOYED'],
      ['Esther', 'Kalala', 'Comptable', 'Accountant', 'BAC3', 4, 'Kinshasa', 'UNEMPLOYED'],
      ['Joël', 'Banza', 'Conducteur de dumper', 'Heavy equipment operator', 'SECONDARY', 7, 'Kolwezi', 'UNEMPLOYED'],
      ['Ruth', 'Ngalula', 'Infirmière', 'Nurse / health worker', 'BAC3', 5, 'Goma', 'EMPLOYED'],
      ['Moïse', 'Kasongo', 'Électricien industriel', 'Electrician', 'VOCATIONAL', 9, 'Likasi', 'UNEMPLOYED'],
      ['Sylvie', 'Mwamba', 'Assistante de direction', 'Administrative assistant', 'BAC3', 3, 'Kinshasa', 'UNEMPLOYED'],
      ['Héritier', 'Lukusa', 'Technicien réseaux', 'IT technician', 'BAC3', 2, 'Kinshasa', 'UNEMPLOYED'],
      ['Chantal', 'Tshibola', 'Chargée RH', 'HR officer', 'BAC5', 6, 'Lubumbashi', 'EMPLOYED'],
      ['Fiston', 'Kabongo', 'Mécanicien engins', 'Mechanic', 'VOCATIONAL', 5, 'Kolwezi', 'UNEMPLOYED'],
      ['Nadine', 'Mujinga', 'Logisticienne', 'Logistics officer', 'BAC3', 4, 'Matadi', 'UNEMPLOYED'],
   ]
   const profiles = await CandidateProfile.create(
      people.map(([firstName, lastName, title, category, educationLevel, years, city, employmentStatus], i) => ({
         ...(i === 0 ? { customer: patrick._id, createdBy: 'CUSTOMER' } : { createdBy: 'OFFICE' }),
         firstName,
         lastName,
         phone: i === 0 ? patrick.phone : `+2438100001${String(i).padStart(2, '0')}`,
         email: i % 3 === 0 ? `${firstName.toLowerCase().normalize('NFD').replace(/[^a-z]/g, '')}@example.cd` : undefined,
         title,
         categories: [cat(category)._id],
         educationLevel,
         qualifications: `${title}, ${years} ans d’expérience.`,
         education: [{ degree: educationLevel === 'BAC5' ? 'Master' : 'Diplôme', field: title, institution: 'Université de Lubumbashi', year: 2026 - years - 2 }],
         experience: [{ jobTitle: title, employer: 'Entreprise locale', from: `${2026 - years}-01`, current: employmentStatus === 'EMPLOYED', to: employmentStatus === 'EMPLOYED' ? undefined : '2026-06', description: 'Travaux courants du poste.' }],
         yearsOfExperience: years,
         references: [{ name: 'Ancien chef', relationship: 'Superviseur', phone: `+2439900002${String(i).padStart(2, '0')}` }],
         languages: [fr(90), { language: i % 2 ? 'Lingala' : 'Swahili', speaking: 80, writing: 50 }],
         country: 'CD',
         city,
         availability: { permanent: true, temporary: i % 2 === 0 },
         employmentStatus,
         ...(i === 10 ? { blacklist: [{ company: mine._id, reason: 'Abandon de poste lors d’une précédente mission.', at: new Date(), by: 'seed' }] } : {}),
      }))
   )

   // --- four postings
   const snapshot = (company: any, companyType: any) => ({ company: company._id, companyName: company.name, companyType: toLocalized(companyType.name) })
   const office = { kind: 'OFFICE', adminEmail: 'seed' }
   const now = new Date()
   const posting = async (fields: Record<string, any>) =>
      JobPosting.create({ reference: await freshJobReference(), country: 'CD', languages: ['Français'], timeline: [{ at: now, event: fields.status, actor: 'seed' }], ...fields })

   const engineer = await posting({
      ...snapshot(mine, type('Mining')),
      category: cat('Mining engineer')._id,
      title: 'Ingénieur des mines (fosse à ciel ouvert)',
      description: 'Planification et suivi de l’exploitation d’une mine de cuivre à ciel ouvert.',
      requirements: 'Master en génie minier, 5 ans d’expérience en exploitation.',
      city: 'Kolwezi',
      contractType: 'PERMANENT',
      positions: 2,
      minEducation: 'BAC5',
      minExperienceYears: 5,
      closesAt: daysFromNow(30),
      salaryText: 'Selon profil',
      status: 'OPEN',
      publishedAt: now,
      createdBy: office,
   })
   await posting({
      ...snapshot(bank, type('Bank / finance')),
      showCompanyName: true,
      category: cat('Accountant')._id,
      title: 'Comptable confirmé(e)',
      description: 'Tenue de la comptabilité générale de l’agence de Kinshasa.',
      requirements: 'Graduat en comptabilité, 3 ans d’expérience, maîtrise d’Excel.',
      city: 'Kinshasa',
      contractType: 'PERMANENT',
      positions: 1,
      minEducation: 'BAC3',
      minExperienceYears: 3,
      closesAt: daysFromNow(21),
      status: 'OPEN',
      publishedAt: now,
      createdBy: office,
   })
   // The logo-less company's posting: the "Hotels / hospitality" sector has one open job.
   await posting({
      ...snapshot(hotelCo, type('Hotels / hospitality')),
      showCompanyName: true,
      category: cat('Cook / hospitality')._id,
      title: 'Chef de partie (hôtel 4 étoiles)',
      description: 'Cuisine chaude d’un hôtel du centre de Kinshasa, 120 couverts.',
      requirements: '3 ans d’expérience en brigade.',
      city: 'Kinshasa',
      contractType: 'PERMANENT',
      positions: 1,
      minEducation: 'VOCATIONAL',
      minExperienceYears: 3,
      closesAt: daysFromNow(25),
      status: 'OPEN',
      publishedAt: now,
      createdBy: office,
   })
   await posting({
      ...snapshot(mine, type('Mining')),
      category: cat('Heavy equipment operator')._id,
      title: 'Conducteurs de dumpers (6 mois)',
      description: 'Conduite de dumpers de 90 tonnes sur site.',
      requirements: 'Permis engins, 3 ans d’expérience.',
      city: 'Kolwezi',
      contractType: 'TEMPORARY',
      positions: 6,
      minExperienceYears: 3,
      closesAt: daysFromNow(45),
      status: 'PENDING_APPROVAL',
      createdBy: { kind: 'RECRUITER', recruiter: jeanRecruiter._id, customer: jean._id },
   })
   const mechanic = await posting({
      ...snapshot(mine, type('Mining')),
      category: cat('Mechanic')._id,
      title: 'Mécanicien engins miniers',
      description: 'Entretien et réparation de la flotte d’engins.',
      requirements: 'Formation professionnelle en mécanique, 4 ans d’expérience.',
      city: 'Kolwezi',
      contractType: 'PERMANENT',
      positions: 1,
      minEducation: 'VOCATIONAL',
      minExperienceYears: 4,
      closesAt: daysFromNow(-5),
      status: 'CLOSED',
      publishedAt: daysFromNow(-40),
      closedAt: daysFromNow(-5),
      createdBy: office,
   })

   // --- applications at various stages
   const p = (first: string) => profiles.find((x) => x.firstName === first)!
   const steps = (stages: string[]) => stages.map((event, i) => ({ at: daysFromNow(-30 + i * 3), event, actor: 'seed' }))
   const evaluation = (score: number, comment: string) => ({
      by: { kind: 'RECRUITER', recruiter: jeanRecruiter._id, name: 'Jean Mukendi' },
      score,
      comment,
      at: daysFromNow(-10),
   })
   const name = (c: any) => `${c.firstName} ${c.lastName}`
   await JobApplication.create([
      { posting: engineer._id, candidate: p('Grace')._id, candidateName: name(p('Grace')), source: 'OFFICE', stage: 'SHORTLISTED', shortlistedAt: now, timeline: steps(['SHORTLISTED']) },
      { posting: engineer._id, candidate: p('Didier')._id, candidateName: name(p('Didier')), source: 'APPLIED', stage: 'APPLIED', coverNote: 'Disponible dès le mois prochain.', timeline: steps(['APPLIED']) },
      { posting: mechanic._id, candidate: p('Moïse')._id, candidateName: name(p('Moïse')), source: 'APPLIED', stage: 'APPLIED', timeline: steps(['APPLIED']) },
      {
         posting: mechanic._id,
         candidate: p('Joël')._id,
         candidateName: name(p('Joël')),
         source: 'APPLIED',
         stage: 'SHORTLISTED',
         shortlistedAt: daysFromNow(-27),
         evaluations: [evaluation(62, 'Bon profil, peu d’expérience sur les moteurs Caterpillar.')],
         timeline: steps(['APPLIED', 'SHORTLISTED', 'EVALUATED']),
      },
      {
         posting: mechanic._id,
         candidate: p('Héritier')._id,
         candidateName: name(p('Héritier')),
         source: 'APPLIED',
         stage: 'NOT_RETAINED',
         closedReason: 'Profil sans expérience en mécanique.',
         timeline: steps(['APPLIED', 'NOT_RETAINED']),
      },
      {
         posting: mechanic._id,
         candidate: p('Nadine')._id,
         candidateName: name(p('Nadine')),
         source: 'OFFICE',
         stage: 'INTERVIEWED',
         shortlistedAt: daysFromNow(-27),
         invitedAt: daysFromNow(-24),
         interviewAt: daysFromNow(-20),
         evaluations: [evaluation(71, 'Entretien correct, rigoureuse.')],
         timeline: steps(['SHORTLISTED', 'INVITED', 'INTERVIEWED', 'EVALUATED']),
      },
      {
         posting: mechanic._id,
         candidate: p('Patrick')._id,
         candidateName: name(p('Patrick')),
         source: 'APPLIED',
         stage: 'HIRED',
         shortlistedAt: daysFromNow(-27),
         invitedAt: daysFromNow(-24),
         interviewAt: daysFromNow(-20),
         evaluations: [evaluation(88, 'Excellent diagnostic, très bonne connaissance des engins.')],
         offer: { compensation: { CDF: 3_500_000 }, period: 'MONTH', sentAt: daysFromNow(-12) },
         offerAnswer: { accepted: true, at: daysFromNow(-10) },
         placement: {
            compensation: { CDF: 3_500_000 },
            period: 'MONTH',
            commission: { mode: 'PERCENT', percent: 15 },
            commissionSchedule: 'ONE_TIME_BEFORE_SIGNING',
            contractSignedAt: daysFromNow(-7),
            startDate: daysFromNow(-1),
         },
         timeline: steps(['APPLIED', 'SHORTLISTED', 'INVITED', 'INTERVIEWED', 'EVALUATED', 'SELECTED', 'OFFER_SENT', 'OFFER_ACCEPTED', 'HIRED']),
      },
   ])
   await CandidateProfile.updateOne({ _id: p('Patrick')._id }, { $set: { employmentStatus: 'EMPLOYED' } })

   console.log(
      `seeded: ${types.length} company types, ${cats.length} categories, 3 recruiting partners (one without a logo), ${profiles.length} candidates, 5 postings, 7 applications, 2 recruiters`
   )
   console.log(`logins (password ${SEED_PASSWORD}): recruiter +243810000001, pending recruiter +243810000002, candidate +243810000003, new candidate +243810000020`)
   await mongoose.disconnect()
}

seed().catch((err) => {
   console.error(err)
   process.exit(1)
})
