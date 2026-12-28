import { NOTIFICATION_EVENTS } from '../model/enquiryModel'
import type { Localized } from '../model/shared.schema'

/**
 * The SMS wording each event starts with, for two readers: the seed, which
 * writes them all on a fresh database, and every boot (ensureDefaultTemplates),
 * which adds only the ones a database has no SMS template for — so an event
 * added in a release is never silent, and the office's own wording is never
 * overwritten.
 *
 * Every order template carries {{order_link}}. That link is how a GUEST reaches
 * their booking - they have no account, so without it a cash customer has
 * nothing but a reference read out over the phone.
 *
 * Per language (2026-10-31): French for every event, the office's language and
 * the one required; English kept where the default was English. A customer in
 * another language gets English, then French, until the office types theirs.
 */
export const NOTIFICATION_TEMPLATE_DEFAULTS: { event: string; body: Localized }[] = [
   {
      event: NOTIFICATION_EVENTS.ORDER_CONFIRMED,
      body: {
         fr: 'Bonjour {{customer_name}}, votre réservation {{order_ref}} ({{amount}}) est enregistrée. Suivez-la ici : {{order_link}}',
         en: 'Hello {{customer_name}}, your booking {{order_ref}} ({{amount}}) is registered. Track it here: {{order_link}}',
      },
   },
   {
      event: NOTIFICATION_EVENTS.PAYMENT_RECEIVED,
      body: {
         fr: 'Paiement reçu pour {{order_ref}}. Merci {{customer_name}}. Détails : {{order_link}}',
         en: 'Payment received for {{order_ref}}. Thank you {{customer_name}}. Details: {{order_link}}',
      },
   },
   {
      // Equipment booked without a price (2026-12-28), to the app only.
      event: NOTIFICATION_EVENTS.PRICE_SET,
      body: {
         fr: 'Le prix de votre demande {{order_ref}} est prêt : {{amount}}, à régler avant le {{deadline}}. {{order_link}}',
         en: 'The price for your request {{order_ref}} is ready: {{amount}}, to be paid by {{deadline}}. {{order_link}}',
         pt: 'O preço do seu pedido {{order_ref}} está pronto: {{amount}}, a pagar até {{deadline}}. {{order_link}}',
         es: 'El precio de su solicitud {{order_ref}} está listo: {{amount}}, a pagar antes del {{deadline}}. {{order_link}}',
         zh: '您的申请 {{order_ref}} 已有报价：{{amount}}，请于 {{deadline}} 前付款。{{order_link}}',
         ar: 'سعر طلبك {{order_ref}} جاهز: {{amount}}، يُدفع قبل {{deadline}}. {{order_link}}',
         ru: 'Цена по вашему запросу {{order_ref}} готова: {{amount}}, оплатить до {{deadline}}. {{order_link}}',
      },
   },
   {
      event: NOTIFICATION_EVENTS.CASH_DEADLINE_REMINDER,
      body: {
         fr: 'Rappel : le paiement en espèces de {{order_ref}} ({{amount}}) est attendu avant le {{deadline}}. {{order_link}}',
         en: 'Reminder: cash payment for {{order_ref}} ({{amount}}) is due by {{deadline}}. {{order_link}}',
      },
   },
   {
      event: NOTIFICATION_EVENTS.DOCUMENTS_ISSUED,
      body: {
         fr: 'Vos documents pour {{order_ref}} sont prêts : {{order_link}}',
         en: 'Your documents for {{order_ref}} are ready: {{order_link}}',
      },
   },
   {
      event: NOTIFICATION_EVENTS.ORDER_CANCELLED,
      body: {
         fr: 'Votre réservation {{order_ref}} a été annulée. Détails : {{order_link}}',
         en: 'Your booking {{order_ref}} has been cancelled. Details: {{order_link}}',
      },
   },
   {
      event: NOTIFICATION_EVENTS.ORDER_COMPLETED,
      body: {
         fr: "Votre réservation {{order_ref}} est terminée. Merci d'avoir choisi Flexi Agency ! {{order_link}}",
         en: 'Your booking {{order_ref}} is complete. Thank you for choosing Flexi Agency! {{order_link}}',
      },
   },
   {
      event: NOTIFICATION_EVENTS.ENQUIRY_RECEIVED,
      body: {
         fr: 'Merci {{customer_name}}, votre demande {{order_ref}} est bien reçue. Nous vous appelons très vite.',
         en: 'Thank you {{customer_name}}, enquiry {{order_ref}} received. We will call you shortly.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.QUOTE_SENT,
      body: {
         fr: 'Votre devis pour {{order_ref}} est prêt : {{amount}}. Nous revenons vers vous.',
         en: 'Your quote for {{order_ref}} is ready: {{amount}}. We will be in touch.',
      },
   },
   // Transfers (French: the office translates if it wants).
   {
      // Instead of ORDER_CONFIRMED's "pay at the office": a ride's cash goes to the driver.
      event: NOTIFICATION_EVENTS.TRANSFER_BOOKED,
      body: { fr: 'Course {{order_ref}} enregistrée pour {{departure_date}} : {{pickup}} → {{dropoff}}. {{amount}} à payer au chauffeur en espèces. Suivez votre course : {{order_link}}' },
   },
   {
      event: NOTIFICATION_EVENTS.TRANSFER_ASSIGNED,
      body: { fr: 'Votre chauffeur pour la course {{order_ref}} : {{driver_name}} ({{driver_phone}}), {{vehicle}}. Départ {{departure_date}} de {{pickup}}. {{order_link}}' },
   },
   {
      event: NOTIFICATION_EVENTS.TRANSFER_STARTED,
      body: { fr: 'Votre course {{order_ref}} a démarré avec {{driver_name}}.' },
   },
   {
      event: NOTIFICATION_EVENTS.TRANSFER_COMPLETED,
      body: { fr: 'Course {{order_ref}} terminée. Merci ! Notez votre chauffeur : {{order_link}}' },
   },
   {
      event: NOTIFICATION_EVENTS.DRIVER_RIDE_ASSIGNED,
      body: { fr: 'Nouvelle course {{order_ref}} : {{departure_date}}, {{pickup}} → {{dropoff}}, {{customer_name}} {{customer_phone}}. Détails : {{ride_link}}' },
   },
   {
      // Cancelled, unassigned or given to another driver: nobody drives out for nothing.
      event: NOTIFICATION_EVENTS.DRIVER_RIDE_REMOVED,
      body: { fr: 'La course {{order_ref}} du {{departure_date}} ({{pickup}}) ne vous est plus attribuée. Ne vous déplacez pas. {{ride_link}}' },
   },
   {
      // The portal link only: the password is given by the office, never texted.
      event: NOTIFICATION_EVENTS.DRIVER_WELCOME,
      body: { fr: 'Bienvenue chez Flexi Agency. Vos courses : {{ride_link}}' },
   },
   {
      // Sent even without this template (rideLifecycle has the same text built in).
      event: NOTIFICATION_EVENTS.TRANSFER_ALERT,
      body: { fr: 'ALERTE SÉCURITÉ course {{order_ref}} par {{alert_by}}. Chauffeur {{driver_name}} {{driver_phone}}, client {{customer_name}} {{customer_phone}}. Position : {{alert_location}}. {{ride_link}}' },
   },
   // E-Visa (2026-11-06). Never a passport number in a message.
   {
      event: NOTIFICATION_EVENTS.VISA_RECEIVED,
      body: {
         fr: 'Bonjour {{customer_name}}, votre demande de visa {{visa_ref}} ({{visa_country}}) est bien reçue. Réglez les frais de service de {{amount}} à notre agence ou par mobile money en citant {{visa_ref}}.',
         en: 'Hello {{customer_name}}, your visa application {{visa_ref}} ({{visa_country}}) is received. Pay the {{amount}} service fee at our office or by mobile money, quoting {{visa_ref}}.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.VISA_INFO_REQUESTED,
      body: {
         fr: "Demande de visa {{visa_ref}} : il nous faut des informations ou des documents de plus. Ouvrez votre demande sur le site ou l'application.",
         en: 'Visa application {{visa_ref}}: we need more information or documents. Open your application on the website or the app.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.VISA_PAYMENT_RECEIVED,
      body: {
         fr: 'Paiement reçu pour votre demande de visa {{visa_ref}}. Merci {{customer_name}}.',
         en: 'Payment received for your visa application {{visa_ref}}. Thank you {{customer_name}}.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.VISA_LODGED,
      body: {
         fr: "Votre demande de visa {{visa_ref}} ({{visa_country}}) a été déposée à l'ambassade.",
         en: 'Your visa application {{visa_ref}} ({{visa_country}}) has been lodged with the embassy.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.VISA_APPOINTMENT,
      body: {
         fr: 'Rendez-vous pour votre visa {{visa_ref}} : {{appointment_date}}, {{appointment_place}}.',
         en: 'Appointment for your visa {{visa_ref}}: {{appointment_date}}, {{appointment_place}}.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.VISA_APPROVED,
      body: {
         fr: 'Bonne nouvelle : votre visa {{visa_ref}} ({{visa_country}}) est accordé. Nous vous contactons pour la remise.',
         en: 'Good news: your visa {{visa_ref}} ({{visa_country}}) has been granted. We will contact you to hand it over.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.VISA_REFUSED,
      body: {
         fr: "Votre demande de visa {{visa_ref}} ({{visa_country}}) a été refusée par l'ambassade. Le détail est dans votre demande ; votre passeport vous sera rendu.",
         en: 'Your visa application {{visa_ref}} ({{visa_country}}) was refused by the embassy. The details are in your application; your passport will be returned.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.VISA_CANCELLED,
      body: {
         fr: 'Votre demande de visa {{visa_ref}} a été annulée.',
         en: 'Your visa application {{visa_ref}} has been cancelled.',
      },
   },
   // Recruitment (2026-11-27): push only, never texted.
   {
      event: NOTIFICATION_EVENTS.JOB_APPLICATION_RECEIVED,
      body: {
         fr: 'Votre candidature pour « {{job_title}} » ({{job_ref}}) est bien reçue. Suivez-la dans Mes candidatures.',
         en: 'Your application for "{{job_title}}" ({{job_ref}}) is received. Follow it in My applications.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.JOB_APPLICATION_STATUS,
      body: {
         fr: 'Votre candidature pour « {{job_title}} » ({{job_ref}}) : {{job_status}}.',
         en: 'Your application for "{{job_title}}" ({{job_ref}}): {{job_status}}.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.RECRUITER_STATUS,
      body: {
         fr: 'Votre demande d’espace recruteur : {{job_status}}.',
         en: 'Your recruiter account request: {{job_status}}.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.JOB_POSTING_STATUS,
      body: {
         fr: 'Votre offre « {{job_title}} » ({{job_ref}}) : {{job_status}}.',
         en: 'Your job posting "{{job_title}}" ({{job_ref}}): {{job_status}}.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.JOB_CANDIDATES_TO_EVALUATE,
      body: {
         fr: 'De nouveaux candidats sont à évaluer pour « {{job_title}} » ({{job_ref}}).',
         en: 'New candidates are waiting for your evaluation on "{{job_title}}" ({{job_ref}}).',
      },
   },
   // Equipment and car rentals (2026-12-04): push only, never texted.
   {
      event: NOTIFICATION_EVENTS.CONTRACT_READY,
      body: {
         fr: 'Le contrat de votre réservation {{order_ref}} ({{listing_title}}) est prêt : lisez-le et signez-le depuis votre réservation.',
         en: 'The contract for your booking {{order_ref}} ({{listing_title}}) is ready: read and sign it from your booking.',
         pt: 'O contrato da sua reserva {{order_ref}} ({{listing_title}}) está pronto: leia-o e assine-o a partir da sua reserva.',
         es: 'El contrato de su reserva {{order_ref}} ({{listing_title}}) está listo: léalo y fírmelo desde su reserva.',
         zh: '您的预订 {{order_ref}}（{{listing_title}}）的合同已准备好：请在预订页面阅读并签署。',
         ar: 'عقد حجزك {{order_ref}} ({{listing_title}}) جاهز: اقرأه ووقّعه من صفحة حجزك.',
         ru: 'Договор по вашему бронированию {{order_ref}} ({{listing_title}}) готов: прочитайте и подпишите его на странице бронирования.',
      },
   },
   {
      event: NOTIFICATION_EVENTS.EQUIPMENT_ISSUE_UPDATE,
      body: {
         fr: 'Votre signalement sur la réservation {{order_ref}} ({{listing_title}}) a été mis à jour. Ouvrez la réservation pour voir la réponse.',
         en: 'Your report on booking {{order_ref}} ({{listing_title}}) has been updated. Open the booking to see the answer.',
         pt: 'A sua comunicação sobre a reserva {{order_ref}} ({{listing_title}}) foi atualizada. Abra a reserva para ver a resposta.',
         es: 'Su aviso sobre la reserva {{order_ref}} ({{listing_title}}) se ha actualizado. Abra la reserva para ver la respuesta.',
         zh: '您就预订 {{order_ref}}（{{listing_title}}）提交的问题已更新。请打开预订查看回复。',
         ar: 'تم تحديث بلاغك بشأن الحجز {{order_ref}} ({{listing_title}}). افتح الحجز لرؤية الرد.',
         ru: 'Ваше обращение по бронированию {{order_ref}} ({{listing_title}}) обновлено. Откройте бронирование, чтобы увидеть ответ.',
      },
   },
]
