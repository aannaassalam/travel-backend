import express from 'express'

import * as visa from '../../../controllers/admin/visaController'
import { boundPagination, requirePermission, requireStepUp } from '../../../middleware/adminAuth'
import { visaDocumentsUpload, visaUploadErrors } from '../../../services/visa.service'

/**
 * E-Visa: the configuration is inventory, the applications are operations.
 * Registered straight onto the admin router, as transfers and vehicle sales,
 * so `npm run check:rbac` reads every route here with its guard. The
 * permission guard comes first on every route, before any upload is buffered.
 */
export const mountVisaRoutes = (router: express.Router) => {
   const read = requirePermission('inventory:read')
   const write = requirePermission('inventory:write')
   const purge = requirePermission('inventory:delete')
   const ordersRead = requirePermission('orders:read')
   const ordersWrite = requirePermission('orders:write')

   // --- The lists ----------------------------------------------------------
   router.get('/visa/types', read, visa.listTypes)
   router.post('/visa/types', write, visa.createType)
   router.patch('/visa/types/:id', write, visa.updateType)
   router.delete('/visa/types/:id', purge, requireStepUp, visa.deleteType)

   router.get('/visa/person-types', read, visa.listPersonTypes)
   router.post('/visa/person-types', write, visa.createPersonType)
   router.patch('/visa/person-types/:id', write, visa.updatePersonType)
   router.delete('/visa/person-types/:id', purge, requireStepUp, visa.deletePersonType)

   // --- Countries, with their towns and offers -----------------------------
   router.get('/visa/countries', read, boundPagination, visa.listCountries)
   router.post('/visa/countries', write, visa.createCountry)
   router.get('/visa/countries/:id', read, visa.getCountry)
   router.patch('/visa/countries/:id', write, visa.updateCountry)
   router.post('/visa/countries/:id/publish', write, visa.publishCountry)
   router.post('/visa/countries/:id/deactivate', write, visa.deactivateCountry)
   router.delete('/visa/countries/:id', purge, requireStepUp, visa.deleteCountry)

   // --- Applications: queue-counts before :id ------------------------------
   router.get('/visa/applications', ordersRead, boundPagination, visa.listApplications)
   router.get('/visa/applications/queue-counts', ordersRead, visa.queueCounts)
   router.get('/visa/applications/:id', ordersRead, visa.getApplication)
   router.post('/visa/applications/:id/transition', ordersWrite, visa.transitionApplication)
   router.post('/visa/applications/:id/payment', ordersWrite, visa.confirmPayment)
   router.post('/visa/applications/:id/documents', ordersWrite, visaDocumentsUpload, visaUploadErrors, visa.attachDocuments)
   router.delete('/visa/applications/:id/documents/:docId', ordersWrite, visa.removeDocument)
   router.post('/visa/applications/:id/documents/:docId/link', ordersRead, visa.documentLink)
   router.post('/visa/applications/:id/notes', ordersWrite, visa.addNote)
   // The office needs the number to lodge every application (2026-11-09): whoever
   // works the applications sees it in one click, no password or reason. Logged.
   router.post('/visa/applications/:id/unmask-passport', ordersWrite, visa.unmaskPassport)
}
