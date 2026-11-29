import express from 'express'
import rateLimit from 'express-rate-limit'

import * as jobs from '../../controllers/public/jobsController'
import { protectCustomer } from '../../middleware/customerAuth'
import { visaDocumentsUpload, visaUploadErrors } from '../../services/visa.service'
import { ourOrigin } from './visaRouter'

/**
 * Recruitment, public: the postings (no sign-in), the candidate's profile and
 * applications, and the approved recruiter's space. Mounted at the root of
 * /api/v1. Uploads reuse the E-Visa module's multer: memory only, 10 MB and
 * 5 files per request, each sniffed before anything is stored.
 */
const router = express.Router()

/** Public lists: an office change reaches visitors within the minute. */
const cacheable: express.RequestHandler = (_req, res, next) => {
   res.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=30')
   next()
}

// §8: never cache an authenticated response.
const privateOnly: express.RequestHandler = (_req, res, next) => {
   res.set('Cache-Control', 'private, no-store, max-age=0')
   next()
}

/** Applying, uploading and posting: limited as checkout is. */
const writeLimiter = rateLimit({
   max: 20,
   windowMs: 60 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many attempts, please try again later' },
})

const searchLimiter = rateLimit({
   max: 120,
   windowMs: 15 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many requests' },
})

// --- No sign-in: the fixed paths before /jobs/:reference ---------------------
router.get('/jobs/meta', cacheable, jobs.getJobsMeta)
router.get('/jobs/companies', cacheable, jobs.listJobCompanies)
router.get('/jobs', searchLimiter, cacheable, jobs.listJobs)
router.get('/jobs/:reference', cacheable, jobs.getJob)

// --- The candidate --------------------------------------------------------------
const signedIn = [privateOnly, protectCustomer]
/** A write: also refused from a form on another site (a urlencoded or multipart post needs no preflight). */
const signedWrite = [...signedIn, ourOrigin]
router.get('/me/candidate-profile', ...signedIn, jobs.getMyProfile)
router.put('/me/candidate-profile', ...signedWrite, jobs.putMyProfile)
router.delete('/me/candidate-profile', ...signedWrite, jobs.deleteMyProfile)
// Signed in before any byte of an upload is buffered.
router.post('/me/candidate-profile/documents', writeLimiter, ...signedWrite, visaDocumentsUpload, visaUploadErrors, jobs.addMyDocuments)
router.delete('/me/candidate-profile/documents/:docId', ...signedWrite, jobs.removeMyDocument)
router.post('/me/candidate-profile/documents/:docId/link', ...signedWrite, jobs.myDocumentLink)
router.get('/me/jobs/matching', ...signedIn, jobs.matchingJobs)
router.post('/jobs/:reference/apply', writeLimiter, ...signedWrite, jobs.applyToJob)
router.get('/me/job-applications', ...signedIn, jobs.myApplications)
router.post('/me/job-applications/:id/withdraw', ...signedWrite, jobs.withdrawMyApplication)

// --- The recruiter: the request is any customer's; the rest an approved recruiter's
router.get('/me/recruiter', ...signedIn, jobs.getMyRecruiter)
router.post('/me/recruiter', writeLimiter, ...signedWrite, jobs.requestRecruiter)
const recruiter = [...signedIn, jobs.requireRecruiter]
const recruiterWrite = [...signedWrite, jobs.requireRecruiter]
router.get('/me/recruiter/postings', ...recruiter, jobs.recruiterPostings)
router.post('/me/recruiter/postings', writeLimiter, ...recruiterWrite, jobs.createRecruiterPosting)
router.get('/me/recruiter/postings/:reference', ...recruiter, jobs.getRecruiterPosting)
router.put('/me/recruiter/postings/:reference', ...recruiterWrite, jobs.updateRecruiterPosting)
router.get('/me/recruiter/postings/:reference/report', ...recruiter, jobs.recruiterReport)
router.put('/me/recruiter/postings/:reference/candidates/:applicationId/evaluation', ...recruiterWrite, jobs.evaluateCandidate)
router.post(
   '/me/recruiter/postings/:reference/candidates/:applicationId/documents/:docId/link',
   ...recruiter,
   jobs.recruiterDocumentLink
)

export default router
