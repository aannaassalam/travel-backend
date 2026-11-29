import { POSTING_TRANSITIONS, STAGE_TRANSITIONS } from '../../model/jobModel'
import { everyLocale, toLocalized } from '../../model/shared.schema'
import { averageScore } from '../../services/jobs.service'

/**
 * Recruitment, admin surface: written here, never shared with the public DTOs
 * (§14.3). The office sees contacts, references, scores and commission; still
 * never a storage key: files open through their own link.
 */

const day = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : undefined)
const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : undefined)
const named = (v: any) => (v?._id ? { id: String(v._id), name: toLocalized(v.name) } : v ? { id: String(v) } : null)
const fullName = (c: any) => [c?.firstName, c?.lastName].filter(Boolean).join(' ')
const money = (m: any) => (m ? { CDF: m.CDF ?? 0 } : undefined)

/** A category or a company type. */
export const presentJobListEntry = (d: any, usage = 0) => ({
   id: String(d._id),
   name: everyLocale(d.name),
   ...(d.description !== undefined ? { description: everyLocale(d.description) } : {}),
   sortOrder: d.sortOrder ?? 0,
   isActive: d.isActive !== false,
   usage,
   version: d.__v,
})

const timelineOut = (t: any[] = []) => t.map((e) => ({ at: iso(e.at), event: e.event, detail: e.detail || undefined, actor: e.actor || undefined }))

// -------------------------------------------------------------- recruiters

export const presentAdminRecruiter = (r: any) => ({
   id: String(r._id),
   status: r.status,
   customer: r.customer?._id
      ? { id: String(r.customer._id), name: fullName(r.customer), phone: r.customer.phone, email: r.customer.email || undefined }
      : { id: r.customer ? String(r.customer) : undefined },
   company: r.company?._id ? { id: String(r.company._id), name: r.company.name } : { id: r.company ? String(r.company) : undefined },
   position: r.position,
   note: r.note || undefined,
   createdAt: iso(r.createdAt),
   decision: r.decision ? { at: iso(r.decision.at), by: r.decision.by, reason: r.decision.reason || undefined } : undefined,
})

// ---------------------------------------------------------------- postings

const createdByOut = (p: any) => {
   const c = p.createdBy ?? {}
   return {
      kind: c.kind ?? 'OFFICE',
      name: c.kind === 'RECRUITER' ? fullName(c.customer) || undefined : c.adminEmail || undefined,
      recruiterId: c.recruiter ? String(c.recruiter._id ?? c.recruiter) : undefined,
      customerId: c.customer ? String(c.customer._id ?? c.customer) : undefined,
   }
}

export const presentPostingRow = (p: any, counts?: Record<string, number>) => ({
   id: String(p._id),
   reference: p.reference,
   title: p.title,
   company: { id: String(p.company?._id ?? p.company), name: p.company?.name || p.companyName },
   category: named(p.category),
   status: p.status,
   positions: p.positions,
   counts: counts ?? { applications: 0, inEvaluation: 0, selected: 0, hired: 0 },
   createdBy: createdByOut(p),
   createdAt: iso(p.createdAt),
   closesAt: day(p.closesAt),
})

export const presentAdminPosting = (p: any, counts?: Record<string, number>) => ({
   ...presentPostingRow(p, counts),
   companyName: p.companyName,
   companyType: toLocalized(p.companyType),
   showCompanyName: Boolean(p.showCompanyName),
   description: p.description,
   requirements: p.requirements,
   city: p.city,
   country: p.country,
   contractType: p.contractType,
   minEducation: p.minEducation || undefined,
   minExperienceYears: p.minExperienceYears ?? undefined,
   languages: p.languages ?? [],
   salaryText: p.salaryText || undefined,
   rejection: p.rejection?.reason ? { reason: p.rejection.reason, at: iso(p.rejection.at), by: p.rejection.by } : undefined,
   cancellation: p.cancellation?.reason ? { reason: p.cancellation.reason, at: iso(p.cancellation.at), by: p.cancellation.by } : undefined,
   publishedAt: iso(p.publishedAt),
   closedAt: iso(p.closedAt),
   filledAt: iso(p.filledAt),
   internalNotes: p.internalNotes ?? '',
   timeline: timelineOut(p.timeline),
   nextStatuses: POSTING_TRANSITIONS[p.status as keyof typeof POSTING_TRANSITIONS] ?? [],
   updatedAt: iso(p.updatedAt),
   version: p.__v,
})

// ------------------------------------------------------------ applications

const evaluationOut = (e: any) => ({
   id: String(e._id),
   by: { kind: e.by?.kind, name: e.by?.name, adminEmail: e.by?.adminEmail || undefined, recruiterId: e.by?.recruiter ? String(e.by.recruiter) : undefined },
   score: e.score,
   comment: e.comment,
   at: iso(e.at),
})

export const placementOut = (pl: any) =>
   pl
      ? {
           compensation: money(pl.compensation),
           period: pl.period,
           commission: pl.commission
              ? { mode: pl.commission.mode, percent: pl.commission.percent ?? undefined, amount: pl.commission.mode === 'AMOUNT' ? money(pl.commission.amount) : undefined }
              : undefined,
           commissionSchedule: pl.commissionSchedule,
           contractSignedAt: day(pl.contractSignedAt),
           startDate: day(pl.startDate),
           notes: pl.notes || undefined,
        }
      : undefined

export const offerOut = (o: any) => (o ? { compensation: money(o.compensation), period: o.period, sentAt: iso(o.sentAt), note: o.note || undefined } : undefined)
export const offerAnswerOut = (o: any) => (o ? { accepted: Boolean(o.accepted), at: iso(o.at), note: o.note || undefined } : undefined)

/** One application on the posting page; `companyId` flags a blacklist by the posting's company. */
export const presentAdminApplication = (a: any, companyId?: string) => {
   const c = a.candidate?._id ? a.candidate : null
   return {
      id: String(a._id),
      stage: a.stage,
      source: a.source,
      candidateName: a.candidateName,
      candidate: c
         ? {
              id: String(c._id),
              name: fullName(c) || a.candidateName,
              phone: c.phone,
              title: c.title,
              educationLevel: c.educationLevel || undefined,
              city: c.city,
              yearsOfExperience: c.yearsOfExperience ?? 0,
              blacklistedByThisCompany: Boolean(companyId && (c.blacklist ?? []).some((b: any) => String(b.company) === companyId)),
           }
         : null,
      coverNote: a.coverNote || undefined,
      evaluations: (a.evaluations ?? []).map(evaluationOut),
      averageScore: averageScore(a.evaluations),
      offer: offerOut(a.offer),
      offerAnswer: offerAnswerOut(a.offerAnswer),
      placement: placementOut(a.placement),
      interviewAt: iso(a.interviewAt),
      invitedAt: iso(a.invitedAt),
      closedReason: a.closedReason || undefined,
      timeline: timelineOut(a.timeline),
      nextStages: STAGE_TRANSITIONS[a.stage as keyof typeof STAGE_TRANSITIONS] ?? [],
      createdAt: iso(a.createdAt),
      updatedAt: iso(a.updatedAt),
   }
}

// -------------------------------------------------------------- candidates

const categoriesOut = (c: any) => (c.categories ?? []).map(named)

export const presentCandidateRow = (c: any, flags: Record<string, unknown> = {}) => ({
   id: String(c._id),
   name: fullName(c),
   firstName: c.firstName,
   lastName: c.lastName,
   phone: c.phone,
   email: c.email || undefined,
   title: c.title,
   categories: categoriesOut(c),
   educationLevel: c.educationLevel || undefined,
   yearsOfExperience: c.yearsOfExperience ?? 0,
   city: c.city,
   country: c.country,
   availability: { permanent: Boolean(c.availability?.permanent), temporary: Boolean(c.availability?.temporary), from: day(c.availability?.from) },
   employmentStatus: c.employmentStatus,
   isActive: c.isActive !== false,
   blacklisted: (c.blacklist ?? []).length > 0,
   createdBy: c.createdBy,
   hasAccount: Boolean(c.customer),
   createdAt: iso(c.createdAt),
   ...flags,
})

export const presentAdminCandidate = (c: any, applications: any[] = []) => ({
   ...presentCandidateRow(c),
   customerId: c.customer ? String(c.customer._id ?? c.customer) : undefined,
   qualifications: c.qualifications,
   education: (c.education ?? []).map((e: any) => ({ id: String(e._id), degree: e.degree, field: e.field, institution: e.institution, year: e.year ?? undefined })),
   experience: (c.experience ?? []).map((e: any) => ({
      id: String(e._id),
      jobTitle: e.jobTitle,
      employer: e.employer,
      from: e.from,
      to: e.to || undefined,
      current: Boolean(e.current),
      description: e.description,
   })),
   references: (c.references ?? []).map((r: any) => ({ id: String(r._id), name: r.name, relationship: r.relationship, phone: r.phone, email: r.email || undefined })),
   languages: (c.languages ?? []).map((l: any) => ({ language: l.language, speaking: l.speaking, writing: l.writing })),
   availability: {
      permanent: Boolean(c.availability?.permanent),
      temporary: Boolean(c.availability?.temporary),
      from: day(c.availability?.from),
      notes: c.availability?.notes || undefined,
   },
   documents: (c.documents ?? []).map((d: any) => ({
      id: String(d._id),
      kind: d.kind,
      title: d.title,
      fileName: d.fileName,
      mimeType: d.mimeType,
      size: d.size,
      uploadedAt: iso(d.uploadedAt),
      uploadedBy: d.uploadedBy,
   })),
   blacklist: (c.blacklist ?? []).map((b: any) => ({
      id: String(b._id),
      company: b.company?._id ? { id: String(b.company._id), name: b.company.name } : { id: String(b.company) },
      reason: b.reason,
      at: iso(b.at),
      by: b.by,
   })),
   internalNotes: c.internalNotes ?? '',
   applications: applications.map((a) => ({
      id: String(a._id),
      posting: a.posting?._id
         ? { id: String(a.posting._id), reference: a.posting.reference, title: a.posting.title, companyName: a.posting.companyName, status: a.posting.status }
         : null,
      stage: a.stage,
      source: a.source,
      averageScore: averageScore(a.evaluations),
      createdAt: iso(a.createdAt),
   })),
   updatedAt: iso(c.updatedAt),
   version: c.__v,
})
