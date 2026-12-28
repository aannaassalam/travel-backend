import { Types } from 'mongoose'
import { customerLocale } from '../../constants/domain.constants'
import {
   NOTIFICATION_EVENTS,
   NotificationLog,
   NotificationTemplate,
   TEMPLATE_VARIABLES,
} from '../../model/enquiryModel'
import { Customer } from '../../model/customerModel.admin'
import { Order } from '../../model/orderModel'
import { Ride, RIDE_STATUS } from '../../model/rideModel'
import { resolveLocalized } from '../../model/shared.schema'
import { rideVars } from '../transfers/rideVars'
import { BookingStage, emailOffice } from './officeMail.service'
import { sendSms, smsConfigured } from './sms.service'
import { activeDevices, pushConfigured, sendPush } from './push.service'

/**
 * Sending the messages the admin's Notifications screen configures.
 *
 * The screen was previously a template editor attached to nothing — an operator
 * could write a confirmation SMS, save it, and no customer would ever receive
 * it. This is the part that fires.
 *
 * Design rules, both learned the hard way in this codebase:
 *
 * 1. A notification NEVER breaks the thing that triggered it. A customer who
 *    has paid must not see checkout fail because Twilio was down. Every send is
 *    caught, logged with its failure, and swallowed.
 * 2. Every attempt is logged, including the ones that go nowhere. §11 says
 *    support must be able to answer "was it delivered?" in one search, and an
 *    unsent message is the exact case they will be asked about.
 */

export type NotificationEvent =
   (typeof NOTIFICATION_EVENTS)[keyof typeof NOTIFICATION_EVENTS]

/** Only the documented variables; anything else is a template author's typo. */
export type TemplateVars = Partial<
   Record<(typeof TEMPLATE_VARIABLES)[number], string | number | undefined>
>

export interface NotifyInput {
   event: NotificationEvent
   /** E.164. The handset for SMS, the account for push. */
   recipient: string
   vars?: TemplateVars
   order?: Types.ObjectId
   /**
    * Text that must reach the customer whether or not the template mentions it.
    * Used for the order tracking link, which a guest cannot do without.
    */
   appendIfMissing?: { token: string; text: string }
   /** The customer to reach by push first, when they have the app. */
   customer?: Types.ObjectId
   /**
    * Whether a text may go when no push got through. Yes unless said: drivers
    * and the office's safety alert have no app. Order messages say per call
    * (see notifyOrder).
    */
   sms?: boolean
   /**
    * The language to send in: the template's text in it, else English, else
    * French (resolveLocalized). Unsaid: French — what drivers and the office read.
    * A customer's message always says it (customerLocale: French when unknown).
    */
   locale?: string
}

/**
 * Substitutes {{variable}} placeholders.
 *
 * An unknown or missing variable renders as an empty string rather than leaving
 * "{{deadline}}" in a message a customer reads. `upsertTemplate` already
 * rejects unknown names on save, so this is the runtime backstop for a value
 * the caller simply did not have.
 */
export const render = (body: string, vars: TemplateVars = {}) =>
   body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, key: string) => {
      const value = (vars as Record<string, unknown>)[key]
      return value === undefined || value === null ? '' : String(value)
   })

/**
 * Whether the SMS goes after the push stage: only for a message that may be
 * texted, and only when the push did not reach the person. The owner's rule
 * (2026-10-26): customers are texted for a new booking and a completed one
 * (and their sign-in code, sent elsewhere); drivers and the safety alert
 * always. Exported so the rule can be checked without dispatching anything.
 */
export const smsAfterPush = (pushed: boolean, allowed: boolean): boolean => allowed && !pushed

/** The delivery log's word for a message that reached nobody, by that rule. */
const NOT_TEXTED = 'Not texted: SMS only for new and completed bookings, and no app to push to'

/**
 * The SMS wording, made fit for a notification.
 *
 * Tapping a push opens the booking, so the web link is rendered empty — which
 * leaves SMS templates ending in a label with nothing after it ("Track it
 * here:"). That trailing label is dropped, back to the end of the sentence
 * before it. A template written for push has no such tail and passes through.
 */
export const pushBody = (template: string, vars: TemplateVars) => {
   const text = render(template, { ...vars, order_link: '' }).trim()
   if (!text.endsWith(':')) return text
   const end = Math.max(text.lastIndexOf('. '), text.lastIndexOf('! '), text.lastIndexOf('? '))
   return end > 0 ? text.slice(0, end + 1) : `${text.slice(0, -1)}.`
}

/** The app's title line; the template is the body. */
const PUSH_TITLE = 'Flexi Agency'

/**
 * Fires one event to one recipient. Resolves to the number of messages sent.
 *
 * Push first: when `customer` is given and that customer has a signed-in app
 * install, the message goes as a push notification and no SMS follows. No app,
 * push not configured, or every push refused — then the SMS, if this message
 * may be texted (`sms`); if not, the log records that nothing reached them. A
 * guest never has an app install.
 */
export const notify = async ({
   event,
   recipient,
   vars = {},
   order,
   appendIfMissing,
   customer,
   sms = true,
   locale = 'fr',
}: NotifyInput): Promise<number> => {
   let sent = 0
   try {
      const templates = await NotificationTemplate.find({ event, isActive: true })
      if (!templates.length) return 0
      const textOf = (t: (typeof templates)[number]) => resolveLocalized(t.body, locale)

      // One template per channel - the unique index guarantees it.
      const byChannel = new Map<string, (typeof templates)[number]>()
      for (const t of templates) byChannel.set(t.channel, t)

      // ------------------------------------------------------------- push
      let pushed = false
      const pushTemplate = byChannel.get('PUSH') ?? byChannel.get('SMS')
      if (customer && pushTemplate && pushConfigured()) {
         const devices = await activeDevices(customer)
         if (devices.length) {
            const body = pushBody(textOf(pushTemplate), vars)
            const log = { event, channel: 'PUSH', recipient, order, body }
            try {
               const result = await sendPush(
                  devices.map((d) => d.token),
                  {
                     title: PUSH_TITLE,
                     body,
                     // A tap opens the order (or the visa application, by its EV- reference); an enquiry's reference is not one.
                     // A job event carries its posting's JOB- reference.
                     data: { event, reference: order ? String(vars.order_ref ?? '') : String(vars.visa_ref ?? vars.job_ref ?? '') },
                  }
               )
               pushed = result.delivered > 0
               await NotificationLog.create({
                  ...log,
                  status: pushed ? 'SENT' : 'FAILED',
                  providerMessage: `${result.delivered} of ${devices.length} device(s)${
                     result.error ? ` — ${result.error}` : ''
                  }`,
               })
               if (pushed) sent++
            } catch (err) {
               await NotificationLog.create({
                  ...log,
                  status: 'FAILED',
                  providerMessage: (err as Error).message.slice(0, 300),
               })
            }
         }
      }

      // -------------------------------------------------------------- SMS
      const template = byChannel.get('SMS')
      if (template && !pushed) {
         const wording = textOf(template)
         const source =
            appendIfMissing && !wording.includes(appendIfMissing.token)
               ? wording + appendIfMissing.text
               : wording
         const body = render(source, vars)
         const log = { event, channel: 'SMS', recipient, order, body }

         try {
            if (!smsAfterPush(pushed, sms)) {
               // Nothing reached them: logged, so support can say why.
               await NotificationLog.create({ ...log, status: 'SKIPPED', providerMessage: NOT_TEXTED })
            } else if (!smsConfigured()) {
               await NotificationLog.create({
                  ...log,
                  status: 'FAILED',
                  providerMessage: 'SMS provider is not configured',
               })
            } else {
               const result = await sendSms(recipient, body)
               await NotificationLog.create({
                  ...log,
                  status: 'SENT',
                  providerMessage: `${result.sid} (${result.status})`,
                  costMinor: result.costMinor,
               })
               sent++
            }
         } catch (err) {
            // Provider refused. Recorded, never rethrown.
            await NotificationLog.create({
               ...log,
               status: 'FAILED',
               providerMessage: (err as Error).message.slice(0, 300),
            })
         }
      }
   } catch (err) {
      // A notification must never take down the booking that triggered it.
      console.error(`[notify] ${event} failed:`, (err as Error).message)
   }
   return sent
}

/**
 * Where a customer goes to see their own booking.
 *
 * The reference already IS the read capability (it carries ~50 bits of entropy
 * and `GET /orders/:reference` asks for nothing else), so this link works for a
 * guest exactly as it does for a signed-in customer. That is the point: someone
 * who chose not to create an account must still be able to check what they
 * bought.
 */
export const orderLink = (reference: string) => {
   const base = (process.env.PUBLIC_SITE_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '')
   return base ? `${base}/booking/confirmation/${reference}` : ''
}

/**
 * Money for a template, from minor units: "28 500 FC" for francs (grouped with
 * plain spaces — a no-break space is not GSM-7 and would halve the length an
 * SMS can carry), "60.00 USD" otherwise.
 */
export const money = (minor: number, currency = 'CDF') =>
   currency === 'CDF'
      ? `${String(Math.round(minor)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} FC`
      : `${(minor / 100).toFixed(2)} ${currency}`

/** Where a message quotes the amount of a booking whose price the office has not set yet. */
const PRICE_LATER = {
   fr: 'prix sur demande',
   en: 'price on demand',
   pt: 'preço sob consulta',
   es: 'precio a consultar',
   zh: '价格待定',
   ar: 'السعر عند الطلب',
   ru: 'цена по запросу',
}

/** Dates read by a person, not an ISO string. */
export const day = (d?: Date | string | null) =>
   d ? new Date(d).toISOString().slice(0, 10) : ''

/**
 * When an order is for. A bus or flight leaves at a time the customer chose,
 * and a car hired by the hour is collected at one: say it. The day otherwise.
 */
export const travelWhen = (order: { travelDate?: Date; items?: any }) => {
   const item = order.items?.[0]
   return order.travelDate &&
      ((['BUS', 'FLIGHT'].includes(item?.vertical) && item?.passengers) ||
         (item?.vertical === 'CAR' && item?.rentalHours))
      ? new Date(order.travelDate).toISOString().slice(0, 16).replace('T', ' ')
      : day(order.travelDate)
}

/**
 * Fires an order event, filling the template variables from the order itself.
 *
 * Call sites pass an id and nothing else. Centralising the lookup is what keeps
 * `{{amount}}` meaning the same thing in every message — a confirmation that
 * quotes a different total from the receipt is worse than no message at all.
 *
 * `sms`: whether the customer may be texted when no push gets through — only
 * for a new booking and a completed one (2026-10-26), so no by default.
 * `office`: the stage of the booking to e-mail the office about.
 */
export const notifyOrder = async (
   event: NotificationEvent,
   orderId: Types.ObjectId,
   { sms = false, office }: { sms?: boolean; office?: BookingStage } = {}
) => {
   // First, so an order with no customer phone still reaches the office. It
   // never throws and is not awaited: it cannot fail or slow the caller.
   if (office) void emailOffice(office, orderId)
   try {
      const order = await Order.findById(orderId)
      if (!order) return 0
      const customer = await Customer.findById(order.customer)
      if (!customer?.phone) return 0

      const link = orderLink(order.reference)
      // A transfer: its ride says where, with whom and in what.
      const ride =
         order.items?.[0]?.vertical === 'TRANSFER'
            ? await Ride.findOne({ order: order._id })
                 .populate('driver', 'name phone')
                 .populate('vehicle', 'make model color plate')
            : null
      const rv = ride ? rideVars(ride, ride.driver as any, ride.vehicle as any) : null
      // A ride that has ended was texted "ride finished": its completed booking is not texted again.
      const text = sms && !(event === NOTIFICATION_EVENTS.ORDER_COMPLETED && ride?.status === RIDE_STATUS.COMPLETED)

      // A cash ride is paid to the driver at the end of it, so its booking
      // text is not "pay at the office by…". The usual text when the office
      // has no TRANSFER_BOOKED template yet: a guest must still get the link.
      const booked =
         event === NOTIFICATION_EVENTS.ORDER_CONFIRMED &&
         ride &&
         order.paymentMethod === 'CASH' &&
         (await NotificationTemplate.exists({ event: NOTIFICATION_EVENTS.TRANSFER_BOOKED, isActive: true }))

      return await notify({
         event: booked ? NOTIFICATION_EVENTS.TRANSFER_BOOKED : event,
         recipient: customer.phone,
         /**
          * The tracking link is appended when the template does not already
          * place it. A guest has no other way back to their booking, so it must
          * not depend on whoever last edited the template remembering to
          * include the variable.
          */
         appendIfMissing: link
            ? { token: '{{order_link}}', text: `\n${link}` }
            : undefined,
         order: order._id,
         customer: customer._id,
         sms: text,
         // The language the customer booked in (the site's, at checkout), else
         // the one on their record, else French.
         locale: customerLocale(order.consent?.locale, customer.locale),
         vars: {
            customer_name: [customer.firstName, customer.lastName].filter(Boolean).join(' '),
            order_ref: order.reference,
            amount:
               order.priceRequest && !order.priceRequest.setAt
                  ? PRICE_LATER[customerLocale(order.consent?.locale, customer.locale)]
                  : money(order.chargedTotal, order.chargedCurrency),
            currency: order.chargedCurrency,
            departure_date: travelWhen(order),
            listing_title: order.items?.[0]?.listingLabel ?? '',
            deadline: day(order.cashDeadline),
            order_link: link,
            // A transfer leaves at a time, from a place, with a named driver.
            ...(rv
               ? {
                    departure_date: rv.departure_date,
                    pickup: rv.pickup,
                    dropoff: rv.dropoff,
                    driver_name: rv.driver_name,
                    driver_phone: rv.driver_phone,
                    vehicle: rv.vehicle,
                    customer_phone: rv.customer_phone,
                    ride_link: link,
                 }
               : {}),
         },
      })
   } catch (err) {
      console.error(`[notify] ${event} for order failed:`, (err as Error).message)
      return 0
   }
}
