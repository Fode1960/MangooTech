'use strict';
/* =========================================================================
   Mangoo Connect+ — intégration Bictorys (agrégateur paiements, API v1)
   -------------------------------------------------------------------------
   Bictorys agrège plusieurs opérateurs mobile money d'Afrique de l'Ouest
   (Wave, Orange Money, MTN MoMo, Moov…) derrière une seule API :

     - Créer un paiement : POST {BASE}/pay/v1/charges?payment_type={type}
       Header X-Api-Key (clé publique BICTORYS_API_KEY)
     - Notification finale : webhook (SEUL mécanisme fiable — le polling est
       proscrit : Bictorys bloque les requêtes répétitives via WAF 403)
     - Validation webhook : header X-Secret-Key en clair, OU signature HMAC
       (X-Webhook-Signature + X-Webhook-Timestamp) si hmacEnabled est activé.

   IMPORTANT — les endpoints et l'auth sont ceux de l'API publique Bictorys
   (docs.bictorys.com). Les champs de réponse sont lus de façon tolérante.

   Module autonome (Node natif + fetch global). Sans BICTORYS_API_KEY,
   configured() = false et aucun appel réel n'est effectué.
   ========================================================================= */

const crypto = require('crypto');

// Lecture paresseuse de process.env : server.cjs charge le fichier `.env`
// APRÈS le require() de ce module. Des accesseurs garantissent qu'on lit
// toujours la valeur courante (sinon la clé resterait figée à vide).
function getApiUrl() {
  return String(process.env.BICTORYS_API_URL || 'https://api.test.bictorys.com').replace(/\/+$/, '');
}
function getApiKey() {
  return String(process.env.BICTORYS_API_KEY || '').trim();
}
function getWebhookSecret() {
  return String(process.env.BICTORYS_WEBHOOK_SECRET || '').trim();
}

// Mapping opérateur applicatif -> payment_type Bictorys. Free Mobile Sénégal
// n'est pas porté par Bictorys : il reste donc en mode démo.
const OPERATOR_PAYMENT_TYPES = {
  wave: 'wave_money',
  orange: 'orange_money',
  mtn: 'mtn_money',
  moov: 'moov'
};

function configured() {
  return getApiKey() !== '';
}

function paymentTypeForOperator(opId) {
  const id = String(opId || '').toLowerCase();
  return OPERATOR_PAYMENT_TYPES[id] || null;
}

function isSandbox() {
  return getApiUrl().indexOf('api.test.bictorys.com') >= 0;
}

// Un opérateur mappé vers Bictorys n'est pas forcément actif côté marchand.
// En sandbox (mars 2026), seuls Wave (SN/CI) et Orange Money (SN/CI) sont
// opérationnels ; MTN Money n'est actif qu'en CI, et Moov n'est pas encore
// activé. En production, tous les opérateurs du compte sont supposés actifs.
function operatorAvailable(opId, country) {
  if (!paymentTypeForOperator(opId)) return false;
  if (isSandbox()) {
    const id = String(opId || '').toLowerCase();
    const c = String(country || 'SN').toUpperCase();
    if (id === 'moov') return false;
    if (id === 'mtn' && c !== 'CI') return false;
  }
  return true;
}

function hmacHex(secret, payload) {
  return crypto.createHmac('sha256', secret).update(String(payload || '')).digest('hex');
}

// Comparaison timing-safe de deux chaînes (secrets / signatures).
function safeEqual(a, b) {
  const ba = Buffer.from(String(a == null ? '' : a));
  const bb = Buffer.from(String(b == null ? '' : b));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (e) { return false; }
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

// Crée une charge Bictorys et renvoie { transactionId, redirectUrl, link,
// qrCode, message }. En cas de 403 HTML (WAF rate-limit), on réessaie avec un
// backoff exponentiel (2s, 4s) — conformément à la recommandation Bictorys
// d'espacer les requêtes plutôt que de poller.
async function createCharge(opts) {
  opts = opts || {};
  const amount = Math.round(Number(opts.amount) || 0);
  if (amount <= 0) throw new Error('Montant invalide.');
  const paymentType = String(opts.paymentType || 'wave_money');

  const body = {
    amount: amount,
    currency: 'XOF',
    country: String(opts.country || 'SN'),
    paymentReference: String(opts.reference || ''),
    successRedirectUrl: String(opts.successUrl || ''),
    ErrorRedirectUrl: String(opts.errorUrl || '')
  };
  if (opts.customer && typeof opts.customer === 'object') {
    body.customerObject = opts.customer;
  }
  if (opts.otp) body.otp = String(opts.otp);

  const query = paymentType === 'card'
    ? 'payment_type=card&payment_category=card'
    : 'payment_type=' + encodeURIComponent(paymentType);
  const url = getApiUrl() + '/pay/v1/charges?' + query;

  const MAX_RETRIES = 3;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(Math.pow(2, attempt) * 2000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'X-Api-Key': getApiKey(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }

    if (res.ok) {
      return {
        transactionId: data.transactionId || data.id || null,
        redirectUrl: data.redirectUrl || data.link || null,
        link: data.link || null,
        qrCode: data.qrCode || null,
        message: data.message || null,
        raw: data
      };
    }

    // 403 HTML = WAF rate-limit → retry. 403 JSON = « Access right not
    // sufficient » (mauvaise clé) → on ne retry pas, on lève l'erreur.
    if (res.status === 403 && /<html|Forbidden/i.test(text)) {
      if (attempt < MAX_RETRIES) continue;
      throw new Error('Bictorys (charge) : trop de requêtes rapprochées (WAF 403). Patientez quelques secondes puis réessayez.');
    }
    throw new Error('Bictorys (charge) : ' + ((data && (data.details || data.message || data.error)) || ((data && data.title) || ('HTTP ' + res.status))));
  }
  throw new Error('Bictorys (charge) : maximum de tentatives atteint.');
}

// Vérifie une notification webhook entrante (raw body + headers).
// Supporte les deux modes : statique (X-Secret-Key) ou HMAC
// (X-Webhook-Signature + X-Webhook-Timestamp).
function verifyWebhook(rawBody, headers) {
  headers = headers || {};
  const secret = getWebhookSecret();
  if (!secret) return false;
  const signature = String(headers['x-webhook-signature'] || '');
  const timestamp = String(headers['x-webhook-timestamp'] || '');
  const secretKey = String(headers['x-secret-key'] || '');

  if (signature && timestamp) {
    const ts = parseInt(timestamp, 10);
    if (isNaN(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 5 * 60) return false;
    const expected = 'sha256=' + hmacHex(secret, timestamp + '.' + String(rawBody || ''));
    return safeEqual(signature, expected);
  }
  if (secretKey) {
    return safeEqual(secretKey, secret);
  }
  return false;
}

// Statuts Bictorys considérés comme « paiement réussi ». `authorized` est
// traité comme `succeeded` (voir doc).
function isCompletedStatus(status) {
  const s = String(status || '').toLowerCase();
  return s === 'succeeded' || s === 'authorized';
}

function isFailedStatus(status) {
  const s = String(status || '').toLowerCase();
  return s === 'failed' || s === 'cancelled' || s === 'reversed';
}

// Provider Bictorys — même interface initiate/confirm que les autres
// providers. `confirm` n'interroge JAMAIS l'API Bictorys (webhook-first,
// anti-polling) : il reflète seulement l'état local déjà mis à jour par le
// webhook. La redirection finale se fait vers `redirectUrl` (checkout hébergé
// Bictorys, universel), `link`/`qrCode`/`message` restent disponibles.
const BictorysProvider = {
  id: 'bictorys',
  label: 'Bictorys',
  async initiate(op) {
    op = op || {};
    const paymentType = paymentTypeForOperator(op.operator);
    if (!paymentType) throw new Error('Opérateur non supporté par Bictorys : ' + op.operator);
    const charge = await createCharge({
      amount: op.amount,
      paymentType: paymentType,
      country: op.country || 'SN',
      reference: op.reference || '',
      successUrl: op.successUrl || '',
      errorUrl: op.errorUrl || '',
      customer: op.customer || null,
      otp: op.otp || ''
    });
    return {
      mode: 'live',
      operatorRef: charge.transactionId,
      checkoutUrl: charge.redirectUrl || charge.link || null,
      link: charge.link,
      qrCode: charge.qrCode,
      instructions: charge.message || 'Vous allez être redirigé vers Bictorys pour valider le paiement.'
    };
  },
  async confirm(txn) {
    if (!txn) return { success: false, error: 'Transaction manquante.' };
    if (txn.status === 'completed') return { success: true };
    return { success: false, error: 'Paiement non confirmé.' };
  }
};

module.exports = {
  get BICTORYS_API_URL() { return getApiUrl(); },
  configured: configured,
  paymentTypeForOperator: paymentTypeForOperator,
  operatorAvailable: operatorAvailable,
  createCharge: createCharge,
  verifyWebhook: verifyWebhook,
  isCompletedStatus: isCompletedStatus,
  isFailedStatus: isFailedStatus,
  BictorysProvider: BictorysProvider
};
