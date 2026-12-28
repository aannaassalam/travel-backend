import type { AnnouncedKind } from '../model/announcementModel'
import type { LOCALES } from './domain.constants'

/**
 * The words of the e-mails customers get, in the seven languages: the news of
 * new items and the price of equipment booked without one (2026-12-28).
 * {n}, {item}, {name}, {ref}, {amount} and {day} are filled in.
 */
export type MailLocale = (typeof LOCALES)[number]

export interface MailWords {
   hello: string
   newsSubjectOne: string
   newsSubjectMany: string
   newsIntro: string
   see: string
   more: string
   seeSite: string
   newsWhy: string
   unsubscribe: string
   priceSubject: string
   priceIntro: string
   priceAmount: string
   pricePay: string
   priceButton: string
   kinds: Record<AnnouncedKind, string>
}

export const CUSTOMER_MAIL: Record<MailLocale, MailWords> = {
   fr: {
      hello: 'Bonjour {name},',
      newsSubjectOne: 'Nouveau sur Flexi Agency : {item}',
      newsSubjectMany: '{n} nouveautés sur Flexi Agency',
      newsIntro: 'Voici ce qui vient d’être publié sur Flexi Agency.',
      see: 'Voir',
      more: 'Et {n} autres nouveautés sur le site.',
      seeSite: 'Voir le site',
      newsWhy: 'Vous recevez cet e-mail parce que vous avez laissé votre adresse à Flexi Agency.',
      unsubscribe: 'Ne plus recevoir les nouveautés',
      priceSubject: 'Le prix de votre demande {ref}',
      priceIntro: 'Nous avons évalué votre demande « {item} » (réservation {ref}). Voici le prix :',
      priceAmount: 'Prix total',
      pricePay: 'Pour confirmer, réglez avant le {day} à notre agence ou par mobile money, en donnant la référence {ref}.',
      priceButton: 'Voir ma réservation',
      kinds: {
         JOB: 'Offre d’emploi', HOTEL: 'Hôtel', ACTIVITY: 'Tourisme', FLIGHT: 'Billet d’avion', BUS: 'Billet de bus', CAR: 'Location de véhicule',
         RESTAURANT: 'Restaurant', GIFT: 'Cadeau', VEHICLE_SALE: 'Voiture à vendre', PROPERTY: 'Immobilier',
         EQUIPMENT_RENTAL: 'Location d’équipement', EQUIPMENT_SALE: 'Installation d’équipement',
      },
   },
   en: {
      hello: 'Hello {name},',
      newsSubjectOne: 'New on Flexi Agency: {item}',
      newsSubjectMany: '{n} new items on Flexi Agency',
      newsIntro: 'Here is what has just been published on Flexi Agency.',
      see: 'View',
      more: 'And {n} more new items on the website.',
      seeSite: 'Visit the website',
      newsWhy: 'You receive this e-mail because you gave your address to Flexi Agency.',
      unsubscribe: 'Stop receiving news',
      priceSubject: 'The price for your request {ref}',
      priceIntro: 'We have assessed your request “{item}” (booking {ref}). Here is the price:',
      priceAmount: 'Total price',
      pricePay: 'To confirm, pay by {day} at our office or by mobile money, quoting the reference {ref}.',
      priceButton: 'View my booking',
      kinds: {
         JOB: 'Job posting', HOTEL: 'Hotel', ACTIVITY: 'Tourism', FLIGHT: 'Flight ticket', BUS: 'Bus ticket', CAR: 'Car rental',
         RESTAURANT: 'Restaurant', GIFT: 'Gift', VEHICLE_SALE: 'Car for sale', PROPERTY: 'Real estate',
         EQUIPMENT_RENTAL: 'Equipment rental', EQUIPMENT_SALE: 'Equipment installation',
      },
   },
   pt: {
      hello: 'Olá {name},',
      newsSubjectOne: 'Novidade na Flexi Agency: {item}',
      newsSubjectMany: '{n} novidades na Flexi Agency',
      newsIntro: 'Eis o que acaba de ser publicado na Flexi Agency.',
      see: 'Ver',
      more: 'E mais {n} novidades no site.',
      seeSite: 'Visitar o site',
      newsWhy: 'Recebe este e-mail porque deixou o seu endereço à Flexi Agency.',
      unsubscribe: 'Deixar de receber novidades',
      priceSubject: 'O preço do seu pedido {ref}',
      priceIntro: 'Avaliámos o seu pedido «{item}» (reserva {ref}). Eis o preço:',
      priceAmount: 'Preço total',
      pricePay: 'Para confirmar, pague até {day} na nossa agência ou por mobile money, indicando a referência {ref}.',
      priceButton: 'Ver a minha reserva',
      kinds: {
         JOB: 'Oferta de emprego', HOTEL: 'Hotel', ACTIVITY: 'Turismo', FLIGHT: 'Bilhete de avião', BUS: 'Bilhete de autocarro', CAR: 'Aluguer de viatura',
         RESTAURANT: 'Restaurante', GIFT: 'Presente', VEHICLE_SALE: 'Carro à venda', PROPERTY: 'Imobiliário',
         EQUIPMENT_RENTAL: 'Aluguer de equipamento', EQUIPMENT_SALE: 'Instalação de equipamento',
      },
   },
   es: {
      hello: 'Hola {name}:',
      newsSubjectOne: 'Novedad en Flexi Agency: {item}',
      newsSubjectMany: '{n} novedades en Flexi Agency',
      newsIntro: 'Esto es lo que se acaba de publicar en Flexi Agency.',
      see: 'Ver',
      more: 'Y {n} novedades más en el sitio web.',
      seeSite: 'Visitar el sitio web',
      newsWhy: 'Recibe este correo porque dejó su dirección a Flexi Agency.',
      unsubscribe: 'Dejar de recibir novedades',
      priceSubject: 'El precio de su solicitud {ref}',
      priceIntro: 'Hemos evaluado su solicitud «{item}» (reserva {ref}). Este es el precio:',
      priceAmount: 'Precio total',
      pricePay: 'Para confirmar, pague antes del {day} en nuestra agencia o por mobile money, indicando la referencia {ref}.',
      priceButton: 'Ver mi reserva',
      kinds: {
         JOB: 'Oferta de empleo', HOTEL: 'Hotel', ACTIVITY: 'Turismo', FLIGHT: 'Billete de avión', BUS: 'Billete de autobús', CAR: 'Alquiler de vehículo',
         RESTAURANT: 'Restaurante', GIFT: 'Regalo', VEHICLE_SALE: 'Coche en venta', PROPERTY: 'Bienes raíces',
         EQUIPMENT_RENTAL: 'Alquiler de equipo', EQUIPMENT_SALE: 'Instalación de equipo',
      },
   },
   zh: {
      hello: '{name}，您好！',
      newsSubjectOne: 'Flexi Agency 新上线：{item}',
      newsSubjectMany: 'Flexi Agency 有 {n} 项新内容',
      newsIntro: '以下是 Flexi Agency 刚刚发布的内容。',
      see: '查看',
      more: '网站上还有另外 {n} 项新内容。',
      seeSite: '访问网站',
      newsWhy: '您收到此邮件，是因为您曾向 Flexi Agency 留下邮箱地址。',
      unsubscribe: '不再接收新内容邮件',
      priceSubject: '您的申请 {ref} 的价格',
      priceIntro: '我们已评估您的申请“{item}”（预订号 {ref}）。价格如下：',
      priceAmount: '总价',
      pricePay: '如需确认，请在 {day} 之前到我们的办事处或通过移动支付付款，并提供编号 {ref}。',
      priceButton: '查看我的预订',
      kinds: {
         JOB: '招聘信息', HOTEL: '酒店', ACTIVITY: '旅游', FLIGHT: '机票', BUS: '车票', CAR: '租车',
         RESTAURANT: '餐厅', GIFT: '礼品', VEHICLE_SALE: '待售汽车', PROPERTY: '房地产',
         EQUIPMENT_RENTAL: '设备租赁', EQUIPMENT_SALE: '设备安装',
      },
   },
   ar: {
      hello: 'مرحبًا {name}،',
      newsSubjectOne: 'جديد على Flexi Agency: {item}',
      newsSubjectMany: '{n} من الجديد على Flexi Agency',
      newsIntro: 'إليك ما نُشر للتو على Flexi Agency.',
      see: 'عرض',
      more: 'وهناك {n} أخرى جديدة على الموقع.',
      seeSite: 'زيارة الموقع',
      newsWhy: 'تصلك هذه الرسالة لأنك تركت عنوان بريدك لدى Flexi Agency.',
      unsubscribe: 'إيقاف رسائل الجديد',
      priceSubject: 'سعر طلبك {ref}',
      priceIntro: 'لقد قيّمنا طلبك «{item}» (الحجز {ref}). إليك السعر:',
      priceAmount: 'السعر الإجمالي',
      pricePay: 'للتأكيد، ادفع قبل {day} في وكالتنا أو عبر المحفظة الإلكترونية مع ذكر المرجع {ref}.',
      priceButton: 'عرض حجزي',
      kinds: {
         JOB: 'عرض عمل', HOTEL: 'فندق', ACTIVITY: 'سياحة', FLIGHT: 'تذكرة طيران', BUS: 'تذكرة حافلة', CAR: 'تأجير سيارة',
         RESTAURANT: 'مطعم', GIFT: 'هدية', VEHICLE_SALE: 'سيارة للبيع', PROPERTY: 'عقار',
         EQUIPMENT_RENTAL: 'تأجير معدات', EQUIPMENT_SALE: 'تركيب معدات',
      },
   },
   ru: {
      hello: 'Здравствуйте, {name}!',
      newsSubjectOne: 'Новое на Flexi Agency: {item}',
      newsSubjectMany: 'Новинки на Flexi Agency: {n}',
      newsIntro: 'Вот что только что опубликовано на Flexi Agency.',
      see: 'Открыть',
      more: 'И ещё новинок на сайте: {n}.',
      seeSite: 'Перейти на сайт',
      newsWhy: 'Вы получили это письмо, потому что оставили свой адрес Flexi Agency.',
      unsubscribe: 'Больше не получать новости',
      priceSubject: 'Цена по вашему запросу {ref}',
      priceIntro: 'Мы оценили ваш запрос «{item}» (бронирование {ref}). Вот цена:',
      priceAmount: 'Итоговая цена',
      pricePay: 'Чтобы подтвердить, оплатите до {day} в нашем офисе или через мобильные деньги, указав номер {ref}.',
      priceButton: 'Моё бронирование',
      kinds: {
         JOB: 'Вакансия', HOTEL: 'Отель', ACTIVITY: 'Туризм', FLIGHT: 'Авиабилет', BUS: 'Автобусный билет', CAR: 'Аренда авто',
         RESTAURANT: 'Ресторан', GIFT: 'Подарок', VEHICLE_SALE: 'Автомобиль на продажу', PROPERTY: 'Недвижимость',
         EQUIPMENT_RENTAL: 'Аренда оборудования', EQUIPMENT_SALE: 'Установка оборудования',
      },
   },
}
