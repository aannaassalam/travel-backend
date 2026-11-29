import express from 'express'
import rateLimit from 'express-rate-limit'

import {
   addMyVisaDocuments,
   cancelMyVisaApplication,
   createVisaApplication,
   getMyVisaApplication,
   getVisaCatalogue,
   myVisaApplications,
   myVisaDocumentLink,
} from '../../controllers/public/visaController'
import { protectCustomer } from '../../middleware/customerAuth'
import { visaApplicationUpload, visaDocumentsUpload, visaUploadErrors } from '../../services/visa.service'
import AppError from '../../utils/appError'

/**
 * E-Visa, public: the catalogue, and the signed-in customer's own
 * applications (/me/visa-applications). Mounted at the root of /api/v1.
 */
const router = express.Router()

/** Fees shown: an office change reaches customers within the minute, as the priced catalogue. */
const priced: express.RequestHandler = (_req, res, next) => {
   res.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=30')
   next()
}

// §8: never cache an authenticated response.
const privateOnly: express.RequestHandler = (_req, res, next) => {
   res.set('Cache-Control', 'private, no-store, max-age=0')
   next()
}

/** Uploads are heavy and each holds passport scans: limited like checkout. */
const writeLimiter = rateLimit({
   max: 20,
   windowMs: 60 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many attempts, please try again later' },
})

const readLimiter = rateLimit({
   max: 60,
   windowMs: 15 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many requests' },
})

/**
 * A form on another site can post multipart or urlencoded with the session
 * cookie and no preflight, so the CORS allow-list never sees it. A browser
 * names the page it posts from: anything but the website's own origins is
 * refused. The app sends no Origin.
 */
const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/
export const ourOrigin: express.RequestHandler = (req, _res, next) => {
   const origin = req.get('Origin')
   const allowed = (process.env.ORIGIN || '').split(',').map((o) => o.trim()).filter(Boolean)
   if (!origin || allowed.includes(origin) || (process.env.NODE_ENV !== 'production' && LOOPBACK.test(origin))) return next()
   next(new AppError('This request must come from the website or the app', 403, 'ORIGIN_REFUSED'))
}

router.get('/visa/catalogue', priced, getVisaCatalogue)

// Signed in before any byte of an upload is buffered.
router.get('/me/visa-applications', readLimiter, privateOnly, protectCustomer, myVisaApplications)
router.post(
   '/me/visa-applications',
   writeLimiter,
   privateOnly,
   protectCustomer,
   ourOrigin,
   visaApplicationUpload,
   visaUploadErrors,
   createVisaApplication
)
router.get('/me/visa-applications/:reference', readLimiter, privateOnly, protectCustomer, getMyVisaApplication)
router.post(
   '/me/visa-applications/:reference/documents',
   writeLimiter,
   privateOnly,
   protectCustomer,
   ourOrigin,
   visaDocumentsUpload,
   visaUploadErrors,
   addMyVisaDocuments
)
router.post(
   '/me/visa-applications/:reference/cancel',
   writeLimiter,
   privateOnly,
   protectCustomer,
   ourOrigin,
   cancelMyVisaApplication
)
router.post(
   '/me/visa-applications/:reference/documents/:documentId/link',
   readLimiter,
   privateOnly,
   protectCustomer,
   myVisaDocumentLink
)

export default router
