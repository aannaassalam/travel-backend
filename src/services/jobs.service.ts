import crypto from 'crypto'
import { isValidObjectId } from 'mongoose'

import { normalisePhone } from '../controllers/public/customerAuthController'
import {
   CANDIDATE_DOCUMENT_KINDS,
   CANDIDATE_STATUS,
   COMMISSION_MODES,
   COMMISSION_SCHEDULES,
   CONTRACT_TYPES,
   EDUCATION_LEVELS,
   EMPLOYMENT_STATUSES,
   EVALUABLE_STAGES,
   IN_EVALUATION_STAGES,
   IN_NEGOTIATION_STAGES,
   JobApplication,
   JobPosting,
   MAX_CANDIDATE_DOCUMENTS,
   PAY_PERIODS,
   POSTING_STATUS,
   POSTING_TRANSITIONS,
   PostingStatus,
   STAGE,
   Stage,
   STAGE_TRANSITIONS,
} from '../model/jobModel'
import { parseMoney } from '../model/shared.schema'
import AppError from '../utils/appError'
import {
   cleanText,
   MAX_VISA_FILES,
   parseDay,
   parseWallClock,
   removeStored,
   sniffAll,
   storeVisaFiles,
   todayDay,
} from './visa.service'

/**
 * Recruitment rules, in one place so the controllers and the self-check
 * (scripts/checkJobs.ts) apply the same ones. The clients mirror them; these
 * decide. Pure but for the clock and the reference lookup.
 */

const EMAIL_RX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const bad = (message: string, code = 'INVALID_FIELD') => new AppError(message, 400, code)

export const anId = (raw: unknown) => (raw && isValidObjectId(String(raw)) ? String(raw) : undefined)

/** A free-text search box as a regex, special characters escaped; undefined when blank. */
export const searchRx = (v: unknown) => {
   const term = cleanText(v, 80)
   return term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : undefined
}

/** A phone search box: the number as typed, and a local "081…" as +24381…. */
export const phoneRxs = (v: unknown) => {
   const q = cleanText(v, 80).replace(/[\s.-]/g, '')
   const out = [searchRx(q)].filter(Boolean) as RegExp[]
   if (/^0\d+$/.test(q)) out.push(searchRx(`+243${q.slice(1)}`)!)
   return out
}

// -------------------------------------------------------------- reference

/** "JOB-YYMM-NNNN": the month it was made and four random digits, as visa references are made. */
export const makeJobReference = (now = new Date()) => {
   const n = crypto.randomInt(0, 10_000)
   return `JOB-${now.toISOString().slice(2, 4)}${now.toISOString().slice(5, 7)}-${String(n).padStart(4, '0')}`
}

/** A reference no posting has yet. The unique index is the backstop for a race. */
export const freshJobReference = async () => {
   for (let attempt = 0; attempt < 8; attempt++) {
      const ref = makeJobReference()
      if (!(await JobPosting.exists({ reference: ref }))) return ref
   }
   throw new AppError('Could not allocate a posting reference. Try again.', 503)
}

// -------------------------------------------------------------- the clock

/** Applications are taken while OPEN, until the end of `closesAt` in Kinshasa. */
export const acceptingApplications = (p: { status?: string; closesAt?: Date | null }, now = Date.now()) =>
   p.status === POSTING_STATUS.OPEN && (!p.closesAt || new Date(p.closesAt).getTime() >= todayDay(now).getTime())

// ---------------------------------------------------------------- profile

/** What a profile still needs before its owner can apply, by field name. */
export const profileMissing = (p: any): string[] => {
   const missing: string[] = []
   if (!p?.firstName?.trim?.()) missing.push('firstName')
   if (!p?.lastName?.trim?.()) missing.push('lastName')
   if (!p?.categories?.length) missing.push('categories')
   if (!p?.educationLevel) missing.push('educationLevel')
   if (!p?.country) missing.push('country')
   if (!p?.city?.trim?.()) missing.push('city')
   if (!p?.languages?.length) missing.push('languages')
   if (!p?.availability?.permanent && !p?.availability?.temporary) missing.push('availability')
   return missing
}

const text = (raw: unknown, label: string, max: number) => {
   if (raw !== undefined && raw !== null && typeof raw !== 'string' && typeof raw !== 'number') throw bad(`${label} must be text`)
   const v = cleanText(raw === undefined || raw === null ? '' : String(raw), max + 1)
   if (v.length > max) throw bad(`${label} is limited to ${max} characters`, 'FIELD_TOO_LONG')
   return v
}

const list = (raw: unknown, label: string, max: number): any[] => {
   if (raw === undefined || raw === null) return []
   if (!Array.isArray(raw)) throw bad(`${label} must be a list`)
   if (raw.length > max) throw bad(`${label}: ${max} at most`, 'TOO_MANY')
   return raw
}

const intIn = (raw: unknown, label: string, min: number, max: number) => {
   const n = Number(raw)
   if (raw === '' || raw === null || raw === undefined || !Number.isInteger(n) || n < min || n > max) {
      throw bad(`${label} must be a whole number from ${min} to ${max}`)
   }
   return n
}

const optionalInt = (raw: unknown, label: string, min: number, max: number) =>
   raw === undefined || raw === null || raw === '' ? undefined : intIn(raw, label, min, max)

const oneOf = <T extends string>(raw: unknown, label: string, values: readonly T[], optional = false): T | undefined => {
   if (optional && (raw === undefined || raw === null || raw === '')) return undefined
   if (!values.includes(raw as T)) throw bad(`${label} must be one of ${values.join(', ')}`)
   return raw as T
}

const country = (raw: unknown) => {
   const c = cleanText(raw ?? 'CD', 3).toUpperCase() || 'CD'
   if (!/^[A-Z]{2}$/.test(c)) throw bad('Country: a two-letter country code (CD, ZA…)')
   return c
}

const email = (raw: unknown, label = 'E-mail') => {
   const e = text(raw, label, 200).toLowerCase()
   if (e && !EMAIL_RX.test(e)) throw bad(`${label}: that address is not valid`, 'INVALID_EMAIL')
   return e || undefined
}

const yearMonth = (raw: unknown, label: string, optional: boolean) => {
   const v = cleanText(raw, 7)
   if (!v && optional) return undefined
   if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) throw bad(`${label}: a month as YYYY-MM`)
   return v
}

const day = (raw: unknown, label: string) => {
   if (raw === undefined || raw === null || raw === '') return undefined
   const d = parseDay(String(raw).slice(0, 10))
   if (!d) throw bad(`${label}: give a date as YYYY-MM-DD`, 'INVALID_DATE')
   return d
}

export const parsePhone = (raw: unknown, label = 'Phone') => {
   const p = normalisePhone(String(raw ?? ''))
   if (!p) throw bad(`${label}: a valid phone number is required`, 'INVALID_PHONE')
   return p
}

/**
 * The editable fields of a candidate profile, from a form: shapes and caps
 * checked, completeness not (an incomplete profile saves; `profileMissing`
 * says what is left). Not the documents, the blacklist or the notes. Phone
 * and e-mail only when the body carries them.
 */
export const parseProfileInput = (b: any) => {
   b = b ?? {}
   const categories = list(b.categories, 'Categories', 5).map((c) => {
      const id = anId(typeof c === 'object' && c ? c.id ?? c._id : c)
      if (!id) throw bad('Categories: choose each from the list')
      return id
   })
   const out: Record<string, any> = {
      firstName: text(b.firstName, 'First name', 80),
      lastName: text(b.lastName, 'Last name', 80),
      title: text(b.title, 'Title', 120),
      categories: [...new Set(categories)],
      educationLevel: oneOf(b.educationLevel, 'Education level', EDUCATION_LEVELS, true),
      qualifications: text(b.qualifications, 'Qualifications', 2000),
      education: list(b.education, 'Education', 10).map((e, i) => ({
         ...(anId(e?.id ?? e?._id) ? { _id: String(e.id ?? e._id) } : {}),
         degree: text(e?.degree, `Education ${i + 1}: degree`, 120),
         field: text(e?.field, `Education ${i + 1}: field`, 120),
         institution: text(e?.institution, `Education ${i + 1}: institution`, 160),
         year: optionalInt(e?.year, `Education ${i + 1}: year`, 1940, 2100),
      })),
      experience: list(b.experience, 'Experience', 20).map((e, i) => {
         const label = `Experience ${i + 1}`
         const current = Boolean(e?.current)
         const from = yearMonth(e?.from, `${label}: from`, false)!
         const to = current ? undefined : yearMonth(e?.to, `${label}: to`, true)
         if (to && to < from) throw bad(`${label}: it cannot end before it starts`)
         return {
            ...(anId(e?.id ?? e?._id) ? { _id: String(e.id ?? e._id) } : {}),
            jobTitle: text(e?.jobTitle, `${label}: job title`, 120),
            employer: text(e?.employer, `${label}: employer`, 160),
            from,
            to,
            current,
            description: text(e?.description, `${label}: description`, 1000),
         }
      }),
      yearsOfExperience: optionalInt(b.yearsOfExperience, 'Years of experience', 0, 60) ?? 0,
      references: list(b.references, 'References', 5).map((r, i) => ({
         ...(anId(r?.id ?? r?._id) ? { _id: String(r.id ?? r._id) } : {}),
         name: text(r?.name, `Reference ${i + 1}: name`, 120),
         relationship: text(r?.relationship, `Reference ${i + 1}: relationship`, 120),
         phone: parsePhone(r?.phone, `Reference ${i + 1}: phone`),
         email: email(r?.email, `Reference ${i + 1}: e-mail`),
      })),
      languages: list(b.languages, 'Languages', 10).map((l, i) => {
         const language = text(l?.language, `Language ${i + 1}`, 40)
         if (!language) throw bad(`Language ${i + 1}: name the language`)
         return {
            language,
            speaking: intIn(l?.speaking, `${language}: speaking`, 0, 100),
            writing: intIn(l?.writing, `${language}: writing`, 0, 100),
         }
      }),
      country: country(b.country),
      city: text(b.city, 'City', 80),
      availability: {
         permanent: Boolean(b.availability?.permanent),
         temporary: Boolean(b.availability?.temporary),
         from: day(b.availability?.from, 'Available from'),
         notes: text(b.availability?.notes, 'Availability notes', 300) || undefined,
      },
   }
   if (b.employmentStatus !== undefined) out.employmentStatus = oneOf(b.employmentStatus, 'Employment status', EMPLOYMENT_STATUSES)
   if (b.isActive !== undefined) out.isActive = Boolean(b.isActive)
   if (b.phone !== undefined && b.phone !== '') out.phone = parsePhone(b.phone)
   if (b.email !== undefined) out.email = email(b.email)
   return out
}

/** Education at least `min`, and years at least `minYears`; an unset requirement is met. */
export const meetsRequirements = (
   profile: { educationLevel?: string; yearsOfExperience?: number },
   posting: { minEducation?: string; minExperienceYears?: number }
) => {
   const level = (l?: string) => EDUCATION_LEVELS.indexOf(l as any)
   const education = !posting.minEducation || level(profile.educationLevel) >= level(posting.minEducation)
   const years = !posting.minExperienceYears || (profile.yearsOfExperience ?? 0) >= posting.minExperienceYears
   return education && years
}

// ---------------------------------------------------------------- posting

/**
 * A posting's fields from a form, for the office or a recruiter. `creating`
 * requires what a posting cannot do without; on an edit only what the body
 * carries is checked. The company and category ids are returned for the
 * caller to look up.
 */
export const parsePostingInput = (b: any, creating: boolean) => {
   b = b ?? {}
   const out: Record<string, any> = {}
   const has = (k: string) => creating || b[k] !== undefined
   if (has('company')) {
      out.company = anId(b.company ?? b.companyId)
      if (!out.company && creating) throw bad('Choose the company', 'FIELD_REQUIRED')
   }
   if (has('category')) {
      out.category = anId(b.category ?? b.categoryId)
      if (!out.category) throw bad('Choose the category', 'FIELD_REQUIRED')
   }
   if (has('title')) {
      out.title = text(b.title, 'Title', 120)
      if (!out.title) throw bad('The title is required', 'FIELD_REQUIRED')
   }
   if (has('description')) out.description = text(b.description, 'Description', 5000)
   if (has('requirements')) out.requirements = text(b.requirements, 'Requirements', 3000)
   if (has('city')) {
      out.city = text(b.city, 'City', 80)
      if (!out.city) throw bad('The city is required', 'FIELD_REQUIRED')
   }
   if (has('country')) out.country = country(b.country)
   if (has('contractType')) out.contractType = oneOf(b.contractType, 'Contract type', CONTRACT_TYPES)
   if (has('positions')) out.positions = intIn(b.positions ?? 1, 'Positions', 1, 500)
   if (b.minEducation !== undefined) out.minEducation = oneOf(b.minEducation, 'Minimum education', EDUCATION_LEVELS, true) ?? null
   if (b.minExperienceYears !== undefined) {
      out.minExperienceYears = optionalInt(b.minExperienceYears, 'Minimum years of experience', 0, 60) ?? null
   }
   if (has('languages')) {
      out.languages = [...new Set(list(b.languages, 'Languages', 10).map((l, i) => text(l, `Language ${i + 1}`, 40)).filter(Boolean))]
   }
   if (b.closesAt !== undefined) out.closesAt = day(b.closesAt, 'Closing date') ?? null
   if (b.salaryText !== undefined) out.salaryText = text(b.salaryText, 'Salary', 120) || null
   if (b.showCompanyName !== undefined) out.showCompanyName = Boolean(b.showCompanyName)
   return out
}

/** A closing date already past cannot be set on a posting that will take applications. */
export const checkClosesAt = (closesAt: Date | null | undefined, now = Date.now()) => {
   if (closesAt && closesAt.getTime() < todayDay(now).getTime()) {
      throw bad('The closing date cannot be in the past', 'CLOSES_AT_IN_PAST')
   }
}

/**
 * One move by the office on a posting: checked against POSTING_TRANSITIONS,
 * then applied (not saved). Throws when refused.
 */
export const applyPostingMove = (p: any, body: { to?: string; reason?: string }, actor: string, now = new Date()) => {
   const to = String(body?.to ?? '') as PostingStatus
   const from = p.status as PostingStatus
   if (!(POSTING_TRANSITIONS[from] ?? []).includes(to)) {
      throw new AppError(`Cannot move a posting from ${from} to ${to || 'nothing'}`, 400, 'TRANSITION_NOT_ALLOWED')
   }
   const reason = cleanText(body?.reason, 500) || undefined
   if ((to === 'REJECTED' || to === 'CANCELLED') && !reason) throw bad('Give the reason', 'REASON_REQUIRED')
   if (to === 'REJECTED') p.rejection = { reason, at: now, by: actor }
   if (to === 'CANCELLED') p.cancellation = { reason, at: now, by: actor }
   if (to === 'OPEN') {
      p.publishedAt ??= now
      p.closedAt = undefined
   }
   if (to === 'CLOSED') p.closedAt = now
   if (to === 'FILLED') p.filledAt = now
   p.status = to
   p.timeline.push({ at: now, event: to, detail: reason, actor })
   return { from, to }
}

// ------------------------------------------------------------ application

export interface StageInput {
   to?: string
   interviewAt?: string
   offer?: { compensation?: unknown; period?: string; note?: string }
   offerAnswer?: { at?: string; note?: string }
   placement?: any
   reason?: string
}

const money = (raw: unknown, label: string) => {
   const m = parseMoney(raw)
   if (!(m?.CDF && m.CDF > 0)) throw bad(`${label} must be more than 0 FC`, 'AMOUNT_REQUIRED')
   return { CDF: m.CDF }
}

/** The placement HIRED needs: everything but the start date and the notes. */
export const parsePlacement = (raw: any) => {
   if (!raw || typeof raw !== 'object') throw bad('The contract details are required to record a hire', 'PLACEMENT_REQUIRED')
   const mode = oneOf(raw.commission?.mode, 'Commission mode', COMMISSION_MODES)!
   const commission =
      mode === 'PERCENT'
         ? (() => {
              const percent = Number(raw.commission?.percent)
              if (!Number.isFinite(percent) || percent <= 0 || percent > 100) throw bad('Commission: a percentage above 0 and up to 100')
              return { mode, percent }
           })()
         : { mode, amount: money(raw.commission?.amount, 'Commission amount') }
   const contractSignedAt = day(raw.contractSignedAt, 'Contract signed on')
   if (!contractSignedAt) throw bad('Give the date the contract was signed', 'PLACEMENT_REQUIRED')
   return {
      compensation: money(raw.compensation, 'Compensation'),
      period: oneOf(raw.period, 'Period', PAY_PERIODS)!,
      commission,
      commissionSchedule: oneOf(raw.commissionSchedule, 'Commission schedule', COMMISSION_SCHEDULES)!,
      contractSignedAt,
      startDate: day(raw.startDate, 'Start date'),
      notes: text(raw.notes, 'Notes', 1000) || undefined,
   }
}

/** What the candidate hears about: push only. */
export const NOTIFIED_STAGES: Stage[] = ['SHORTLISTED', 'INTERVIEWED', 'SELECTED', 'OFFER_SENT', 'HIRED', 'NOT_RETAINED']

/**
 * One move by the office on an application: checked against STAGE_TRANSITIONS
 * and its own needs, then applied to `app` (not saved). The candidate's own
 * withdrawal comes through here too, as `byCandidate`. Returns whether the
 * candidate is told.
 */
export const applyStageMove = (app: any, body: StageInput, actor: string, now = new Date(), byCandidate = false) => {
   const to = String(body?.to ?? '') as Stage
   const from = app.stage as Stage
   if (!(STAGE_TRANSITIONS[from] ?? []).includes(to) || (byCandidate && to !== STAGE.WITHDRAWN)) {
      throw new AppError(`Cannot move an application from ${from} to ${to || 'nothing'}`, 400, 'TRANSITION_NOT_ALLOWED')
   }
   const reason = cleanText(body?.reason, 500) || undefined
   let detail: string | undefined = reason

   switch (to) {
      case STAGE.SHORTLISTED:
         app.shortlistedAt ??= now
         break
      case STAGE.INVITED:
      case STAGE.INTERVIEWED:
         if (to === STAGE.INVITED) app.invitedAt = now
         if (body.interviewAt) {
            const at = parseWallClock(body.interviewAt) ?? parseDay(String(body.interviewAt))
            if (!at) throw bad('Interview: give a date and time as YYYY-MM-DDTHH:MM', 'INVALID_DATE')
            app.interviewAt = at
         }
         break
      case STAGE.OFFER_SENT: {
         const compensation = money(body.offer?.compensation, 'Offer compensation')
         const period = oneOf(body.offer?.period, 'Offer period', PAY_PERIODS)!
         app.offer = { compensation, period, sentAt: now, note: text(body.offer?.note, 'Offer note', 1000) || undefined }
         detail = `${compensation.CDF} FC / ${period}`
         break
      }
      case STAGE.OFFER_ACCEPTED:
      case STAGE.OFFER_DECLINED:
         app.offerAnswer = {
            accepted: to === STAGE.OFFER_ACCEPTED,
            at: day(body.offerAnswer?.at, 'Answered on') ?? now,
            note: text(body.offerAnswer?.note, 'Note', 1000) || undefined,
         }
         detail = app.offerAnswer.note
         break
      case STAGE.HIRED:
         app.placement = parsePlacement(body.placement)
         break
      case STAGE.WITHDRAWN:
         if (!byCandidate && !reason) throw bad('Give the reason the candidate withdrew', 'REASON_REQUIRED')
         app.closedReason = reason
         break
      case STAGE.NOT_RETAINED:
         app.closedReason = reason
         break
   }

   app.stage = to
   app.timeline.push({ at: now, event: to, detail, actor })
   return { notify: NOTIFIED_STAGES.includes(to) }
}

/** The score and comment of an evaluation; throws when either is wrong. */
export const parseEvaluation = (b: any) => {
   const score = Number(b?.score)
   if (b?.score === '' || b?.score === null || !Number.isInteger(score) || score < 0 || score > 100) {
      throw bad('The score is a whole number from 0 to 100', 'INVALID_SCORE')
   }
   const comment = cleanText(b?.comment, 2001)
   if (comment.length < 3) throw bad('Write a comment (3 characters at least)', 'COMMENT_REQUIRED')
   if (comment.length > 2000) throw bad('The comment is limited to 2000 characters', 'FIELD_TOO_LONG')
   return { score, comment }
}

/** One evaluation per evaluator, replaced when they score again. */
export const upsertEvaluation = (
   app: any,
   by: { kind: 'RECRUITER' | 'OFFICE'; recruiter?: unknown; adminEmail?: string; name: string },
   input: { score: number; comment: string },
   now = new Date()
) => {
   const mine = (e: any) =>
      e.by?.kind === by.kind &&
      (by.kind === 'RECRUITER' ? String(e.by.recruiter) === String(by.recruiter) : e.by.adminEmail === by.adminEmail)
   const existing = app.evaluations.find(mine)
   if (existing) Object.assign(existing, { ...input, at: now, by })
   else app.evaluations.push({ by, ...input, at: now })
   app.timeline.push({ at: now, event: 'EVALUATED', detail: `${input.score}/100`, actor: by.name })
}

/** A recruiter scores only on their company's postings, and only these stages. */
export const checkRecruiterMayEvaluate = (app: any, posting: any, recruiter: any) => {
   if (String(posting.company?._id ?? posting.company) !== String(recruiter.company?._id ?? recruiter.company)) {
      throw new AppError('Posting not found', 404, 'NOT_FOUND')
   }
   if (!EVALUABLE_STAGES.includes(app.stage)) {
      throw new AppError('This candidate cannot be scored at this stage', 409, 'NOT_EVALUABLE')
   }
}

/** Recruiters see an application once the office shortlisted it, whatever came after. */
export const recruiterSees = (app: { shortlistedAt?: Date | null }) => Boolean(app.shortlistedAt)
export const RECRUITER_VISIBLE = { shortlistedAt: { $ne: null } }

export const candidateStatus = (stage: string) => CANDIDATE_STATUS[stage as Stage] ?? 'RECEIVED'

/** The candidate's step line: their words for each stage reached, a repeat folded into the first. */
export const candidateTimeline = (app: any) => {
   const out: { status: string; at: Date }[] = []
   for (const t of app.timeline ?? []) {
      if (!(t.event in CANDIDATE_STATUS)) continue
      const status = candidateStatus(t.event)
      if (out[out.length - 1]?.status !== status) out.push({ status, at: t.at })
   }
   return out
}

export const averageScore = (evaluations: { score: number }[] = []) =>
   evaluations.length ? Math.round(evaluations.reduce((s, e) => s + e.score, 0) / evaluations.length) : null

/** How many applications sit at each stage: every stage named, 0 included. */
export const stageCounts = (apps: { stage: string }[]) => {
   const out: Record<string, number> = Object.fromEntries(Object.values(STAGE).map((s) => [s, 0]))
   for (const a of apps) out[a.stage] = (out[a.stage] ?? 0) + 1
   return out
}

/** A placement's commission in francs: the amount, or the percentage of the compensation. */
export const commissionFrancs = (placement: any) => {
   const c = placement?.commission
   if (!c) return 0
   if (c.mode === 'AMOUNT') return c.amount?.CDF ?? 0
   return Math.round(((placement.compensation?.CDF ?? 0) * (c.percent ?? 0)) / 100)
}

// ------------------------------------------------------------------ counts

const emptyCounts = () => ({ applications: 0, inEvaluation: 0, selected: 0, hired: 0 })

/**
 * Per posting: every application, those in evaluation (SHORTLISTED, INVITED,
 * INTERVIEWED), those selected or in negotiation (SELECTED, OFFER_SENT,
 * OFFER_ACCEPTED), and the hires. `extra` narrows what is counted (a
 * recruiter counts only what they can see).
 */
export const postingCounts = async (ids: unknown[], extra: Record<string, unknown> = {}) => {
   const rows = ids.length
      ? await JobApplication.aggregate([
           { $match: { posting: { $in: ids }, ...extra } },
           { $group: { _id: { posting: '$posting', stage: '$stage' }, n: { $sum: 1 } } },
        ])
      : []
   const out = new Map<string, ReturnType<typeof emptyCounts>>(ids.map((id) => [String(id), emptyCounts()]))
   for (const r of rows) {
      const c = out.get(String(r._id.posting)) ?? emptyCounts()
      c.applications += r.n
      if (IN_EVALUATION_STAGES.includes(r._id.stage)) c.inEvaluation += r.n
      if (IN_NEGOTIATION_STAGES.includes(r._id.stage)) c.selected += r.n
      if (r._id.stage === STAGE.HIRED) c.hired += r.n
      out.set(String(r._id.posting), c)
   }
   return out
}

// ------------------------------------------------------------------- files

/**
 * The files of an upload (`files`) and, per file, its kind and title: `kinds`
 * and `titles` as JSON lists in file order, or one `kind` / `title` for all.
 * A blank title is the file's name.
 */
export const documentUploadOf = (req: { files?: unknown; body?: any }) => {
   const files = (req.files as Express.Multer.File[] | undefined) ?? []
   if (!files.length) throw bad('Choose a file to send', 'FILE_REQUIRED')
   if (files.length > MAX_VISA_FILES) throw bad(`Send at most ${MAX_VISA_FILES} files at a time`, 'UPLOAD_REFUSED')
   const listOf = (field: string, single: string) => {
      const raw = req.body?.[field]
      if (raw === undefined || raw === '') return files.map(() => req.body?.[single])
      try {
         const v = JSON.parse(String(raw))
         if (Array.isArray(v) && v.length === files.length) return v
      } catch {
         // refused below
      }
      throw bad(`${field} must be a JSON list, one entry per file, in order`, 'INVALID_KINDS')
   }
   const kinds = listOf('kinds', 'kind')
   if (kinds.some((k) => !(CANDIDATE_DOCUMENT_KINDS as readonly unknown[]).includes(k))) {
      throw bad(`kinds: one of ${CANDIDATE_DOCUMENT_KINDS.join(', ')} per file`, 'INVALID_KINDS')
   }
   const titles = listOf('titles', 'title').map((t, i) =>
      text(t, 'Title', 120) || String(files[i].originalname || '').replace(/\.[^.]*$/, '').slice(0, 120) || String(kinds[i])
   )
   return { files, kinds: kinds as string[], titles }
}

/** Sniffed, stored privately under candidates/<profileId>, added to the profile (saved). At most 20 per profile. */
export const addProfileDocuments = async (profile: any, upload: ReturnType<typeof documentUploadOf>, uploadedBy: string) => {
   if (profile.documents.length + upload.files.length > MAX_CANDIDATE_DOCUMENTS) {
      throw new AppError(`A profile holds ${MAX_CANDIDATE_DOCUMENTS} files at most. Remove one first.`, 409, 'TOO_MANY_DOCUMENTS')
   }
   const sniffed = sniffAll(upload.files).map((f, i) => ({ ...f, kind: upload.kinds[i] }))
   const stored = await storeVisaFiles(String(profile._id), sniffed, uploadedBy, `candidates/${profile._id}`)
   try {
      stored.forEach((d, i) => profile.documents.push({ ...d, title: upload.titles[i] }))
      await profile.save()
   } catch (err) {
      await removeStored(stored.map((d) => d.storageKey))
      throw err
   }
   return stored.length
}

/** A file taken off a profile, and out of storage. */
export const removeProfileDocument = async (profile: any, docId: string) => {
   const doc = profile.documents.find((d: any) => String(d._id) === String(docId))
   if (!doc) throw new AppError('Document not found', 404, 'NOT_FOUND')
   const key = doc.storageKey
   profile.documents.pull(doc._id)
   await profile.save()
   await removeStored([key])
   return doc
}
