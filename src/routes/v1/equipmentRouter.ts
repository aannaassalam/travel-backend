import express from 'express'
import rateLimit from 'express-rate-limit'
import multer from 'multer'

import {
   getEquipment,
   listCategories,
   listEquipment,
   MAX_ISSUE_PHOTOS,
   myContract,
   myInvoice,
   myInvoices,
   myIssues,
   reportIssue,
   signMyContract,
} from '../../controllers/public/equipmentController'
import { protectCustomer } from '../../middleware/customerAuth'
import { MAX_VISA_FILE_BYTES, visaUploadErrors } from '../../services/visa.service'
import { ourOrigin } from './visaRouter'

/**
 * Equipment, public (round 13, 2026-12-04): /api/v1/equipment/* and the
 * signed-in customer's /api/v1/me/orders/:reference/{contract,invoices,issues}.
 */
const router = express.Router()

/** Stock, prices and promotions: an office change reaches customers within the minute. */
const priced: express.RequestHandler = (_req, res, next) => {
   res.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=30')
   next()
}

// §8: never cache an authenticated response.
const privateOnly: express.RequestHandler = (_req, res, next) => {
   res.set('Cache-Control', 'private, no-store, max-age=0')
   next()
}

const searchLimiter = rateLimit({
   max: 120,
   windowMs: 5 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many searches, please slow down' },
})
const readLimiter = rateLimit({
   max: 60,
   windowMs: 15 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many requests' },
})
/** A signature, a report with photos: limited like checkout. */
const writeLimiter = rateLimit({
   max: 20,
   windowMs: 60 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many attempts, please try again later' },
})

/** Problem photos: bytes in memory, sniffed before anything is stored (as visa files). */
const issuePhotos = multer({
   storage: multer.memoryStorage(),
   defParamCharset: 'utf8',
   limits: { fileSize: MAX_VISA_FILE_BYTES, files: MAX_ISSUE_PHOTOS, fields: 10, fieldSize: 8 * 1024, parts: 20 },
}).array('photos', MAX_ISSUE_PHOTOS)

router.get('/equipment/categories', priced, listCategories)
router.get('/equipment', searchLimiter, priced, listEquipment)
router.get('/equipment/:slug', priced, getEquipment)

router.get('/me/orders/:reference/contract', readLimiter, privateOnly, protectCustomer, myContract)
router.post('/me/orders/:reference/contract/sign', writeLimiter, privateOnly, protectCustomer, ourOrigin, signMyContract)
router.get('/me/orders/:reference/invoices', readLimiter, privateOnly, protectCustomer, myInvoices)
router.get('/me/orders/:reference/invoices/:number', readLimiter, privateOnly, protectCustomer, myInvoice)
router.get('/me/orders/:reference/issues', readLimiter, privateOnly, protectCustomer, myIssues)
// Signed in before any byte of an upload is buffered.
router.post(
   '/me/orders/:reference/issues',
   writeLimiter,
   privateOnly,
   protectCustomer,
   ourOrigin,
   issuePhotos,
   visaUploadErrors,
   reportIssue
)

export default router
