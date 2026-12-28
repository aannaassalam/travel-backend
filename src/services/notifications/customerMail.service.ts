import crypto from 'crypto'
import { Types } from 'mongoose'

import { CUSTOMER_MAIL, MailLocale } from '../../constants/customerMail.defaults'
import { customerLocale } from '../../constants/domain.constants'
import { Customer } from '../../model/customerModel.admin'
import { NOTIFICATION_EVENTS, NotificationLog } from '../../model/enquiryModel'
import { Order } from '../../model/orderModel'
import { emailConfigured, sendEmail } from '../../utils/email_sms'
import { money, notifyOrder, orderLink } from './notify.service'
import { esc } from './officeMail.service'

/** The e-mails customers get (2026-12-28), one look for all of them, in their language. */

export const siteUrl = () => (process.env.PUBLIC_SITE_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '')

export const fill = (text: string, vars: Record<string, string | number>) =>
   text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m))

const BRAND = '#0a2540'
const AMBER = '#f5a524'

export const mailButton = (href: string, label: string) =>
   `<a href="${esc(href)}" style="display:inline-block;background:${AMBER};color:${BRAND};font-weight:bold;text-decoration:none;padding:12px 22px;border-radius:10px">${esc(label)}</a>`

/** Tables and inline styles: what every mail reader draws the same. `body` and `footer` are HTML, already escaped. */
export const mailPage = (locale: MailLocale, body: string, footer: string) => {
   const rtl = locale === 'ar'
   return (
      `<!doctype html><html lang="${locale}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
      `<body style="margin:0;background:#f4f3ef;font-family:Arial,Helvetica,sans-serif;color:#1f2937">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">` +
      `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;text-align:${rtl ? 'right' : 'left'}">` +
      `<tr><td style="background:${BRAND};padding:20px 28px;color:#ffffff;font-size:20px;font-weight:bold">Flexi <span style="color:${AMBER}">Agency</span></td></tr>` +
      `<tr><td style="padding:28px;font-size:15px;line-height:1.6">${body}</td></tr>` +
      `<tr><td style="padding:18px 28px;background:#f4f3ef;color:#6b7280;font-size:12px;line-height:1.6">${footer}</td></tr>` +
      `</table></td></tr></table></body></html>`
   )
}

// --------------------------------------------------------------- unsubscribe

const signature = (id: string) =>
   crypto.createHmac('sha256', String(process.env.JWT_SECRET)).update(`news:${id}`).digest('hex').slice(0, 32)

/** "<customer id>.<signature>": opens that customer's news setting and nothing else. */
export const unsubscribeToken = (id: unknown) => `${id}.${signature(String(id))}`

/** The customer id a token is for, or null when it was not made here. */
export const customerOfToken = (token: unknown) => {
   const [id, given = ''] = String(token ?? '').split('.')
   if (!Types.ObjectId.isValid(id) || id.length !== 24) return null
   const want = Buffer.from(signature(id))
   const got = Buffer.from(given)
   return want.length === got.length && crypto.timingSafeEqual(want, got) ? id : null
}

// ------------------------------------------------------------- the price set

/** The price e-mail, as subject, HTML and text. Pure. */
export const priceMail = (locale: MailLocale, v: { name: string; ref: string; item: string; amount: string; day: string; link: string }) => {
   const w = CUSTOMER_MAIL[locale]
   const [hello, intro, pay] = [w.hello, w.priceIntro, w.pricePay].map((s) => fill(s, v))
   return {
      subject: fill(w.priceSubject, v).replace(/\s+/g, ' '),
      html: mailPage(
         locale,
         `<p>${esc(hello)}</p><p>${esc(intro)}</p>` +
            `<p style="margin:20px 0;padding:16px 20px;background:#f4f3ef;border-radius:10px"><span style="color:#6b7280;font-size:13px">${esc(w.priceAmount)}</span><br><strong style="font-size:24px;color:${BRAND}">${esc(v.amount)}</strong></p>` +
            `<p>${esc(pay)}</p>${v.link ? `<p style="margin-top:22px">${mailButton(v.link, w.priceButton)}</p>` : ''}`,
         'Flexi Agency'
      ),
      text: [hello, '', intro, `${w.priceAmount}: ${v.amount}`, '', pay, v.link && `${w.priceButton}: ${v.link}`].join('\n'),
   }
}

/** The office set the price of a booking: push to the app, and an e-mail to the address on the booking or the customer's. Never throws. */
export const tellPriceSet = async (orderId: Types.ObjectId): Promise<void> => {
   void notifyOrder(NOTIFICATION_EVENTS.PRICE_SET, orderId)
   try {
      const order: any = await Order.findById(orderId)
      const customer = order && (await Customer.findById(order.customer).select('firstName lastName email locale'))
      const to = order?.priceRequest?.email || customer?.email
      if (!to || !emailConfigured()) return
      const locale = customerLocale(order.consent?.locale, customer?.locale) as MailLocale
      const mail = priceMail(locale, {
         name: [customer?.firstName, customer?.lastName].filter(Boolean).join(' '),
         ref: order.reference,
         item: order.items?.[0]?.listingLabel ?? '',
         amount: money(order.chargedTotal, order.chargedCurrency),
         day: order.cashDeadline ? new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Kinshasa' }).format(order.cashDeadline) : '',
         link: orderLink(order.reference),
      })
      const row = { event: NOTIFICATION_EVENTS.PRICE_SET, channel: 'EMAIL', recipient: to, order: orderId, body: mail.subject }
      try {
         await sendEmail({ email: to, ...mail })
         await NotificationLog.create({ ...row, status: 'SENT', providerMessage: 'Accepted by the mail server' })
      } catch (err) {
         await NotificationLog.create({ ...row, status: 'FAILED', providerMessage: (err as Error).message.slice(0, 300) })
      }
   } catch (err) {
      console.error(`[price e-mail] for order ${orderId} failed:`, (err as Error).message)
   }
}
