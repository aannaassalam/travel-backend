import type { ContractKind } from '../model/contractModel'

/**
 * The contract wording each kind starts with (round 13, 2026-12-04), in French
 * (the office's language, and the customer's when theirs is neither French nor
 * English) and English. The office replaces it under Settings → Contract
 * templates (`ContractTemplate`, version +1 on each save); a contract keeps the
 * text it was rendered with.
 *
 * Plain text, one clause per paragraph. {{placeholders}} are filled from the
 * booking (services/contract.service CONTRACT_PLACEHOLDERS).
 */

const EQUIPMENT_RENTAL_FR = `CONTRAT DE LOCATION DE MATÉRIEL
N° {{contract_number}} — Réservation {{order_reference}}
Établi le {{date}}

ENTRE LES SOUSSIGNÉS
{{agency_name}}, {{agency_address}}, ci-après « le Loueur »,
ET
{{client_name}}, téléphone {{client_phone}}, ci-après « le Locataire ».

ARTICLE 1 — OBJET
Le Loueur met à la disposition du Locataire, qui l'accepte, le matériel suivant : {{item}}, au nombre de {{quantity}} unité(s), en bon état de fonctionnement et avec ses accessoires.

ARTICLE 2 — DURÉE
La location court du {{start}} au {{end}}, soit {{duration}}. Toute prolongation doit être convenue avec le Loueur avant la fin de la location ; elle est facturée aux tarifs en vigueur. Une restitution tardive non convenue est facturée au même tarif pour chaque période commencée.

ARTICLE 3 — PRIX
Le prix de la location est de {{total}}, taxes et frais compris, réglé à la réservation. Le Loueur établit sur demande les factures de la période.

ARTICLE 4 — DÉPÔT DE GARANTIE
Un dépôt de garantie (caution) de {{deposit}} est remis au Loueur au retrait du matériel. Il n'est pas encaissé en ligne. Il est restitué au retour du matériel, déduction faite, le cas échéant, des sommes dues au titre de l'article 6.

ARTICLE 5 — RETRAIT ET RESTITUTION
Le matériel est retiré et restitué à l'adresse suivante : {{collection_address}}. Son état est constaté contradictoirement au retrait et au retour. Le matériel reste sous la garde du Locataire jusqu'à ce que le Loueur confirme son retour.

ARTICLE 6 — OBLIGATIONS DU LOCATAIRE
Le Locataire s'engage à :
- utiliser le matériel conformément à sa destination et aux consignes du Loueur, et le confier à des personnes qualifiées ;
- en assurer la garde, l'entretien courant (niveaux, nettoyage) et la protection contre le vol et les intempéries ;
- ne pas le sous-louer, le prêter, ni le déplacer hors du lieu d'utilisation convenu sans l'accord écrit du Loueur ;
- signaler sans délai toute panne, tout accident ou tout vol, sur le site, dans l'application ou auprès de l'agence, et ne faire procéder à aucune réparation sans l'accord du Loueur ;
- le restituer propre, complet et dans l'état où il l'a reçu, compte tenu de l'usure normale.
En cas de perte, de vol ou de dommage dû à sa faute ou à sa négligence, le Locataire supporte le coût de la remise en état ou du remplacement, imputé en priorité sur le dépôt de garantie.

ARTICLE 7 — PANNE ET REMPLACEMENT
En cas de panne qui n'est pas due au Locataire, le Loueur répare ou remplace le matériel dans les meilleurs délais, selon ses disponibilités. Le remplacement ne prolonge pas la durée de la location, sauf accord écrit.

ARTICLE 8 — ANNULATION
En cas d'annulation de la réservation, 80 % du montant payé est remboursable après déduction des taxes et frais, conformément aux conditions acceptées lors de la réservation.

ARTICLE 9 — RESPONSABILITÉ
Pendant la location, le Locataire répond des dommages causés aux tiers par le matériel ou par son utilisation. Le Loueur ne répond ni d'un usage non conforme, ni des pertes d'exploitation du Locataire.

ARTICLE 10 — DROIT APPLICABLE ET LITIGES
Le présent contrat est régi par le droit de la République démocratique du Congo. À défaut d'accord amiable, tout litige est porté devant les juridictions compétentes du ressort du siège du Loueur.

Signé électroniquement à l'écran par chacune des parties.

Pour le Loueur : {{agency_name}}
Le Locataire : {{client_name}}`

const EQUIPMENT_RENTAL_EN = `EQUIPMENT RENTAL AGREEMENT
No. {{contract_number}} — Booking {{order_reference}}
Drawn up on {{date}}

BETWEEN
{{agency_name}}, {{agency_address}}, hereinafter "the Lessor",
AND
{{client_name}}, telephone {{client_phone}}, hereinafter "the Lessee".

ARTICLE 1 — PURPOSE
The Lessor makes available to the Lessee, who accepts it, the following equipment: {{item}}, {{quantity}} unit(s), in good working order and with its accessories.

ARTICLE 2 — TERM
The rental runs from {{start}} to {{end}}, that is {{duration}}. Any extension must be agreed with the Lessor before the rental ends and is invoiced at the rates then in force. A late return that was not agreed is invoiced at the same rate for each period begun.

ARTICLE 3 — PRICE
The rental price is {{total}}, taxes and fees included, paid at booking. The Lessor issues invoices for the period on request.

ARTICLE 4 — DEPOSIT
A security deposit of {{deposit}} is handed to the Lessor when the equipment is collected. It is not charged online. It is returned when the equipment comes back, less any amount due under Article 6.

ARTICLE 5 — COLLECTION AND RETURN
The equipment is collected from and returned to: {{collection_address}}. Its condition is checked by both parties at collection and at return. The equipment remains in the Lessee's care until the Lessor confirms its return.

ARTICLE 6 — THE LESSEE'S OBLIGATIONS
The Lessee undertakes to:
- use the equipment for its intended purpose and as instructed by the Lessor, and entrust it only to qualified persons;
- keep it safe, carry out routine care (fluid levels, cleaning) and protect it from theft and bad weather;
- not sublet or lend it, nor move it away from the agreed place of use, without the Lessor's written consent;
- report any breakdown, accident or theft without delay, on the website, in the app or to the agency, and have no repair carried out without the Lessor's consent;
- return it clean, complete and in the condition in which it was received, fair wear and tear excepted.
In the event of loss, theft or damage caused by the Lessee's fault or negligence, the Lessee bears the cost of repair or replacement, charged first against the deposit.

ARTICLE 7 — BREAKDOWN AND REPLACEMENT
If the equipment breaks down through no fault of the Lessee, the Lessor repairs or replaces it as soon as possible, subject to availability. A replacement does not extend the rental unless agreed in writing.

ARTICLE 8 — CANCELLATION
If the booking is cancelled, 80% of the amount paid is refundable after deducting taxes and fees, in accordance with the terms accepted at booking.

ARTICLE 9 — LIABILITY
During the rental, the Lessee is liable for any damage caused to third parties by the equipment or its use. The Lessor is not liable for improper use or for the Lessee's operating losses.

ARTICLE 10 — GOVERNING LAW AND DISPUTES
This agreement is governed by the law of the Democratic Republic of the Congo. Failing an amicable settlement, any dispute is brought before the competent courts of the place where the Lessor has its registered office.

Signed electronically on screen by each party.

For the Lessor: {{agency_name}}
The Lessee: {{client_name}}`

const EQUIPMENT_SALE_FR = `CONTRAT DE VENTE ET D'INSTALLATION DE MATÉRIEL
N° {{contract_number}} — Commande {{order_reference}}
Établi le {{date}}

ENTRE LES SOUSSIGNÉS
{{agency_name}}, {{agency_address}}, ci-après « le Vendeur »,
ET
{{client_name}}, téléphone {{client_phone}}, ci-après « l'Acheteur ».

ARTICLE 1 — OBJET
Le Vendeur vend à l'Acheteur, qui l'accepte, le matériel suivant : {{item}}, au nombre de {{quantity}} unité(s), et s'engage à l'installer à l'adresse indiquée à l'article 4.

ARTICLE 2 — PRIX
Le prix total, installation, taxes et frais compris, est de {{total}}, réglé à la commande.

ARTICLE 3 — PROPRIÉTÉ ET RISQUES
La propriété du matériel est transférée à l'Acheteur au paiement complet du prix. Les risques lui sont transférés à la fin de l'installation, constatée par le Vendeur.

ARTICLE 4 — INSTALLATION
Le matériel est installé à l'adresse suivante : {{installation_address}}, à une date convenue entre les parties. L'Acheteur garantit l'accès au site, la disponibilité des raccordements et autorisations nécessaires, et la présence d'une personne habilitée à réceptionner l'installation. Une installation reportée du fait de l'Acheteur peut entraîner des frais de déplacement supplémentaires.

ARTICLE 5 — RÉCEPTION
À la fin de l'installation, l'Acheteur vérifie le matériel en présence du Vendeur. Toute réserve est signalée sans délai, sur le site, dans l'application ou auprès de l'agence.

ARTICLE 6 — DÉPÔT DE GARANTIE
Le cas échéant, un dépôt de garantie de {{deposit}} est remis au Vendeur jusqu'à la réception de l'installation. Il n'est pas encaissé en ligne.

ARTICLE 7 — GARANTIE
Le matériel bénéficie de la garantie du fabricant ou du fournisseur, dans ses conditions. Elle ne couvre ni l'usure normale, ni un usage non conforme, ni un défaut d'entretien, ni l'intervention d'un tiers non autorisé.

ARTICLE 8 — OBLIGATIONS DE L'ACHETEUR
L'Acheteur s'engage à utiliser et entretenir le matériel conformément à ses notices et aux consignes du Vendeur, et à signaler sans délai toute anomalie.

ARTICLE 9 — ANNULATION
En cas d'annulation de la commande avant l'installation, 80 % du montant payé est remboursable après déduction des taxes et frais, conformément aux conditions acceptées lors de la commande.

ARTICLE 10 — DROIT APPLICABLE ET LITIGES
Le présent contrat est régi par le droit de la République démocratique du Congo. À défaut d'accord amiable, tout litige est porté devant les juridictions compétentes du ressort du siège du Vendeur.

Signé électroniquement à l'écran par chacune des parties.

Pour le Vendeur : {{agency_name}}
L'Acheteur : {{client_name}}`

const EQUIPMENT_SALE_EN = `EQUIPMENT SALE AND INSTALLATION AGREEMENT
No. {{contract_number}} — Order {{order_reference}}
Drawn up on {{date}}

BETWEEN
{{agency_name}}, {{agency_address}}, hereinafter "the Seller",
AND
{{client_name}}, telephone {{client_phone}}, hereinafter "the Buyer".

ARTICLE 1 — PURPOSE
The Seller sells to the Buyer, who accepts it, the following equipment: {{item}}, {{quantity}} unit(s), and undertakes to install it at the address given in Article 4.

ARTICLE 2 — PRICE
The total price, installation, taxes and fees included, is {{total}}, paid with the order.

ARTICLE 3 — OWNERSHIP AND RISK
Ownership of the equipment passes to the Buyer on payment of the full price. Risk passes to the Buyer at the end of the installation, as recorded by the Seller.

ARTICLE 4 — INSTALLATION
The equipment is installed at: {{installation_address}}, on a date agreed between the parties. The Buyer ensures access to the site, the connections and permits required, and the presence of a person authorised to accept the installation. An installation postponed because of the Buyer may incur additional travel costs.

ARTICLE 5 — ACCEPTANCE
At the end of the installation, the Buyer checks the equipment in the Seller's presence. Any reservation is reported without delay, on the website, in the app or to the agency.

ARTICLE 6 — DEPOSIT
Where applicable, a security deposit of {{deposit}} is handed to the Seller until the installation is accepted. It is not charged online.

ARTICLE 7 — WARRANTY
The equipment carries the manufacturer's or supplier's warranty, on its terms. It does not cover fair wear and tear, improper use, lack of maintenance or work by an unauthorised third party.

ARTICLE 8 — THE BUYER'S OBLIGATIONS
The Buyer undertakes to use and maintain the equipment in accordance with its manuals and the Seller's instructions, and to report any fault without delay.

ARTICLE 9 — CANCELLATION
If the order is cancelled before installation, 80% of the amount paid is refundable after deducting taxes and fees, in accordance with the terms accepted when ordering.

ARTICLE 10 — GOVERNING LAW AND DISPUTES
This agreement is governed by the law of the Democratic Republic of the Congo. Failing an amicable settlement, any dispute is brought before the competent courts of the place where the Seller has its registered office.

Signed electronically on screen by each party.

For the Seller: {{agency_name}}
The Buyer: {{client_name}}`

const CAR_RENTAL_FR = `CONTRAT DE LOCATION DE VÉHICULE
N° {{contract_number}} — Réservation {{order_reference}}
Établi le {{date}}

ENTRE LES SOUSSIGNÉS
{{agency_name}}, {{agency_address}}, ci-après « le Loueur »,
ET
{{client_name}}, téléphone {{client_phone}}, ci-après « le Locataire ».

ARTICLE 1 — OBJET
Le Loueur met à la disposition du Locataire, qui l'accepte, le véhicule suivant : {{vehicle}} ({{quantity}} véhicule(s)), en bon état de marche, avec ses documents de bord.

ARTICLE 2 — DURÉE
La location court du {{start}} au {{end}}, soit {{duration}}. Toute prolongation doit être convenue avec le Loueur avant la fin de la location ; elle est facturée aux tarifs en vigueur. Un retour tardif non convenu est facturé au même tarif pour chaque période commencée.

ARTICLE 3 — PRIX
Le prix de la location est de {{total}}, taxes et frais compris, réglé à la réservation. Le carburant, les péages et les amendes ne sont pas compris.

ARTICLE 4 — DÉPÔT DE GARANTIE
Un dépôt de garantie (caution) de {{deposit}} est remis au Loueur à la prise en charge du véhicule. Il n'est pas encaissé en ligne. Il est restitué au retour du véhicule, déduction faite, le cas échéant, des sommes dues au titre des articles 6 et 7.

ARTICLE 5 — PRISE EN CHARGE ET RETOUR
Le véhicule est pris en charge et rendu à l'adresse suivante : {{collection_address}}. Un état des lieux (carrosserie, kilométrage, niveau de carburant) est dressé au départ et au retour. Le véhicule est rendu avec le même niveau de carburant ; à défaut, le carburant manquant est facturé.

ARTICLE 6 — CONDUITE ET USAGE
Loué avec chauffeur, le véhicule est conduit exclusivement par le chauffeur du Loueur. Sans chauffeur, il ne peut être conduit que par le Locataire ou par un conducteur qu'il a déclaré au Loueur, titulaire d'un permis de conduire en cours de validité. Sont interdits : la sous-location, le transport rémunéré de personnes ou de marchandises, les compétitions, la conduite sous l'emprise de l'alcool ou de stupéfiants, la surcharge et la sortie du territoire national sans l'accord écrit du Loueur.

ARTICLE 7 — OBLIGATIONS DU LOCATAIRE
Le Locataire assure la garde du véhicule, le verrouille à l'arrêt, en vérifie les niveaux et signale sans délai toute panne, tout accident ou tout vol, sur le site, dans l'application ou auprès de l'agence ; en cas d'accident, un constat est établi. Les amendes et contraventions de la période de location sont à sa charge. Les dommages causés par sa faute ou sa négligence sont à sa charge, imputés en priorité sur le dépôt de garantie, dans la limite des conditions d'assurance du véhicule indiquées dans l'offre.

ARTICLE 8 — PANNE ET REMPLACEMENT
En cas de panne qui n'est pas due au Locataire, le Loueur répare ou remplace le véhicule dans les meilleurs délais, selon ses disponibilités. Le remplacement ne prolonge pas la durée de la location, sauf accord écrit.

ARTICLE 9 — ANNULATION
En cas d'annulation de la réservation, 80 % du montant payé est remboursable après déduction des taxes et frais, conformément aux conditions acceptées lors de la réservation.

ARTICLE 10 — DROIT APPLICABLE ET LITIGES
Le présent contrat est régi par le droit de la République démocratique du Congo. À défaut d'accord amiable, tout litige est porté devant les juridictions compétentes du ressort du siège du Loueur.

Signé électroniquement à l'écran par chacune des parties.

Pour le Loueur : {{agency_name}}
Le Locataire : {{client_name}}`

const CAR_RENTAL_EN = `VEHICLE RENTAL AGREEMENT
No. {{contract_number}} — Booking {{order_reference}}
Drawn up on {{date}}

BETWEEN
{{agency_name}}, {{agency_address}}, hereinafter "the Lessor",
AND
{{client_name}}, telephone {{client_phone}}, hereinafter "the Lessee".

ARTICLE 1 — PURPOSE
The Lessor makes available to the Lessee, who accepts it, the following vehicle: {{vehicle}} ({{quantity}} vehicle(s)), in good running order, with its vehicle documents.

ARTICLE 2 — TERM
The rental runs from {{start}} to {{end}}, that is {{duration}}. Any extension must be agreed with the Lessor before the rental ends and is invoiced at the rates then in force. A late return that was not agreed is invoiced at the same rate for each period begun.

ARTICLE 3 — PRICE
The rental price is {{total}}, taxes and fees included, paid at booking. Fuel, tolls and fines are not included.

ARTICLE 4 — DEPOSIT
A security deposit of {{deposit}} is handed to the Lessor when the vehicle is collected. It is not charged online. It is returned when the vehicle comes back, less any amount due under Articles 6 and 7.

ARTICLE 5 — COLLECTION AND RETURN
The vehicle is collected from and returned to: {{collection_address}}. A condition report (bodywork, mileage, fuel level) is drawn up at departure and at return. The vehicle is returned with the same fuel level; otherwise the missing fuel is invoiced.

ARTICLE 6 — DRIVING AND USE
When rented with a driver, the vehicle is driven only by the Lessor's driver. Without a driver, it may be driven only by the Lessee or by a driver the Lessee has declared to the Lessor, holding a valid driving licence. Subletting, carrying passengers or goods for payment, racing, driving under the influence of alcohol or drugs, overloading and leaving the country without the Lessor's written consent are forbidden.

ARTICLE 7 — THE LESSEE'S OBLIGATIONS
The Lessee keeps the vehicle safe, locks it when parked, checks its fluid levels and reports any breakdown, accident or theft without delay, on the website, in the app or to the agency; after an accident, an accident report is drawn up. Fines and penalties incurred during the rental are the Lessee's. Damage caused by the Lessee's fault or negligence is the Lessee's, charged first against the deposit, within the vehicle's insurance terms stated in the offer.

ARTICLE 8 — BREAKDOWN AND REPLACEMENT
If the vehicle breaks down through no fault of the Lessee, the Lessor repairs or replaces it as soon as possible, subject to availability. A replacement does not extend the rental unless agreed in writing.

ARTICLE 9 — CANCELLATION
If the booking is cancelled, 80% of the amount paid is refundable after deducting taxes and fees, in accordance with the terms accepted at booking.

ARTICLE 10 — GOVERNING LAW AND DISPUTES
This agreement is governed by the law of the Democratic Republic of the Congo. Failing an amicable settlement, any dispute is brought before the competent courts of the place where the Lessor has its registered office.

Signed electronically on screen by each party.

For the Lessor: {{agency_name}}
The Lessee: {{client_name}}`

export const CONTRACT_TEMPLATE_DEFAULTS: Record<ContractKind, { fr: string; en: string }> = {
   EQUIPMENT_RENTAL: { fr: EQUIPMENT_RENTAL_FR, en: EQUIPMENT_RENTAL_EN },
   EQUIPMENT_SALE: { fr: EQUIPMENT_SALE_FR, en: EQUIPMENT_SALE_EN },
   CAR_RENTAL: { fr: CAR_RENTAL_FR, en: CAR_RENTAL_EN },
}
