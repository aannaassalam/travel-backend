import { NextFunction, Request, Response } from 'express'
import { Model } from 'mongoose'

import { AUDIT_ACTIONS } from '../../constants/admin.constants'
import {
   offerAnswerOut,
   offerOut,
   placementOut,
   presentAdminApplication,
   presentAdminCandidate,
   presentAdminPosting,
   presentAdminRecruiter,
   presentCandidateRow,
   presentJobListEntry,
   presentPostingRow,
} from '../../dto/admin/jobs.dto'
import { Customer } from '../../model/customerModel.admin'
import { NOTIFICATION_EVENTS } from '../../model/enquiryModel'
import {
   CandidateProfile,
   CompanyType,
   EDUCATION_LEVELS,
   EMPLOYMENT_STATUSES,
   IN_EVALUATION_STAGES,
   IN_NEGOTIATION_STAGES,
   JobApplication,
   JobCategory,
   JobPosting,
   LOCKED_POSTING,
   POSTING_STATUS,
   PostingStatus,
   Recruiter,
   STAGE,
} from '../../model/jobModel'
import { IPartner, Partner } from '../../model/partnerModel'
import { parseLocalized, toLocalized } from '../../model/shared.schema'
import { createDoc, deleteDoc, paginate, updateDoc } from '../../services/adminCrud.service'
import { checkCompanyType, checkPartner, EDITABLE as PARTNER_EDITABLE, partnerFields } from './partnerController'
import { recordAudit } from '../../services/auditLog.service'
import { notifyCandidatesToEvaluate, notifyJobCustomer } from '../../services/jobNotify.service'
import {
   addProfileDocuments,
   anId,
   applyPostingMove,
   applyStageMove,
   averageScore,
   candidateStatus,
   checkClosesAt,
   commissionFrancs,
   documentUploadOf,
   freshJobReference,
   parseEvaluation,
   parsePostingInput,
   parseProfileInput,
   parsePhone,
   phoneRxs,
   postingCounts,
   removeProfileDocument,
   searchRx,
   stageCounts,
   upsertEvaluation,
} from '../../services/jobs.service'
import { removeCandidateProfile } from '../../services/jobAccount.service'
import { cleanText, parseDay, signedVisaLink, VISA_LINK_SECONDS } from '../../services/visa.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { pick } from '../../utils/pick'
import { present } from '../../utils/present'
import { sendResponse } from '../../utils/response'

/**
 * Recruitment, the office's side: the lists, recruiters, postings and their
 * pipelines, candidates, statistics and reports. Moves go only through the
 * allow-lists in services/jobs.service; every write is audited.
 */

const notFound = (what: string) => new AppError(`${what} not found`, 404, 'NOT_FOUND')
const actor = (req: Request) => (req as any).admin?.email ?? 'office'
const actorName = (req: Request) => (req as any).admin?.name || actor(req)
const fullName = (c: any) => [c?.firstName, c?.lastName].filter(Boolean).join(' ')

const audit = (req: Request, entityType: string, doc: any, before?: unknown, reason?: string, action: string = AUDIT_ACTIONS.UPDATE) =>
   recordAudit(req, {
      action: action as any,
      entityType,
      entityId: String(doc._id),
      before,
      after: doc.toObject?.() ?? doc,
      reason,
   })

// ============================================================== the lists

const listInput = (raw: any, creating: boolean, withDescription: boolean) => {
   raw = raw ?? {}
   const body: Record<string, any> = {}
   if (creating || raw.name !== undefined) {
      body.name = parseLocalized(raw.name, 'Name', 120)
      if (!body.name.fr) throw new AppError('Name: the French text is required', 400)
   }
   if (withDescription && raw.description !== undefined) body.description = parseLocalized(raw.description, 'Description', 2000)
   if (raw.sortOrder !== undefined) {
      const n = raw.sortOrder === '' || raw.sortOrder === null ? NaN : Number(raw.sortOrder)
      if (!Number.isFinite(n)) throw new AppError('The order must be a number', 400)
      body.sortOrder = n
   }
   if (raw.isActive !== undefined) body.isActive = Boolean(raw.isActive)
   return body
}

const usageOf = async (rows: { _id: unknown; n: number }[][]) => {
   const out = new Map<string, number>()
   for (const r of rows.flat()) out.set(String(r._id), (out.get(String(r._id)) ?? 0) + r.n)
   return out
}

const categoryUsage = async () =>
   usageOf([
      await JobPosting.aggregate([{ $group: { _id: '$category', n: { $sum: 1 } } }]),
      await CandidateProfile.aggregate([{ $unwind: '$categories' }, { $group: { _id: '$categories', n: { $sum: 1 } } }]),
   ])

const companyTypeUsage = async () => usageOf([await Partner.aggregate([{ $group: { _id: '$companyType', n: { $sum: 1 } } }])])

const listCrud = (model: Model<any>, entityType: string, withDescription: boolean, usage: () => Promise<Map<string, number>>, inUse: (id: string) => Promise<number>) => ({
   list: catchAsync(async (_req: Request, res: Response) => {
      const [items, used] = await Promise.all([model.find().sort({ sortOrder: 1, 'name.fr': 1 }).limit(500), usage()])
      return sendResponse(res, 200, 'OK', { items: items.map((d: any) => presentJobListEntry(d, used.get(String(d._id)) ?? 0)) })
   }),
   create: catchAsync(async (req: Request, res: Response) => {
      const doc = await createDoc<any>(req, model, listInput(req.body, true, withDescription), { entityType })
      return sendResponse(res, 201, 'Saved', { item: presentJobListEntry(doc) })
   }),
   update: catchAsync(async (req: Request, res: Response, next: NextFunction) => {
      if (!anId(req.params.id)) return next(notFound(entityType))
      const doc = await updateDoc<any>(req, model, req.params.id, listInput(req.body, false, withDescription), { entityType })
      return sendResponse(res, 200, 'Saved', { item: presentJobListEntry(doc) })
   }),
   /** For good, and only while nothing uses it: deactivate it otherwise. */
   remove: catchAsync(async (req: Request, res: Response, next: NextFunction) => {
      if (!anId(req.params.id)) return next(notFound(entityType))
      const used = await inUse(req.params.id)
      if (used) return next(new AppError(`${used} record(s) use this entry. Deactivate it instead.`, 409, 'IN_USE'))
      await deleteDoc(req, model, { _id: req.params.id }, { entityType })
      return sendResponse(res, 200, 'Deleted', {})
   }),
})

export const categories = listCrud(
   JobCategory,
   'JobCategory',
   true,
   categoryUsage,
   async (id) => (await JobPosting.countDocuments({ category: id })) + (await CandidateProfile.countDocuments({ categories: id }))
)

export const companyTypes = listCrud(CompanyType, 'CompanyType', false, companyTypeUsage, (id) => Partner.countDocuments({ companyType: id }))

// ============================================================== recruiters

const loadRecruiter = async (id: string) => {
   const r = anId(id) ? await Recruiter.findById(id) : null
   if (!r) throw notFound('Recruiter')
   return r
}

const recruiterOut = async (r: any) => {
   await r.populate([
      { path: 'customer', select: 'firstName lastName phone email' },
      { path: 'company', select: 'name' },
   ])
   return presentAdminRecruiter(r)
}

/** GET /jobs/recruiters?status=&q= */
export const listRecruiters = catchAsync(async (req: Request, res: Response) => {
   const filter: Record<string, any> = {}
   const status = String(req.query.status ?? '').toUpperCase()
   if (['PENDING', 'APPROVED', 'REJECTED', 'REVOKED'].includes(status)) filter.status = status
   const rx = searchRx(req.query.q)
   if (rx) {
      const [customers, companies] = await Promise.all([
         Customer.find({ $or: [{ firstName: rx }, { lastName: rx }, ...phoneRxs(req.query.q).map((phone) => ({ phone }))] }).select('_id').limit(500),
         Partner.find({ name: rx }).select('_id').limit(200),
      ])
      filter.$or = [{ customer: { $in: customers.map((c) => c._id) } }, { company: { $in: companies.map((c) => c._id) } }, { position: rx }]
   }
   const items = await Recruiter.find(filter)
      .sort({ _id: -1 })
      .limit(500)
      .populate([
         { path: 'customer', select: 'firstName lastName phone email' },
         { path: 'company', select: 'name' },
      ])
   return sendResponse(res, 200, 'OK', { items: items.map(presentAdminRecruiter) })
})

/** POST /jobs/recruiters/:id/decision — `{ approve, reason? }`, a reason to refuse. */
export const decideRecruiter = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const r = await loadRecruiter(req.params.id)
   if (r.status !== 'PENDING') return next(new AppError('Only a pending request can be decided', 409, 'NOT_PENDING'))
   const approve = req.body?.approve === true || req.body?.approve === 'true'
   const reason = cleanText(req.body?.reason, 500) || undefined
   if (!approve && !reason) return next(new AppError('Give the reason for the refusal', 400, 'REASON_REQUIRED'))
   const before = r.toObject()
   r.status = approve ? 'APPROVED' : 'REJECTED'
   r.decision = { at: new Date(), by: actor(req), reason }
   await r.save()
   await audit(req, 'Recruiter', r, before, reason)
   void notifyJobCustomer(NOTIFICATION_EVENTS.RECRUITER_STATUS, r.customer, { status: r.status })
   return sendResponse(res, 200, approve ? 'Recruiter approved' : 'Request refused', { recruiter: await recruiterOut(r) })
})

/** POST /jobs/recruiters/:id/revoke — `{ reason }`. */
export const revokeRecruiter = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const r = await loadRecruiter(req.params.id)
   if (r.status !== 'APPROVED') return next(new AppError('Only an approved recruiter can be revoked', 409, 'NOT_APPROVED'))
   const reason = cleanText(req.body?.reason, 500)
   if (!reason) return next(new AppError('Give the reason', 400, 'REASON_REQUIRED'))
   const before = r.toObject()
   r.status = 'REVOKED'
   r.decision = { at: new Date(), by: actor(req), reason }
   await r.save()
   await audit(req, 'Recruiter', r, before, reason)
   void notifyJobCustomer(NOTIFICATION_EVENTS.RECRUITER_STATUS, r.customer, { status: 'REVOKED' })
   return sendResponse(res, 200, 'Recruiter revoked', { recruiter: await recruiterOut(r) })
})

const EMAIL_RX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

/**
 * POST /jobs/recruiters — `{ phone, firstName, lastName?, email?, companyId, position }`:
 * the office adds a recruiter, APPROVED at once. The customer is found by the
 * phone (normalised as at sign-in) or filed as a contact without an account,
 * as checkout files one — a later sign-up with that phone upgrades that very
 * record (verifyOtp), so the recruiter is theirs. An existing recruiter record
 * of the customer moves to this company and position, approved.
 */
export const addRecruiter = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const b = req.body ?? {}
   const phone = parsePhone(b.phone)
   const firstName = cleanText(b.firstName, 81)
   const lastName = cleanText(b.lastName, 81)
   const email = cleanText(b.email, 201).toLowerCase()
   const position = cleanText(b.position, 121)
   if (!firstName) return next(new AppError('The first name is required', 400, 'FIELD_REQUIRED'))
   if (!position) return next(new AppError('The position is required', 400, 'FIELD_REQUIRED'))
   if (firstName.length > 80 || lastName.length > 80 || position.length > 120 || email.length > 200) {
      return next(new AppError('A field is too long', 400, 'FIELD_TOO_LONG'))
   }
   if (email && !EMAIL_RX.test(email)) return next(new AppError('That e-mail address is not valid', 400, 'INVALID_EMAIL'))
   const company = await recruitingCompany(anId(b.companyId))

   // Identity only on insert: an existing customer's name and e-mail are theirs (as checkout).
   const customer = await Customer.findOneAndUpdate(
      { phone },
      { $setOnInsert: { phone, firstName, lastName, hasAccount: false, ...(email ? { email } : {}) } },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
   )
   let r = await Recruiter.findOne({ customer: customer._id })
   const before = r?.toObject()
   if (!r) r = new Recruiter({ customer: customer._id })
   Object.assign(r, {
      company: company._id,
      position,
      status: 'APPROVED',
      decision: { at: new Date(), by: actor(req), reason: 'Added by the office' },
   })
   await r.save()
   await audit(req, 'Recruiter', r, before, 'Added by the office', before ? AUDIT_ACTIONS.UPDATE : AUDIT_ACTIONS.CREATE)
   // A push when they have the app; recruitment never texts.
   void notifyJobCustomer(NOTIFICATION_EVENTS.RECRUITER_STATUS, customer._id, { status: 'APPROVED' })
   return sendResponse(res, before ? 200 : 201, 'Recruiter added', { recruiter: await recruiterOut(r) })
})

// ================================================================ postings

export const JOB_QUEUES: Record<string, () => Record<string, any>> = {
   'to-approve': () => ({ status: POSTING_STATUS.PENDING_APPROVAL }),
   open: () => ({ status: POSTING_STATUS.OPEN }),
   closed: () => ({ status: POSTING_STATUS.CLOSED }),
   filled: () => ({ status: POSTING_STATUS.FILLED }),
   rejected: () => ({ status: POSTING_STATUS.REJECTED }),
   cancelled: () => ({ status: POSTING_STATUS.CANCELLED }),
   all: () => ({}),
}

const POSTING_POPULATE = [
   { path: 'category', select: 'name' },
   { path: 'company', select: 'name logo' },
   { path: 'createdBy.customer', select: 'firstName lastName' },
]

/** GET /jobs/postings?queue=&q=&company=&category=&page= */
export const listPostings = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const queue = String(req.query.queue || 'all')
   const build = Object.hasOwn(JOB_QUEUES, queue) ? JOB_QUEUES[queue] : undefined
   if (!build) return next(new AppError(`Unknown queue: ${queue}`, 400))
   const filter: Record<string, any> = build()
   const company = anId(req.query.company)
   if (company) filter.company = company
   const category = anId(req.query.category)
   if (category) filter.category = category
   const rx = searchRx(req.query.q)
   if (rx) filter.$or = [{ reference: rx }, { title: rx }, { companyName: rx }, { city: rx }]
   const { items, ...paging } = await paginate<any>(JobPosting, filter, req, { sort: { _id: -1 } })
   await JobPosting.populate(items, POSTING_POPULATE)
   const counts = await postingCounts(items.map((p) => p._id))
   return sendResponse(res, 200, 'OK', { items: items.map((p) => presentPostingRow(p, counts.get(String(p._id)))), ...paging })
})

/** GET /jobs/postings/queue-counts */
export const postingQueueCounts = catchAsync(async (_req: Request, res: Response) => {
   const entries = await Promise.all(Object.entries(JOB_QUEUES).map(async ([key, build]) => [key, await JobPosting.countDocuments(build())]))
   return sendResponse(res, 200, 'OK', Object.fromEntries(entries))
})

const loadPosting = async (id: string) => {
   const p = anId(id) ? await JobPosting.findById(id) : null
   if (!p) throw notFound('Job posting')
   return p
}

/** The posting page: everything, its applications, and whether it looks filled. */
const postingDetail = async (p: any) => {
   await p.populate(POSTING_POPULATE)
   const apps = await JobApplication.find({ posting: p._id })
      .sort({ _id: 1 })
      .limit(1000)
      .populate('candidate', 'firstName lastName phone title educationLevel city yearsOfExperience blacklist')
   const companyId = String(p.company?._id ?? p.company)
   const counts = (await postingCounts([p._id])).get(String(p._id))
   return {
      ...presentAdminPosting(p, counts),
      applications: apps.map((a) => presentAdminApplication(a, companyId)),
      suggestFilled: apps.filter((a) => a.stage === STAGE.HIRED).length >= p.positions,
   }
}

/** Only a partner that recruits through us; its name and type are copied onto the posting. */
const recruitingCompany = async (id: unknown) => {
   const company = id ? await Partner.findOne({ _id: id, recruits: true }).populate('companyType', 'name') : null
   if (!company) throw new AppError('Choose a company that recruits through Flexi Agency', 400, 'COMPANY_NOT_RECRUITING')
   return company
}

const checkCategory = async (id: unknown) => {
   if (!(await JobCategory.exists({ _id: id, isActive: true }))) throw new AppError('Choose the category from the list', 400, 'INVALID_CATEGORY')
}

const notesOf = (raw: unknown) => (typeof raw === 'string' ? raw.replace(/\0/g, '').slice(0, 4000) : undefined)

/** POST /jobs/postings — published at once, or `draft: true` to keep it for review (PENDING_APPROVAL). */
export const createPosting = catchAsync(async (req: Request, res: Response) => {
   const body = req.body ?? {}
   const input = parsePostingInput(body, true)
   const [company] = await Promise.all([recruitingCompany(input.company), checkCategory(input.category)])
   const draft = body.draft === true || body.saveAsDraft === true || body.status === POSTING_STATUS.PENDING_APPROVAL
   const now = new Date()
   if (!draft) checkClosesAt(input.closesAt)
   const posting = await JobPosting.create({
      ...input,
      reference: await freshJobReference(),
      companyName: company.name,
      companyType: toLocalized((company.companyType as any)?.name),
      status: draft ? POSTING_STATUS.PENDING_APPROVAL : POSTING_STATUS.OPEN,
      publishedAt: draft ? undefined : now,
      createdBy: { kind: 'OFFICE', adminEmail: actor(req) },
      internalNotes: notesOf(body.internalNotes) ?? '',
      timeline: [{ at: now, event: draft ? POSTING_STATUS.PENDING_APPROVAL : POSTING_STATUS.OPEN, detail: 'Created by the office', actor: actor(req) }],
   })
   await audit(req, 'JobPosting', posting, undefined, undefined, AUDIT_ACTIONS.CREATE)
   return sendResponse(res, 201, draft ? 'Posting saved for review' : 'Posting published', { posting: await postingDetail(posting) })
})

/** GET /jobs/postings/:id */
export const getPosting = catchAsync(async (req: Request, res: Response) => {
   return sendResponse(res, 200, 'OK', { posting: await postingDetail(await loadPosting(req.params.id)) })
})

/** PUT /jobs/postings/:id — any posting not FILLED or CANCELLED. */
export const updatePosting = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const posting = await loadPosting(req.params.id)
   if (LOCKED_POSTING.includes(posting.status as PostingStatus)) {
      return next(new AppError('A filled or cancelled posting cannot be edited', 409, 'POSTING_LOCKED'))
   }
   const body = req.body ?? {}
   if (body.version !== undefined && Number(body.version) !== posting.__v) {
      return next(new AppError('This record changed since you loaded it. Reload and reapply your edit.', 409))
   }
   const input = parsePostingInput(body, false)
   if (input.category) await checkCategory(input.category)
   if (input.closesAt && +input.closesAt !== +(posting.closesAt ?? 0)) checkClosesAt(input.closesAt)
   const company = await recruitingCompany(input.company ?? posting.company)
   const before = posting.toObject()
   Object.assign(posting, input, { companyName: company.name, companyType: toLocalized((company.companyType as any)?.name) })
   const notes = notesOf(body.internalNotes)
   if (notes !== undefined) posting.internalNotes = notes
   posting.timeline.push({ at: new Date(), event: 'EDITED', actor: actor(req) })
   await posting.save()
   await audit(req, 'JobPosting', posting, before)
   return sendResponse(res, 200, 'Posting saved', { posting: await postingDetail(posting) })
})

/** POST /jobs/postings/:id/status — `{ to, reason? }`: approve, reject, close, reopen, fill, cancel. */
export const movePosting = catchAsync(async (req: Request, res: Response) => {
   const posting = await loadPosting(req.params.id)
   const before = posting.toObject()
   const { from, to } = applyPostingMove(posting, req.body ?? {}, actor(req))
   await posting.save()
   await audit(req, 'JobPosting', posting, before, cleanText(req.body?.reason, 500) || undefined)
   // The recruiter who sent it hears the decision.
   const decided = (from === 'PENDING_APPROVAL' && to === 'OPEN') || to === 'REJECTED'
   if (decided && posting.createdBy?.kind === 'RECRUITER') {
      void notifyJobCustomer(NOTIFICATION_EVENTS.JOB_POSTING_STATUS, posting.createdBy.customer, {
         job_title: posting.title,
         job_ref: posting.reference,
         status: to,
      })
   }
   return sendResponse(res, 200, `Posting ${to.toLowerCase().replace(/_/g, ' ')}`, { posting: await postingDetail(posting) })
})

/** Why a candidate cannot be put on a posting, or null. */
export const linkRefusal = (profile: any, posting: any, alreadyLinked: boolean) => {
   if (!profile) return 'NOT_FOUND'
   const company = String(posting.company?._id ?? posting.company)
   if ((profile.blacklist ?? []).some((b: any) => String(b.company?._id ?? b.company) === company)) return 'BLACKLISTED_BY_COMPANY'
   if (alreadyLinked) return 'ALREADY_LINKED'
   return null
}

/** The candidate hears their application moved, in their words. */
const tellCandidate = async (app: any, posting: any) => {
   const profile = await CandidateProfile.findById(app.candidate).select('customer')
   if (profile?.customer) {
      void notifyJobCustomer(NOTIFICATION_EVENTS.JOB_APPLICATION_STATUS, profile.customer, {
         job_title: posting.title,
         job_ref: posting.reference,
         status: candidateStatus(app.stage),
      })
   }
}

/** POST /jobs/postings/:id/applications — `{ candidateIds }`, added at SHORTLISTED; a result per id. */
export const addCandidatesToPosting = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const posting = await loadPosting(req.params.id)
   if (![POSTING_STATUS.OPEN, POSTING_STATUS.CLOSED].includes(posting.status as any)) {
      return next(new AppError('Candidates are added to an open or closed posting only', 409, 'POSTING_NOT_ACTIVE'))
   }
   const ids = Array.isArray(req.body?.candidateIds) ? [...new Set(req.body.candidateIds.map(String))].slice(0, 100) : []
   if (!ids.length) return next(new AppError('Choose at least one candidate', 400, 'FIELD_REQUIRED'))
   const results: { candidateId: string; result: string; applicationId?: string }[] = []
   const now = new Date()
   for (const candidateId of ids as string[]) {
      const profile = anId(candidateId) ? await CandidateProfile.findById(candidateId) : null
      const linked = profile ? Boolean(await JobApplication.exists({ posting: posting._id, candidate: profile._id })) : false
      const refused = linkRefusal(profile, posting, linked)
      if (refused) {
         results.push({ candidateId, result: refused })
         continue
      }
      try {
         const app = await JobApplication.create({
            posting: posting._id,
            candidate: profile!._id,
            candidateName: fullName(profile),
            source: 'OFFICE',
            stage: STAGE.SHORTLISTED,
            shortlistedAt: now,
            timeline: [{ at: now, event: STAGE.SHORTLISTED, detail: 'Added by the office', actor: actor(req) }],
         })
         results.push({ candidateId, result: 'added', applicationId: String(app._id) })
         void tellCandidate(app, posting)
      } catch (err: any) {
         if (err?.code !== 11000) throw err
         results.push({ candidateId, result: 'ALREADY_LINKED' })
      }
   }
   const added = results.filter((r) => r.result === 'added').length
   if (added) {
      await recordAudit(req, {
         action: AUDIT_ACTIONS.UPDATE,
         entityType: 'JobPosting',
         entityId: String(posting._id),
         reason: `${added} candidate(s) added`,
         after: { added: results.filter((r) => r.result === 'added').map((r) => r.candidateId) },
      })
      void notifyCandidatesToEvaluate(posting._id)
   }
   return sendResponse(res, 200, `${added} candidate(s) added`, { results, added })
})

// ------------------------------------------------------------ applications

const loadApplication = async (id: string) => {
   const app = anId(id) ? await JobApplication.findById(id) : null
   if (!app) throw notFound('Application')
   const posting = await JobPosting.findById(app.posting)
   if (!posting) throw notFound('Job posting')
   return { app, posting }
}

const applicationOut = async (app: any, posting: any) => {
   await app.populate('candidate', 'firstName lastName phone title educationLevel city yearsOfExperience blacklist')
   const hired = await JobApplication.countDocuments({ posting: posting._id, stage: STAGE.HIRED })
   return { application: presentAdminApplication(app, String(posting.company)), suggestFilled: hired >= posting.positions }
}

/** POST /jobs/applications/:id/stage — `{ to, interviewAt?, offer?, offerAnswer?, placement?, reason? }`. */
export const moveApplication = catchAsync(async (req: Request, res: Response) => {
   const { app, posting } = await loadApplication(req.params.id)
   const before = app.toObject()
   const { notify } = applyStageMove(app, req.body ?? {}, actor(req))
   await app.save()
   if (app.stage === STAGE.HIRED) await CandidateProfile.updateOne({ _id: app.candidate }, { $set: { employmentStatus: 'EMPLOYED' } })
   await audit(req, 'JobApplication', app, before, cleanText(req.body?.reason, 500) || undefined)
   if (notify) void tellCandidate(app, posting)
   if (app.stage === STAGE.SHORTLISTED) void notifyCandidatesToEvaluate(posting._id)
   return sendResponse(res, 200, `Application ${app.stage.toLowerCase().replace(/_/g, ' ')}`, await applicationOut(app, posting))
})

/** PUT /jobs/applications/:id/evaluation — the office's own `{ score, comment }`. */
export const evaluateApplication = catchAsync(async (req: Request, res: Response) => {
   const { app, posting } = await loadApplication(req.params.id)
   const input = parseEvaluation(req.body)
   const before = app.toObject()
   upsertEvaluation(app, { kind: 'OFFICE', adminEmail: actor(req), name: actorName(req) }, input)
   await app.save()
   await audit(req, 'JobApplication', app, before)
   return sendResponse(res, 200, 'Evaluation saved', await applicationOut(app, posting))
})

/** POST /jobs/applications/:id/notes — `{ note }`, on the timeline; never shown outside the office. */
export const noteApplication = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const note = cleanText(req.body?.note, 2000)
   if (!note) return next(new AppError('Write the note', 400, 'FIELD_REQUIRED'))
   const { app, posting } = await loadApplication(req.params.id)
   const before = app.toObject()
   app.timeline.push({ at: new Date(), event: 'NOTE', detail: note, actor: actor(req) })
   await app.save()
   await audit(req, 'JobApplication', app, before)
   return sendResponse(res, 200, 'Note saved', await applicationOut(app, posting))
})

// ============================================================== candidates

/** `stage=` on the candidate search: the statistics' tiles, counted the same way (getJobStats). */
export const CANDIDATE_STAGE_FILTERS: Record<string, readonly string[]> = {
   // Not looked at yet: the dashboard's "candidate applications" (2026-12-28).
   applied: [STAGE.APPLIED],
   evaluation: IN_EVALUATION_STAGES,
   negotiation: IN_NEGOTIATION_STAGES,
   hired: [STAGE.HIRED],
}

/**
 * GET /jobs/candidates — the search. Inactive profiles only with `active=false` (or `active=all`).
 * `stage=applied|evaluation|negotiation|hired`, `blacklisted=true`: the statistics' links.
 */
export const listCandidates = catchAsync(async (req: Request, res: Response) => {
   const q = req.query
   const filter: Record<string, any> = {}
   if (q.active === 'false') filter.isActive = false
   else if (q.active !== 'all') filter.isActive = true
   const rx = searchRx(q.q)
   if (rx) filter.$or = [{ firstName: rx }, { lastName: rx }, { title: rx }, { qualifications: rx }, ...phoneRxs(q.q).map((phone) => ({ phone }))]
   const category = anId(q.category)
   if (category) filter.categories = category
   const level = EDUCATION_LEVELS.indexOf(String(q.education) as any)
   if (level >= 0) filter.educationLevel = { $in: EDUCATION_LEVELS.slice(level) }
   const minYears = Number(q.minYears)
   if (q.minYears !== undefined && q.minYears !== '' && Number.isFinite(minYears)) filter.yearsOfExperience = { $gte: minYears }
   const language = searchRx(q.language)
   const minSpeaking = Number(q.minSpeaking)
   if (language || (q.minSpeaking && Number.isFinite(minSpeaking))) {
      filter.languages = {
         $elemMatch: {
            ...(language ? { language } : {}),
            ...(q.minSpeaking && Number.isFinite(minSpeaking) ? { speaking: { $gte: minSpeaking } } : {}),
         },
      }
   }
   const city = searchRx(q.city)
   if (city) filter.city = city
   const country = cleanText(q.country, 2).toUpperCase()
   if (/^[A-Z]{2}$/.test(country)) filter.country = country
   if (q.availability === 'PERMANENT') filter['availability.permanent'] = true
   if (q.availability === 'TEMPORARY') filter['availability.temporary'] = true
   if ((EMPLOYMENT_STATUSES as readonly string[]).includes(String(q.employment))) filter.employmentStatus = q.employment
   // The statistics' links (2026-12-04): who has an application at that stage; who is on a blacklist.
   const stages = CANDIDATE_STAGE_FILTERS[String(q.stage)]
   if (stages) filter._id = { $in: await JobApplication.distinct('candidate', { stage: { $in: stages } }) }
   if (q.blacklisted === 'true') filter['blacklist.0'] = { $exists: true }

   const { items, ...paging } = await paginate<any>(CandidateProfile, filter, req, { sort: { _id: -1 }, populate: 'categories' })

   // For the "add candidates" dialog: who this posting's company refused, who is on it already.
   const posting = anId(q.forPosting) ? await JobPosting.findById(q.forPosting).select('company') : null
   const linked = posting
      ? new Set((await JobApplication.find({ posting: posting._id, candidate: { $in: items.map((c) => c._id) } }).select('candidate')).map((a) => String(a.candidate)))
      : null
   // The job offers each applied to, newest first (2026-12-30); at the stage asked for, when one is.
   const applied = await JobApplication.find({ candidate: { $in: items.map((c) => c._id) }, ...(stages ? { stage: { $in: stages } } : {}) })
      .sort({ _id: -1 })
      .select('candidate posting stage')
      .populate('posting', 'reference title companyName')
      .lean()
   const offers = new Map<string, unknown[]>()
   for (const a of applied as any[]) {
      if (!a.posting) continue
      const of = offers.get(String(a.candidate)) ?? []
      of.push({ id: String(a.posting._id), reference: a.posting.reference, title: a.posting.title, companyName: a.posting.companyName || undefined, stage: a.stage })
      offers.set(String(a.candidate), of)
   }
   return sendResponse(res, 200, 'OK', {
      items: items.map((c) => {
         if (!posting) return presentCandidateRow(c, { appliedTo: offers.get(String(c._id)) ?? [] })
         const entry = (c.blacklist ?? []).find((b: any) => String(b.company) === String(posting.company))
         return presentCandidateRow(c, {
            blacklistedByThisCompany: Boolean(entry),
            blacklistReason: entry?.reason || undefined,
            alreadyLinked: linked!.has(String(c._id)),
         })
      }),
      ...paging,
   })
})

const loadCandidate = async (id: string) => {
   const c = anId(id) ? await CandidateProfile.findById(id) : null
   if (!c) throw notFound('Candidate')
   return c
}

const candidateDetail = async (c: any) => {
   await c.populate([
      { path: 'categories', select: 'name' },
      { path: 'blacklist.company', select: 'name' },
   ])
   const apps = await JobApplication.find({ candidate: c._id })
      .sort({ _id: -1 })
      .limit(200)
      .populate('posting', 'reference title companyName status')
   return presentAdminCandidate(c, apps)
}

const checkCategories = async (ids: string[]) => {
   if (ids.length && (await JobCategory.countDocuments({ _id: { $in: ids } })) !== ids.length) {
      throw new AppError('Categories: choose each from the list', 400, 'INVALID_CATEGORY')
   }
}

/** One profile per phone: what attaches it to the customer who signs in with it. */
const refusePhoneInUse = async (phone: string, except?: unknown) => {
   if (await CandidateProfile.exists({ phone, ...(except ? { _id: { $ne: except } } : {}) })) {
      throw new AppError('A candidate with this phone is already registered', 409, 'CANDIDATE_EXISTS')
   }
}

/** POST /jobs/candidates — the office registers a candidate who has no account. */
export const createCandidate = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const input = parseProfileInput(req.body)
   if (!input.phone) return next(new AppError('The phone number is required', 400, 'INVALID_PHONE'))
   await Promise.all([refusePhoneInUse(input.phone), checkCategories(input.categories)])
   const profile = await CandidateProfile.create({
      ...input,
      createdBy: 'OFFICE',
      internalNotes: notesOf(req.body?.internalNotes) ?? '',
   })
   await audit(req, 'CandidateProfile', profile, undefined, undefined, AUDIT_ACTIONS.CREATE)
   return sendResponse(res, 201, 'Candidate registered', { candidate: await candidateDetail(profile) })
})

/** GET /jobs/candidates/:id */
export const getCandidate = catchAsync(async (req: Request, res: Response) => {
   return sendResponse(res, 200, 'OK', { candidate: await candidateDetail(await loadCandidate(req.params.id)) })
})

/** PUT /jobs/candidates/:id */
export const updateCandidate = catchAsync(async (req: Request, res: Response) => {
   const profile = await loadCandidate(req.params.id)
   const input = parseProfileInput(req.body)
   if (input.phone && input.phone !== profile.phone) await refusePhoneInUse(input.phone, profile._id)
   await checkCategories(input.categories)
   const before = profile.toObject()
   Object.assign(profile, input)
   const notes = notesOf(req.body?.internalNotes)
   if (notes !== undefined) profile.internalNotes = notes
   await profile.save()
   await audit(req, 'CandidateProfile', profile, before)
   return sendResponse(res, 200, 'Candidate saved', { candidate: await candidateDetail(profile) })
})

/** DELETE /jobs/candidates/:id — step-up; as the candidate's own delete. */
export const deleteCandidate = catchAsync(async (req: Request, res: Response) => {
   const profile = await loadCandidate(req.params.id)
   await recordAudit(req, {
      action: AUDIT_ACTIONS.PURGE,
      entityType: 'CandidateProfile',
      entityId: String(profile._id),
      before: { firstName: profile.firstName, lastName: profile.lastName, phone: profile.phone, createdBy: profile.createdBy },
   })
   const result = await removeCandidateProfile(profile, actor(req))
   return sendResponse(res, 200, 'Candidate deleted', result)
})

/** POST /jobs/candidates/:id/documents — multipart `files` + `kinds` + `titles`. */
export const addCandidateDocuments = catchAsync(async (req: Request, res: Response) => {
   const upload = documentUploadOf(req as any)
   const profile = await loadCandidate(req.params.id)
   const before = profile.toObject()
   const n = await addProfileDocuments(profile, upload, actor(req))
   await audit(req, 'CandidateProfile', profile, before)
   return sendResponse(res, 200, n === 1 ? 'Document added' : `${n} documents added`, { candidate: await candidateDetail(profile) })
})

/** DELETE /jobs/candidates/:id/documents/:docId */
export const removeCandidateDocument = catchAsync(async (req: Request, res: Response) => {
   const profile = await loadCandidate(req.params.id)
   const before = profile.toObject()
   const doc = await removeProfileDocument(profile, req.params.docId)
   await audit(req, 'CandidateProfile', profile, before, `document removed: ${doc.kind} — ${doc.fileName}`)
   return sendResponse(res, 200, 'Document removed', { candidate: await candidateDetail(profile) })
})

/** POST /jobs/candidates/:id/documents/:docId/link — 15 minutes, audited. */
export const candidateDocumentLink = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const profile = await loadCandidate(req.params.id)
   const doc = profile.documents.find((d) => String(d._id) === String(req.params.docId))
   if (!doc?.storageKey) return next(notFound('Document'))
   await recordAudit(req, {
      action: AUDIT_ACTIONS.UPDATE,
      entityType: 'CandidateProfile',
      entityId: String(profile._id),
      reason: `signed download link issued: ${doc.kind} — ${doc.fileName}`,
   })
   return sendResponse(res, 200, 'Link generated', { url: await signedVisaLink(req, doc), fileName: doc.fileName, expiresInSeconds: VISA_LINK_SECONDS })
})

/** POST /jobs/candidates/:id/blacklist — `{ companyId, reason }`. */
export const addBlacklist = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const profile = await loadCandidate(req.params.id)
   const companyId = anId(req.body?.companyId)
   if (!companyId || !(await Partner.exists({ _id: companyId }))) return next(new AppError('Choose the company', 400, 'FIELD_REQUIRED'))
   const reason = cleanText(req.body?.reason, 500)
   if (!reason) return next(new AppError('Give the reason', 400, 'REASON_REQUIRED'))
   if (profile.blacklist.some((b) => String(b.company) === companyId)) {
      return next(new AppError('This company already blacklisted the candidate', 409, 'ALREADY_BLACKLISTED'))
   }
   const before = profile.toObject()
   profile.blacklist.push({ company: companyId, reason, at: new Date(), by: actor(req) } as any)
   await profile.save()
   await audit(req, 'CandidateProfile', profile, before, reason)
   return sendResponse(res, 200, 'Blacklist entry added', { candidate: await candidateDetail(profile) })
})

/** DELETE /jobs/candidates/:id/blacklist/:entryId */
export const removeBlacklist = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const profile = await loadCandidate(req.params.id)
   const entry = profile.blacklist.find((b) => String(b._id) === String(req.params.entryId))
   if (!entry) return next(notFound('Blacklist entry'))
   const before = profile.toObject()
   profile.blacklist.pull(entry._id)
   await profile.save()
   await audit(req, 'CandidateProfile', profile, before, 'blacklist entry removed')
   return sendResponse(res, 200, 'Blacklist entry removed', { candidate: await candidateDetail(profile) })
})

/**
 * GET /jobs/companies — every partner by name, whole rows: the Recrutement →
 * Entreprises page and the company pickers (2026-12-04). The Partners page
 * needs content:read; a recruitment-only admin still manages its companies.
 * `postings`: every posting of the company, whatever its status.
 */
export const listCompanies = catchAsync(async (_req: Request, res: Response) => {
   const [rows, counts] = await Promise.all([
      Partner.find().collation({ locale: 'fr', strength: 1 }).sort({ name: 1 }).limit(500).populate('companyType', 'name'),
      JobPosting.aggregate([{ $group: { _id: '$company', n: { $sum: 1 } } }]),
   ])
   const postings = new Map(counts.map((r: any) => [String(r._id), r.n as number]))
   return sendResponse(res, 200, 'OK', { items: rows.map((p) => companyOut(p, postings.get(String(p._id)) ?? 0)) })
})

/** A company row: the partner's fields (companyType an id), its type's name, its postings. */
const companyOut = (p: IPartner, postings: number) => ({
   ...present(p, partnerFields),
   companyTypeName: toLocalized((p.companyType as any)?.name),
   postings,
})

/**
 * POST /jobs/companies — a Partner made from the recruitment pages: it
 * recruits through Flexi and stays off the homepage unless asked (a logo is
 * then required, by the model). The same checks as the Partners page.
 */
export const createCompany = catchAsync(async (req: Request, res: Response) => {
   const body = pick(req.body ?? {}, PARTNER_EDITABLE)
   body.name ??= ''
   body.recruits ??= true
   body.showOnHomepage ??= false
   checkPartner(body)
   await checkCompanyType(body)
   const partner = await createDoc<IPartner>(req, Partner, body, { entityType: 'Partner' })
   await partner.populate('companyType', 'name')
   return sendResponse(res, 201, 'Company added', { company: companyOut(partner, 0) })
})

/** PUT /jobs/companies/:id — as the Partners page edits it. */
export const updateCompany = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   if (!anId(req.params.id)) return next(notFound('Company'))
   const body = pick(req.body ?? {}, PARTNER_EDITABLE)
   checkPartner(body)
   await checkCompanyType(body)
   const partner = await updateDoc<IPartner>(req, Partner, req.params.id, body, { entityType: 'Partner' })
   await partner.populate('companyType', 'name')
   return sendResponse(res, 200, 'Company saved', { company: companyOut(partner, await JobPosting.countDocuments({ company: partner._id })) })
})

// ===================================================== statistics, reports

/**
 * GET /jobs/stats — each a count of distinct candidates: registered,
 * unemployed, in evaluation (an application at SHORTLISTED, INVITED or
 * INTERVIEWED), in negotiation (SELECTED, OFFER_SENT, OFFER_ACCEPTED),
 * employed, blacklisted (one entry or more).
 */
export const getJobStats = catchAsync(async (_req: Request, res: Response) => {
   const count = (rows: any[]) => new Map(rows.map((r) => [String(r._id), r.n as number]))
   const [registered, unemployed, employed, blacklisted, inEvaluation, inNegotiation, cats, profiles, open, hires, postings, recruitersToApprove] =
      await Promise.all([
         CandidateProfile.countDocuments({}),
         CandidateProfile.countDocuments({ employmentStatus: 'UNEMPLOYED' }),
         CandidateProfile.countDocuments({ employmentStatus: 'EMPLOYED' }),
         CandidateProfile.countDocuments({ 'blacklist.0': { $exists: true } }),
         JobApplication.distinct('candidate', { stage: { $in: IN_EVALUATION_STAGES } }),
         JobApplication.distinct('candidate', { stage: { $in: IN_NEGOTIATION_STAGES } }),
         JobCategory.find().sort({ sortOrder: 1, 'name.fr': 1 }).limit(500),
         CandidateProfile.aggregate([{ $unwind: '$categories' }, { $group: { _id: '$categories', n: { $sum: 1 } } }]),
         JobPosting.aggregate([{ $match: { status: POSTING_STATUS.OPEN } }, { $group: { _id: '$category', n: { $sum: 1 } } }]),
         JobApplication.aggregate([
            { $match: { stage: STAGE.HIRED } },
            { $lookup: { from: 'jobpostings', localField: 'posting', foreignField: '_id', as: 'p' } },
            { $group: { _id: { $first: '$p.category' }, n: { $sum: 1 } } },
         ]),
         Promise.all(
            [POSTING_STATUS.PENDING_APPROVAL, POSTING_STATUS.OPEN, POSTING_STATUS.CLOSED, POSTING_STATUS.FILLED].map((s) =>
               JobPosting.countDocuments({ status: s })
            )
         ),
         Recruiter.countDocuments({ status: 'PENDING' }),
      ])
   const [byProfiles, byOpen, byHires] = [count(profiles), count(open), count(hires)]
   return sendResponse(res, 200, 'OK', {
      registered,
      unemployed,
      inEvaluation: inEvaluation.length,
      inNegotiation: inNegotiation.length,
      employed,
      blacklisted,
      byCategory: cats.map((c) => ({
         category: { id: String(c._id), name: toLocalized(c.name) },
         profiles: byProfiles.get(String(c._id)) ?? 0,
         openPostings: byOpen.get(String(c._id)) ?? 0,
         hires: byHires.get(String(c._id)) ?? 0,
      })),
      postings: { toApprove: postings[0], open: postings[1], closed: postings[2], filled: postings[3] },
      recruitersToApprove,
   })
})

const evaluationsOut = (a: any) =>
   (a.evaluations ?? []).map((e: any) => ({
      by: e.by?.name,
      kind: e.by?.kind,
      score: e.score,
      comment: e.comment,
      at: e.at ? new Date(e.at).toISOString() : undefined,
   }))

const nameOf = (a: any) => (a.candidate?._id ? fullName(a.candidate) || a.candidateName : a.candidateName)

/** GET /jobs/reports/company/:partnerId?from=&to= — the company's postings created in the period. */
export const companyReport = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
   const company = anId(req.params.partnerId) ? await Partner.findById(req.params.partnerId).populate('companyType', 'name') : null
   if (!company) return next(notFound('Company'))
   const from = req.query.from ? parseDay(String(req.query.from)) : undefined
   const to = req.query.to ? parseDay(String(req.query.to)) : undefined
   if (from === null || to === null) return next(new AppError('from and to: dates as YYYY-MM-DD', 400, 'INVALID_DATE'))
   const filter: Record<string, any> = { company: company._id }
   if (from || to) filter.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lt: new Date(to.getTime() + 86_400_000) } : {}) }
   const postings = await JobPosting.find(filter).sort({ createdAt: 1 }).limit(1000).populate('category', 'name')
   const apps = await JobApplication.find({ posting: { $in: postings.map((p) => p._id) } }).populate('candidate', 'firstName lastName')
   const byPosting = new Map<string, any[]>()
   for (const a of apps) byPosting.set(String(a.posting), [...(byPosting.get(String(a.posting)) ?? []), a])

   const hiresAll = apps.filter((a) => a.stage === STAGE.HIRED && a.placement)
   const percents = hiresAll.filter((a) => a.placement!.commission?.mode === 'PERCENT').map((a) => a.placement!.commission!.percent ?? 0)
   const commissionAmounts: Record<string, number> = {}
   for (const a of hiresAll) {
      const s = a.placement!.commissionSchedule
      commissionAmounts[s] = (commissionAmounts[s] ?? 0) + commissionFrancs(a.placement)
   }
   return sendResponse(res, 200, 'OK', {
      company: { id: String(company._id), name: company.name, companyType: toLocalized((company.companyType as any)?.name) },
      period: { from: from ? from.toISOString().slice(0, 10) : null, to: to ? to.toISOString().slice(0, 10) : null },
      postings: postings.map((p) => {
         const own = byPosting.get(String(p._id)) ?? []
         return {
            id: String(p._id),
            reference: p.reference,
            title: p.title,
            category: toLocalized((p.category as any)?.name),
            status: p.status,
            positions: p.positions,
            publishedAt: p.publishedAt ? p.publishedAt.toISOString() : null,
            counts: stageCounts(own),
            hires: own
               .filter((a) => a.stage === STAGE.HIRED && a.placement)
               .map((a) => ({
                  candidateName: nameOf(a),
                  ...placementOut(a.placement),
                  commissionFrancs: commissionFrancs(a.placement),
               })),
         }
      }),
      totals: {
         postings: postings.length,
         applications: apps.length,
         hires: hiresAll.length,
         commissionPercentAverage: percents.length ? Math.round((percents.reduce((s, p) => s + p, 0) / percents.length) * 100) / 100 : null,
         commissionAmounts,
      },
      generatedAt: new Date().toISOString(),
   })
})

/** GET /jobs/reports/posting/:id — every application, with the commission. */
export const postingReport = catchAsync(async (req: Request, res: Response) => {
   const posting = await loadPosting(req.params.id)
   await posting.populate(POSTING_POPULATE)
   const apps = await JobApplication.find({ posting: posting._id }).sort({ _id: 1 }).limit(1000).populate('candidate', 'firstName lastName title')
   return sendResponse(res, 200, 'OK', {
      posting: presentAdminPosting(posting, (await postingCounts([posting._id])).get(String(posting._id))),
      counts: stageCounts(apps),
      applications: apps.map((a) => ({
         id: String(a._id),
         candidateName: nameOf(a),
         title: (a.candidate as any)?.title ?? '',
         stage: a.stage,
         source: a.source,
         averageScore: averageScore(a.evaluations),
         evaluations: evaluationsOut(a),
         interviewAt: a.interviewAt ? a.interviewAt.toISOString() : null,
         offer: offerOut(a.offer) ?? null,
         offerAnswer: offerAnswerOut(a.offerAnswer) ?? null,
         placement: a.placement ? { ...placementOut(a.placement), commissionFrancs: commissionFrancs(a.placement) } : null,
      })),
      generatedAt: new Date().toISOString(),
   })
})
