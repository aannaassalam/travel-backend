/**
 * Self-check for the enquiry pipeline as simplified on 2026-11-09:
 * New → Contacted → Won / Lost. Older leads at QUALIFIED or QUOTED still load,
 * read as Contacted, and are found by the Contacted filter. Recording a quote
 * leaves the stage alone and still tells the customer's app.
 *
 *   npx ts-node src/scripts/checkEnquiries.ts
 *
 * No database and no server: the model calls are replaced in place.
 */
import assert from 'assert'

import { Types } from 'mongoose'

import {
   quoteEnquiry,
   shownStage,
   stageFilter,
   updateEnquiryStage,
} from '../controllers/admin/opsController'
import AuditLog from '../model/auditLogModel'
import { Customer } from '../model/customerModel.admin'
import { Enquiry } from '../model/enquiryModel'
import * as settingsModel from '../model/settingsModel'
import * as notifyService from '../services/notifications/notify.service'

let failures = 0
const check = async (name: string, fn: () => Promise<void> | void) => {
   try {
      await fn()
      console.log(`  ✓ ${name}`)
   } catch (err: any) {
      failures += 1
      console.error(`  ✗ ${name}\n      ${err.message}`)
   }
}

const lead = (over: Record<string, unknown> = {}) => {
   const e: any = {
      _id: new Types.ObjectId(),
      reference: 'EQ-1',
      kind: 'PROPERTY',
      stage: 'NEW',
      customerName: 'Aline',
      phone: '+243810000042',
      contactLog: [],
      createdAt: new Date(),
      save: async () => e,
      toObject: () => ({ ...e }),
      ...over,
   }
   return e
}

/** The JSON a handler answers with, or the error it hands to next(). */
const call = (handler: any, e: any, body: Record<string, unknown>) =>
   new Promise<any>((resolve) => {
      ;(Enquiry as any).findById = async () => e
      const req: any = {
         params: { id: String(e._id) },
         body,
         admin: { email: 'office@test' },
         adminAccess: { permissions: ['enquiries:read'] },
         get: () => '',
         ip: '',
      }
      const res: any = { set: () => res, status: () => res, json: resolve }
      handler(req, res, resolve)
   })

async function main() {
   ;(AuditLog as any).create = async (doc: any) => doc
   ;(settingsModel as any).getSettings = async () => ({ enquirySlaHours: 4 })
   ;(Customer as any).findOne = () => ({ select: () => ({ lean: async () => null }) })
   const pushed: string[] = []
   ;(notifyService as any).notify = async (input: any) => {
      pushed.push(input.event)
   }

   console.log('\nEnquiry pipeline checks\n')

   await check('retired stages read as Contacted; the rest as they are', () => {
      assert.strictEqual(shownStage('QUALIFIED'), 'CONTACTED')
      assert.strictEqual(shownStage('QUOTED'), 'CONTACTED')
      for (const s of ['NEW', 'CONTACTED', 'WON', 'LOST']) assert.strictEqual(shownStage(s), s)
   })

   await check('the Contacted filter takes in the retired stages; others match exactly', () => {
      assert.deepStrictEqual(stageFilter('CONTACTED'), { $in: ['CONTACTED', 'QUALIFIED', 'QUOTED'] })
      assert.strictEqual(stageFilter('WON'), 'WON')
      // Never an operator from the query string.
      assert.strictEqual(typeof stageFilter({ $ne: 'x' }), 'string')
   })

   await check('a move to a retired stage is refused', async () => {
      for (const stage of ['QUALIFIED', 'QUOTED', 'NOPE']) {
         const out = await call(updateEnquiryStage, lead(), { stage })
         assert.strictEqual(out?.statusCode, 400, `${stage} accepted`)
      }
   })

   await check('Lost needs no reason; a reason given is kept; taking the lead back drops it', async () => {
      const e = lead({ stage: 'CONTACTED' })
      let out = await call(updateEnquiryStage, e, { stage: 'LOST' })
      assert.ok(!out?.statusCode, out?.message)
      assert.strictEqual(e.stage, 'LOST')
      assert.strictEqual(e.lossReason, undefined)
      out = await call(updateEnquiryStage, e, { stage: 'LOST', lossReason: 'PRICE' })
      assert.strictEqual(e.lossReason, 'PRICE')
      assert.strictEqual((await call(updateEnquiryStage, e, { stage: 'LOST', lossReason: 'BAD' }))?.statusCode, 400)
      out = await call(updateEnquiryStage, e, { stage: 'CONTACTED' })
      assert.strictEqual(out.enquiry.stage, 'CONTACTED')
      assert.strictEqual(e.lossReason, undefined)
   })

   await check('an older lead still answers with Contacted, and can be won', async () => {
      const e = lead({ stage: 'QUOTED', firstContactAt: new Date() })
      const out = await call(quoteEnquiry, e, { amount: 1000 })
      assert.strictEqual(out.enquiry.stage, 'CONTACTED')
      assert.strictEqual((await call(updateEnquiryStage, e, { stage: 'WON' })).enquiry.stage, 'WON')
   })

   await check('recording a quote keeps the stage, logs it and still tells the app', async () => {
      pushed.length = 0
      const e = lead({ stage: 'CONTACTED' })
      const out = await call(quoteEnquiry, e, { amount: 250_000, detail: 'Two nights' })
      assert.ok(!out?.statusCode, out?.message)
      assert.strictEqual(e.stage, 'CONTACTED')
      assert.strictEqual(e.quotedAmount, 250_000)
      assert.strictEqual(e.quotedCurrency, 'CDF')
      assert.strictEqual(e.contactLog.at(-1).kind, 'QUOTE')
      assert.match(e.contactLog.at(-1).detail, /Two nights/)
      await new Promise((r) => setImmediate(r))
      assert.deepStrictEqual(pushed, ['QUOTE_SENT'])
      // A NEW lead stays NEW too.
      const fresh = lead()
      await call(quoteEnquiry, fresh, { amount: 1 })
      assert.strictEqual(fresh.stage, 'NEW')
      assert.strictEqual((await call(quoteEnquiry, lead(), { amount: 0 }))?.statusCode, 400)
   })

   console.log(
      failures === 0 ? '\nAll enquiry checks passed.\n' : `\n${failures} enquiry check(s) FAILED.\n`
   )
   process.exit(failures === 0 ? 0 : 1)
}

void main()
