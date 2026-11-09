import express from 'express'
import rateLimit from 'express-rate-limit'
import { listCategories, listPoints, listProducts } from '../../controllers/public/dutyFreeController'

const router = express.Router()

/** As the catalogue search: the curated catalogue is not to be pulled in one pass (§14.9). */
const searchLimiter = rateLimit({
   max: 120,
   windowMs: 5 * 60 * 1000,
   standardHeaders: true,
   legacyHeaders: false,
   message: { message: 'Too many searches, please slow down' },
})

/** Prices, promotions, an "in stock" switch and fees: an office change reaches customers within the minute. */
const priced: express.RequestHandler = (_req, res, next) => {
   res.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=30')
   next()
}

router.get('/duty-free/categories', priced, listCategories)
router.get('/duty-free/products', searchLimiter, priced, listProducts)
router.get('/duty-free/points', priced, listPoints)

export default router
