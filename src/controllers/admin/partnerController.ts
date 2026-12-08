import { NextFunction, Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'

import { CompanyType, JobPosting, Recruiter } from '../../model/jobModel'
import { IPartner, Partner } from '../../model/partnerModel'
import { createDoc, deleteDoc, updateDoc } from '../../services/adminCrud.service'
import AppError from '../../utils/appError'
import catchAsync from '../../utils/catchAsync'
import { isOwnPublicFile } from '../../utils/ownFile'
import { pick } from '../../utils/pick'
import { FieldMap, present, presentList } from '../../utils/present'
import { sendResponse } from '../../utils/response'

/**
 * Partners: a name, a logo and a website, shown as a row of logos on the
 * website's homepage and the app's Explore screen. Website content, not
 * inventory — edited under the content permissions.
 */

const ENTITY = 'Partner'
/** Where the logos are stored: the upload route pins it, the save checks it. */
const LOGO_FOLDER = 'partners'
export const EDITABLE = [
   'name',
   'logo',
   'website',
   'sortOrder',
   'isActive',
   // Recruitment (2026-11-27).
   'companyType',
   'recruits',
   'showOnHomepage',
   'phone',
   'email',
   'address',
] as const

export const partnerFields: FieldMap<IPartner> = {
   id: (p) => p._id.toString(),
   name: (p) => p.name,
   logo: (p) => p.logo,
   website: (p) => p.website,
   sortOrder: (p) => p.sortOrder,
   isActive: (p) => p.isActive,
   companyType: (p) => (p.companyType ? String((p.companyType as any)._id ?? p.companyType) : null),
   recruits: (p) => Boolean(p.recruits),
   showOnHomepage: (p) => p.showOnHomepage !== false,
   phone: (p) => p.phone ?? '',
   email: (p) => p.email ?? '',
   address: (p) => p.address ?? '',
   version: (p) => (p as any).__v,
   updatedAt: (p) => p.updatedAt,
}

/**
 * A page a visitor's browser can open: http or https, nothing else (`javascript:`, `tel:`…),
 * written out as the public list checks it: the parser alone also takes `https:/acme.cd`,
 * saved here and then dropped from the website without a word.
 */
const isWebAddress = (raw: string) => {
   try {
      return /^https?:\/\//i.test(raw) && ['http:', 'https:'].includes(new URL(raw).protocol)
   } catch {
      return false
   }
}

/** Each refusal says which box to fix. Only what the body carries is checked. */
export const checkPartner = (body: Record<string, any>) => {
   if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.replace(/\0/g, '').trim() : ''
      if (!name) throw new AppError('The partner name is required', 400)
      if (name.length > 120) throw new AppError('The partner name is limited to 120 characters', 400)
      body.name = name
   }
   // It goes into a page every visitor loads: only what the logo upload on
   // this screen hands back — our storage, this folder, a generated name — as
   // the website's own pictures are checked (see `isOwnPublicFile`). Blank is
   // allowed (2026-12-04): the model then keeps the company off the homepage.
   if (body.logo === null) body.logo = ''
   if (body.logo !== undefined && body.logo !== '' && !isOwnPublicFile(body.logo, LOGO_FOLDER, '(\\.[a-z0-9]{1,5})?')) {
      throw new AppError('Logo: upload the picture from this screen', 400)
   }
   if (body.website !== undefined) {
      const website = body.website === null ? '' : typeof body.website === 'string' ? body.website.trim() : undefined
      if (website === undefined || website.length > 500 || (website && !isWebAddress(website))) {
         throw new AppError('Website: a full address starting with https:// (or http://), or blank', 400)
      }
      body.website = website
   }
   if (body.sortOrder !== undefined) {
      // A blank box is not 0 by accident: Number('') would be.
      const order = body.sortOrder === '' || body.sortOrder === null ? NaN : Number(body.sortOrder)
      if (!Number.isFinite(order)) throw new AppError('The order must be a number', 400)
      body.sortOrder = order
   }
   if (body.isActive !== undefined) body.isActive = Boolean(body.isActive)
   // Recruitment: the company type is picked from the list (checked against it by the caller); the contacts are the office's.
   if (body.companyType !== undefined) {
      if (body.companyType === null || body.companyType === '') body.companyType = null
      else if (!isValidObjectId(String(body.companyType))) throw new AppError('Company type: choose one from the list', 400)
   }
   if (body.recruits !== undefined) body.recruits = Boolean(body.recruits)
   if (body.showOnHomepage !== undefined) body.showOnHomepage = Boolean(body.showOnHomepage)
   for (const [field, label, max] of [
      ['phone', 'Phone', 40],
      ['email', 'E-mail', 200],
      ['address', 'Address', 300],
   ] as const) {
      if (body[field] === undefined) continue
      const v = typeof body[field] === 'string' ? body[field].replace(/\0/g, '').trim() : body[field] === null ? '' : undefined
      if (v === undefined || v.length > max) throw new AppError(`${label}: text of ${max} characters at most`, 400)
      body[field] = v
   }
   if (body.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email)) throw new AppError('E-mail: that address is not valid', 400)
}

/** The company type, when one is set, must be in the list. */
export const checkCompanyType = async (body: Record<string, any>) => {
   if (body.companyType && !(await CompanyType.exists({ _id: body.companyType }))) {
      throw new AppError('Company type: choose one from the list', 400)
   }
}

/** GET /partners — the whole list, in the website's order: a few dozen, never thousands. */
export const listPartners = catchAsync(async (_req: Request, res: Response) => {
   const partners = await Partner.find()
      .collation({ locale: 'fr', strength: 1 })
      .sort({ sortOrder: 1, name: 1 })
      .limit(1000)
   return sendResponse(res, 200, 'OK', { items: presentList(partners, partnerFields) })
})

export const createPartner = catchAsync(async (req: Request, res: Response) => {
   const body = pick(req.body, EDITABLE)
   // The name is required; blank so the check names it. The logo, to show on the homepage (the model).
   body.name ??= ''
   checkPartner(body)
   await checkCompanyType(body)
   const partner = await createDoc<IPartner>(req, Partner, body, { entityType: ENTITY })
   return sendResponse(res, 201, 'Partner added', { partner: present(partner, partnerFields) })
})

export const updatePartner = catchAsync(async (req: Request, res: Response) => {
   const body = pick(req.body, EDITABLE)
   checkPartner(body)
   await checkCompanyType(body)
   const partner = await updateDoc<IPartner>(req, Partner, req.params.id, body, {
      entityType: ENTITY,
   })
   return sendResponse(res, 200, 'Partner saved', { partner: present(partner, partnerFields) })
})

/** DELETE /partners/:id — nothing else points at a partner, so it can always go. */
export const deletePartner = catchAsync(
   async (req: Request, res: Response, next: NextFunction) => {
      if (!isValidObjectId(req.params.id)) return next(new AppError('Partner not found', 404))
      // Recruitment points at a partner: its postings and recruiters keep it.
      const used = (await JobPosting.countDocuments({ company: req.params.id })) + (await Recruiter.countDocuments({ company: req.params.id }))
      if (used) return next(new AppError(`${used} job posting(s) or recruiter(s) belong to this company. Switch it off instead.`, 409, 'IN_USE'))
      await deleteDoc(req, Partner, { _id: req.params.id }, { entityType: ENTITY })
      return sendResponse(res, 200, 'Partner deleted', {})
   }
)

/**
 * In front of the shared upload handler on POST /partners/logo: whoever may
 * edit partners may add a logo — public, in this folder and nowhere else —
 * without the inventory permission the general upload asks for.
 */
export const partnerLogosOnly = (req: Request, _res: Response, next: NextFunction) => {
   req.body = { ...req.body, folder: LOGO_FOLDER, visibility: 'public' }
   next()
}
