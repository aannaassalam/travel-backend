import { RECRUITER_DOCUMENT_KINDS, WITHDRAWABLE_STAGES } from '../../model/jobModel'
import { publicFee } from '../../model/shared.schema'
import { acceptingApplications, candidateStatus, candidateTimeline } from '../../services/jobs.service'
import { textOut } from '../../utils/clientContent'
import { FieldMap, present } from '../../utils/present'

/**
 * Recruitment, public surface: an explicit allow-list (§14.3), separate from
 * the admin one. The company behind a posting only when the office shows it;
 * never a storage key, the office's notes, the blacklist, scores to a
 * candidate, or a candidate's contacts and references to a recruiter.
 */

const day = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : undefined)
const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : undefined)
const ref = (v: any) => (v?._id ? { id: String(v._id), name: textOut(v.name) } : v ? { id: String(v) } : undefined)

// ---------------------------------------------------------------- postings

const postingFields: FieldMap<any> = {
   reference: (p) => p.reference,
   title: (p) => p.title,
   category: (p) => ref(p.category),
   companyType: (p) => ({ name: textOut(p.companyType) }),
   company: (p) => (p.showCompanyName ? { name: p.company?.name || p.companyName, logo: p.company?.logo || undefined } : undefined),
   city: (p) => p.city,
   country: (p) => p.country,
   contractType: (p) => p.contractType,
   positions: (p) => p.positions,
   description: (p) => p.description,
   requirements: (p) => p.requirements,
   minEducation: (p) => p.minEducation || undefined,
   minExperienceYears: (p) => p.minExperienceYears ?? undefined,
   languages: (p) => p.languages ?? [],
   closesAt: (p) => day(p.closesAt),
   salaryText: (p) => p.salaryText || undefined,
   publishedAt: (p) => iso(p.publishedAt),
   // Filled, cancelled: closed, as far as the public knows.
   status: (p) => (p.status === 'OPEN' ? 'OPEN' : 'CLOSED'),
   acceptingApplications: (p) => acceptingApplications(p),
}

export const presentPublicPosting = (p: any) => present(p, postingFields)!

/** A recruiter's own posting: the public fields, the real status, why it was refused, and the counts. */
export const presentRecruiterPosting = (p: any, counts?: Record<string, number>) => ({
   ...presentPublicPosting(p),
   status: p.status,
   rejection: p.rejection?.reason ? { reason: p.rejection.reason, at: iso(p.rejection.at) } : undefined,
   counts: counts ?? { applications: 0, inEvaluation: 0, selected: 0, hired: 0 },
   createdAt: iso(p.createdAt),
})

/** A partner a recruiter can ask to recruit for. */
export const presentCompanyOption = (c: any) => ({
   id: String(c._id),
   name: c.name,
   logo: c.logo || undefined,
   companyType: c.companyType?._id ? { id: String(c.companyType._id), name: textOut(c.companyType.name) } : null,
})

// --------------------------------------------------------- candidate profile

const docOut = (d: any) => ({
   id: String(d._id),
   kind: d.kind,
   title: d.title,
   fileName: d.fileName,
   mimeType: d.mimeType,
   size: d.size,
   uploadedAt: iso(d.uploadedAt),
})

/** What a recruiter may know of a candidate. Not the id, phone, e-mail, references, notes or blacklist. */
const recruiterCandidateFields: FieldMap<any> = {
   firstName: (c) => c.firstName,
   lastName: (c) => c.lastName,
   title: (c) => c.title,
   categories: (c) => (c.categories ?? []).map(ref),
   educationLevel: (c) => c.educationLevel || undefined,
   qualifications: (c) => c.qualifications,
   education: (c) =>
      (c.education ?? []).map((e: any) => ({ degree: e.degree, field: e.field, institution: e.institution, year: e.year ?? undefined })),
   experience: (c) =>
      (c.experience ?? []).map((e: any) => ({
         jobTitle: e.jobTitle,
         employer: e.employer,
         from: e.from,
         to: e.to || undefined,
         current: Boolean(e.current),
         description: e.description,
      })),
   yearsOfExperience: (c) => c.yearsOfExperience ?? 0,
   languages: (c) => (c.languages ?? []).map((l: any) => ({ language: l.language, speaking: l.speaking, writing: l.writing })),
   country: (c) => c.country,
   city: (c) => c.city,
   availability: (c) => ({
      permanent: Boolean(c.availability?.permanent),
      temporary: Boolean(c.availability?.temporary),
      from: day(c.availability?.from),
      notes: c.availability?.notes || undefined,
   }),
   documents: (c) => (c.documents ?? []).filter((d: any) => RECRUITER_DOCUMENT_KINDS.includes(d.kind)).map(docOut),
}

export const presentRecruiterCandidate = (c: any) => present(c, recruiterCandidateFields)!

/** The owner's own profile: everything they typed, their files. Not the office's notes or blacklist. */
export const presentOwnProfile = (c: any) => {
   if (!c) return null
   return {
      id: String(c._id),
      createdBy: c.createdBy,
      ...presentRecruiterCandidate(c),
      phone: c.phone,
      email: c.email || undefined,
      education: (c.education ?? []).map((e: any) => ({
         id: String(e._id),
         degree: e.degree,
         field: e.field,
         institution: e.institution,
         year: e.year ?? undefined,
      })),
      experience: (c.experience ?? []).map((e: any) => ({
         id: String(e._id),
         jobTitle: e.jobTitle,
         employer: e.employer,
         from: e.from,
         to: e.to || undefined,
         current: Boolean(e.current),
         description: e.description,
      })),
      references: (c.references ?? []).map((r: any) => ({
         id: String(r._id),
         name: r.name,
         relationship: r.relationship,
         phone: r.phone,
         email: r.email || undefined,
      })),
      employmentStatus: c.employmentStatus,
      isActive: c.isActive !== false,
      documents: (c.documents ?? []).map(docOut),
      updatedAt: iso(c.updatedAt),
   }
}

// ------------------------------------------------------------ applications

/** One of the candidate's applications, in their words: no scores, comments, commission or notes. */
export const presentMyApplication = (a: any) => {
   const status = candidateStatus(a.stage)
   const offerShown = a.offer && ['OFFER_SENT', 'OFFER_ACCEPTED', 'OFFER_DECLINED', 'HIRED'].includes(a.stage)
   return {
      id: String(a._id),
      posting: a.posting?._id ? presentPublicPosting(a.posting) : null,
      status,
      offer: offerShown
         ? { compensation: publicFee(a.offer.compensation), period: a.offer.period, sentAt: iso(a.offer.sentAt), note: a.offer.note || undefined }
         : undefined,
      coverNote: a.coverNote || undefined,
      canWithdraw: WITHDRAWABLE_STAGES.includes(a.stage),
      appliedAt: iso(a.createdAt),
      updatedAt: iso(a.updatedAt),
      timeline: candidateTimeline(a).map((t) => ({ status: t.status, at: iso(t.at) })),
   }
}

// -------------------------------------------------------------- recruiter

export const presentPublicRecruiter = (r: any) =>
   r
      ? {
           status: r.status,
           company: r.company?._id ? { id: String(r.company._id), name: r.company.name, logo: r.company.logo || undefined } : null,
           position: r.position,
           note: r.note || undefined,
           decision: r.decision ? { reason: r.decision.reason || undefined } : undefined,
           createdAt: iso(r.createdAt),
        }
      : null

/** An evaluation as a recruiter sees it: their own, with their score and comment. */
export const presentEvaluation = (e: any) => (e ? { score: e.score, comment: e.comment, at: iso(e.at), by: e.by?.name } : undefined)
