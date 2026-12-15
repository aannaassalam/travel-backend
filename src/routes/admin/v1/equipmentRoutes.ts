import express from 'express'

import * as ct from '../../../controllers/admin/contractController'
import * as eq from '../../../controllers/admin/equipmentController'
import { boundPagination, requirePermission, requireStepUp } from '../../../middleware/adminAuth'

/**
 * Equipment (round 13, 2026-12-04): categories and equipment (inventory:*),
 * problems, the report and the booking steps (orders:*), contracts and
 * invoices of equipment and car bookings (orders:*), contract templates
 * (settings:*). Registered straight onto the admin router so
 * `npm run check:rbac` reads every route with its guard. Photos and the video
 * go through the shared /uploads routes.
 */
export const mountEquipmentRoutes = (router: express.Router) => {
   const invRead = requirePermission('inventory:read')
   const invWrite = requirePermission('inventory:write')
   const invPurge = requirePermission('inventory:delete')
   const ordRead = requirePermission('orders:read')
   const ordWrite = requirePermission('orders:write')

   router.get('/equipment/categories', invRead, eq.listCategories)
   router.post('/equipment/categories', invWrite, eq.createCategory)
   router.patch('/equipment/categories/:id', invWrite, eq.updateCategory)
   router.delete('/equipment/categories/:id', invPurge, requireStepUp, eq.deleteCategory)

   // Above /equipment/:id.
   router.get('/equipment/issues', ordRead, boundPagination, eq.listIssues)
   router.post('/equipment/issues/:id/start', ordWrite, eq.startIssue)
   router.post('/equipment/issues/:id/replace', ordWrite, eq.replaceIssue)
   router.post('/equipment/issues/:id/resolve', ordWrite, eq.resolveIssue)
   router.post('/equipment/issues/:id/reject', ordWrite, eq.rejectIssue)
   router.get('/equipment/report', ordRead, eq.getReport)

   router.get('/equipment', invRead, boundPagination, eq.listEquipment)
   router.post('/equipment', invWrite, eq.createEquipment)
   router.get('/equipment/:id', invRead, eq.getEquipment)
   router.patch('/equipment/:id', invWrite, eq.updateEquipment)
   router.post('/equipment/:id/publish', invWrite, eq.publishEquipment)
   router.post('/equipment/:id/deactivate', invWrite, eq.deactivateEquipment)
   // The counters move only through these, never a PATCH body.
   router.post('/equipment/:id/stock', invWrite, eq.stockAction)
   router.get('/equipment/:id/moves', invRead, eq.listMoves)
   router.delete('/equipment/:id', invPurge, requireStepUp, eq.deleteEquipment)

   router.post('/orders/:id/equipment/return', ordWrite, eq.confirmReturn)
   router.post('/orders/:id/equipment/installed', ordWrite, eq.confirmInstalled)

   router.get('/orders/:id/contract', ordRead, ct.getContract)
   router.post('/orders/:id/contract/generate', ordWrite, ct.regenerateContract)
   router.post('/orders/:id/contract/sign', ordWrite, ct.signContractHere)

   router.post('/orders/:id/invoices', ordWrite, ct.createInvoice)
   router.get('/orders/:id/invoices', ordRead, ct.listInvoices)
   router.get('/invoices', ordRead, ct.listAllInvoices)
   router.get('/invoices/:id', ordRead, ct.getInvoice)
   router.post('/invoices/:id/void', ordWrite, ct.voidInvoice)

   router.get('/contract-templates', requirePermission('settings:read'), ct.listTemplates)
   router.put('/contract-templates/:kind', requirePermission('settings:write'), ct.saveTemplate)
}
