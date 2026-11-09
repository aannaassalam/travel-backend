import { Types } from 'mongoose'

import { customerLocale } from '../constants/domain.constants'
import { Customer } from '../model/customerModel.admin'
import { NotificationLog } from '../model/enquiryModel'
import { getSettings } from '../model/settingsModel'
import { resolveLocalized } from '../model/shared.schema'
import { VisaApplication } from '../model/visaModel'
import { emailConfigured, sendEmail } from '../utils/email_sms'
import { day, money, notify, NotificationEvent } from './notifications/notify.service'
import { esc, officeAddress } from './notifications/officeMail.service'

/**
 * E-Visa messages: the customer's (SMS + push or push only, as each event
 * says) and the office's e-mails. Like the order ones, they never throw and
 * are never awaited by the caller; every attempt is in the delivery log.
 */

/** The customer's own page for an application (sign-in needed). */
export const visaLink = (reference: string) => {
   const base = (process.env.PUBLIC_SITE_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '')
   return base ? `${base}/account/visas/${reference}` : ''
}

/** "2026-11-20 10:30": appointments are wall-clock, stored as written. */
const when = (d?: Date) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '')

export const notifyVisa = async (
   event: NotificationEvent,
   applicationId: Types.ObjectId,
   { sms = false, office }: { sms?: boolean; office?: VisaOfficeStage } = {}
) => {
   if (office) void emailOfficeVisa(office, applicationId)
   try {
      const app = await VisaApplication.findById(applicationId)
      if (!app) return 0
      const customer = await Customer.findById(app.customer)
      if (!customer?.phone) return 0
      const locale = customerLocale(app.consent?.locale, customer.locale)
      return await notify({
         event,
         recipient: customer.phone,
         customer: customer._id,
         sms,
         locale,
         vars: {
            customer_name: [customer.firstName, customer.lastName].filter(Boolean).join(' '),
            visa_ref: app.reference,
            visa_country: resolveLocalized(app.countryName, locale),
            amount: money(app.chargedTotal, app.chargedCurrency),
            currency: app.chargedCurrency,
            departure_date: day(app.departureDate),
            appointment_date: when(app.appointment?.at),
            appointment_place: app.appointment?.place ?? '',
            order_link: visaLink(app.reference),
         },
      })
   } catch (err) {
      console.error(`[notify] ${event} for visa application failed:`, (err as Error).message)
      return 0
   }
}

// ------------------------------------------------------------ office e-mail

export type VisaOfficeStage = 'NEW' | 'DOCUMENTS'

/** The e-mail for one stage, as subject, HTML and text. Pure. No passport number, ever. */
export const visaOfficeMail = (stage: VisaOfficeStage, app: any) => {
   const country = resolveLocalized(app.countryName, 'en')
   const lastDocs = (app.timeline ?? []).filter((t: any) => t.event === 'DOCUMENTS_RECEIVED').pop()?.detail
   const lead =
      stage === 'NEW'
         ? 'A new E-Visa application was submitted. The service fee is paid at the office or by mobile money.'
         : `The customer sent more documents${lastDocs ? `: ${lastDocs}` : ''}.`
   const rows: [string, string][] = [
      ['Reference', app.reference],
      ['Destination', [country, resolveLocalized(app.townName, 'en')].filter(Boolean).join(' · ')],
      ['Visa type', resolveLocalized(app.visaTypeName, 'en')],
      ['Person type', resolveLocalized(app.personTypeName, 'en') + (app.minor ? ' (minor)' : '')],
      ['Departure', day(app.departureDate) + (app.rush ? ' — RUSH: sooner than the processing time' : '')],
      ['Customer name', app.contactName ?? ''],
      ['Phone', app.phone ?? ''],
      ...(app.email ? [['E-mail', app.email] as [string, string]] : []),
      ['Service fee', money(app.chargedTotal, app.chargedCurrency)],
      ['Payment', app.paymentStatus],
      ['Status', app.status],
   ]
   const admin = (process.env.ADMIN_URL || '').replace(/\/$/, '')
   const link = admin ? `${admin}/e-visa/applications/${app._id}` : ''
   const footer = 'Sent automatically for E-Visa applications. Change the address in the admin: Settings → Support email.'
   return {
      subject: `${stage === 'NEW' ? 'New visa application' : 'Visa documents received'} ${app.reference} — ${country}`.replace(/\s+/g, ' '),
      html:
         `<p>${esc(lead)}</p>` +
         '<table cellpadding="6" style="border-collapse:collapse;font-size:14px">' +
         rows.map(([k, v]) => `<tr><td style="color:#666">${esc(k)}</td><td>${esc(v)}</td></tr>`).join('') +
         '</table>' +
         (link ? `<p><a href="${esc(link)}">Open it in the admin</a></p>` : '') +
         `<p style="color:#888;font-size:12px">${esc(footer)}</p>`,
      text: [lead, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', ...(link ? [`Open it in the admin: ${link}`, ''] : []), footer].join('\n'),
   }
}

export const emailOfficeVisa = async (stage: VisaOfficeStage, applicationId: Types.ObjectId): Promise<void> => {
   const row: Record<string, unknown> = { event: `OFFICE_VISA_${stage}`, channel: 'EMAIL', recipient: 'office' }
   const record = (status: 'SENT' | 'FAILED', providerMessage: string) =>
      NotificationLog.create({ ...row, status, providerMessage: providerMessage.slice(0, 300) })
   try {
      const app = await VisaApplication.findById(applicationId)
      if (!app) return
      const mail = visaOfficeMail(stage, app)
      row.body = mail.subject.slice(0, 1000)
      const to = officeAddress(await getSettings())
      if (!to) return void (await record('FAILED', 'No office e-mail address in Settings'))
      row.recipient = to
      if (!emailConfigured()) return void (await record('FAILED', 'E-mail is not configured'))
      await sendEmail({ email: to, subject: mail.subject, html: mail.html, text: mail.text })
      await record('SENT', 'Accepted by the mail server')
   } catch (err) {
      await record('FAILED', (err as Error).message).catch((e) =>
         console.error(`[office e-mail] visa ${stage} for ${applicationId} could not be logged:`, (e as Error).message)
      )
   }
}
