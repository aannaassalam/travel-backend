import express from 'express'

import * as jobs from '../../../controllers/admin/jobsController'
import { partnerLogosOnly } from '../../../controllers/admin/partnerController'
import { handleUploadErrors, uploadFiles, uploadMiddleware } from '../../../controllers/admin/uploadController'
import { boundPagination, requirePermission, requireStepUp } from '../../../middleware/adminAuth'
import { visaDocumentsUpload, visaUploadErrors } from '../../../services/visa.service'

/**
 * Recruitment: jobs:read / jobs:write / jobs:delete. Registered straight onto
 * the admin router, as E-Visa, so `npm run check:rbac` reads every route here
 * with its guard. The permission guard comes first on every route, before any
 * upload is buffered; a delete for good needs the password again.
 */
export const mountJobRoutes = (router: express.Router) => {
   const read = requirePermission('jobs:read')
   const write = requirePermission('jobs:write')
   const purge = requirePermission('jobs:delete')

   // --- The lists (PUT and PATCH both edit) --------------------------------
   for (const [path, crud] of [
      ['/jobs/categories', jobs.categories],
      ['/jobs/company-types', jobs.companyTypes],
   ] as const) {
      router.get(path, read, crud.list)
      router.post(path, write, crud.create)
      router.put(`${path}/:id`, write, crud.update)
      router.patch(`${path}/:id`, write, crud.update)
      router.delete(`${path}/:id`, purge, requireStepUp, crud.remove)
   }

   // --- Recruiters ---------------------------------------------------------
   router.get('/jobs/recruiters', read, jobs.listRecruiters)
   router.post('/jobs/recruiters', write, jobs.addRecruiter)
   router.post('/jobs/recruiters/:id/decision', write, jobs.decideRecruiter)
   router.post('/jobs/recruiters/:id/revoke', write, jobs.revokeRecruiter)

   // --- Postings: queue-counts before :id ----------------------------------
   router.get('/jobs/postings', read, boundPagination, jobs.listPostings)
   router.get('/jobs/postings/queue-counts', read, jobs.postingQueueCounts)
   router.post('/jobs/postings', write, jobs.createPosting)
   router.get('/jobs/postings/:id', read, jobs.getPosting)
   router.put('/jobs/postings/:id', write, jobs.updatePosting)
   router.post('/jobs/postings/:id/status', write, jobs.movePosting)
   router.post('/jobs/postings/:id/applications', write, jobs.addCandidatesToPosting)

   // --- Applications -------------------------------------------------------
   router.post('/jobs/applications/:id/stage', write, jobs.moveApplication)
   router.put('/jobs/applications/:id/evaluation', write, jobs.evaluateApplication)
   router.post('/jobs/applications/:id/notes', write, jobs.noteApplication)

   // --- Candidates ---------------------------------------------------------
   router.get('/jobs/candidates', read, boundPagination, jobs.listCandidates)
   router.post('/jobs/candidates', write, jobs.createCandidate)
   router.get('/jobs/candidates/:id', read, jobs.getCandidate)
   router.put('/jobs/candidates/:id', write, jobs.updateCandidate)
   router.delete('/jobs/candidates/:id', purge, requireStepUp, jobs.deleteCandidate)
   router.post('/jobs/candidates/:id/documents', write, visaDocumentsUpload, visaUploadErrors, jobs.addCandidateDocuments)
   router.delete('/jobs/candidates/:id/documents/:docId', write, jobs.removeCandidateDocument)
   router.post('/jobs/candidates/:id/documents/:docId/link', read, jobs.candidateDocumentLink)
   router.post('/jobs/candidates/:id/blacklist', write, jobs.addBlacklist)
   router.delete('/jobs/candidates/:id/blacklist/:entryId', write, jobs.removeBlacklist)

   // --- Statistics and reports ---------------------------------------------
   router.get('/jobs/stats', read, jobs.getJobStats)
   router.get('/jobs/companies', read, jobs.listCompanies)
   // Companies (Partners) from the recruitment pages (2026-12-04). The logo as
   // the Partners page uploads it — permission before any byte is buffered,
   // pinned to the partners' public folder — under jobs:write.
   router.post('/jobs/companies/logo', write, uploadMiddleware, handleUploadErrors, partnerLogosOnly, uploadFiles)
   router.post('/jobs/companies', write, jobs.createCompany)
   router.put('/jobs/companies/:id', write, jobs.updateCompany)
   router.patch('/jobs/companies/:id', write, jobs.updateCompany)
   router.get('/jobs/reports/company/:partnerId', read, jobs.companyReport)
   router.get('/jobs/reports/posting/:id', read, jobs.postingReport)
}
