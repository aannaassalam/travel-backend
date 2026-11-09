import express from 'express'

import * as df from '../../../controllers/admin/dutyFreeController'
import { boundPagination, requirePermission, requireStepUp } from '../../../middleware/adminAuth'

/**
 * Duty Free: categories, delivery points, shops and their products, all
 * inventory. Registered straight onto the admin router, as vehicle sales, so
 * `npm run check:rbac` reads every route here with its guard. Photos and the
 * video go through the shared /uploads and /uploads/video routes.
 */
export const mountDutyFreeRoutes = (router: express.Router) => {
   const read = requirePermission('inventory:read')
   const write = requirePermission('inventory:write')
   const purge = requirePermission('inventory:delete')

   router.get('/duty-free/categories', read, df.listCategories)
   router.post('/duty-free/categories', write, df.createCategory)
   router.patch('/duty-free/categories/:id', write, df.updateCategory)
   router.delete('/duty-free/categories/:id', purge, requireStepUp, df.deleteCategory)

   router.get('/duty-free/points', read, df.listPoints)
   router.post('/duty-free/points', write, df.createPoint)
   router.patch('/duty-free/points/:id', write, df.updatePoint)
   router.delete('/duty-free/points/:id', purge, requireStepUp, df.deletePoint)

   router.get('/duty-free/shops', read, boundPagination, df.listShops)
   router.post('/duty-free/shops', write, df.createShop)
   router.get('/duty-free/shops/:id', read, df.getShop)
   router.patch('/duty-free/shops/:id', write, df.updateShop)
   router.post('/duty-free/shops/:id/publish', write, df.publishShop)
   router.post('/duty-free/shops/:id/deactivate', write, df.deactivateShop)
   router.post('/duty-free/shops/:id/archive', write, df.archiveShop)
   router.delete('/duty-free/shops/:id', purge, requireStepUp, df.deleteShop)

   // A product's status moves only through these, never a PATCH body.
   router.post('/duty-free/shops/:id/products', write, df.createProduct)
   router.patch('/duty-free/shops/:id/products/:productId', write, df.updateProduct)
   router.post('/duty-free/shops/:id/products/:productId/publish', write, df.publishProduct)
   router.post('/duty-free/shops/:id/products/:productId/deactivate', write, df.deactivateProduct)
   router.post('/duty-free/shops/:id/products/:productId/archive', write, df.archiveProduct)
   router.delete('/duty-free/shops/:id/products/:productId', purge, requireStepUp, df.deleteProduct)
}
