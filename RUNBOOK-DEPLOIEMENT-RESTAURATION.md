# Runbook — Déploiement & Restauration Mangoo Connect+

> Document opérationnel pour l'équipe Mangoo · Septembre 2026
> Concerne : activation du paiement réel (Wave + Orange Money), bascule de l'UI, sauvegarde/restauration (locale + externe R2/S3), rollback, réconciliation.

---

## 1. Contexte de production

- **Branche déployée** : `main` (déclenche le déploiement Render automatiquement au push).
- **Domaine** : `https://www.mangoo.tech` (la racine `mangoo.tech` redirige en 301 vers `www.`).
- **Runtime** : Node `v26.x`, déploiement Render + Cloudflare.
- **Données** : fichiers JSON sous `DATA_DIR` (`/app/data` en production).
- **Paiement** : abstraction `PaymentProvider` dans `server.cjs`. Le tunnel est **fail-closed** : il refuse toute transaction tant que `PAYMENT_MODE` n'est pas `live` **et** que les clés de l'opérateur ne sont pas présentes. Il n'existe plus de mode `demo`. Deux opérateurs branchés en réel : **Wave** et **Orange Money** (checkout redirect).

---

## 2. Activer le paiement réel (Wave + Orange Money)

### 2.1 Prérequis (une seule fois, hors code)

**Wave (Sénégal)**

1. Ouvrir un **compte Wave Business** : KYB (NINEA, RCCM, pièce d'identité du gérant, justificatif d'adresse). Délai indicatif 5–10 jours ouvrés.
2. Dans le **Wave Business Portal** → *Developer*, créer une **API key** (format `wave_sn_prod_...`). La clé n'est affichée qu'une fois.
3. Récupérer (si activé) le **secret de signature des webhooks** (`whsec_...`).

**Orange Money (API Orange)**

1. Ouvrir un **compte marchand Orange Money / Orange Developer** et souscrire l'API *Web Payment*.
2. Récupérer `consumer key` (client_id), `consumer secret` (client_secret) et la **merchant key**.
3. Générer un **token de notification** (`notif_token`) pour sécuriser les webhooks serveur→serveur.

### 2.2 Variables d'environnement (Render → Environment)

Ajouter sur le service Render :

**Wave**

| Variable | Valeur | Requis |
|---|---|---|
| `PAYMENT_MODE` | `live` | Oui (sinon le tunnel refuse tout encaissement) |
| `WAVE_API_KEY` | votre clé `wave_sn_prod_...` | Oui |
| `WAVE_API_BASE` | `https://api.wave.com` | Non (défaut) |
| `WAVE_WEBHOOK_SECRET` | `whsec_...` | Oui (webhooks) |
| `WAVE_SIGNING_SECRET` | secret de signature requête | Non (si activé sur la clé) |

**Orange Money**

| Variable | Valeur | Requis |
|---|---|---|
| `ORANGE_MONEY_CLIENT_ID` | consumer key (API Orange) | Oui |
| `ORANGE_MONEY_CLIENT_SECRET` | consumer secret | Oui |
| `ORANGE_MONEY_MERCHANT_KEY` | merchant key | Oui |
| `ORANGE_MONEY_NOTIF_TOKEN` | token de notification | Oui (webhook) |
| `ORANGE_MONEY_API_BASE` | `https://api.orange.com/orange-money-webpay/dev/v1` | Non (défaut) |

> Règle de bascule : un opérateur n'est `live` que si `PAYMENT_MODE=live` **et** ses clés sont présentes. Sans clé, il est `unavailable` : le tunnel refuse la transaction (jamais de débit, jamais de simulation).

### 2.3 Tester en sandbox avant le live

1. Pointer les bases API vers les environnements sandbox fournis (Wave et/ou Orange) ; l'URL exacte dépend de votre compte.
2. Créer une session de petit montant (`100 XOF`) via `POST /api/payment/checkout/session` avec `operator: "wave"` (ou `"orange"`).
3. Suivre la redirection, puis interroger `GET /api/payment/checkout/status?txn=<transactionId>`.
4. Valider le webhook correspondant (`/api/payment/wave/webhook` ou `/api/payment/orange/webhook`) et sa signature/token.

### 2.4 Passage en production réelle

Une fois le sandbox validé : remettre les bases API de production, redéployer, puis faire **un paiement réel de petit montant** en surveillant le dashboard. Consulter au préalable la **section 7** (points de vigilance) : le settlement des effets de bord doit être bouclé avant tout encaissement réel.

---

## 3. Flux de paiement : refus fail-closed vs redirect live

### 3.1 Sans passerelle (état par défaut)

Il n'existe **plus de flux démo**. Tant que `PAYMENT_MODE ≠ live` ou qu'un opérateur n'a pas ses clés, le tunnel **refuse** la transaction : « Paiement indisponible : aucune passerelle Mobile Money n'est configurée pour … Aucune somme n'a été débitée. » Aucune somme n'est débitée, aucune transaction n'est enregistrée, l'interface ne propose que les opérateurs réellement disponibles.

### 3.2 Flux redirect live (Wave + Orange Money)

Wave et Orange Money n'utilisent **pas** d'OTP : ce sont des *checkouts redirect* (page hébergée par l'opérateur).

1. L'UI détecte un opérateur `live` et appelle `POST /api/payment/checkout/session` (enregistre la transaction `initiated`, renvoie `checkoutUrl`).
2. L'UI **redirige** l'utilisateur vers `checkoutUrl` (plus de modal OTP).
3. L'opérateur notifie via **webhook** (Wave `whsec`, Orange `notif_token`) **ou** l'app poll le statut au retour (`?mgt_checkout=1`).
4. `GET /api/payment/checkout/status?txn=...` lit le statut et clôture la transaction.

### 3.3 Endpoints implémentés

| Endpoint | Méthode | Rôle |
|---|---|---|
| `/api/payment/operators` | GET | Liste des opérateurs + disponibilité (`live`/`unavailable`) |
| `/api/payment/mobile-money/initiate` | POST | Initiation Mobile Money (refusée si aucune passerelle) |
| `/api/payment/mobile-money/confirm` | POST | Confirmation Mobile Money (refusée si aucune passerelle) |
| `/api/payment/checkout/session` | POST | Crée la transaction + renvoie `checkoutUrl` (Wave **et** Orange) |
| `/api/payment/checkout/status` | GET | Poll le statut et clôture (`?txn=`) |
| `/api/payment/wave/session` | POST | Endpoint spécifique Wave (legacy, conservé) |
| `/api/payment/wave/status` | GET | Statut spécifique Wave (polling) |
| `/api/payment/wave/webhook` | POST | Notification Wave (signature vérifiée) |
| `/api/payment/orange/webhook` | POST | Notification Orange (`notif_token` vérifié) |

> L'UI (`assets/mangoo-payment.js`) utilise le **checkout générique** (`/checkout/session` + `/checkout/status`) et ne propose que les opérateurs `live`. Sans opérateur disponible, elle refuse d'ouvrir le tunnel.

---

## 4. Sauvegarde & restauration des données

### 4.1 Sauvegarde locale

`node backup-data.cjs` produit une archive gzip horodatée `mangoo-backup-<date>.json.gz` dans `BACKUP_DIR` (défaut `<DATA_DIR>/backups`), rétention 7 jours. Config : `BACKUP_ENABLED=true` + Render Cron Job.

### 4.2 Sauvegarde externe (Cloudflare R2 / S3 / B2)

Active la copie de chaque archive vers un bucket S3-compatible (upload signé AWS SigV4), pour survivre à la perte complète du Persistent Disk.

| Variable | Valeur | Requis |
|---|---|---|
| `BACKUP_EXTERNAL` | `true` | Oui (active l'upload) |
| `BACKUP_S3_ENDPOINT` | ex. `https://<account>.r2.cloudflarestorage.com` | Oui |
| `BACKUP_S3_BUCKET` | nom du bucket (défaut `mangoo-backups`) | Oui |
| `BACKUP_S3_REGION` | `auto` (R2) ou région AWS/B2 | Non |
| `BACKUP_S3_ACCESS_KEY_ID` | clé d'accès | Oui |
| `BACKUP_S3_SECRET_ACCESS_KEY` | secret d'accès | Oui |

À chaque exécution, le script upload : l'archive horodatée **et** `latest.json.gz` (pointeur vers la dernière sauvegarde).

### 4.3 Restauration depuis le disque local

1. Lister les archives : `ls /app/data/backups/`.
2. Choisir l'archive cible, ex. `mangoo-backup-2026-09-08T10-00-00.000Z.json.gz`.
3. Décompresser : `gzip -dk <archive>` → obtient le JSON.
4. Extraire les fichiers : le JSON contient `{ files: { "users.json": "...", ... } }`.
5. **Stopper le serveur** (éviter les écritures concurrentes).
6. Remplacer le contenu de `DATA_DIR` par les fichiers extraits (ne garder que les `.json`).
7. Redémarrer le serveur et vérifier `/health`.

### 4.4 Restauration depuis le bucket externe

1. Télécharger `latest.json.gz` (ou l'archive horodatée voulue) depuis le bucket via le CLI/console du fournisseur (R2, AWS, B2).
2. Reprendre les étapes 3 à 7 de la section 4.3.

> **Testez une restauration réelle (locale et externe) au moins une fois par mois.** Une sauvegarde non testée n'est pas une sauvegarde.

---

## 5. Rollback du déploiement

1. Identifier le dernier commit stable : `git log --oneline -5`.
2. Revenir dessus : `git revert <commit>` (recommandé, préserve l'historique) ou `git reset --hard <commit>` puis `git push --force` (à éviter en prod).
3. Pousser : `git push origin main` → Render redéploie.
4. Vérifier `/health` et l'accueil.

> Le rollback du paiement est sûr : retirer `PAYMENT_MODE` (ou le repasser à toute valeur ≠ `live`) rend le tunnel indisponible — donc aucun débit réel possible, quel que soit le code déployé.

---

## 6. Checklist de vérification post-déploiement

- [ ] `GET /health` → `200`, `env: production`.
- [ ] `GET /api/payment/operators` → chaque opérateur affiche `live` (si clés fournies) ou `unavailable` ; `paymentMode` cohérent.
- [ ] `POST /api/payment/checkout/session` → `400` avec `paymentUnavailable: true` sans clé.
- [ ] `POST /api/boutique/order` (paiement « maintenant ») → `400 paymentUnavailable` ; « à la remise » → `200` (`a_regler`, sans débit).
- [ ] Aucun opérateur fantôme : l'UI n'affiche que les opérateurs réellement disponibles.
- [ ] Logs Render : absence de `ReferenceError`/`TypeError` au démarrage.
- [ ] Backup local OK (`BACKUP_ENABLED=true`) ; upload externe OK (`BACKUP_EXTERNAL=true`).

---

## 7. Points de vigilance production

**Settlement des effets de bord (résolu).** Le checkout redirect live applique désormais les effets de bord métier via `settleTransaction(txn)` dans `server.cjs`, déclenché depuis `/checkout/status`, le webhook Orange et les endpoints Wave (status + webhook). Branches couvertes : publication/renouvellement de l'offre du jour (`offre-jour`, `offre-jour-renouvellement`), paiement de négociation (`negotiation-payment`), activation/renouvellement des boosters (`booster`, `booster-renew`), commande boutique (`boutique-order`, qui enregistre le règlement vendeur net de commission en `boutique-order-settlement`). Les appelants transmettent `kind` + `meta` (via `assets/mangoo-payment.js`) et le checkout générique stocke `meta` sur la transaction.

**Idempotence.** Le settlement est gardé par le flag `txn.settled` : un double webhook ou un double poll ne peut pas entraîner de double crédit ni de double activation.

**Commande boutique (résolu).** La fiche boutique (`fiche-boutique.html`) crée désormais une commande serveur AVANT le paiement via `POST /api/boutique/order` (persistée dans `boutique-orders.json`, commande `en_attente`). Au retour du paiement live, la branche `boutique-order` du settlement marque la commande `payee`, lie le `transactionId`, décrémente le stock des articles du catalogue et crédite le vendeur net de commission (`settlementAmount`/`commissionAmount`). L'idempotence reste assurée par `txn.settled` et le garde-fou `status !== 'payee'`.

**Réconciliation (recommandé).** Mettre en place un job quotidien qui rapproche les transactions `initiated`/`pending` du statut réel Wave/Orange et ferme les orphelines (`failed`/`expired`).

---

## 8. Fichiers modifiés (synthèse)

| Fichier | Changement |
|---|---|
| `docs/mangoo-ui/wave-payment.cjs` | Provider Wave (checkout + webhook + signature) |
| `docs/mangoo-ui/orange-money.cjs` | Provider Orange Money (OAuth2 + webpayment + notification) |
| `docs/mangoo-ui/server.cjs` | `paymentProviderFor(op)`, endpoints génériques `/checkout/session` + `/checkout/status`, webhook `/orange/webhook` |
| `docs/mangoo-ui/assets/mangoo-payment.js` | Bascule UI : redirection vers `checkoutUrl` (Wave/OM live) au lieu de la modal OTP |
| `docs/mangoo-ui/backup-data.cjs` | Upload externe S3-compatible (SigV4) + `latest.json.gz` |
| `docs/mangoo-ui/.env.example` | Variables `WAVE_*`, `ORANGE_MONEY_*`, `BACKUP_EXTERNAL`/`BACKUP_S3_*` documentées |

---

## 9. Resynchronisation du dépôt local avec `main` (procédure sûre)

> Objectif : repartir du **vrai `main` de production** avant toute modification future, sans jamais embarquer le travail BCEAO (retrait du solde) ni l'escrow non validé.

### 9.1 Règle d'or

- Le **retrait BCEAO** vit uniquement sur la branche locale `mangoo-ui-clean` (commit `91d50f6`) et ne doit **jamais** être fusionné dans `main`.
- Toute future modification part **toujours** de `origin/main`, **jamais** de `mangoo-ui-clean`.
- Aucun `push` vers `main` sans validation explicite du responsable.

### 9.2 Étapes

1. Mettre à jour les références distantes (aucune modification locale) :
   ```powershell
   git fetch origin
   ```
2. Vérifier que le vrai `main` est bien le commit de production (code Node) :
   ```powershell
   git ls-remote origin main
   git ls-tree --name-only origin/main
   ```
   Le résultat doit montrer `server.cjs`, `pages/`, `assets/`, `wave-payment.cjs`, `orange-money.cjs`, `sms.cjs`, `Dockerfile`… **et non** `src/`, `supabase/`, `vite.config.js`.
3. Créer une branche de travail à partir du **vrai main distant** :
   ```powershell
   git checkout -b fix-<sujet> origin/main
   ```
4. Vérifier le contenu avant de coder :
   - la branche contient bien le code Node de production ;
   - elle **ne contient pas** le retrait BCEAO (fonctions `getBalance`/`debitWallet`/`creditWallet` toujours présentes côté client tant que le passage « sans solde » n'est pas validé).
5. Faire **uniquement** la modification demandée, la tester en local, puis la pousser sur `main` **après validation**.

### 9.3 À ne jamais faire

- `git checkout main` puis éditer directement `main`.
- `git merge mangoo-ui-clean` dans `main`.
- `git push --force` vers `main`.

---

## 10. Intégration payout (versement sortant) — fiche technique

> Contexte : dans le modèle **« sans solde + escrow »**, Mangoo Tech **encaisse** en Mobile Money puis **reverse** les gains nets (vente − commission − frais livreur) au vendeur/prestataire/livreur. Le versement sortant s'appelle **payout** (ou disbursement). Cette fiche recense les API disponibles, l'authentification, les webhooks et le KYC requis.

### 10.1 Vue d'ensemble

| Opérateur | Payout direct | Endpoint clé | Maturité |
|---|---|---|---|
| **Wave** | ✅ API Payout | `POST /v1/payout` | Excellente |
| **Orange Money** | ✅ Bulk Pay | OAuth2 + bulk (serveur→serveur) | Bonne |
| **Yas (ex-Free Sénégal)** | ⚠️ indirect | via agrégateur | Moyenne |
| **Expresso (Sudatel)** | ⚠️ indirect | via agrégateur | Faible |

**Règle** : pour Wave et Orange Money, le **direct** est rentable au-delà de ~3 M FCFA/mois ; en dessous, ou pour Yas/Expresso, passer par un **agrégateur** (PayDunya, CinetPay, IntouchPay, LigdiCash, Brails…) qui couvre `FREE`, `EXPRESSO`, `WAVE`, `ORANGE` via un même endpoint.

### 10.2 Wave Payout API

- **Base URL** : `https://api.wave.com`
- **Authentification** : `Authorization: Bearer wave_sn_prod_…` — clé liée à **un seul wallet business**.
- **Endpoints** :
  - `POST /v1/payout` — versement unitaire (destinataire identifié par `mobile`).
  - `GET /v1/payout/:id` — statut d'un versement.
  - `GET /v1/payouts/search` — recherche/filtrage.
  - `POST /v1/payout-batch` — versement par lot (payroll / commissions).
  - `GET /v1/payouts-batch/:id` — statut d'un lot.
  - `POST /v1/payout/:id/reverse` — annulation/remboursement.
- **Sécurité recommandée** :
  - **Request signing** (HMAC-SHA256) : header `Wave-Signature: t={timestamp},v1={signature}` sur `timestamp + body` (clé `wave_sn_AKS_…`). Horloge serveur synchronisée (rejet si > 5 min d'écart).
  - **IP whitelisting** : restreindre la clé aux IP sortantes de Render.
  - **Idempotency** : envoyer une clé idempotente par versement pour éviter les doubles paiements en cas de retry.
- **Webhooks** : disponibles séparément (notifications `checkout_status`, `payment_status`, etc.), signés HMAC-SHA256.
- **KYC** : compte **Wave Business** (KYB) — NINEA, RCCM, pièce du gérant, justificatif d'adresse. Délai indicatif 5–10 jours.

### 10.3 Orange Money — Bulk Pay (disbursement)

- **Authentification** : OAuth2 `client_credentials` → `POST /oauth/v3/token` (renvoie `access_token`).
- **Encaissement (rappel)** : Web Payment `POST /omcoreapis/1.0.2/mp/init` (redirection, OTP SMS).
- **Bulk Pay (payout)** : serveur→serveur, verse jusqu'à **10 000 bénéficiaires par lot**, plafond **2 M FCFA par bénéficiaire**.
- **Webhooks** : signés **HMAC-SHA256** + `notif_token` (jeton de notification) pour sécuriser les callbacks serveur→serveur.
- **Sandbox** : `https://api.orange.com/oauth/v3/token`, numéros de test `+221 770 000 001` à `005`.
- **KYC** : compte marchand **Sonatel / Orange Developer** — NINEA, RCCM, pièce du gérant, justificatif d'adresse, statuts. Délai indicatif **2–4 semaines** (plus long que Wave).

### 10.4 Yas (ex-Free Sénégal) et Expresso (Sudatel)

- **Yas** (Free Sénégal, préfixes `+221 76…`) et **Expresso** (Sudatel, préfixes `+221 70…`) n'exposent **pas d'API payout directe stable et documentée** à ce jour.
- **Recommandation** : les reverser **via agrégateur** (endpoint unique multi-réseaux), pas en contrat direct.
- ⚠️ **État du code** : `server.cjs` déclare déjà un opérateur `free` (« Free Mobile Sénégal ») à renommer **« Yas »** ; l'opérateur **`expresso` est absent** de `MOBILE_MONEY_OPERATORS` et des listes `methods` — à ajouter pour couvrir 100 % du marché sénégalais.

### 10.5 Variables d'environnement à prévoir (Render)

| Variable | Rôle |
|---|---|
| `WAVE_API_KEY` | déjà en place (encaissement + payout, même clé) |
| `WAVE_PAYOUT_WEBHOOK_SECRET` | signature des webhooks payout (si activés) |
| `WAVE_SIGNING_SECRET` | signature HMAC-SHA256 des requêtes payout (si request signing activé) |
| `ORANGE_MONEY_CLIENT_ID` / `ORANGE_MONEY_CLIENT_SECRET` | déjà en place (OAuth2, encaissement + Bulk Pay) |
| `ORANGE_MONEY_NOTIF_TOKEN` | déjà en place (webhook) |
| `PAYOUT_MODE` | `live` / `sandbox` — bascule de l'environnement de versement |
| `AGGREGATOR_API_KEY` (optionnel) | si versement Yas/Expresso via agrégateur |

### 10.6 Checklist avant tout payout réel

1. Contrat marchand signé + compte business **actif** (Wave et/ou Orange).
2. KYB/KYC validé par l'opérateur.
3. Clés stockées **uniquement** côté serveur (variables Render), jamais dans le front.
4. Webhook signé vérifié (HMAC-SHA256 / `notif_token`) avant d'appliquer un effet de bord.
5. Idempotence : un versement = un `reference` unique, jamais de double débit.
6. Journal : chaque payout tracé en transaction (`kind: 'payout'`) avec statut `completed`/`failed` et lien vers la commande réglée.

