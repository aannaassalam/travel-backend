import { Types } from 'mongoose'

import { CandidateProfile, JobApplication, Recruiter, STAGE, WITHDRAWABLE_STAGES } from '../model/jobModel'
import { removeStored } from './visa.service'

/**
 * What recruitment holds about a person, removed with them. Kept apart from
 * jobs.service, which imports the customer sign-in controller: the account
 * deletes in that controller call this, and must not import it back.
 */

/**
 * A profile deleted, by its owner, the office, or with the account: its open
 * applications become WITHDRAWN (each keeps the name it was made with, for
 * the reports), its files leave storage, the record goes.
 */
export const removeCandidateProfile = async (profile: any, actor: string, now = new Date()) => {
   const open = await JobApplication.find({ candidate: profile._id, stage: { $in: WITHDRAWABLE_STAGES } })
   for (const app of open) {
      app.stage = STAGE.WITHDRAWN
      app.closedReason = 'Candidate profile deleted'
      app.timeline.push({ at: now, event: STAGE.WITHDRAWN, detail: 'Candidate profile deleted', actor })
      await app.save()
   }
   await removeStored((profile.documents ?? []).map((d: any) => d.storageKey))
   await profile.deleteOne()
   return { withdrawn: open.length, files: (profile.documents ?? []).length }
}

/**
 * A customer account deleted (by its owner or the office): their candidate
 * profile goes as above, and their recruiter record goes so it can never act
 * again. Their postings and evaluations stay, with the names they were made with.
 */
export const removeCustomerRecruitment = async (customerId: Types.ObjectId | string, actor: string) => {
   const profile = await CandidateProfile.findOne({ customer: customerId })
   const removed = profile ? await removeCandidateProfile(profile, actor) : { withdrawn: 0, files: 0 }
   const recruiter = await Recruiter.deleteOne({ customer: customerId })
   return { ...removed, profile: Boolean(profile), recruiter: recruiter.deletedCount > 0 }
}
