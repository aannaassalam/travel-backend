import { Model, Types } from 'mongoose'

import { CUSTOMER_MAIL, MailLocale } from '../constants/customerMail.defaults'
import { customerLocale, LISTING_STATUS, VERTICALS } from '../constants/domain.constants'
import { AnnouncedItem, AnnouncedKind, Announcement, IAnnouncement } from '../model/announcementModel'
import { Customer } from '../model/customerModel.admin'
import { DutyFreeCategory, DutyFreeProduct, DutyFreeShop } from '../model/dutyFreeModel'
import { Equipment } from '../model/equipmentModel'
import { Hotel } from '../model/hotelModel'
import { JobPosting } from '../model/jobModel'
import { Listing } from '../model/listingModel'
import { Restaurant } from '../model/restaurantModel'
import { getSettings } from '../model/settingsModel'
import { Localized, resolveLocalized, toLocalized } from '../model/shared.schema'
import { Parking, SaleVehicle } from '../model/vehicleSaleModel'
import { emailConfigured, sendEmail } from '../utils/email_sms'
import { esc } from './notifications/officeMail.service'
import { fill, mailButton, mailPage, siteUrl, unsubscribeToken } from './notifications/customerMail.service'
import { vehicleLabel } from './vehicleSale.service'

/**
 * "Could the system send an e-mail to all customers when we publish a new job
 * posting or a new item?" (the client, 2026-12-28).
 *
 * What is new is found by looking, not by a hook in every screen that
 * publishes: every ten minutes the published records are compared with those
 * already seen, so the import, a scheduled publication and an approved job
 * count like a click on "Publish". The first look marks all that is online as
 * seen: nobody is written to about the old catalogue.
 *
 * Grouped, so an office entering twenty generators sends one e-mail and not
 * twenty: it leaves once nothing new came for QUIET_MS, and at most once every
 * GAP_MS. Twenty a day would have the address marked as spam, and with it the
 * messages customers need.
 *
 * Sent one by one, slowly (the mailbox's own server sends them, and hosts cap
 * how many an hour), remembering the last customer written to: a restart goes
 * on from there.
 */

const MINUTE = 60_000
export const QUIET_MS = 30 * MINUTE
export const GAP_MS = 24 * 60 * MINUTE
/** A sending that cannot finish (the mail server refusing) is given up after this. */
const GIVE_UP_MS = 48 * 60 * MINUTE
const LOCK_MS = 5 * MINUTE
/** Items shown in one e-mail; the rest are counted under them. */
export const MAX_SHOWN = 12
const FAILURES_IN_A_ROW = 5
const perMinute = () => Math.min(Math.max(Number(process.env.ANNOUNCE_PER_MINUTE) || 30, 1), 600)

const PUBLISHED = LISTING_STATUS.PUBLISHED

type NewsItem = IAnnouncement['items'][number]
interface Source {
   kind: AnnouncedKind
   model: Model<any>
   filter: Record<string, any> | (() => Promise<Record<string, any>>)
   fields: string
   item: (doc: any, more: Map<string, any>) => Omit<NewsItem, 'kind'>
   /** What `item` needs beside the documents. */
   load?: (docs: any[]) => Promise<Map<string, any>>
}

const LISTING_PATHS: Record<string, string> = {
   FLIGHT: '/flights/offer/',
   BUS: '/bus/route/',
   CAR: '/cars/vehicle/',
   ACTIVITY: '/activities/activity/',
   PROPERTY: '/property/listing/',
}

const listing = (vertical: keyof typeof VERTICALS): Source => ({
   kind: vertical as AnnouncedKind,
   model: Listing,
   filter: { vertical, status: PUBLISHED },
   fields: 'title city images slug',
   item: (l) => ({ label: toLocalized(l.title), city: l.city, image: l.images?.[0], path: LISTING_PATHS[vertical] + l.slug }),
})

const equipment = (mode: 'RENTAL' | 'SALE'): Source => ({
   kind: `EQUIPMENT_${mode}`,
   model: Equipment,
   filter: { mode, status: PUBLISHED },
   fields: 'name city images slug',
   item: (e) => ({ label: toLocalized(e.name), city: e.city, image: e.images?.[0], path: `/equipment/${e.slug}` }),
})

/** Everything a customer can open, jobs first: what each is, and where. */
const SOURCES: Source[] = [
   {
      kind: 'JOB',
      model: JobPosting,
      filter: { status: 'OPEN' },
      fields: 'title city reference',
      item: (j) => ({ label: { fr: j.title }, city: j.city, path: `/jobs/${j.reference}` }),
   },
   {
      kind: 'HOTEL',
      model: Hotel,
      filter: { status: PUBLISHED },
      fields: 'name city images slug',
      item: (h) => ({ label: toLocalized(h.name), city: h.city, image: h.images?.[0], path: `/hotels/hotel/${h.slug}` }),
   },
   listing('ACTIVITY'),
   listing('FLIGHT'),
   listing('BUS'),
   listing('CAR'),
   {
      kind: 'RESTAURANT',
      model: Restaurant,
      filter: { status: PUBLISHED },
      fields: 'name city images slug',
      item: (r) => ({ label: toLocalized(r.name), city: r.city, image: r.images?.[0], path: `/restaurants/${r.slug}` }),
   },
   {
      kind: 'GIFT',
      model: DutyFreeProduct,
      filter: async () => ({ status: PUBLISHED, shop: { $in: await DutyFreeShop.distinct('_id', { status: PUBLISHED }) } }),
      fields: 'name images category',
      load: async (docs) => {
         const cats = await DutyFreeCategory.find({ _id: { $in: docs.map((d) => d.category) } }).select('slug').lean()
         return new Map(cats.map((c) => [String(c._id), c.slug]))
      },
      item: (p, slugs) => ({
         label: toLocalized(p.name),
         image: p.images?.[0],
         path: `/duty-free${slugs.has(String(p.category)) ? `/${slugs.get(String(p.category))}` : ''}`,
      }),
   },
   {
      kind: 'VEHICLE_SALE',
      model: SaleVehicle,
      filter: async () => ({
         status: PUBLISHED,
         availability: 'AVAILABLE',
         parking: { $in: await Parking.distinct('_id', { status: PUBLISHED }) },
      }),
      fields: 'title make model year images stockRef parking',
      load: async (docs) => {
         const parkings = await Parking.find({ _id: { $in: docs.map((d) => d.parking) } }).select('city').lean()
         return new Map(parkings.map((p) => [String(p._id), p.city]))
      },
      item: (v, towns) => ({
         label: v.title?.fr ? toLocalized(v.title) : { fr: vehicleLabel(v) },
         city: towns.get(String(v.parking)),
         image: v.images?.[0],
         path: `/vehicles/${v.stockRef}`,
      }),
   },
   listing('PROPERTY'),
   equipment('RENTAL'),
   equipment('SALE'),
]

/** An id for the marker that the first look was taken. */
const START = new Types.ObjectId('000000000000000000000001')

/**
 * Looks at everything published and files what was not seen before: WAITING
 * for the next e-mail, or SKIPPED on the first look ever and while the e-mails
 * are switched off. Returns how many are newly waiting.
 */
export const scanNewItems = async (now = new Date()) => {
   const [settings, started] = await Promise.all([getSettings(), AnnouncedItem.exists({ ref: START })])
   const state = started && settings.announceNewItems !== false ? ('WAITING' as const) : ('SKIPPED' as const)
   let found = 0
   for (const s of SOURCES) {
      const filter = typeof s.filter === 'function' ? await s.filter() : s.filter
      const [ids, seen] = await Promise.all([s.model.distinct('_id', filter), AnnouncedItem.distinct('ref', { kind: s.kind })])
      const known = new Set(seen.map(String))
      const fresh = ids.filter((id: any) => !known.has(String(id)))
      if (!fresh.length) continue
      await AnnouncedItem.bulkWrite(
         fresh.map((ref: any) => ({
            updateOne: { filter: { ref }, update: { $setOnInsert: { ref, kind: s.kind, seenAt: now, state } }, upsert: true },
         })),
         { ordered: false }
      )
      found += fresh.length
   }
   // Last: a first look cut short is taken again whole.
   if (!started) await AnnouncedItem.updateOne({ ref: START }, { $setOnInsert: { kind: 'START', seenAt: now, state: 'SKIPPED' } }, { upsert: true })
   return state === 'WAITING' ? found : 0
}

/** What waits to be sent, still online, as the e-mail shows it. Gone ones are dropped from the wait. */
export const waitingItems = async (): Promise<(NewsItem & { ref: Types.ObjectId })[]> => {
   const waiting = await AnnouncedItem.find({ state: 'WAITING' }).sort({ seenAt: -1 }).limit(500).lean()
   if (!waiting.length) return []
   const out: (NewsItem & { ref: Types.ObjectId })[] = []
   for (const s of SOURCES) {
      const refs = waiting.filter((w) => w.kind === s.kind).map((w) => w.ref)
      if (!refs.length) continue
      const filter = typeof s.filter === 'function' ? await s.filter() : s.filter
      const docs = await s.model.find({ $and: [filter, { _id: { $in: refs } }] }).select(s.fields).lean()
      const more = s.load ? await s.load(docs) : new Map()
      out.push(...docs.map((d: any) => ({ kind: s.kind, ref: d._id, ...s.item(d, more) })))
   }
   return out
}

/** Customers who gave an address and still want the news. */
export const AUDIENCE = {
   email: { $nin: [null, ''] },
   isBlocked: { $ne: true },
   deletedAt: null,
   newsUnsubscribedAt: null,
}

/** The one e-mail for one customer's language. Pure. */
export const newsMail = (items: NewsItem[], locale: MailLocale, name: string, token: string, site = siteUrl()) => {
   const w = CUSTOMER_MAIL[locale]
   const labelOf = (i: NewsItem) => resolveLocalized(i.label as Localized, locale)
   const subject = (items.length === 1 ? fill(w.newsSubjectOne, { item: labelOf(items[0]) }) : fill(w.newsSubjectMany, { n: items.length })).replace(/\s+/g, ' ')
   const shown = items.slice(0, MAX_SHOWN)
   const rest = items.length - shown.length
   const hello = fill(w.hello, { name }).replace(/\s+([,:!，！،])/g, '$1')
   const stop = `${site}/unsubscribe?token=${token}`
   const row = (i: NewsItem) => {
      const href = esc(site + i.path)
      const photo = /^https:\/\//.test(i.image ?? '')
         ? `<td width="96" style="padding:12px 0"><a href="${href}"><img src="${esc(i.image)}" width="84" height="64" alt="" style="display:block;border-radius:8px;object-fit:cover"></a></td>`
         : ''
      return (
         `<tr style="border-bottom:1px solid #eee">${photo}<td${photo ? '' : ' colspan="2"'} style="padding:12px 0">` +
         `<span style="color:#6b7280;font-size:12px">${esc([w.kinds[i.kind], i.city].filter(Boolean).join(' · '))}</span><br>` +
         `<a href="${href}" style="color:#0a2540;font-weight:bold;text-decoration:none">${esc(labelOf(i))}</a></td></tr>`
      )
   }
   return {
      subject,
      html: mailPage(
         locale,
         `<p>${esc(hello)}</p><p>${esc(w.newsIntro)}</p>` +
            `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${shown.map(row).join('')}</table>` +
            `${rest ? `<p>${esc(fill(w.more, { n: rest }))}</p>` : ''}<p style="margin-top:22px">${mailButton(items.length === 1 ? site + items[0].path : site, items.length === 1 ? w.see : w.seeSite)}</p>`,
         `${esc(w.newsWhy)}<br><a href="${esc(stop)}" style="color:#6b7280">${esc(w.unsubscribe)}</a>`
      ),
      text: [
         hello,
         '',
         w.newsIntro,
         '',
         ...shown.map((i) => `- ${[w.kinds[i.kind], labelOf(i), i.city].filter(Boolean).join(' · ')}\n  ${site}${i.path}`),
         ...(rest ? ['', fill(w.more, { n: rest })] : []),
         '',
         w.newsWhy,
         `${w.unsubscribe}: ${stop}`,
      ].join('\n'),
   }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Writes to every customer after the last one written to, until the end or the mail server stops answering. */
const send = async (a: IAnnouncement, pause: number) => {
   const api = (process.env.API_PUBLIC_URL || '').replace(/\/$/, '')
   // Two records may share an address: one e-mail each. (Not across a restart, where at worst a second one goes.)
   const written = new Set<string>()
   let failures = 0
   for (;;) {
      const customer: any = await Customer.findOne({ ...AUDIENCE, ...(a.lastCustomer ? { _id: { $gt: a.lastCustomer } } : {}) })
         .sort({ _id: 1 })
         .select('firstName lastName email locale')
         .lean()
      if (!customer) {
         await Announcement.updateOne({ _id: a._id }, { $set: { status: 'SENT', finishedAt: new Date() }, $unset: { lockedUntil: 1 } })
         return
      }
      const previous = a.lastCustomer
      a.lastCustomer = customer._id
      let result: 'sent' | 'failed' | null = null
      if (!written.has(customer.email)) {
         written.add(customer.email)
         const token = unsubscribeToken(customer._id)
         const mail = newsMail(a.items, customerLocale(customer.locale) as MailLocale, customer.firstName ?? '', token)
         try {
            await sendEmail({
               email: customer.email,
               ...mail,
               headers: {
                  // One tap in Gmail or Outlook, as they ask of senders to many.
                  'List-Unsubscribe': api ? `<${api}/api/v1/unsubscribe/${token}>` : `<${siteUrl()}/unsubscribe?token=${token}>`,
                  ...(api ? { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {}),
               },
            })
            result = 'sent'
            failures = 0
         } catch {
            result = 'failed'
            // Several in a row is the server, not the addresses: stop, and go on from here next time.
            if (++failures >= FAILURES_IN_A_ROW) {
               await Announcement.updateOne({ _id: a._id }, { $set: { lastCustomer: previous }, $unset: { lockedUntil: 1 } })
               return
            }
         }
      }
      await Announcement.updateOne(
         { _id: a._id },
         { $set: { lastCustomer: customer._id, lockedUntil: new Date(Date.now() + LOCK_MS) }, ...(result ? { $inc: { [result]: 1 } } : {}) }
      )
      if (result) await wait(pause)
   }
}

/** Goes on with a sending no process is on: one just made, or one a restart cut short. */
const sendOpen = async (now: Date, pause: number) => {
   await Announcement.updateMany(
      { status: 'SENDING', createdAt: { $lt: new Date(now.getTime() - GIVE_UP_MS) } },
      { $set: { status: 'SENT', finishedAt: now }, $unset: { lockedUntil: 1 } }
   )
   const mine = await Announcement.findOneAndUpdate(
      { status: 'SENDING', $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
      { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) } },
      { new: true }
   ).lean()
   if (mine) await send(mine as any, pause)
   return Boolean(mine)
}

/**
 * The job (every ten minutes): looks for what is new, makes the next e-mail
 * when it is due, and sends. Returns what it did, for the log and the checks.
 */
export const announceNewItems = async ({ now = new Date(), pause = MINUTE / perMinute() } = {}): Promise<'sent' | 'waiting' | 'nothing' | 'off'> => {
   await scanNewItems(now)
   if (!emailConfigured()) return 'off'
   if (await sendOpen(now, pause)) return 'sent'
   if ((await getSettings()).announceNewItems === false) return 'off'

   const [newest, last] = await Promise.all([
      AnnouncedItem.findOne({ state: 'WAITING' }).sort({ seenAt: -1 }).lean(),
      Announcement.findOne().sort({ createdAt: -1 }).select('createdAt').lean(),
   ])
   if (!newest) return 'nothing'
   if (now.getTime() - newest.seenAt.getTime() < QUIET_MS) return 'waiting'
   if (last && now.getTime() - last.createdAt.getTime() < GAP_MS) return 'waiting'

   const items = await waitingItems()
   const upTo = { state: 'WAITING', seenAt: { $lte: newest.seenAt } }
   if (!items.length) {
      await AnnouncedItem.updateMany(upTo, { $set: { state: 'SKIPPED' } })
      return 'nothing'
   }
   await Announcement.create({
      items: items.map(({ ref: _ref, ...i }) => i),
      recipients: await Customer.countDocuments(AUDIENCE),
      createdAt: now,
   })
   await AnnouncedItem.updateMany(upTo, { $set: { state: 'SENT' } })
   await sendOpen(now, pause)
   return 'sent'
}

/** Who gets the news, who stopped it, and who gave no address. */
export const audienceCounts = async () => {
   const active = { deletedAt: null, isBlocked: { $ne: true } }
   const [subscribed, unsubscribed, withoutEmail] = await Promise.all([
      Customer.countDocuments(AUDIENCE),
      Customer.countDocuments({ ...active, email: { $nin: [null, ''] }, newsUnsubscribedAt: { $ne: null } }),
      Customer.countDocuments({ ...active, email: { $in: [null, ''] } }),
   ])
   return { subscribed, unsubscribed, withoutEmail }
}
