import { pointNeedsAddress } from '../../model/dutyFreeModel'
import { publicFee, toLocalized } from '../../model/shared.schema'
import { inAllCurrencies } from '../../services/fx.service'
import { FieldMap, present, presentList } from '../../utils/present'
import { promotionOf } from './catalogue.dto'

/**
 * Duty Free, public side. §14.3: allow-lists with no field for the cost, the
 * margin, the shop's phone or address, or anything the office types for
 * itself. Texts are `{ lang: text }`, only the languages with text.
 */

const categoryFields: FieldMap<any> = {
   id: (c) => c._id.toString(),
   slug: (c) => c.slug,
   name: (c) => toLocalized(c.name),
   image: (c) => c.image || undefined,
   /** Products on sale in it now, across its shops. */
   productCount: (c) => c.productCount ?? 0,
}

export const presentDutyFreeCategories = (c: any[]) => presentList(c, categoryFields)
export const presentDutyFreeCategory = (c: any) => present(c, categoryFields)

/** The shop a product is sold by: what the card says, and the fee checkout adds once per shop. */
const shopBlock = (s: any) =>
   s?._id
      ? {
           id: s._id.toString(),
           slug: s.slug,
           name: toLocalized(s.name),
           city: s.city || undefined,
           /** Once per order for this shop, whatever the quantities; absent when none. */
           processingFee: publicFee(s.processingFee),
        }
      : undefined

/** A product read with its shop and category (`shop`, `category` documents). */
const productFields: FieldMap<any> = {
   id: (p) => p._id.toString(),
   name: (p) => toLocalized(p.name),
   description: (p) => toLocalized(p.description),
   sellPrice: (p) => inAllCurrencies(p.sellPrice),
   promotion: (p) => promotionOf(p),
   images: (p) => p.images ?? [],
   videoUrl: (p) => p.videoUrl || undefined,
   /** "In stock": an out-of-stock product stays listed, greyed and unorderable. */
   isAvailable: (p) => p.isAvailable !== false,
   shop: (p) => shopBlock(p.shop),
   /** Its category (a category document: its own, or a legacy product's shop's first); null when neither. */
   category: (p) => (p.category?._id ? { id: p.category._id.toString(), name: toLocalized(p.category.name) } : null),
}

export const presentDutyFreeProducts = (p: any[]) => presentList(p, productFields)

/** A delivery point: its fee before the customer commits (re-read at checkout). */
const pointFields: FieldMap<any> = {
   id: (p) => p._id.toString(),
   name: (p) => toLocalized(p.name),
   city: (p) => p.city || undefined,
   kind: (p) => p.kind,
   /** The office's own address, for "Our office" only. */
   address: (p) => (p.kind === 'OFFICE' && p.address ? p.address : undefined),
   fee: (p) => inAllCurrencies(p.fee),
   etaMinutes: (p) => p.etaMinutes,
   /** Every point but the office asks for an address (which terminal, hotel, restaurant, or any). */
   needsAddress: (p) => pointNeedsAddress(p.kind),
}

export const presentDutyFreePoints = (p: any[]) => presentList(p, pointFields)
