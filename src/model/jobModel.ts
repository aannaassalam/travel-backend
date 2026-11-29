import mongoose, { Document, Schema, Types } from 'mongoose'
import { Localized, localizedField, Money, moneyField } from './shared.schema'

/**
 * Recruitment, "Job Posting" (2026-11-27). The office runs the process; the
 * website and the app are where candidates apply and recruiters score.
 *
 *   CompanyType, JobCategory   the office's lists
 *   Recruiter                  a customer linked to a partner company, approved by the office
 *   CandidateProfile           a customer's profile, or one the office registered
 *   JobPosting                 a job at a partner company, moved through POSTING_TRANSITIONS
 *   JobApplication             one candidate on one posting: the pipeline unit (STAGE_TRANSITIONS)
 *
 * Recruiters never see a candidate's contacts or references: the office stays
 * the go-between (dto/public/jobs.dto presentRecruiterCandidate).
 */

export const RECRUITER_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'REVOKED'] as const
export type RecruiterStatus = (typeof RECRUITER_STATUSES)[number]

/** Lowest first: "at least" compares positions in this list. */
export const EDUCATION_LEVELS = ['PRIMARY', 'SECONDARY', 'VOCATIONAL', 'BAC3', 'BAC5', 'DOCTORATE'] as const
export type EducationLevel = (typeof EDUCATION_LEVELS)[number]

export const CANDIDATE_DOCUMENT_KINDS = ['DIPLOMA', 'ACADEMIC_CERTIFICATE', 'SERVICE_CERTIFICATE', 'CV', 'ID', 'OTHER'] as const
export type CandidateDocumentKind = (typeof CANDIDATE_DOCUMENT_KINDS)[number]
/** What a recruiter may open: CV, ID and OTHER often carry contact details. */
export const RECRUITER_DOCUMENT_KINDS: CandidateDocumentKind[] = ['DIPLOMA', 'ACADEMIC_CERTIFICATE', 'SERVICE_CERTIFICATE']
export const MAX_CANDIDATE_DOCUMENTS = 20

export const EMPLOYMENT_STATUSES = ['UNEMPLOYED', 'EMPLOYED'] as const
export const CONTRACT_TYPES = ['PERMANENT', 'TEMPORARY'] as const
export const PAY_PERIODS = ['MONTH', 'YEAR', 'DAY', 'HOUR', 'PROJECT'] as const
export const COMMISSION_MODES = ['PERCENT', 'AMOUNT'] as const
export const COMMISSION_SCHEDULES = [
   'MONTHLY',
   'QUARTERLY',
   'ANNUAL',
   'PERFORMANCE',
   'PROJECT_DELIVERY',
   'ONE_TIME_BEFORE_SIGNING',
] as const

// ---------------------------------------------------------------- postings

export const POSTING_STATUS = {
   PENDING_APPROVAL: 'PENDING_APPROVAL',
   REJECTED: 'REJECTED',
   OPEN: 'OPEN',
   CLOSED: 'CLOSED',
   FILLED: 'FILLED',
   CANCELLED: 'CANCELLED',
} as const
export type PostingStatus = (typeof POSTING_STATUS)[keyof typeof POSTING_STATUS]

/** Every move the office may make on a posting (REJECTED → PENDING_APPROVAL is the recruiter's resubmit). */
export const POSTING_TRANSITIONS: Record<PostingStatus, PostingStatus[]> = {
   PENDING_APPROVAL: ['OPEN', 'REJECTED'],
   REJECTED: [],
   OPEN: ['CLOSED', 'CANCELLED'],
   CLOSED: ['OPEN', 'FILLED', 'CANCELLED'],
   FILLED: [],
   CANCELLED: [],
}
/** A recruiter edits only these; an edit sends it back for approval. */
export const RECRUITER_EDITABLE_POSTING: PostingStatus[] = ['PENDING_APPROVAL', 'REJECTED']
/** The office edits anything but these. */
export const LOCKED_POSTING: PostingStatus[] = ['FILLED', 'CANCELLED']

// ------------------------------------------------------------ applications

export const STAGE = {
   APPLIED: 'APPLIED',
   SHORTLISTED: 'SHORTLISTED',
   INVITED: 'INVITED',
   INTERVIEWED: 'INTERVIEWED',
   SELECTED: 'SELECTED',
   OFFER_SENT: 'OFFER_SENT',
   OFFER_ACCEPTED: 'OFFER_ACCEPTED',
   HIRED: 'HIRED',
   NOT_RETAINED: 'NOT_RETAINED',
   OFFER_DECLINED: 'OFFER_DECLINED',
   WITHDRAWN: 'WITHDRAWN',
} as const
export type Stage = (typeof STAGE)[keyof typeof STAGE]
export const STAGES = Object.values(STAGE)

/** Stages a withdrawal is still possible from: every open one before HIRED. */
export const WITHDRAWABLE_STAGES: Stage[] = ['APPLIED', 'SHORTLISTED', 'INVITED', 'INTERVIEWED', 'SELECTED', 'OFFER_SENT', 'OFFER_ACCEPTED']
export const CLOSING_STAGES: Stage[] = ['NOT_RETAINED', 'OFFER_DECLINED', 'WITHDRAWN']

/** The office's allow-list (services/jobs.service applyStageMove). */
export const STAGE_TRANSITIONS: Record<Stage, Stage[]> = {
   APPLIED: ['SHORTLISTED', 'NOT_RETAINED', 'WITHDRAWN'],
   SHORTLISTED: ['INVITED', 'NOT_RETAINED', 'WITHDRAWN'],
   INVITED: ['INTERVIEWED', 'NOT_RETAINED', 'WITHDRAWN'],
   INTERVIEWED: ['SELECTED', 'NOT_RETAINED', 'WITHDRAWN'],
   SELECTED: ['OFFER_SENT', 'NOT_RETAINED', 'WITHDRAWN'],
   OFFER_SENT: ['OFFER_ACCEPTED', 'OFFER_DECLINED', 'WITHDRAWN'],
   OFFER_ACCEPTED: ['HIRED', 'WITHDRAWN'],
   HIRED: [],
   NOT_RETAINED: [],
   OFFER_DECLINED: [],
   WITHDRAWN: [],
}

/** Where a recruiter may score. */
export const EVALUABLE_STAGES: Stage[] = ['SHORTLISTED', 'INVITED', 'INTERVIEWED', 'SELECTED']
/** The statistics' and the counts' definitions. */
export const IN_EVALUATION_STAGES: Stage[] = ['SHORTLISTED', 'INVITED', 'INTERVIEWED']
export const IN_NEGOTIATION_STAGES: Stage[] = ['SELECTED', 'OFFER_SENT', 'OFFER_ACCEPTED']

/** What the candidate sees: never the office's stage names. */
export const CANDIDATE_STATUS: Record<Stage, string> = {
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
}

/** A nested record, absent until set. */
const record = (fields: Record<string, unknown>) => ({ type: new Schema(fields, { _id: false }), default: undefined })
const timelineField = () => ({
   type: [
      new Schema(
         { at: { type: Date, default: Date.now }, event: { type: String, required: true }, detail: String, actor: String },
         { _id: true }
      ),
   ],
   default: [],
})

// ------------------------------------------------------------------ lists

export interface IJobList extends Document {
   _id: Types.ObjectId
   name: Localized
   description: Localized
   sortOrder: number
   isActive: boolean
}

const listSchema = (withDescription: boolean) =>
   new Schema<IJobList>(
      {
         name: localizedField({ required: true }),
         ...(withDescription ? { description: localizedField() } : {}),
         sortOrder: { type: Number, default: 0 },
         isActive: { type: Boolean, default: true },
      },
      { timestamps: true, optimisticConcurrency: true }
   )

export const CompanyType = mongoose.model<IJobList>('CompanyType', listSchema(false), 'companytypes')
export const JobCategory = mongoose.model<IJobList>('JobCategory', listSchema(true), 'jobcategories')

// -------------------------------------------------------------- recruiter

export interface IRecruiter extends Document {
   _id: Types.ObjectId
   customer: Types.ObjectId
   company: Types.ObjectId
   position: string
   status: RecruiterStatus
   note?: string
   decision?: { at: Date; by: string; reason?: string }
   createdAt: Date
   updatedAt: Date
}

const recruiterSchema = new Schema<IRecruiter>(
   {
      customer: { type: Schema.Types.ObjectId, ref: 'PlatformCustomer', required: true, unique: true },
      company: { type: Schema.Types.ObjectId, ref: 'Partner', required: true, index: true },
      position: { type: String, required: true, maxlength: 120 },
      status: { type: String, enum: RECRUITER_STATUSES, default: 'PENDING', index: true },
      note: { type: String, maxlength: 500 },
      decision: record({ at: Date, by: String, reason: String }),
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const Recruiter = mongoose.model<IRecruiter>('Recruiter', recruiterSchema, 'recruiters')

// ------------------------------------------------------ candidate profile

export interface ICandidateDocument {
   _id: Types.ObjectId
   kind: CandidateDocumentKind
   title: string
   fileName: string
   storageKey: string
   mimeType: string
   size: number
   uploadedAt: Date
   /** 'CUSTOMER', or the office member's e-mail. */
   uploadedBy: string
}

export interface ICandidateProfile extends Document {
   _id: Types.ObjectId
   customer?: Types.ObjectId
   createdBy: 'CUSTOMER' | 'OFFICE'
   firstName: string
   lastName: string
   /** CONTACT: never sent to recruiters. E.164, as customer phones. */
   phone: string
   email?: string
   title: string
   categories: Types.ObjectId[]
   educationLevel?: EducationLevel
   qualifications: string
   education: { _id: Types.ObjectId; degree: string; field: string; institution: string; year?: number }[]
   experience: {
      _id: Types.ObjectId
      jobTitle: string
      employer: string
      from: string
      to?: string
      current: boolean
      description: string
   }[]
   yearsOfExperience: number
   /** CONTACT DATA: never sent to recruiters. */
   references: { _id: Types.ObjectId; name: string; relationship: string; phone: string; email?: string }[]
   languages: { language: string; speaking: number; writing: number }[]
   country: string
   city: string
   availability: { permanent: boolean; temporary: boolean; from?: Date; notes?: string }
   employmentStatus: 'UNEMPLOYED' | 'EMPLOYED'
   isActive: boolean
   documents: Types.DocumentArray<ICandidateDocument & Types.Subdocument>
   blacklist: Types.DocumentArray<{ _id: Types.ObjectId; company: Types.ObjectId; reason: string; at: Date; by: string } & Types.Subdocument>
   internalNotes: string
   createdAt: Date
   updatedAt: Date
}

const candidateProfileSchema = new Schema<ICandidateProfile>(
   {
      customer: { type: Schema.Types.ObjectId, ref: 'PlatformCustomer', unique: true, sparse: true },
      createdBy: { type: String, enum: ['CUSTOMER', 'OFFICE'], required: true },
      firstName: { type: String, default: '', maxlength: 80 },
      lastName: { type: String, default: '', maxlength: 80 },
      phone: { type: String, required: true, index: true },
      email: String,
      title: { type: String, default: '', maxlength: 120 },
      categories: { type: [{ type: Schema.Types.ObjectId, ref: 'JobCategory' }], default: [], index: true },
      educationLevel: { type: String, enum: EDUCATION_LEVELS },
      qualifications: { type: String, default: '', maxlength: 2000 },
      education: {
         type: [new Schema({ degree: String, field: String, institution: String, year: Number }, { _id: true })],
         default: [],
      },
      experience: {
         type: [
            new Schema(
               { jobTitle: String, employer: String, from: String, to: String, current: Boolean, description: String },
               { _id: true }
            ),
         ],
         default: [],
      },
      yearsOfExperience: { type: Number, default: 0, min: 0, max: 60 },
      references: {
         type: [new Schema({ name: String, relationship: String, phone: String, email: String }, { _id: true })],
         default: [],
      },
      languages: {
         type: [new Schema({ language: String, speaking: Number, writing: Number }, { _id: false })],
         default: [],
      },
      country: { type: String, default: 'CD' },
      city: { type: String, default: '' },
      availability: {
         permanent: { type: Boolean, default: false },
         temporary: { type: Boolean, default: false },
         from: Date,
         notes: String,
      },
      employmentStatus: { type: String, enum: EMPLOYMENT_STATUSES, default: 'UNEMPLOYED', index: true },
      isActive: { type: Boolean, default: true, index: true },
      documents: {
         type: [
            new Schema(
               {
                  kind: { type: String, enum: CANDIDATE_DOCUMENT_KINDS, required: true },
                  title: String,
                  fileName: String,
                  storageKey: { type: String, required: true },
                  mimeType: String,
                  size: Number,
                  uploadedAt: { type: Date, default: Date.now },
                  uploadedBy: String,
               },
               { _id: true }
            ),
         ],
         default: [],
      },
      blacklist: {
         type: [
            new Schema(
               { company: { type: Schema.Types.ObjectId, ref: 'Partner', required: true }, reason: String, at: Date, by: String },
               { _id: true }
            ),
         ],
         default: [],
      },
      internalNotes: { type: String, default: '' },
   },
   { timestamps: true, optimisticConcurrency: true }
)

export const CandidateProfile = mongoose.model<ICandidateProfile>('CandidateProfile', candidateProfileSchema, 'candidateprofiles')

// ---------------------------------------------------------------- posting

export interface IJobPosting extends Document {
   _id: Types.ObjectId
   /** "JOB-YYMM-NNNN". */
   reference: string
   company: Types.ObjectId
   companyName: string
   companyType: Localized
   showCompanyName: boolean
   category: Types.ObjectId
   title: string
   description: string
   requirements: string
   city: string
   country: string
   contractType: (typeof CONTRACT_TYPES)[number]
   positions: number
   minEducation?: EducationLevel
   minExperienceYears?: number
   languages: string[]
   closesAt?: Date
   salaryText?: string
   status: PostingStatus
   createdBy: { kind: 'OFFICE' | 'RECRUITER'; recruiter?: Types.ObjectId; customer?: Types.ObjectId; adminEmail?: string }
   rejection?: { reason: string; at: Date; by: string }
   publishedAt?: Date
   closedAt?: Date
   filledAt?: Date
   cancellation?: { reason: string; at: Date; by: string }
   /** The last JOB_CANDIDATES_TO_EVALUATE: one per posting per hour. */
   evaluateNotifiedAt?: Date
   timeline: { _id?: Types.ObjectId; at: Date; event: string; detail?: string; actor?: string }[]
   internalNotes: string
   createdAt: Date
   updatedAt: Date
}

const jobPostingSchema = new Schema<IJobPosting>(
   {
      reference: { type: String, required: true, unique: true },
      company: { type: Schema.Types.ObjectId, ref: 'Partner', required: true, index: true },
      companyName: { type: String, default: '' },
      companyType: { type: Schema.Types.Mixed, default: {} },
      showCompanyName: { type: Boolean, default: false },
      category: { type: Schema.Types.ObjectId, ref: 'JobCategory', required: true, index: true },
      title: { type: String, required: true, maxlength: 120 },
      description: { type: String, default: '', maxlength: 5000 },
      requirements: { type: String, default: '', maxlength: 3000 },
      city: { type: String, default: '' },
      country: { type: String, default: 'CD' },
      contractType: { type: String, enum: CONTRACT_TYPES, required: true },
      positions: { type: Number, required: true, min: 1, max: 500 },
      minEducation: { type: String, enum: EDUCATION_LEVELS },
      minExperienceYears: { type: Number, min: 0, max: 60 },
      languages: { type: [String], default: [] },
      closesAt: Date,
      salaryText: String,
      status: { type: String, enum: Object.values(POSTING_STATUS), required: true, index: true },
      createdBy: record({
         kind: { type: String, enum: ['OFFICE', 'RECRUITER'] },
         recruiter: { type: Schema.Types.ObjectId, ref: 'Recruiter' },
         customer: { type: Schema.Types.ObjectId, ref: 'PlatformCustomer' },
         adminEmail: String,
      }),
      rejection: record({ reason: String, at: Date, by: String }),
      publishedAt: Date,
      closedAt: Date,
      filledAt: Date,
      cancellation: record({ reason: String, at: Date, by: String }),
      evaluateNotifiedAt: Date,
      timeline: timelineField(),
      internalNotes: { type: String, default: '' },
   },
   { timestamps: true, optimisticConcurrency: true }
)

jobPostingSchema.index({ status: 1, publishedAt: -1 })

export const JobPosting = mongoose.model<IJobPosting>('JobPosting', jobPostingSchema, 'jobpostings')

// ------------------------------------------------------------ application

export interface IEvaluation {
   _id: Types.ObjectId
   by: { kind: 'RECRUITER' | 'OFFICE'; recruiter?: Types.ObjectId; adminEmail?: string; name: string }
   score: number
   comment: string
   at: Date
}

export interface IPlacement {
   compensation: Money
   period: string
   commission: { mode: 'PERCENT' | 'AMOUNT'; percent?: number; amount?: Money }
   commissionSchedule: string
   contractSignedAt: Date
   startDate?: Date
   notes?: string
}

export interface IJobApplication extends Document {
   _id: Types.ObjectId
   posting: Types.ObjectId
   candidate: Types.ObjectId
   /** Kept for the reports when the profile is deleted. */
   candidateName: string
   idempotencyKey?: string
   source: 'APPLIED' | 'OFFICE'
   coverNote?: string
   stage: Stage
   /** Set on reaching SHORTLISTED: what makes it visible to recruiters, even once closed. */
   shortlistedAt?: Date
   invitedAt?: Date
   interviewAt?: Date
   evaluations: Types.DocumentArray<IEvaluation & Types.Subdocument>
   offer?: { compensation: Money; period: string; sentAt: Date; note?: string }
   offerAnswer?: { accepted: boolean; at: Date; note?: string }
   placement?: IPlacement
   closedReason?: string
   timeline: { _id?: Types.ObjectId; at: Date; event: string; detail?: string; actor?: string }[]
   createdAt: Date
   updatedAt: Date
}

const jobApplicationSchema = new Schema<IJobApplication>(
   {
      posting: { type: Schema.Types.ObjectId, ref: 'JobPosting', required: true, index: true },
      candidate: { type: Schema.Types.ObjectId, ref: 'CandidateProfile', required: true, index: true },
      candidateName: { type: String, default: '' },
      idempotencyKey: { type: String, unique: true, sparse: true },
      source: { type: String, enum: ['APPLIED', 'OFFICE'], required: true },
      coverNote: { type: String, maxlength: 1000 },
      stage: { type: String, enum: STAGES, required: true, index: true },
      shortlistedAt: Date,
      invitedAt: Date,
      interviewAt: Date,
      evaluations: {
         type: [
            new Schema(
               {
                  by: record({
                     kind: { type: String, enum: ['RECRUITER', 'OFFICE'] },
                     recruiter: { type: Schema.Types.ObjectId, ref: 'Recruiter' },
                     adminEmail: String,
                     name: String,
                  }),
                  score: { type: Number, min: 0, max: 100 },
                  comment: String,
                  at: Date,
               },
               { _id: true }
            ),
         ],
         default: [],
      },
      offer: record({ compensation: moneyField(), period: { type: String, enum: PAY_PERIODS }, sentAt: Date, note: String }),
      offerAnswer: record({ accepted: Boolean, at: Date, note: String }),
      placement: record({
         compensation: moneyField(),
         period: { type: String, enum: PAY_PERIODS },
         commission: new Schema(
            { mode: { type: String, enum: COMMISSION_MODES }, percent: Number, amount: moneyField() },
            { _id: false }
         ),
         commissionSchedule: { type: String, enum: COMMISSION_SCHEDULES },
         contractSignedAt: Date,
         startDate: Date,
         notes: String,
      }),
      closedReason: { type: String, maxlength: 500 },
      timeline: timelineField(),
   },
   { timestamps: true, optimisticConcurrency: true }
)

jobApplicationSchema.index({ posting: 1, candidate: 1 }, { unique: true })

export const JobApplication = mongoose.model<IJobApplication>('JobApplication', jobApplicationSchema, 'jobapplications')
