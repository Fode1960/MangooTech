'use strict';
/* =========================================================================
   Mangoo Connect+ — intégration Bictorys (agrégateur de paiement)
   -------------------------------------------------------------------------
   Bictorys est un AGRÉGATEUR : une seule API pour Orange Money, Wave, MTN
   Money, Moov, carte, etc. Ce module expose le même contrat que les autres
   fournisseurs (wave-payment.cjs, orange-money.cjs) afin d'être branché sans
   modifier le reste de l'application.

   Conforme à la documentation officielle (docs.bictorys.com) :

     - Base URL            : BICTORYS_API_URL
         Sandbox            : https://api.test.bictorys.com
         Production         : https://api.bictorys.com
     - Auth                : en-tête X-API-Key (clé API). Les noms d'en-tête HTTP
                             sont insensibles à la casse ; Bictorys documente « X-API-Key ».
     - Créer un paiement   : POST {base}/pay/v1/charges?payment_type={type}
     - Statut d'une txn    : GET  {base}/pay/v1/transactions/{id}/status
     - Webhooks            : X-Secret-Key (toujours)
                             + X-Webhook-Signature / X-Webhook-Timestamp (optionnels)
                             HMAC-SHA256 sur `${timestamp}.${rawBody}` (replay 5 min)

   Variables d'environnement (lues à chaque appel — cf. lecture paresseuse) :
     BICTORYS_API_URL               base URL (sandbox par défaut)
     BICTORYS_API_KEY               clé publique (charges + statut)
     BICTORYS_PRIVATE_KEY           clé privée (payouts) — non utilisée ici
     BICTORYS_WEBHOOK_SECRET        secret de validation des webhooks
     BICTORYS_MERCHANT_SECRET_CODE  code marchand (payouts) — non utilisé ici

   IMPORTANT — aucune clé n'est intégrée dans ce fichier ni dans le dépôt.
   Elles doivent être renseignées dans l'environnement sécurisé (.env).
   Sans BICTORYS_API_KEY, `configured()` renvoie false : aucun appel réel.
   ========================================================================= */

const crypto = require('crypto');

// Lecture PARESSEUSE de la configuration : ce module est chargé par server.cjs
// AVANT que le fichier .env ne soit lu. On lit donc process.env à chaque appel,
// sinon les clés Bictorys définies dans .env ne seraient jamais vues.
function apiUrl() {
  return String(process.env.BICTORYS_API_URL || 'https://api.test.bictorys.com').replace(/\/+$/, '');
}
function apiKey() { return String(process.env.BICTORYS_API_KEY || '').trim(); }
function webhookSecret() { return String(process.env.BICTORYS_WEBHOOK_SECRET || '').trim(); }

// Mapping opérateur Mangoo -> payment_type Bictorys. Seuls les opérateurs
// effectivement pris en charge par Bictorys sont listés ici.
const PAYMENT_TYPE_BY_OPERATOR = {
  orange: 'orange_money',
  wave: 'wave_money',
  mtn: 'mtn_money',
  moov: 'moov'
  // free / expresso : non supportés par Bictorys à ce jour.
};

function supportsOperator(opId) {
  return Object.prototype.hasOwnProperty.call(PAYMENT_TYPE_BY_OPERATOR, String(opId || '').toLowerCase());
}

function paymentTypeFor(opId) {
  return PAYMENT_TYPE_BY_OPERATOR[String(opId || '').toLowerCase()] || null;
}

// « configuré » = clé publique présente. Même si elle est présente, aucun
// encaissement réel n'a lieu tant que PAYMENT_MODE !== 'live' côté server.cjs.
function configured() {
  return apiKey() !== '';
}

function hmacHex(secret, payload) {
  return crypto.createHmac('sha256', secret).update(String(payload || '')).digest('hex');
}

// Comparaison en temps constant (anti « timing attack ») — jamais `===` sur un secret.
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (e) { return false; }
}

function chargeHeaders() {
  return {
    'X-API-Key': apiKey(),
    'Content-Type': 'application/json'
  };
}

// Masque un champ sensible (clé, secret, téléphone, e-mail, nom…) avant toute
// journalisation — conformément à la consigne Bictorys.
function maskSensitive(v) {
  const s = String(v == null ? '' : v);
  if (!s) return s;
  if (s.length <= 4) return '****';
  return s.slice(0, 2) + '****' + s.slice(-2);
}
function maskPayload(obj) {
  if (Array.isArray(obj)) return obj.map(maskPayload);
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (/phone|email|otp|secret|key|token|pin|name|code/i.test(k)) {
      out[k] = maskSensitive(v);
    } else if (v && typeof v === 'object') {
      out[k] = maskPayload(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
function pickTraceId(res, data) {
  const headerNames = ['x-request-id', 'x-trace-id', 'x-correlation-id', 'request-id', 'trace-id'];
  for (const n of headerNames) {
    try {
      const v = res.headers.get(n);
      if (v) return String(v);
    } catch (e) { /* ignore */ }
  }
  if (data && typeof data === 'object') {
    for (const k of ['requestId', 'request_id', 'traceId', 'trace_id', 'id']) {
      if (data[k] != null && data[k] !== '') return String(data[k]);
    }
  }
  return null;
}

// Crée une charge (checkout redirect, Direct API). Le paiement n'est JAMAIS
// déclenché ici : on obtient seulement transactionId + redirectUrl, et le
// client est redirigé vers Bictorys pour finaliser.
async function createCharge(opts) {
  opts = opts || {};
  const amount = Math.round(Number(opts.amount) || 0);
  if (amount < 100) throw new Error('Montant invalide (minimum 100 FCFA).');
  const paymentType = String(opts.paymentType || '');
  if (!paymentType) throw new Error('payment_type manquant.');
  const country = String(opts.country || 'SN').toUpperCase();
  const reference = String(opts.reference || ('MGO-' + Date.now()));
  const successUrl = String(opts.successUrl || opts.returnUrl || '');
  const errorUrl = String(opts.errorUrl || opts.cancelUrl || successUrl || '');

  const body = {
    amount: amount,
    currency: 'XOF',
    country: country,
    paymentReference: reference,
    successRedirectUrl: successUrl,
    ErrorRedirectUrl: errorUrl // ⚠️ « E » majuscule exigé par Bictorys.
  };
  const customer = opts.customer || {};
  if (customer.name || customer.phone || customer.email) {
    body.customerObject = {
      name: String(customer.name || '').trim(),
      phone: String(customer.phone || '').trim(),
      email: String(customer.email || '').trim(),
      country: String(customer.country || country).toUpperCase()
    };
  }
  // Orange Money CI / BF uniquement (à confirmer avec Bictorys avant usage).
  if (opts.otp) body.otp = String(opts.otp);

  const qs = 'payment_type=' + encodeURIComponent(paymentType)
    + (paymentType === 'card' ? '&payment_category=card' : '');

  const url = apiUrl() + '/pay/v1/charges?' + qs;
  const res = await fetch(url, {
    method: 'POST',
    headers: chargeHeaders(),
    body: JSON.stringify(body)
  });
  const rawText = await res.text().catch(function () { return ''; });
  let data = {};
  try { data = rawText ? JSON.parse(rawText) : {}; } catch (e) { data = {}; }

  if (!res.ok) {
    const traceId = pickTraceId(res, data);
    const msg = (data && (data.message || data.errorReason || data.error)) || ('HTTP ' + res.status);
    const diagnostics = {
      httpStatus: res.status,
      requestId: traceId,
      paymentType: paymentType,
      url: url,
      responseBody: data,
      responseBodyText: rawText,
      sentPayload: maskPayload(body)
    };
    console.error('[Bictorys] createCharge refusée — à transmettre à Bictorys (secrets masqués) :', JSON.stringify(diagnostics, null, 2));
    const err = new Error('Bictorys (charge) : ' + msg + (traceId ? ' [requestId: ' + traceId + ']' : ''));
    err.diagnostics = diagnostics;
    throw err;
  }
  return {
    transactionId: data.transactionId || data.id || null,
    redirectUrl: data.redirectUrl || data.link || null,
    link: data.link || null,
    qrCode: data.qrCode || null,
    message: data.message || null
  };
}

// Vérification PONCTUELLE du statut (jamais en boucle — les webhooks restent
// la source de vérité pour le statut final).
async function getTransactionStatus(transactionId) {
  const res = await fetch(apiUrl() + '/pay/v1/transactions/' + encodeURIComponent(String(transactionId)) + '/status', {
    method: 'GET',
    headers: chargeHeaders()
  });
  const data = await res.json().catch(function () { return {}; });
  return { status: data.status || null, raw: data };
}

// Statut « paiement encaissé ». Seul `succeeded` confirme l'encaissement
// effectif. `authorized` (pré-capture carte) n'est PAS un encaissement :
// il reste en attente et ne déclenche jamais le règlement métier.
function isCompletedStatus(status) {
  const s = String(status || '').toLowerCase();
  return s === 'succeeded';
}

// Statuts terminaux « non encaissés ». `reversed` = remboursement /
// contre-passation : comportement actuel documenté — aucune annulation ni
// remboursement automatique n'est déclenché côté Mangoo ; l'événement marque
// seulement l'absence d'encaissement (aucun règlement métier).
function isFailedStatus(status) {
  const s = String(status || '').toLowerCase();
  return s === 'failed' || s === 'cancelled' || s === 'reversed';
}

// Vérifie un webhook entrant. Deux modes :
//   1. HMAC-SHA256 si X-Webhook-Signature + X-Webhook-Timestamp présents
//      (replay protection : rejet au-delà de 5 minutes).
//   2. Sinon, comparaison en temps constant de X-Secret-Key.
function verifyWebhookSignature(rawBody, headers) {
  headers = headers || {};
  const secret = webhookSecret();
  if (!secret) return false;
  const signature = String(headers['x-webhook-signature'] || '').trim();
  const timestamp = String(headers['x-webhook-timestamp'] || '').trim();
  const secretKey = String(headers['x-secret-key'] || '').trim();

  if (signature && timestamp) {
    const ts = parseInt(timestamp, 10);
    if (isNaN(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return false;
    // Format officiel : HMAC-SHA256(secret, `${timestamp}.${rawBody}`).
    const expected = hmacHex(secret, timestamp + '.' + String(rawBody || ''));
    return safeEqual(signature, expected);
  }
  if (secretKey) return safeEqual(secretKey, secret);
  return false;
}

// Fabrique un provider Bictorys pour un opérateur donné. Le `id` doit être
// égal à `op.id` pour satisfaire la garde `provider.id === op.id` de server.cjs.
function providerFor(op) {
  const opId = String((op && op.id) || '').toLowerCase();
  const paymentType = paymentTypeFor(opId);
  const label = String((op && op.label) || 'Bictorys');
  const countries = Array.isArray(op && op.countries) ? op.countries : [];
  const defaultCountry = (countries[0] || 'SN').toUpperCase();
  return {
    id: opId,
    label: label,
    async initiate(opts) {
      opts = opts || {};
      const session = await createCharge({
        amount: opts.amount,
        paymentType: paymentType,
        reference: opts.reference,
        successUrl: opts.successUrl || opts.returnUrl || '',
        errorUrl: opts.errorUrl || opts.cancelUrl || '',
        country: opts.country || defaultCountry,
        customer: opts.customer
      });
      return {
        mode: 'live',
        operatorRef: session.transactionId,
        checkoutUrl: session.redirectUrl,
        instructions: 'Vous allez être redirigé vers Bictorys pour valider le paiement.'
      };
    },
    async confirm(txn) {
      if (!txn || !txn.operatorRef) return { success: false, error: 'Référence Bictorys manquante.' };
      const s = await getTransactionStatus(txn.operatorRef);
      if (isCompletedStatus(s.status)) {
        txn.status = 'completed';
        txn.mode = 'live';
        txn.paidAt = new Date().toISOString();
        txn.providerRef = txn.operatorRef;
        return { success: true };
      }
      if (isFailedStatus(s.status)) {
        return { success: false, error: 'Paiement ' + (s.status || 'échoué') + '.' };
      }
      return { success: false, error: 'Paiement non confirmé (statut : ' + (s.status || 'inconnu') + ').' };
    }
  };
}

module.exports = {
  get BICTORYS_API_URL() { return apiUrl(); },
  configured: configured,
  supportsOperator: supportsOperator,
  paymentTypeFor: paymentTypeFor,
  createCharge: createCharge,
  getTransactionStatus: getTransactionStatus,
  isCompletedStatus: isCompletedStatus,
  isFailedStatus: isFailedStatus,
  verifyWebhookSignature: verifyWebhookSignature,
  providerFor: providerFor
};
