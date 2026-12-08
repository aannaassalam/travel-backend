/**
 * Self-check for the recruitment rules: both status machines, what a hire and
 * an offer need, the blacklist and duplicate refusals, an incomplete profile,
 * the closing date, what recruiters and candidates see, and how the
 * statistics count.
 *
 *   npm run check:jobs
 *
 * No framework, no database, no server: the models' lookups are replaced the
 * way scripts/checkVisa.ts does.
 */
import assert from 'assert'

import { Types } from 'mongoose'

import { deleteCustomer } from '../controllers/admin/customerController'
import {
   addCandidatesToPosting,
   addRecruiter,
   createCompany,
   getJobStats,
   linkRefusal,
   listCandidates,
   moveApplication,
} from '../controllers/admin/jobsController'
import { deleteMe, verifyOtp } from '../controllers/public/customerAuthController'
import { applyToJob, getJobsMeta, getRecruiterPosting, listJobs, recruiterPostings } from '../controllers/public/jobsController'
import { hashOtp } from '../middleware/customerAuth'
import { Partner } from '../model/partnerModel'
import { presentMyApplication, presentRecruiterCandidate } from '../dto/public/jobs.dto'
import AuditLog from '../model/auditLogModel'
import { Customer } from '../model/customerModel.admin'
import { DeviceToken } from '../model/deviceTokenModel'
import { NotificationLog, NotificationTemplate } from '../model/enquiryModel'
import { Order } from '../model/orderModel'
import { PhoneVerification } from '../model/phoneVerificationModel'
import { Review } from '../model/reviewModel'
import {
   CANDIDATE_STATUS,
   CandidateProfile,
   CompanyType,
   JobApplication,
   JobCategory,
   JobPosting,
   POSTING_TRANSITIONS,
   Recruiter,
   STAGE_TRANSITIONS,
   STAGES,
} from '../model/jobModel'
import SettingsModel from '../model/settingsModel'
import {
   acceptingApplications,
   applyPostingMove,
   applyStageMove,
   candidateTimeline,
   commissionFrancs,
   makeJobReference,
   meetsRequirements,
   parseEvaluation,
   profileMissing,
   recruiterSees,
   upsertEvaluation,
} from '../services/jobs.service'
import { __setStorage } from '../services/storage'
import { todayDay } from '../services/visa.service'
import { asClient } from '../utils/clientContent'

let failures = 0
const check = async (name: string, fn: () => unknown) => {
   try {
      await asClient(true, fn)
      console.log(`  ✓ ${name}`)
   } catch (err: any) {
      failures += 1
      console.error(`  ✗ ${name}\n      ${err.message}`)
   }
}

/** The error code thrown, or null when accepted. */
const refusal = (fn: () => unknown) => {
   try {
      fn()
   } catch (err: any) {
      return err.code ?? err.statusCode ?? 'thrown'
   }
   return null
}

/** A thenable query: awaitable as is, or after .select/.sort/.limit/.skip/.populate. */
const query = (value: unknown, seen?: (method: string, arg: unknown) => void) => {
   const p: any = Promise.resolve(value)
   for (const m of ['select', 'sort', 'limit', 'skip', 'populate', 'collation', 'lean']) {
      p[m] = (arg: unknown) => (seen?.(m, arg), p)
   }
   return p
}

/** Calls a handler; resolves with { status, body } or the error passed to next. */
const call = (handler: any, req: Record<string, any>) =>
   new Promise<any>((resolve) => {
      let status = 200
      const res: any = {
         set: () => res,
         setHeader: () => res,
         cookie: () => res,
         clearCookie: () => res,
         status: (s: number) => ((status = s), res),
         json: (body: any) => resolve({ status, body }),
      }
      handler({ header: () => undefined, get: () => '', ip: '127.0.0.1', params: {}, query: {}, body: {}, ...req }, res, (err: any) =>
         resolve({ error: err })
      )
   })

const app = (stage: string, extra: Record<string, any> = {}) =>
   ({ stage, timeline: [], evaluations: [], ...extra }) as any

const PLACEMENT = {
   compensation: { CDF: 3_000_000 },
   period: 'MONTH',
   commission: { mode: 'PERCENT', percent: 10 },
   commissionSchedule: 'ONE_TIME_BEFORE_SIGNING',
   contractSignedAt: '2026-11-20',
}

const main = async () => {
   console.log('\nRecruitment self-check\n')

   // Side effects of the controllers, silenced.
   ;(AuditLog as any).create = async (doc: any) => doc
   ;(NotificationLog as any).create = async () => undefined
   ;(NotificationTemplate as any).find = async () => []
   ;(Customer as any).findById = async () => null
   ;(SettingsModel as any).findOne = async () => ({})

   console.log('Posting status machine')
   await check('only the allow-listed moves; a reason to reject or cancel', () => {
      const posting = (status: string) => ({ status, timeline: [] }) as any
      for (const [from, tos] of Object.entries(POSTING_TRANSITIONS)) {
         for (const to of Object.keys(POSTING_TRANSITIONS)) {
            const allowed = (tos as string[]).includes(to)
            const code = refusal(() => applyPostingMove(posting(from), { to, reason: 'Because' }, 'office'))
            assert.strictEqual(code === null, allowed, `${from} → ${to} should be ${allowed ? 'allowed' : 'refused'}`)
         }
      }
      assert.strictEqual(refusal(() => applyPostingMove(posting('PENDING_APPROVAL'), { to: 'REJECTED' }, 'office')), 'REASON_REQUIRED')
      assert.strictEqual(refusal(() => applyPostingMove(posting('OPEN'), { to: 'CANCELLED' }, 'office')), 'REASON_REQUIRED')
      const p = posting('PENDING_APPROVAL')
      applyPostingMove(p, { to: 'OPEN' }, 'office')
      assert.ok(p.publishedAt instanceof Date, 'approving publishes')
      assert.deepStrictEqual(POSTING_TRANSITIONS.FILLED, [])
      assert.deepStrictEqual(POSTING_TRANSITIONS.CANCELLED, [])
   })
   await check('references read JOB-YYMM-NNNN', () => {
      assert.match(makeJobReference(new Date('2026-11-27T10:00:00Z')), /^JOB-2611-\d{4}$/)
   })

   console.log('\nApplication pipeline')
   await check('only the allow-listed moves; withdrawal from any open stage before HIRED', () => {
      for (const from of STAGES) {
         for (const to of STAGES) {
            const allowed = STAGE_TRANSITIONS[from].includes(to)
            const body: any = {
               to,
               reason: 'Reason',
               offer: { compensation: { CDF: 1_000_000 }, period: 'MONTH' },
               placement: PLACEMENT,
            }
            assert.strictEqual(refusal(() => applyStageMove(app(from), body, 'office')) === null, allowed, `${from} → ${to}`)
         }
      }
      for (const from of ['APPLIED', 'SHORTLISTED', 'INVITED', 'INTERVIEWED', 'SELECTED', 'OFFER_SENT', 'OFFER_ACCEPTED']) {
         assert.ok(STAGE_TRANSITIONS[from as keyof typeof STAGE_TRANSITIONS].includes('WITHDRAWN'), from)
      }
      assert.ok(!STAGE_TRANSITIONS.HIRED.includes('WITHDRAWN'))
      assert.strictEqual(refusal(() => applyStageMove(app('APPLIED'), { to: 'WITHDRAWN' }, 'office')), 'REASON_REQUIRED')
      assert.strictEqual(refusal(() => applyStageMove(app('APPLIED'), { to: 'WITHDRAWN' }, 'candidate', new Date(), true)), null)
      assert.strictEqual(refusal(() => applyStageMove(app('APPLIED'), { to: 'SHORTLISTED' }, 'candidate', new Date(), true)), 'TRANSITION_NOT_ALLOWED')
   })
   await check('OFFER_SENT needs a compensation above 0 and a period', () => {
      const send = (offer: any) => refusal(() => applyStageMove(app('SELECTED'), { to: 'OFFER_SENT', offer }, 'office'))
      assert.strictEqual(send(undefined), 'AMOUNT_REQUIRED')
      assert.strictEqual(send({ compensation: { CDF: 0 }, period: 'MONTH' }), 'AMOUNT_REQUIRED')
      assert.strictEqual(send({ compensation: { CDF: 500_000 } }), 'INVALID_FIELD')
      assert.strictEqual(send({ compensation: { CDF: 500_000 }, period: 'WEEK' }), 'INVALID_FIELD')
      const a = app('SELECTED')
      applyStageMove(a, { to: 'OFFER_SENT', offer: { compensation: { CDF: 500_000 }, period: 'MONTH' } }, 'office')
      assert.deepStrictEqual(a.offer.compensation, { CDF: 500_000 })
   })
   await check('HIRED needs the whole placement: compensation, period, commission with its value, schedule, signing date', () => {
      const hire = (placement: any) => refusal(() => applyStageMove(app('OFFER_ACCEPTED'), { to: 'HIRED', placement }, 'office'))
      assert.strictEqual(hire(undefined), 'PLACEMENT_REQUIRED')
      assert.strictEqual(hire(PLACEMENT), null)
      for (const drop of ['compensation', 'period', 'commission', 'commissionSchedule', 'contractSignedAt']) {
         const partial: any = { ...PLACEMENT }
         delete partial[drop]
         assert.notStrictEqual(hire(partial), null, `a hire without ${drop}`)
      }
      assert.notStrictEqual(hire({ ...PLACEMENT, commission: { mode: 'PERCENT' } }), null, 'a percentage without its value')
      assert.notStrictEqual(hire({ ...PLACEMENT, commission: { mode: 'PERCENT', percent: 120 } }), null, 'above 100 %')
      assert.notStrictEqual(hire({ ...PLACEMENT, commission: { mode: 'AMOUNT' } }), null, 'an amount without its value')
      assert.strictEqual(hire({ ...PLACEMENT, commission: { mode: 'AMOUNT', amount: { CDF: 250_000 } } }), null)
      assert.strictEqual(commissionFrancs({ ...PLACEMENT, commission: { mode: 'PERCENT', percent: 10 } }), 300_000)
      assert.strictEqual(commissionFrancs({ commission: { mode: 'AMOUNT', amount: { CDF: 250_000 } } }), 250_000)
   })
   await check('reaching SHORTLISTED is what lets recruiters see an application, closed or not', () => {
      const a = app('APPLIED')
      assert.strictEqual(recruiterSees(a), false, 'a raw application is the office’s')
      applyStageMove(a, { to: 'NOT_RETAINED' }, 'office')
      assert.strictEqual(recruiterSees(a), false, 'refused before the shortlist: never shown')
      const b = app('APPLIED')
      applyStageMove(b, { to: 'SHORTLISTED' }, 'office')
      applyStageMove(b, { to: 'NOT_RETAINED' }, 'office')
      assert.strictEqual(recruiterSees(b), true, 'refused after the shortlist: still shown')
   })
   await check('a hire makes the candidate EMPLOYED', async () => {
      const posting = { _id: new Types.ObjectId(), company: new Types.ObjectId(), positions: 1, title: 'X', reference: 'JOB-2611-0001' }
      const a: any = app('OFFER_ACCEPTED', {
         _id: new Types.ObjectId(),
         candidate: new Types.ObjectId(),
         posting: posting._id,
         save: async () => a,
         toObject: () => ({}),
         populate: async () => a,
      })
      let employed: any
      ;(JobApplication as any).findById = async () => a
      ;(JobPosting as any).findById = async () => posting
      ;(CandidateProfile as any).updateOne = async (f: any, u: any) => (employed = { f, u })
      ;(CandidateProfile as any).findById = () => query(null)
      ;(JobApplication as any).countDocuments = async () => 1
      const out = await call(moveApplication, { params: { id: String(a._id) }, body: { to: 'HIRED', placement: PLACEMENT } })
      assert.ok(!out.error, out.error?.message)
      assert.deepStrictEqual(employed.u, { $set: { employmentStatus: 'EMPLOYED' } })
      assert.strictEqual(String(employed.f._id), String(a.candidate))
      assert.strictEqual(out.body.suggestFilled, true, 'HIRED ≥ positions suggests filling the posting')
   })

   console.log('\nEvaluations')
   await check('a whole score from 0 to 100 and a comment; one per evaluator, replaced', () => {
      assert.strictEqual(refusal(() => parseEvaluation({ score: 101, comment: 'Good' })), 'INVALID_SCORE')
      assert.strictEqual(refusal(() => parseEvaluation({ score: 7.5, comment: 'Good' })), 'INVALID_SCORE')
      assert.strictEqual(refusal(() => parseEvaluation({ score: 70, comment: 'ok' })), 'COMMENT_REQUIRED')
      const a: any = app('SHORTLISTED', { evaluations: [] })
      const by = { kind: 'RECRUITER' as const, recruiter: 'r1', name: 'Jean' }
      upsertEvaluation(a, by, { score: 60, comment: 'Correct' })
      upsertEvaluation(a, by, { score: 80, comment: 'Better after the interview' })
      upsertEvaluation(a, { kind: 'OFFICE', adminEmail: 'o@x', name: 'Office' }, { score: 70, comment: 'Fine' })
      assert.strictEqual(a.evaluations.length, 2)
      assert.strictEqual(a.evaluations[0].score, 80)
   })

   console.log('\nAdding candidates to a posting')
   await check('BLACKLISTED_BY_COMPANY and ALREADY_LINKED, per candidate', async () => {
      const company = new Types.ObjectId()
      const posting: any = { _id: new Types.ObjectId(), company, status: 'OPEN', title: 'Géologue', reference: 'JOB-2611-0002' }
      const refused = { _id: new Types.ObjectId(), firstName: 'A', lastName: 'B', blacklist: [{ company, reason: 'Fraud' }] }
      const linked = { _id: new Types.ObjectId(), firstName: 'C', lastName: 'D', blacklist: [] }
      const fresh = { _id: new Types.ObjectId(), firstName: 'E', lastName: 'F', blacklist: [{ company: new Types.ObjectId() }] }
      assert.strictEqual(linkRefusal(refused, posting, false), 'BLACKLISTED_BY_COMPANY')
      assert.strictEqual(linkRefusal(linked, posting, true), 'ALREADY_LINKED')
      assert.strictEqual(linkRefusal(fresh, posting, false), null, 'blacklisted by another company only')
      const profiles = new Map([refused, linked, fresh].map((p) => [String(p._id), p]))
      const created: any[] = []
      ;(JobPosting as any).findById = async () => posting
      ;(CandidateProfile as any).findById = (id: unknown) => query(profiles.get(String(id)) ?? null)
      ;(JobApplication as any).exists = async (f: any) => (String(f.candidate) === String(linked._id) ? { _id: 1 } : null)
      ;(JobApplication as any).create = async (doc: any) => (created.push(doc), { _id: new Types.ObjectId(), ...doc })
      ;(JobPosting as any).findOneAndUpdate = async () => null
      const out = await call(addCandidatesToPosting, {
         params: { id: String(posting._id) },
         body: { candidateIds: [refused, linked, fresh].map((p) => String(p._id)).concat('nope') },
      })
      assert.ok(!out.error, out.error?.message)
      assert.deepStrictEqual(
         out.body.results.map((r: any) => r.result),
         ['BLACKLISTED_BY_COMPANY', 'ALREADY_LINKED', 'added', 'NOT_FOUND']
      )
      assert.strictEqual(created.length, 1)
      assert.strictEqual(created[0].stage, 'SHORTLISTED')
      assert.strictEqual(created[0].source, 'OFFICE')
      assert.ok(created[0].shortlistedAt, 'an office add is visible to recruiters at once')
      assert.strictEqual(created[0].candidateName, 'E F')
   })

   console.log('\nApplying')
   const customer = { _id: new Types.ObjectId(), phone: '+243810000099', firstName: 'Sarah' }
   const openPosting = (extra: Record<string, any> = {}) => ({
      _id: new Types.ObjectId(),
      reference: 'JOB-2611-0003',
      title: 'Mécanicien',
      status: 'OPEN',
      companyName: 'X',
      ...extra,
   })
   const apply = (posting: any, profile: any, headers: Record<string, string> = { 'Idempotency-Key': 'k-1' }) => {
      ;(JobApplication as any).findOne = () => query(null)
      ;(JobPosting as any).findOne = () => query(posting)
      ;(CandidateProfile as any).findOne = async () => profile
      ;(CandidateProfile as any).findOneAndUpdate = async () => null
      ;(JobApplication as any).exists = async () => null
      ;(JobApplication as any).create = async (doc: any) => ({ _id: new Types.ObjectId(), ...doc, populate: async () => undefined })
      return call(applyToJob, { params: { reference: posting?.reference ?? 'JOB-0000-0000' }, customer, header: (h: string) => headers[h] })
   }
   const complete = {
      _id: new Types.ObjectId(),
      firstName: 'Sarah',
      lastName: 'Mbuyi',
      phone: customer.phone,
      categories: [new Types.ObjectId()],
      educationLevel: 'BAC3',
      country: 'CD',
      city: 'Kolwezi',
      languages: [{ language: 'Français', speaking: 90, writing: 80 }],
      availability: { permanent: true, temporary: false },
   }
   await check('an incomplete profile is refused with PROFILE_INCOMPLETE and what is missing', async () => {
      assert.deepStrictEqual(profileMissing(complete), [])
      assert.deepStrictEqual(profileMissing({ ...complete, availability: { permanent: false, temporary: false } }), ['availability'])
      assert.deepStrictEqual(profileMissing({}), ['firstName', 'lastName', 'categories', 'educationLevel', 'country', 'city', 'languages', 'availability'])
      const out = await apply(openPosting(), { ...complete, city: '', languages: [] })
      assert.strictEqual(out.status, 400)
      assert.strictEqual(out.body.code, 'PROFILE_INCOMPLETE')
      assert.deepStrictEqual(out.body.missing, ['city', 'languages'])
      const none = await apply(openPosting(), null)
      assert.strictEqual(none.body.code, 'PROFILE_INCOMPLETE', 'no profile at all')
      assert.strictEqual(none.body.missing.length, 8)
   })
   await check('closesAt: taken through the end of that day in Kinshasa, refused after', async () => {
      const today = todayDay()
      assert.strictEqual(acceptingApplications({ status: 'OPEN', closesAt: today }), true, 'the closing day itself')
      assert.strictEqual(acceptingApplications({ status: 'OPEN', closesAt: new Date(today.getTime() - 86_400_000) }), false)
      assert.strictEqual(acceptingApplications({ status: 'CLOSED' }), false)
      assert.strictEqual(acceptingApplications({ status: 'OPEN' }), true, 'no deadline')
      const late = await apply(openPosting({ closesAt: new Date(today.getTime() - 86_400_000) }), complete)
      assert.strictEqual(late.error?.code, 'APPLICATIONS_CLOSED')
      assert.strictEqual(late.error?.statusCode, 409)
   })
   await check('a complete profile applies once: APPLIED, a name kept for the reports; then ALREADY_APPLIED', async () => {
      const out = await apply(openPosting(), complete)
      assert.strictEqual(out.status, 201, out.error?.message)
      assert.strictEqual(out.body.application.status, 'RECEIVED')
      ;(JobApplication as any).exists = async () => ({ _id: 1 })
      ;(JobPosting as any).findOne = () => query(openPosting())
      const again = await call(applyToJob, { params: { reference: 'JOB-2611-0003' }, customer, header: () => 'k-2' })
      assert.strictEqual(again.error?.code, 'ALREADY_APPLIED')
      const nokey = await apply(openPosting(), complete, {})
      assert.strictEqual(nokey.error?.code, 'IDEMPOTENCY_KEY_REQUIRED')
   })
   await check('meetsRequirements: education and years at least what the posting asks', () => {
      assert.strictEqual(meetsRequirements({ educationLevel: 'BAC5', yearsOfExperience: 3 }, { minEducation: 'BAC3', minExperienceYears: 3 }), true)
      assert.strictEqual(meetsRequirements({ educationLevel: 'SECONDARY', yearsOfExperience: 9 }, { minEducation: 'BAC3' }), false)
      assert.strictEqual(meetsRequirements({ educationLevel: 'BAC5', yearsOfExperience: 1 }, { minExperienceYears: 2 }), false)
      assert.strictEqual(meetsRequirements({}, {}), true)
   })

   console.log('\nWhat a recruiter sees')
   await check('their company’s postings only, and SHORTLISTED-or-beyond applications only', async () => {
      const company = new Types.ObjectId()
      const recruiter = { _id: new Types.ObjectId(), company }
      const filters: any[] = []
      ;(JobPosting as any).find = (f: any) => (filters.push(f), query([]))
      ;(JobPosting as any).countDocuments = async (f: any) => (filters.push(f), 0)
      const list = await call(recruiterPostings, { customer, recruiter, query: {} })
      assert.ok(!list.error, list.error?.message)
      assert.ok(filters.length && filters.every((f) => String(f.company) === String(company)), 'a posting list not narrowed to the company')

      const posting = openPosting({ company })
      let postingFilter: any
      let appFilter: any
      let candidateSelect: any
      ;(JobPosting as any).findOne = (f: any) => ((postingFilter = f), query(posting))
      ;(JobApplication as any).find = (f: any) => ((appFilter = f), query([], (m, arg: any) => m === 'populate' && (candidateSelect = arg?.select)))
      ;(JobApplication as any).aggregate = async () => []
      const one = await call(getRecruiterPosting, { customer, recruiter, params: { reference: posting.reference } })
      assert.ok(!one.error, one.error?.message)
      assert.strictEqual(String(postingFilter.company), String(company), 'a posting read without the company')
      assert.deepStrictEqual(appFilter.shortlistedAt, { $ne: null }, 'raw applications reached a recruiter')
      for (const f of ['phone', 'email', 'references', 'internalNotes', 'blacklist', 'customer']) {
         assert.ok(!String(candidateSelect).split(' ').includes(f), `the candidate is read with ${f}`)
      }
   })
   await check('the recruiter-safe profile: no phone, e-mail, references; diplomas and certificates only', () => {
      const out: any = presentRecruiterCandidate({
         firstName: 'A',
         lastName: 'B',
         phone: '+243810000001',
         email: 'a@b.cd',
         references: [{ name: 'R', phone: '+243899999999' }],
         documents: ['DIPLOMA', 'CV', 'ID', 'OTHER', 'SERVICE_CERTIFICATE'].map((kind, i) => ({ _id: `d${i}`, kind, storageKey: 'k' })),
      })
      assert.ok(!('phone' in out) && !('email' in out) && !('references' in out))
      assert.deepStrictEqual(out.documents.map((d: any) => d.kind), ['DIPLOMA', 'SERVICE_CERTIFICATE'])
      assert.ok(!JSON.stringify(out).includes('storageKey'))
   })

   console.log('\nWhat a candidate sees')
   await check('the candidate-facing words, never a stage name', () => {
      assert.deepStrictEqual(CANDIDATE_STATUS, {
         APPLIED: 'RECEIVED',
         SHORTLISTED: 'SHORTLISTED',
         INVITED: 'SHORTLISTED',
         INTERVIEWED: 'INTERVIEWED',
         SELECTED: 'SELECTED',
         OFFER_SENT: 'OFFER',
         OFFER_ACCEPTED: 'OFFER_ACCEPTED',
         HIRED: 'HIRED',
         NOT_RETAINED: 'NOT_RETAINED',
         OFFER_DECLINED: 'OFFER_DECLINED',
         WITHDRAWN: 'WITHDRAWN',
      })
      const t = candidateTimeline({
         timeline: ['APPLIED', 'SHORTLISTED', 'INVITED', 'EVALUATED', 'NOTE', 'INTERVIEWED'].map((event) => ({ event, at: new Date() })),
      })
      assert.deepStrictEqual(t.map((x) => x.status), ['RECEIVED', 'SHORTLISTED', 'INTERVIEWED'])
      const out: any = presentMyApplication({ _id: 'a1', stage: 'INVITED', timeline: [], evaluations: [{ score: 90 }] })
      assert.strictEqual(out.status, 'SHORTLISTED')
      assert.ok(!('evaluations' in out) && !('stage' in out))
   })

   console.log('\nStatistics')
   await check('each counter counts what its definition says', async () => {
      const counted: Record<string, any> = {}
      ;(CandidateProfile as any).countDocuments = async (f: any) => (counted[JSON.stringify(f)] = true, 5)
      ;(JobApplication as any).distinct = async (field: string, f: any) => {
         assert.strictEqual(field, 'candidate', 'a stage counter must count distinct candidates')
         counted[`distinct ${JSON.stringify(f)}`] = true
         // Two applications of one candidate count once.
         return f.stage.$in.includes('SHORTLISTED') ? ['c1', 'c2'] : ['c3']
      }
      ;(CandidateProfile as any).aggregate = async () => []
      ;(JobPosting as any).aggregate = async () => []
      ;(JobApplication as any).aggregate = async () => []
      ;(JobPosting as any).countDocuments = async () => 1
      ;(Recruiter as any).countDocuments = async () => 2
      ;(JobCategory as any).find = () => query([])
      const out = await call(getJobStats, {})
      assert.ok(!out.error, out.error?.message)
      for (const f of [{}, { employmentStatus: 'UNEMPLOYED' }, { employmentStatus: 'EMPLOYED' }, { 'blacklist.0': { $exists: true } }]) {
         assert.ok(counted[JSON.stringify(f)], `no count for ${JSON.stringify(f)}`)
      }
      assert.ok(counted[`distinct ${JSON.stringify({ stage: { $in: ['SHORTLISTED', 'INVITED', 'INTERVIEWED'] } })}`], 'in evaluation')
      assert.ok(counted[`distinct ${JSON.stringify({ stage: { $in: ['SELECTED', 'OFFER_SENT', 'OFFER_ACCEPTED'] } })}`], 'in negotiation')
      assert.strictEqual(out.body.inEvaluation, 2)
      assert.strictEqual(out.body.inNegotiation, 1)
      assert.strictEqual(out.body.recruitersToApprove, 2)
      assert.deepStrictEqual(Object.keys(out.body.postings), ['toApprove', 'open', 'closed', 'filled'])
   })


   console.log('\nSectors, the statistics links (2026-12-04)')
   const typeId = new Types.ObjectId()
   await check("GET /jobs?companyType= lists the OPEN postings of that type's companies, as they are typed now", async () => {
      const company = new Types.ObjectId()
      let partnersAsked: any = null
      let postingsAsked: any = null
      ;(Partner as any).distinct = async (field: string, f: any) => ((partnersAsked = [field, f]), [company])
      ;(JobPosting as any).find = (f: any) => ((postingsAsked = f), query([]))
      ;(JobPosting as any).countDocuments = async () => 0
      const out = await call(listJobs, { query: { companyType: String(typeId) } })
      assert.ok(!out.error, out.error?.message)
      assert.deepStrictEqual(partnersAsked, ['_id', { companyType: String(typeId) }])
      assert.deepStrictEqual(postingsAsked, { status: 'OPEN', company: { $in: [company] } })
      partnersAsked = null
      await call(listJobs, { query: { companyType: 'nope', category: String(typeId) } })
      assert.strictEqual(partnersAsked, null, 'a malformed companyType was looked up')
      assert.deepStrictEqual(postingsAsked, { status: 'OPEN', category: String(typeId) }, 'the old category filter')
   })
   await check('GET /jobs/meta: each sector with its open postings, counted by the company\'s current type', async () => {
      let lookup: any = null
      ;(JobCategory as any).find = () => query([])
      ;(CompanyType as any).find = () => query([{ _id: typeId, name: { fr: 'Mines' } }, { _id: new Types.ObjectId(), name: { fr: 'Banque' } }])
      ;(JobPosting as any).aggregate = async (pipeline: any[]) => {
         const join = pipeline.find((st) => st.$lookup)
         if (!join) return []
         lookup = pipeline
         return [{ _id: typeId, n: 3 }, { _id: null, n: 1 }]
      }
      ;(CandidateProfile as any).aggregate = async () => []
      ;(JobPosting as any).distinct = async () => []
      ;(JobPosting as any).countDocuments = async () => 4
      ;(CandidateProfile as any).countDocuments = async () => 0
      const out = await call(getJobsMeta, {})
      assert.ok(!out.error, out.error?.message)
      assert.deepStrictEqual(out.body.companyTypes.map((t: any) => [t.name.fr, t.openCount]), [['Mines', 3], ['Banque', 0]])
      assert.deepStrictEqual(lookup[0], { $match: { status: 'OPEN' } })
      assert.deepStrictEqual(lookup[1].$lookup, { from: 'partners', localField: 'company', foreignField: '_id', as: 'c' })
      assert.deepStrictEqual(lookup[2].$group._id, { $first: '$c.companyType' })
   })
   await check('the candidate search takes the statistics\' filters: stage=evaluation|negotiation|hired, blacklisted=true', async () => {
      let asked: any = null
      const distinct: any[] = []
      ;(JobApplication as any).distinct = async (field: string, f: any) => (distinct.push([field, f]), ['c1', 'c2'])
      ;(CandidateProfile as any).find = (f: any) => ((asked = f), query([]))
      ;(CandidateProfile as any).countDocuments = async () => 0
      for (const [stage, stages] of [
         ['evaluation', ['SHORTLISTED', 'INVITED', 'INTERVIEWED']],
         ['negotiation', ['SELECTED', 'OFFER_SENT', 'OFFER_ACCEPTED']],
         ['hired', ['HIRED']],
      ] as const) {
         const out = await call(listCandidates, { query: { stage, active: 'all' } })
         assert.ok(!out.error, out.error?.message)
         assert.deepStrictEqual(distinct.pop(), ['candidate', { stage: { $in: stages } }], stage)
         assert.deepStrictEqual(asked, { _id: { $in: ['c1', 'c2'] } }, `${stage}: every profile, those candidates`)
      }
      await call(listCandidates, { query: { blacklisted: 'true', active: 'all' } })
      assert.deepStrictEqual(asked, { 'blacklist.0': { $exists: true } })
      await call(listCandidates, { query: { stage: 'other', blacklisted: 'yes' } })
      assert.deepStrictEqual(asked, { isActive: true }, 'an unknown stage or flag narrowed the search')
   })

   console.log('\nThe office adds a recruiter')
   const companyId = new Types.ObjectId()
   const company = { _id: companyId, name: 'Kibali Gold', recruits: true }
   ;(Partner as any).findOne = (q: any) => query(String(q._id) === String(companyId) && q.recruits === true ? company : null)
   const upserts: any[] = []
   const known = { _id: new Types.ObjectId(), phone: '+243810000055', firstName: 'Paul', hasAccount: true }
   ;(Customer as any).findOneAndUpdate = async (f: any, u: any, o: any) => {
      upserts.push({ f, u, o })
      return f.phone === known.phone ? known : { _id: new Types.ObjectId(), ...u.$setOnInsert }
   }
   const saved: any[] = []
   ;(Recruiter.prototype as any).save = async function () {
      saved.push(this)
      return this
   }
   ;(Recruiter.prototype as any).populate = async function () {
      return this
   }
   const body = { phone: '0810 000 077', firstName: 'Aline', lastName: 'K', email: 'Aline@Kibali.example', companyId: String(companyId), position: 'DRH' }
   await check('a new phone: a contact without an account is filed, and the recruiter is APPROVED by the office', async () => {
      ;(Recruiter as any).findOne = async () => null
      const out = await call(addRecruiter, { body, admin: { email: 'office@flexi.example' } })
      assert.ok(!out.error, out.error?.message)
      assert.strictEqual(out.status, 201)
      const { f, u, o } = upserts.pop()
      assert.deepStrictEqual(f, { phone: '+243810000077' }, 'the phone is normalised as at sign-in')
      assert.deepStrictEqual(u, { $setOnInsert: { phone: '+243810000077', firstName: 'Aline', lastName: 'K', hasAccount: false, email: 'aline@kibali.example' } })
      assert.ok(o.upsert)
      const r = saved.pop()
      assert.deepStrictEqual([r.status, String(r.company), r.position, r.decision.by], ['APPROVED', String(companyId), 'DRH', 'office@flexi.example'])
      assert.strictEqual(out.body.recruiter.status, 'APPROVED')
   })
   await check("an existing customer keeps their name; their recruiter record moves to this company, APPROVED", async () => {
      const old = new Recruiter({ customer: known._id, company: new Types.ObjectId(), position: 'Comptable', status: 'PENDING' })
      ;(Recruiter as any).findOne = async (q: any) => (String(q.customer) === String(known._id) ? old : null)
      const out = await call(addRecruiter, { body: { ...body, phone: '+243 810 000 055', firstName: 'Someone else' } })
      assert.ok(!out.error, out.error?.message)
      assert.strictEqual(out.status, 200)
      assert.ok(!('$set' in upserts.pop().u), "an existing customer's name or e-mail was overwritten")
      assert.strictEqual(saved.pop(), old, 'a second recruiter record')
      assert.deepStrictEqual([old.status, String(old.company), old.position], ['APPROVED', String(companyId), 'DRH'])
   })
   await check('refused: a bad phone, no first name or position, a company that does not recruit', async () => {
      ;(Recruiter as any).findOne = async () => null
      const code = async (b: any) => (await call(addRecruiter, { body: { ...body, ...b } })).error?.code
      assert.strictEqual(await code({ phone: '12' }), 'INVALID_PHONE')
      assert.strictEqual(await code({ firstName: ' ' }), 'FIELD_REQUIRED')
      assert.strictEqual(await code({ position: '' }), 'FIELD_REQUIRED')
      assert.strictEqual(await code({ email: 'nope' }), 'INVALID_EMAIL')
      assert.strictEqual(await code({ companyId: String(new Types.ObjectId()) }), 'COMPANY_NOT_RECRUITING')
   })
   await check('a later sign-up with that phone upgrades the very same contact (so the recruiter is theirs)', async () => {
      process.env.JWT_SECRET ||= 'check-jobs-only-secret-0123456789abcdef'
      const contact = { _id: new Types.ObjectId(), phone: '+243810000077', firstName: 'Aline', hasAccount: false }
      ;(PhoneVerification as any).findOne = async () => ({ _id: 'v1', expiresAt: new Date(Date.now() + 60_000) })
      ;(PhoneVerification as any).findOneAndUpdate = async () => ({ _id: 'v1', attempts: 1, codeHash: hashOtp('123456') })
      ;(PhoneVerification as any).deleteOne = async () => undefined
      ;(Customer as any).findOne = (q: any) => query(q.phone === contact.phone ? contact : null)
      ;(Customer as any).create = async () => assert.fail('a second customer was made for the same phone')
      let upgraded: any = null
      ;(Customer as any).updateOne = async (f: any, u: any) => (upgraded = [f, u])
      ;(Customer as any).findById = async () => ({ ...contact, hasAccount: true })
      const out = await call(verifyOtp, { body: { phone: '0810000077', code: '123456', firstName: 'Aline', password: 'Long-enough-2026' } })
      assert.ok(!out.error, out.error?.message)
      assert.deepStrictEqual(upgraded[0], { _id: contact._id })
      assert.strictEqual(upgraded[1].$set.hasAccount, true)
      ;(Customer as any).findById = async () => null
   })

   console.log('\nCompanies from the recruitment pages')
   await check('a company recruits and stays off the homepage by default; without a logo only off the homepage', async () => {
      let made: any = null
      ;(Partner as any).create = async (d: any) => {
         made = new Partner(d)
         await made.validate()
         return made
      }
      ;(Partner.prototype as any).populate = async function () {
         return this
      }
      const out = await call(createCompany, { body: { name: 'Kibali Gold', phone: '+243810000000' } })
      assert.ok(!out.error, out.error?.message)
      assert.deepStrictEqual([made.recruits, made.showOnHomepage, made.logo], [true, false, ''])
      assert.deepStrictEqual([out.body.company.name, out.body.company.postings, out.body.company.showOnHomepage], ['Kibali Gold', 0, false])
      const shown = await call(createCompany, { body: { name: 'Acme', showOnHomepage: true } })
      assert.strictEqual(shown.error?.name, 'ValidationError', 'a homepage company without a logo was saved')
      assert.ok(shown.error.errors.logo, 'not the logo')
      assert.strictEqual(new Partner({ name: 'Old partner' }).validateSync()?.errors.logo?.kind, 'required', 'a partner without showOnHomepage set shows: a logo is required')
   })

   console.log('\nDeleting an account')
   const removedKeys: string[] = []
   __setStorage({
      name: 'fake',
      save: async () => {
         throw new Error('not in this check')
      },
      signedUrl: async (key) => key,
      read: async () => {
         throw new Error('not in this check')
      },
      remove: async (key) => void removedKeys.push(key),
   })
   /** A customer with a profile (two files), three applications and a recruiter record; what each delete left. */
   const accountWith = () => {
      const customerId = new Types.ObjectId()
      const state = { profileDeleted: false, recruiterDeleted: false }
      const profile: any = {
         _id: new Types.ObjectId(),
         customer: customerId,
         documents: [
            { kind: 'DIPLOMA', storageKey: `private/candidates/${customerId}/diploma.pdf` },
            { kind: 'ID', storageKey: `private/candidates/${customerId}/id.jpg` },
         ],
         deleteOne: async () => void (state.profileDeleted = true),
      }
      const apps: any[] = ['APPLIED', 'OFFER_SENT', 'HIRED'].map((stage) => ({
         stage,
         candidateName: 'Sarah Mbuyi',
         timeline: [],
         save: async () => undefined,
      }))
      ;(CandidateProfile as any).findOne = async (f: any) => (String(f.customer) === String(customerId) ? profile : null)
      ;(JobApplication as any).find = async (f: any) => apps.filter((a) => String(f.candidate) === String(profile._id) && f.stage.$in.includes(a.stage))
      ;(Recruiter as any).deleteOne = async (f: any) => {
         state.recruiterDeleted = String(f.customer) === String(customerId)
         return { deletedCount: state.recruiterDeleted ? 1 : 0 }
      }
      return { customerId, profile, apps, state }
   }
   const assertGone = (acc: ReturnType<typeof accountWith>) => {
      assert.ok(acc.state.profileDeleted, 'the candidate profile outlived the account')
      assert.ok(acc.state.recruiterDeleted, 'the recruiter record outlived the account')
      for (const d of acc.profile.documents) assert.ok(removedKeys.includes(d.storageKey), `${d.kind} file left in storage`)
      assert.deepStrictEqual(acc.apps.map((a) => a.stage), ['WITHDRAWN', 'WITHDRAWN', 'HIRED'], 'open applications withdrawn, the hire kept')
      assert.strictEqual(acc.apps[2].candidateName, 'Sarah Mbuyi', 'the hire lost the name the reports use')
   }
   ;(Customer as any).updateOne = async () => undefined
   ;(DeviceToken as any).deleteMany = async () => undefined
   ;(PhoneVerification as any).deleteMany = async () => undefined
   ;(Review as any).updateMany = async () => undefined
   await check('the customer deleting their account takes their profile, files and recruiter record with it', async () => {
      const acc = accountWith()
      const out = await call(deleteMe, { customer: { _id: acc.customerId, phone: '+243810000020' } })
      assert.ok(!out.error, out.error?.message)
      assertGone(acc)
   })
   await check('so does the office deleting the customer', async () => {
      const acc = accountWith()
      ;(Order as any).countDocuments = async () => 0
      ;(Customer as any).exists = async () => ({ _id: acc.customerId })
      ;(Customer as any).findOne = async () => ({ _id: acc.customerId, phone: '+243810000020', toObject: () => ({ _id: acc.customerId }), deleteOne: async () => undefined })
      const out = await call(deleteCustomer, { params: { id: String(acc.customerId) }, admin: { email: 'office@test' } })
      assert.ok(!out.error, out.error?.message)
      assertGone(acc)
   })

   console.log(failures === 0 ? '\nAll recruitment checks passed.\n' : `\n${failures} recruitment check(s) FAILED.\n`)
   process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
   console.error(err)
   process.exit(1)
})
