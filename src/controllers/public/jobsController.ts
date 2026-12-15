import { NextFunction, Request, Response } from 'express'

import { AUDIT_ACTIONS } from '../../constants/admin.constants'
import {
   presentCompanyOption,
   presentEvaluation,
   presentMyApplication,
   presentOwnProfile,
   presentPublicPosting,
   presentPublicRecruiter,
   presentRecruiterCandidate,
   presentRecruiterPosting,
} from '../../dto/public/jobs.dto'
import { NOTIFICATION_EVENTS } from '../../model/enquiryModel'
import {
   CandidateProfile,
   CompanyType,
   CONTRACT_TYPES,
   JobApplication,
   JobCategory,
   JobPosting,
   POSTING_STATUS,
   PostingStatus,
   Recruiter,
   RECRUITER_DOCUMENT_KINDS,
   RECRUITER_EDITABLE_POSTING,
   STAGE,
   WITHDRAWABLE_STAGES,
} from '../../model/jobModel'
import { Partner } from '../../model/partnerModel'
import { publicFee, toLocalized } from '../../model/shared.schema'
import { recordAudit } from '../../services/auditLog.service'
import { emailOfficeJobs, notifyJobCustomer } from '../../services/jobNotify.service'
import {
   acceptingApplications,
   addProfileDocuments,
   anId,
   applyStageMove,
   averageScore,
   checkClosesAt,
   checkRecruiterMayEvaluate,
   documentUploadOf,
   freshJobReference,
   meetsRequirements,
   parseEvaluation,
   parsePostingInput,
   parseProfileInput,
   postingCounts,
   profileMissing,
   RECRUITER_VISIBLE,
   removeProfileDocument,
   searchRx,
   stageCounts,
   upsertEvaluation,
} from '../../services/jobs.service'
import { removeCandidateProfile } from '../../services/jobAccount.service'
import { cleanText, signedVisaLink, VISA_LINK_SECONDS } from '../../services/visa.service'
import { nearFirst } from '../../services/similar.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { textOut } from '../../utils/clientContent'
import { sendResponse } from '../../utils/response'
import { pageInfo, pageOf } from './catalogueController'

/**
 * Recruitment, the customer's side: postings (no sign-in), the candidate's
 * profile and applications, and the recruiter's space (an APPROVED recruiter
 * only). The client is trusted with what it typed; never a status, a stage,
 * a company or a score that is not its own to set.
 */

const me = (req: Request) => (req as any).customer
const fullName = (c: any) => [c?.firstName, c?.lastName].filter(Boolean).join(' ')
const notFound = (what: string) => new AppError(`${what} not found`, 404, 'NOT_FOUND')
const refOf = (req: Request, key = 'reference') => cleanText(req.params[key], 20).toUpperCase()

const withNames = (q: any) => q.populate('category', 'name').populate('company', 'name logo')

// ============================================================== no sign-in

/**
 * GET /jobs/meta — `companyTypes[].openCount` (2026-12-04): OPEN postings whose
 * company is of that type now (the company's current type, not the copy on the posting).
 */
export const getJobsMeta = catchAsync(async (_req: Request, res: Response) => {
   const [categories, types, openByCategory, profilesByCategory, cities, openPostings, profiles, openByType] = await Promise.all([
      JobCategory.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).limit(300),
      CompanyType.find({ isActive: true }).sort({ sortOrder: 1, 'name.fr': 1 }).limit(300),
      JobPosting.aggregate([{ $match: { status: POSTING_STATUS.OPEN } }, { $group: { _id: '$category', n: { $sum: 1 } } }]),
      CandidateProfile.aggregate([
         { $match: { isActive: true } },
         { $unwind: '$categories' },
         { $group: { _id: '$categories', n: { $sum: 1 } } },
      ]),
      JobPosting.distinct('city', { status: POSTING_STATUS.OPEN }),
      JobPosting.countDocuments({ status: POSTING_STATUS.OPEN }),
      CandidateProfile.countDocuments({ isActive: true }),
      JobPosting.aggregate([
         { $match: { status: POSTING_STATUS.OPEN } },
         { $lookup: { from: Partner.collection.collectionName, localField: 'company', foreignField: '_id', as: 'c' } },
         { $group: { _id: { $first: '$c.companyType' }, n: { $sum: 1 } } },
      ]),
   ])
   const count = (rows: any[]) => new Map(rows.map((r) => [String(r._id), r.n as number]))
   const open = count(openByCategory)
   const pool = count(profilesByCategory)
   const openOfType = count(openByType)
   return sendResponse(res, 200, 'OK', {
      categories: categories.map((c) => ({
         id: String(c._id),
         name: textOut(c.name),
         openCount: open.get(String(c._id)) ?? 0,
         profileCount: pool.get(String(c._id)) ?? 0,
      })),
      companyTypes: types.map((t) => ({ id: String(t._id), name: textOut(t.name), openCount: openOfType.get(String(t._id)) ?? 0 })),
      cities: (cities as string[]).filter(Boolean).sort((a, b) => a.localeCompare(b, 'fr')),
      totals: { openPostings, profiles },
   })
})

/**
 * GET /jobs?companyType=&category=&city=&contract=&q=&page=&limit= — OPEN postings, newest first.
 * `companyType` (2026-12-04): of the companies of that type now; `category` kept for old links.
 */
export const listJobs = catchAsync(async (req: Request, res: Response) => {
   const filter: Record<string, any> = { status: POSTING_STATUS.OPEN }
   const companyType = anId(req.query.companyType)
   if (companyType) filter.company = { $in: await Partner.distinct('_id', { companyType }) }
   const category = anId(req.query.category)
   if (category) filter.category = category
   const city = cleanText(req.query.city, 80)
   if (city) filter.city = new RegExp(`^${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
   const contract = String(req.query.contract ?? '')
   if ((CONTRACT_TYPES as readonly string[]).includes(contract)) filter.contractType = contract
   const rx = searchRx(req.query.q)
   if (rx) filter.$or = [{ title: rx }, { description: rx }, { requirements: rx }, { city: rx }]
   const paging = pageOf(req.query)
   const [docs, total] = await Promise.all([
      withNames(JobPosting.find(filter).sort({ publishedAt: -1, _id: -1 }).skip(paging.skip).limit(paging.limit)),
      JobPosting.countDocuments(filter),
   ])
   return sendResponse(res, 200, 'Jobs', { items: docs.map(presentPublicPosting), ...pageInfo(total, paging) })
})

/** GET /jobs/:reference — OPEN or CLOSED; anything else is not public. */
export const getJob = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const posting = await withNames(JobPosting.findOne({ reference: refOf(req), status: { $in: ['OPEN', 'CLOSED'] } }))
   if (!posting) return next(notFound('Job posting'))
   // Under the page (2026-12-15): open postings, the same category's first.
   const category = (posting as any).category?._id ?? (posting as any).category
   const similar = await nearFirst(
      (filter, limit) => withNames(JobPosting.find(filter).sort({ publishedAt: -1, _id: -1 }).limit(limit)),
      { status: POSTING_STATUS.OPEN },
      [category ? { category } : null],
      posting._id
   )
   return sendResponse(res, 200, 'OK', { posting: presentPublicPosting(posting), similar: similar.map(presentPublicPosting) })
})

/** GET /jobs/companies — the partners a recruiter can ask to recruit for. */
export const listJobCompanies = catchAsync(async (_req: Request, res: Response) => {
   const companies = await Partner.find({ isActive: true, recruits: true })
      .collation({ locale: 'fr', strength: 1 })
      .sort({ name: 1 })
      .populate('companyType', 'name')
      .limit(300)
   return sendResponse(res, 200, 'OK', { items: companies.map(presentCompanyOption) })
})

// ======================================================= candidate profile

/**
 * The customer's profile; when they have none, one the office registered
 * with their phone and no account is attached to them.
 */
const ownProfile = async (customer: any) => {
   const mine = await CandidateProfile.findOne({ customer: customer._id })
   if (mine) return mine
   return CandidateProfile.findOneAndUpdate(
      { customer: { $exists: false }, createdBy: 'OFFICE', phone: customer.phone },
      { $set: { customer: customer._id } },
      { new: true }
   )
}

const profileOut = async (profile: any) => {
   if (profile) await profile.populate('categories', 'name')
   return { profile: presentOwnProfile(profile), missing: profileMissing(profile ?? {}) }
}

/** Every category chosen exists and is active. */
const checkCategories = async (ids: string[]) => {
   if (ids.length && (await JobCategory.countDocuments({ _id: { $in: ids }, isActive: true })) !== ids.length) {
      throw new AppError('Categories: choose each from the list', 400, 'INVALID_CATEGORY')
   }
}

/** GET /me/candidate-profile */
export const getMyProfile = catchAsync(async (req: Request, res: Response) => {
   return sendResponse(res, 200, 'OK', await profileOut(await ownProfile(me(req))))
})

/** PUT /me/candidate-profile — create, or replace the editable fields. */
export const putMyProfile = catchAsync(async (req: Request, res: Response) => {
   const customer = me(req)
   const input = parseProfileInput(req.body)
   await checkCategories(input.categories)
   let profile = await ownProfile(customer)
   const creating = !profile
   if (!profile) {
      profile = new CandidateProfile({
         customer: customer._id,
         createdBy: 'CUSTOMER',
         phone: customer.phone,
         email: customer.email || undefined,
      })
      input.firstName ||= customer.firstName ?? ''
      input.lastName ||= customer.lastName ?? ''
   }
   Object.assign(profile, input)
   await profile.save()
   return sendResponse(res, creating ? 201 : 200, 'Profile saved', await profileOut(profile))
})

/** DELETE /me/candidate-profile */
export const deleteMyProfile = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const profile = await CandidateProfile.findOne({ customer: me(req)._id })
   if (!profile) return next(notFound('Candidate profile'))
   const result = await removeCandidateProfile(profile, 'candidate')
   return sendResponse(res, 200, 'Candidate profile deleted', result)
})

const profileOrRefuse = async (req: Request) => {
   const profile = await ownProfile(me(req))
   if (!profile) throw new AppError('Save your candidate profile first', 404, 'PROFILE_REQUIRED')
   return profile
}

/** POST /me/candidate-profile/documents — multipart `files` + `kinds` + `titles`. */
export const addMyDocuments = catchAsync(async (req: Request, res: Response) => {
   const upload = documentUploadOf(req as any)
   const profile = await profileOrRefuse(req)
   const n = await addProfileDocuments(profile, upload, 'CUSTOMER')
   return sendResponse(res, 200, n === 1 ? 'Document added' : `${n} documents added`, await profileOut(profile))
})

/** DELETE /me/candidate-profile/documents/:docId */
export const removeMyDocument = catchAsync(async (req: Request, res: Response) => {
   const profile = await profileOrRefuse(req)
   await removeProfileDocument(profile, req.params.docId)
   return sendResponse(res, 200, 'Document removed', await profileOut(profile))
})

/** POST /me/candidate-profile/documents/:docId/link */
export const myDocumentLink = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const profile = await profileOrRefuse(req)
   const doc = profile.documents.find((d) => String(d._id) === String(req.params.docId))
   if (!doc?.storageKey) return next(notFound('Document'))
   return sendResponse(res, 200, 'OK', { url: await signedVisaLink(req, doc), fileName: doc.fileName, expiresInSeconds: VISA_LINK_SECONDS })
})

/** GET /me/jobs/matching — OPEN postings in the profile's categories. */
export const matchingJobs = catchAsync(async (req: Request, res: Response) => {
   const profile = await ownProfile(me(req))
   if (!profile?.categories?.length) return sendResponse(res, 200, 'OK', { items: [] })
   const postings = await withNames(
      JobPosting.find({ status: POSTING_STATUS.OPEN, category: { $in: profile.categories } })
         .sort({ publishedAt: -1, _id: -1 })
         .limit(60)
   )
   return sendResponse(res, 200, 'OK', {
      items: postings.map((p: any) => ({ ...presentPublicPosting(p), meetsRequirements: meetsRequirements(profile, p) })),
   })
})

// ============================================================ applications

const postingPopulate = { path: 'posting', populate: [{ path: 'category', select: 'name' }, { path: 'company', select: 'name logo' }] }

/** POST /jobs/:reference/apply — `{ coverNote? }` + Idempotency-Key. */
export const applyToJob = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const key = cleanText(req.header('Idempotency-Key'), 200)
   if (!key) return next(new AppError('Idempotency-Key header is required', 400, 'IDEMPOTENCY_KEY_REQUIRED'))
   const customer = me(req)
   const profile = await ownProfile(customer)

   const replay = await JobApplication.findOne({ idempotencyKey: key }).populate(postingPopulate)
   if (replay) {
      // A key is a replay only for the candidate who spent it.
      if (!profile || String(replay.candidate) !== String(profile._id)) {
         return next(new AppError('Idempotency key already used', 409, 'IDEMPOTENCY_KEY_USED'))
      }
      return sendResponse(res, 200, 'Application already sent', { application: presentMyApplication(replay) })
   }

   const posting = await JobPosting.findOne({ reference: refOf(req), status: { $in: ['OPEN', 'CLOSED'] } })
   if (!posting) return next(notFound('Job posting'))
   if (!acceptingApplications(posting)) {
      return next(new AppError('This posting no longer takes applications', 409, 'APPLICATIONS_CLOSED'))
   }
   const missing = profileMissing(profile ?? {})
   if (!profile || missing.length) {
      return res.status(400).json({
         status: 'fail',
         code: 'PROFILE_INCOMPLETE',
         message: 'Complete your candidate profile to apply',
         missing,
      })
   }
   if (await JobApplication.exists({ posting: posting._id, candidate: profile._id })) {
      return next(new AppError('You already applied for this posting', 409, 'ALREADY_APPLIED'))
   }

   const coverNote = cleanText(req.body?.coverNote, 1001)
   if (coverNote.length > 1000) return next(new AppError('The cover note is limited to 1000 characters', 400, 'FIELD_TOO_LONG'))
   let app
   try {
      app = await JobApplication.create({
         posting: posting._id,
         candidate: profile._id,
         candidateName: fullName(profile),
         idempotencyKey: key,
         source: 'APPLIED',
         coverNote: coverNote || undefined,
         stage: STAGE.APPLIED,
         timeline: [{ at: new Date(), event: STAGE.APPLIED, actor: 'candidate' }],
      })
   } catch (err: any) {
      if (err?.code === 11000) return next(new AppError('You already applied for this posting', 409, 'ALREADY_APPLIED'))
      throw err
   }

   void notifyJobCustomer(NOTIFICATION_EVENTS.JOB_APPLICATION_RECEIVED, customer._id, { job_title: posting.title, job_ref: posting.reference })
   void emailOfficeJobs(
      'APPLICATION',
      `New application ${posting.reference} — ${posting.title}`,
      [
         ['Posting', `${posting.reference} — ${posting.title}`],
         ['Company', posting.companyName],
         ['Candidate', fullName(profile)],
         ['Phone', profile.phone],
         ['Title', profile.title || '—'],
         ['City', profile.city],
      ],
      `/recruitment/postings/${posting._id}`
   )
   await app.populate(postingPopulate)
   return sendResponse(res, 201, 'Application sent', { application: presentMyApplication(app) })
})

/** GET /me/job-applications */
export const myApplications = catchAsync(async (req: Request, res: Response) => {
   const profile = await ownProfile(me(req))
   if (!profile) return sendResponse(res, 200, 'OK', { items: [] })
   const apps = await JobApplication.find({ candidate: profile._id }).sort({ _id: -1 }).limit(100).populate(postingPopulate)
   return sendResponse(res, 200, 'OK', { items: apps.map(presentMyApplication) })
})

/** POST /me/job-applications/:id/withdraw — `{ note? }`. */
export const withdrawMyApplication = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const profile = await ownProfile(me(req))
   const app = profile && anId(req.params.id) ? await JobApplication.findOne({ _id: req.params.id, candidate: profile._id }) : null
   if (!app) return next(notFound('Application'))
   if (!WITHDRAWABLE_STAGES.includes(app.stage)) {
      return next(new AppError('This application can no longer be withdrawn', 409, 'NOT_WITHDRAWABLE'))
   }
   applyStageMove(app, { to: STAGE.WITHDRAWN, reason: req.body?.note }, 'candidate', new Date(), true)
   await app.save()
   await app.populate(postingPopulate)
   return sendResponse(res, 200, 'Application withdrawn', { application: presentMyApplication(app) })
})

// =============================================================== recruiter

/** GET /me/recruiter */
export const getMyRecruiter = catchAsync(async (req: Request, res: Response) => {
   const recruiter = await Recruiter.findOne({ customer: me(req)._id }).populate('company', 'name logo')
   return sendResponse(res, 200, 'OK', { recruiter: presentPublicRecruiter(recruiter) })
})

/** POST /me/recruiter — `{ companyId, position, note? }`: a new request, or a renewed one after a refusal. */
export const requestRecruiter = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const customer = me(req)
   const companyId = anId(req.body?.companyId)
   const company = companyId ? await Partner.findOne({ _id: companyId, isActive: true, recruits: true }) : null
   if (!company) return next(new AppError('Choose a company from the list', 400, 'COMPANY_NOT_AVAILABLE'))
   const position = cleanText(req.body?.position, 121)
   if (!position) return next(new AppError('Your position is required', 400, 'FIELD_REQUIRED'))
   if (position.length > 120) return next(new AppError('The position is limited to 120 characters', 400, 'FIELD_TOO_LONG'))
   const note = cleanText(req.body?.note, 501)
   if (note.length > 500) return next(new AppError('The note is limited to 500 characters', 400, 'FIELD_TOO_LONG'))

   let recruiter = await Recruiter.findOne({ customer: customer._id })
   if (recruiter && ['PENDING', 'APPROVED'].includes(recruiter.status)) {
      return next(new AppError('You already have a recruiter request', 409, 'ALREADY_REQUESTED'))
   }
   const renewed = Boolean(recruiter)
   if (!recruiter) recruiter = new Recruiter({ customer: customer._id })
   Object.assign(recruiter, { company: company._id, position, note: note || undefined, status: 'PENDING', decision: undefined })
   await recruiter.save()

   void emailOfficeJobs(
      'RECRUITER',
      `Recruiter request — ${fullName(customer)} for ${company.name}`,
      [
         ['Customer', fullName(customer)],
         ['Phone', customer.phone],
         ...(customer.email ? [['E-mail', customer.email] as [string, string]] : []),
         ['Company', company.name],
         ['Position', position],
         ...(note ? [['Note', note] as [string, string]] : []),
      ],
      '/recruitment/recruiters'
   )
   await recruiter.populate('company', 'name logo')
   return sendResponse(res, renewed ? 200 : 201, 'Request sent', { recruiter: presentPublicRecruiter(recruiter) })
})

/** After protectCustomer: an APPROVED recruiter, else 403 NOT_A_RECRUITER. */
export const requireRecruiter = catchAsync(async (req: Request, _res: Response, next: NextFunction) => {
   const recruiter = await Recruiter.findOne({ customer: me(req)._id, status: 'APPROVED' })
   if (!recruiter) return next(new AppError('Only an approved recruiter can do this', 403, 'NOT_A_RECRUITER'))
   ;(req as any).recruiter = recruiter
   next()
})

const recruiterOf = (req: Request) => (req as any).recruiter

/** One of the recruiter's company's postings, by reference, else a 404. */
const companyPosting = async (req: Request) => {
   const posting = await withNames(JobPosting.findOne({ reference: refOf(req), company: recruiterOf(req).company }))
   if (!posting) throw notFound('Job posting')
   return posting
}

/** GET /me/recruiter/postings?status=&page= */
export const recruiterPostings = catchAsync(async (req: Request, res: Response) => {
   const filter: Record<string, any> = { company: recruiterOf(req).company }
   const status = String(req.query.status ?? '')
   if ((Object.values(POSTING_STATUS) as string[]).includes(status)) filter.status = status
   const paging = pageOf(req.query)
   const [docs, total] = await Promise.all([
      withNames(JobPosting.find(filter).sort({ _id: -1 }).skip(paging.skip).limit(paging.limit)),
      JobPosting.countDocuments(filter),
   ])
   const counts = await postingCounts(docs.map((p: any) => p._id), RECRUITER_VISIBLE)
   return sendResponse(res, 200, 'OK', {
      items: docs.map((p: any) => presentRecruiterPosting(p, counts.get(String(p._id)))),
      ...pageInfo(total, paging),
   })
})

/** The company must still recruit through us. */
const recruitingCompany = async (companyId: unknown) => {
   const company = await Partner.findOne({ _id: companyId, isActive: true, recruits: true }).populate('companyType', 'name')
   if (!company) throw new AppError('Your company no longer recruits through Flexi Agency. Contact the office.', 409, 'COMPANY_NOT_RECRUITING')
   return company
}

/** POST /me/recruiter/postings — sent to the office for approval. */
export const createRecruiterPosting = catchAsync(async (req: Request, res: Response) => {
   const recruiter = recruiterOf(req)
   const customer = me(req)
   const input = parsePostingInput({ ...req.body, company: String(recruiter.company) }, true)
   // The office decides whether the company is named.
   delete input.showCompanyName
   checkClosesAt(input.closesAt)
   const [company] = await Promise.all([recruitingCompany(recruiter.company), checkCategories([input.category])])
   const now = new Date()
   const posting = await JobPosting.create({
      ...input,
      reference: await freshJobReference(),
      companyName: company.name,
      companyType: toLocalized((company.companyType as any)?.name),
      status: POSTING_STATUS.PENDING_APPROVAL,
      createdBy: { kind: 'RECRUITER', recruiter: recruiter._id, customer: customer._id },
      timeline: [{ at: now, event: POSTING_STATUS.PENDING_APPROVAL, detail: 'Sent by the recruiter', actor: fullName(customer) }],
   })
   void emailOfficePosting(posting, customer)
   await posting.populate([{ path: 'category', select: 'name' }, { path: 'company', select: 'name logo' }])
   return sendResponse(res, 201, 'Posting sent for approval', { posting: presentRecruiterPosting(posting) })
})

const emailOfficePosting = (posting: any, customer: any) =>
   emailOfficeJobs(
      'POSTING',
      `Job posting to approve ${posting.reference} — ${posting.title}`,
      [
         ['Reference', posting.reference],
         ['Title', posting.title],
         ['Company', posting.companyName],
         ['Recruiter', `${fullName(customer)} (${customer.phone})`],
         ['City', posting.city],
         ['Positions', String(posting.positions)],
      ],
      `/recruitment/postings/${posting._id}`
   )

/** PUT /me/recruiter/postings/:reference — while PENDING_APPROVAL or REJECTED; back to PENDING_APPROVAL. */
export const updateRecruiterPosting = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const posting = await companyPosting(req)
   if (!RECRUITER_EDITABLE_POSTING.includes(posting.status as PostingStatus) || posting.createdBy?.kind !== 'RECRUITER') {
      return next(new AppError('This posting can no longer be edited. Contact the office.', 409, 'POSTING_LOCKED'))
   }
   const input = parsePostingInput(req.body, false)
   delete input.company
   delete input.showCompanyName
   if (input.closesAt) checkClosesAt(input.closesAt)
   if (input.category) await checkCategories([input.category])
   const resubmitted = posting.status === POSTING_STATUS.REJECTED
   Object.assign(posting, input)
   posting.status = POSTING_STATUS.PENDING_APPROVAL
   posting.rejection = undefined
   posting.timeline.push({
      at: new Date(),
      event: resubmitted ? 'RESUBMITTED' : 'EDITED',
      detail: 'Edited by the recruiter',
      actor: fullName(me(req)),
   })
   await posting.save()
   if (resubmitted) void emailOfficePosting(posting, me(req))
   await posting.populate([{ path: 'category', select: 'name' }, { path: 'company', select: 'name logo' }])
   return sendResponse(res, 200, resubmitted ? 'Posting sent again for approval' : 'Posting saved', {
      posting: presentRecruiterPosting(posting, (await postingCounts([posting._id], RECRUITER_VISIBLE)).get(String(posting._id))),
   })
})

/** What a recruiter may read of a candidate, read as such: no contacts, references, notes or blacklist. */
const RECRUITER_CANDIDATE_FIELDS =
   'firstName lastName title categories educationLevel qualifications education experience yearsOfExperience languages country city availability documents'

const visibleApplications = (postingId: unknown) =>
   JobApplication.find({ posting: postingId, ...RECRUITER_VISIBLE })
      .sort({ _id: 1 })
      .limit(500)
      .populate({ path: 'candidate', select: RECRUITER_CANDIDATE_FIELDS, populate: { path: 'categories', select: 'name' } })

const myEvaluation = (app: any, recruiter: any) =>
   (app.evaluations ?? []).find((e: any) => e.by?.kind === 'RECRUITER' && String(e.by.recruiter) === String(recruiter._id))

/** GET /me/recruiter/postings/:reference — the posting and the candidates put forward. */
export const getRecruiterPosting = catchAsync(async (req: Request, res: Response) => {
   const recruiter = recruiterOf(req)
   const posting = await companyPosting(req)
   const apps = await visibleApplications(posting._id)
   const counts = (await postingCounts([posting._id], RECRUITER_VISIBLE)).get(String(posting._id))
   return sendResponse(res, 200, 'OK', {
      posting: presentRecruiterPosting(posting, counts),
      candidates: apps
         .filter((a: any) => a.candidate?._id)
         .map((a: any) => ({
            applicationId: String(a._id),
            stage: a.stage,
            profile: presentRecruiterCandidate(a.candidate),
            myEvaluation: presentEvaluation(myEvaluation(a, recruiter)),
            evaluationsCount: a.evaluations.length,
            interviewAt: a.interviewAt ? new Date(a.interviewAt).toISOString() : undefined,
         })),
   })
})

const visibleApplication = async (req: Request, posting: any) => {
   const app = anId(req.params.applicationId)
      ? await JobApplication.findOne({ _id: req.params.applicationId, posting: posting._id, ...RECRUITER_VISIBLE })
      : null
   if (!app) throw notFound('Candidate')
   return app
}

/** PUT /me/recruiter/postings/:reference/candidates/:applicationId/evaluation — `{ score, comment }`. */
export const evaluateCandidate = catchAsync(async (req: Request, res: Response) => {
   const recruiter = recruiterOf(req)
   const posting = await companyPosting(req)
   const app = await visibleApplication(req, posting)
   checkRecruiterMayEvaluate(app, posting, recruiter)
   const input = parseEvaluation(req.body)
   upsertEvaluation(app, { kind: 'RECRUITER', recruiter: recruiter._id, name: fullName(me(req)) }, input)
   await app.save()
   return sendResponse(res, 200, 'Evaluation saved', {
      evaluation: presentEvaluation(myEvaluation(app, recruiter)),
      evaluationsCount: app.evaluations.length,
   })
})

/** POST /me/recruiter/postings/:reference/candidates/:applicationId/documents/:docId/link — diplomas and certificates only; audited. */
export const recruiterDocumentLink = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const posting = await companyPosting(req)
   const app = await visibleApplication(req, posting)
   const profile = await CandidateProfile.findById(app.candidate).select('documents')
   const doc = profile?.documents.find((d) => String(d._id) === String(req.params.docId))
   // Another kind is answered as absent: its existence is not the recruiter's to know.
   if (!doc?.storageKey || !RECRUITER_DOCUMENT_KINDS.includes(doc.kind)) return next(notFound('Document'))
   const customer = me(req)
   await recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: 'CandidateProfile',
      entityId: String(profile!._id),
      actorEmail: `recruiter ${customer.phone}`,
      reason: `signed download link issued to a recruiter (${posting.reference}): ${doc.kind} — ${doc.fileName}`,
   })
   return sendResponse(res, 200, 'OK', { url: await signedVisaLink(req, doc), fileName: doc.fileName, expiresInSeconds: VISA_LINK_SECONDS })
})

/** GET /me/recruiter/postings/:reference/report — for the printable page. No commission. */
export const recruiterReport = catchAsync(async (req: Request, res: Response) => {
   const posting = await companyPosting(req)
   const apps = await visibleApplications(posting._id)
   const nameOf = (a: any) => (a.candidate?._id ? fullName(a.candidate) : a.candidateName)
   return sendResponse(res, 200, 'OK', {
      posting: presentRecruiterPosting(posting, (await postingCounts([posting._id], RECRUITER_VISIBLE)).get(String(posting._id))),
      counts: stageCounts(apps),
      candidates: apps
         .filter((a: any) => a.evaluations.length)
         .map((a: any) => ({
            name: nameOf(a),
            title: a.candidate?.title ?? '',
            stage: a.stage,
            averageScore: averageScore(a.evaluations),
            evaluations: a.evaluations.map((e: any) => ({
               by: e.by?.name,
               kind: e.by?.kind,
               score: e.score,
               comment: e.comment,
               at: e.at ? new Date(e.at).toISOString() : undefined,
            })),
         })),
      hires: apps
         .filter((a: any) => a.stage === STAGE.HIRED && a.placement)
         .map((a: any) => ({
            name: nameOf(a),
            title: a.candidate?.title ?? '',
            compensation: publicFee(a.placement.compensation),
            period: a.placement.period,
            contractSignedAt: a.placement.contractSignedAt ? new Date(a.placement.contractSignedAt).toISOString().slice(0, 10) : undefined,
            startDate: a.placement.startDate ? new Date(a.placement.startDate).toISOString().slice(0, 10) : undefined,
         })),
      generatedAt: new Date().toISOString(),
   })
})
