import { Types } from 'mongoose'

import { customerLocale } from '../constants/domain.constants'
import { Customer } from '../model/customerModel.admin'
import { NOTIFICATION_EVENTS, NotificationLog } from '../model/enquiryModel'
import { JobPosting, Recruiter } from '../model/jobModel'
import { getSettings } from '../model/settingsModel'
import { Localized, resolveLocalized } from '../model/shared.schema'
import { emailConfigured, sendEmail } from '../utils/email_sms'
import { notify, NotificationEvent } from './notifications/notify.service'
import { esc, officeAddress } from './notifications/officeMail.service'

/**
 * Recruitment messages: push only, never an SMS (the SMS rule), and the
 * office's e-mails. Like the visa ones they never throw and are never awaited;
 * every attempt is in the delivery log.
 */

/** The status as the reader sees it: candidate words, a recruiter request, a posting decision. */
export const JOB_STATUS_WORDS: Record<string, Localized> = {
   RECEIVED: { fr: 'reçue', en: 'received' },
   SHORTLISTED: { fr: 'présélectionnée', en: 'shortlisted' },
   INTERVIEWED: { fr: 'entretien passé', en: 'interview done' },
   SELECTED: { fr: 'retenue', en: 'selected' },
   OFFER: { fr: 'une offre vous est faite', en: 'you have an offer' },
   OFFER_ACCEPTED: { fr: 'offre acceptée', en: 'offer accepted' },
   HIRED: { fr: 'embauche confirmée', en: 'hired' },
   NOT_RETAINED: { fr: 'non retenue', en: 'not retained' },
   OFFER_DECLINED: { fr: 'offre refusée', en: 'offer declined' },
   WITHDRAWN: { fr: 'retirée', en: 'withdrawn' },
   APPROVED: { fr: 'approuvée', en: 'approved' },
   REJECTED: { fr: 'refusée', en: 'rejected' },
   REVOKED: { fr: 'révoquée', en: 'revoked' },
   OPEN: { fr: 'approuvée et publiée', en: 'approved and published' },
}

/** One push to one customer; nothing when they have no account record. */
export const notifyJobCustomer = async (
   event: NotificationEvent,
   customerId: Types.ObjectId | string | undefined,
   vars: { job_title?: string; job_ref?: string; status?: string }
) => {
   if (!customerId) return 0
   try {
      const customer = await Customer.findById(customerId)
      if (!customer?.phone) return 0
      const locale = customerLocale(customer.locale)
      return await notify({
         event,
         recipient: customer.phone,
         customer: customer._id,
         sms: false,
         locale,
         vars: {
            customer_name: [customer.firstName, customer.lastName].filter(Boolean).join(' '),
            job_title: vars.job_title,
            job_ref: vars.job_ref,
            job_status: vars.status ? resolveLocalized(JOB_STATUS_WORDS[vars.status], locale) || vars.status : undefined,
         },
      })
   } catch (err) {
      console.error(`[notify] ${event} failed:`, (err as Error).message)
      return 0
   }
}

const HOUR_MS = 3_600_000

/**
 * The approved recruiters of a posting's company, told candidates wait for
 * them: at most once per posting per hour (claimed atomically on the posting).
 */
export const notifyCandidatesToEvaluate = async (postingId: Types.ObjectId, now = Date.now()) => {
   try {
      const posting = await JobPosting.findOneAndUpdate(
         {
            _id: postingId,
            $or: [{ evaluateNotifiedAt: { $exists: false } }, { evaluateNotifiedAt: null }, { evaluateNotifiedAt: { $lt: new Date(now - HOUR_MS) } }],
         },
         { $set: { evaluateNotifiedAt: new Date(now) } },
         { new: true }
      )
      if (!posting) return 0
      const recruiters = await Recruiter.find({ company: posting.company, status: 'APPROVED' }).limit(50)
      let sent = 0
      for (const r of recruiters) {
         sent += await notifyJobCustomer(NOTIFICATION_EVENTS.JOB_CANDIDATES_TO_EVALUATE, r.customer, {
            job_title: posting.title,
            job_ref: posting.reference,
         })
      }
      return sent
   } catch (err) {
      console.error('[notify] JOB_CANDIDATES_TO_EVALUATE failed:', (err as Error).message)
      return 0
   }
}

// ------------------------------------------------------------ office e-mail

export type JobOfficeStage = 'RECRUITER' | 'POSTING' | 'APPLICATION'

const LEAD: Record<JobOfficeStage, string> = {
   RECRUITER: 'A customer asks to recruit for a partner company. Approve or refuse the request in the admin.',
   POSTING: 'A recruiter sent a job posting to approve.',
   APPLICATION: 'A candidate applied for a job posting.',
}

/** The e-mail, as subject, HTML and text. Pure. */
export const jobOfficeMail = (stage: JobOfficeStage, subject: string, rows: [string, string][], adminPath: string) => {
   const admin = (process.env.ADMIN_URL || '').replace(/\/$/, '')
   const link = admin ? `${admin}${adminPath}` : ''
   const footer = 'Sent automatically for recruitment. Change the address in the admin: Settings → Support email.'
   return {
      subject,
      html:
         `<p>${esc(LEAD[stage])}</p>` +
         '<table cellpadding="6" style="border-collapse:collapse;font-size:14px">' +
         rows.map(([k, v]) => `<tr><td style="color:#666">${esc(k)}</td><td>${esc(v)}</td></tr>`).join('') +
         '</table>' +
         (link ? `<p><a href="${esc(link)}">Open it in the admin</a></p>` : '') +
         `<p style="color:#888;font-size:12px">${esc(footer)}</p>`,
      text: [LEAD[stage], '', ...rows.map(([k, v]) => `${k}: ${v}`), '', ...(link ? [`Open it in the admin: ${link}`, ''] : []), footer].join('\n'),
   }
}

export const emailOfficeJobs = async (
   stage: JobOfficeStage,
   subject: string,
   rows: [string, string][],
   adminPath: string
): Promise<void> => {
   const row: Record<string, unknown> = { event: `OFFICE_JOBS_${stage}`, channel: 'EMAIL', recipient: 'office' }
   const record = (status: 'SENT' | 'FAILED', providerMessage: string) =>
      NotificationLog.create({ ...row, status, providerMessage: providerMessage.slice(0, 300) })
   try {
      const mail = jobOfficeMail(stage, subject, rows, adminPath)
      row.body = mail.subject.slice(0, 1000)
      const to = officeAddress(await getSettings())
      if (!to) return void (await record('FAILED', 'No office e-mail address in Settings'))
      row.recipient = to
      if (!emailConfigured()) return void (await record('FAILED', 'E-mail is not configured'))
      await sendEmail({ email: to, subject: mail.subject, html: mail.html, text: mail.text })
      await record('SENT', 'Accepted by the mail server')
   } catch (err) {
      await record('FAILED', (err as Error).message).catch((e) =>
         console.error(`[office e-mail] jobs ${stage} could not be logged:`, (e as Error).message)
      )
   }
}
