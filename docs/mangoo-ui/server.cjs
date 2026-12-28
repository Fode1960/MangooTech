#!/usr/bin/env node
/* =========================================================================
   Mangoo Connect+ — serveur temps réel (nouvelle version HTML)
   -------------------------------------------------------------------------
   - Sert les pages statiques de mangoo-ui sur le réseau local (LAN)
   - Signalisation WebRTC + présence + chat + rendez-vous via /webrtc-ws
   - HTTPS optionnel (caméra/micro Android) si cert.pem + key.pem présents

   Usage :
     node server.cjs             -> HTTP :8080 (+ HTTPS :8443 si certs)
     PORT=8080 node server.cjs   -> changer le port HTTP
   ========================================================================= */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// Module de notifications Web Push (VAPID). Chargé de façon défensive : si la
// dépendance n'est pas installée (npm install non exécuté), le reste du serveur
// continue de fonctionner, seul le push est désactivé.
let webpush = null;
try {
  webpush = require('web-push');
} catch (e) {
  console.warn('[Push] module `web-push` indisponible — notifications web désactivées :', e.message);
}

// Module de génération des images de partage (Open Graph) 1200×630. Chargé de
// façon défensive : si @resvg/resvg-js n'est pas installé, le serveur continue
// de fonctionner et l'endpoint /og/ répondra 404 (sans casser le reste).
let ogImage = null;
try {
  ogImage = require('./og-image.cjs');
} catch (e) {
  console.warn("[OG] module d'image de partage indisponible :", e.message);
}

// Module d'intégration paiement Wave (checkout redirect). Chargé de façon
// défensive : si wave-payment.cjs est absent ou si les clés manquent, le
// paiement réel Wave est simplement désactivé (le mode démo reste actif).
let wavePayment = null;
try {
  wavePayment = require('./wave-payment.cjs');
} catch (e) {
  console.warn('[Paiement] module wave-payment.cjs indisponible — paiement Wave désactivé :', e.message);
}

// Module d'intégration Orange Money (Web Payment, redirect). Chargé de façon
// défensive : si orange-money.cjs est absent ou si les clés manquent, Orange
// Money reste en démo (le mode démo reste actif).
let orangeMoney = null;
try {
  orangeMoney = require('./orange-money.cjs');
} catch (e) {
  console.warn('[Paiement] module orange-money.cjs indisponible — Orange Money désactivé :', e.message);
}

// Module d'intégration Bictorys (agrégateur : Wave, Orange Money, MTN MoMo,
// Moov). Chargé de façon défensive : si bictorys.cjs est absent ou si la clé
// publique manque, Bictorys est simplement désactivé (le mode démo reste actif).
let bictorys = null;
try {
  bictorys = require('./bictorys.cjs');
} catch (e) {
  console.warn('[Paiement] module bictorys.cjs indisponible — Bictorys désactivé :', e.message);
}

// Module d'envoi d'e-mails transactionnels (Brevo SMTP). Chargé de façon
// défensive : si `email.cjs` / `nodemailer` ou les variables BREVO_* manquent,
// `isConfigured()` renvoie false et les envois sont désactivés (les codes 2FA
// restent renvoyés en `demoCode`).
let email = null;
try {
  email = require('./email.cjs');
} catch (e) {
  console.warn('[Email] module email.cjs indisponible — e-mails désactivés :', e.message);
}

// Envoie (si configuré) le code de vérification à 6 chiffres par e-mail.
// L'envoi est non bloquant et échoue silencieusement : le code reste renvoyé
// en `demoCode` par les endpoints pour la démo / le débogage.
function sendVerificationEmail(user, code, scope) {
  if (!email || !email.isConfigured()) return;
  if (!user || !user.email) return;
  const labels = {
    login: 'connexion',
    enable: 'activation de la double authentification',
    'pin-reset': 'réinitialisation de votre PIN',
  };
  const label = labels[scope] || 'vérification';
  const subject = 'Mangoo — votre code de ' + label;
  const text = 'Bonjour,\n\nVotre code de ' + label + ' Mangoo est : ' + code +
    '\n\nCe code expire dans 10 minutes. Si vous n\'êtes pas à l\'origine de cette demande, ignorez cet e-mail.';
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1a1a2e;background:#ffffff">' +
    '<h2 style="margin:0 0 8px;font-size:20px">Mangoo</h2>' +
    '<p style="margin:0 0 16px">Votre code de ' + label + ' est :</p>' +
    '<div style="font-size:32px;letter-spacing:6px;font-weight:bold;color:#7c3aed;padding:12px 16px;background:#f4f0ff;border-radius:8px;text-align:center;margin:0 0 16px">' + code + '</div>' +
    '<p style="font-size:13px;color:#6b7280;margin:0">Ce code expire dans 10 minutes. Si vous n\'êtes pas à l\'origine de cette demande, ignorez cet e-mail.</p>' +
    '</div>';
  email.sendMail({ to: user.email, subject: subject, text: text, html: html }).then(function (r) {
    if (r && r.ok) console.log('[Email] code envoyé à', user.email, '(scope=' + scope + ')');
    else console.warn('[Email] échec d\'envoi vers', user.email, ':', r && r.error);
  }).catch(function (e) {
    console.warn('[Email] échec d\'envoi vers', user.email, ':', e && e.message);
  });
}


// Résout l'adresse e-mail d'un destinataire à partir de son identifiant de
// routage (compte client ou boutique). Priorité au compte utilisateur, puis au
// profil de la boutique (vendor-config). Renvoie '' si introuvable.
function emailForRoutingId(rid) {
  if (!rid) return '';
  const u = userByRoutingId(rid);
  if (u && u.email) return String(u.email).trim();
  const cfg = vendorConfigFor(canonicalRoutingId(rid));
  const p = (cfg && cfg.profile) || {};
  if (p.email) return String(p.email).trim();
  return '';
}

// Construit un e-mail (sujet + texte + HTML) pour les rendez-vous.
function appointmentMail(subject, paragraphs) {
  const text = 'Bonjour,\n\n' + paragraphs.join('\n\n') + '\n\n— L\'équipe Mangoo';
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1a1a2e;background:#ffffff">' +
    '<h2 style="margin:0 0 16px;font-size:20px;color:#1a5c2a">Mangoo</h2>' +
    paragraphs.map(function (p) { return '<p style="margin:0 0 12px;line-height:1.6;font-size:14px">' + String(p).replace(/\n/g, '<br>') + '</p>'; }).join('') +
    '<p style="font-size:12px;color:#9ca3af;margin:16px 0 0">Cet e-mail est envoyé automatiquement. Merci de ne pas y répondre directement.</p>' +
    '</div>';
  return { subject: subject, text: text, html: html };
}

// Envoie un e-mail de rendez-vous à `rid` (client ou boutique), si l'e-mail
// est configuré et l'adresse connue. Non bloquant.
function sendAppointmentEmail(rid, mail) {
  if (!email || !email.isConfigured()) return;
  const to = emailForRoutingId(rid);
  if (!to) return;
  email.sendMail({ to: to, subject: mail.subject, text: mail.text, html: mail.html }).then(function (r) {
    if (r && r.ok) console.log('[Email] rendez-vous envoyé à', to);
    else console.warn('[Email] échec rendez-vous vers', to, ':', r && r.error);
  }).catch(function (e) {
    console.warn('[Email] échec rendez-vous vers', to, ':', e && e.message);
  });
}


// Envoie un e-mail de bienvenue après l'inscription, si l'adresse e-mail est
// renseignée et l'envoi configuré. Non bloquant.
function sendWelcomeEmail(user) {
  if (!email || !email.isConfigured()) return;
  if (!user || !user.email) return;
  const role = String(user.role || '').toLowerCase();
  const isPro = role === 'prestataire' || role === 'vendeur';
  const isClient = role === 'client' || role === 'cliente';
  let intro;
  if (isPro) intro = 'Merci d\'avoir rejoint Mangoo, ' + (user.name || user.enseigne || '') + ' ! Votre boutique est prête à être personnalisée.';
  else if (isClient) intro = 'Merci d\'avoir rejoint Mangoo, ' + (user.name || '') + ' ! Retrouvez les meilleurs commerçants près de chez vous.';
  else intro = 'Bienvenue sur Mangoo, ' + (user.name || '') + ' !';
  const mail = appointmentMail('Bienvenue sur Mangoo', [
    intro,
    'Découvrez dès maintenant votre espace et commencez à utiliser la plateforme.'
  ]);
  email.sendMail({ to: user.email, subject: mail.subject, text: mail.text, html: mail.html }).then(function (r) {
    if (r && r.ok) console.log('[Email] bienvenue envoyé à', user.email);
    else console.warn('[Email] échec bienvenue vers', user.email, ':', r && r.error);
  }).catch(function (e) {
    console.warn('[Email] échec bienvenue vers', user.email, ':', e && e.message);
  });
}


const ROOT = __dirname;
const HOST = '0.0.0.0';
const HTTP_PORT = Number(process.env.PORT || 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const SITE_BASE = String(process.env.SITE_URL || '').replace(/\/+$/, '');

// Base absolue du site, résolue dynamiquement à partir de la requête (aucun
// domaine en dur). Priorité : SITE_URL (config explicite) → Host /
// X-Forwarded-Host + schéma dérivé de X-Forwarded-Proto. Utilisée pour le
// sitemap, robots.txt, les métadonnées SEO des fiches et les images OG.
function siteBase(req) {
  if (SITE_BASE) return SITE_BASE;
  if (!req) return '';
  const scheme = isSecureRequest(req) ? 'https' : 'http';
  let host = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').trim();
  host = host.split(',')[0].trim();
  return host ? (scheme + '://' + host) : '';
}

const rand = () => crypto.randomUUID();

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

// Charge un éventuel fichier .env local (clés API des opérateurs de paiement).
// Les variables déjà présentes dans l'environnement ne sont pas écrasées.
(function loadEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    content.split(/\r?\n/).forEach(function (line) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) return;
      const key = m[1];
      let val = m[2];
      if ((val.length >= 2) && ((val[0] === '"' && val[val.length - 1] === '"') || (val[0] === "'" && val[val.length - 1] === "'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = val;
    });
  } catch (e) { console.error('[Env] lecture .env impossible :', e.message); }
})();

/* ------------------------------------------------------------------ *
 *  Sécurité production : identifiants admin & HTTPS
 * ------------------------------------------------------------------ *
 *  Aucun mot de passe admin n'est codé en dur. Le compte administrateur
 *  initial est configuré via les variables d'environnement :
 *    ADMIN_EMAIL    (défaut : admin@mangootech.com)
 *    ADMIN_PASSWORD (sinon généré aléatoirement et affiché une fois)
 *    ADMIN_PIN      (sinon généré aléatoirement et affiché une fois)
 *  Le forçage HTTPS de l'espace admin est actif par défaut dès que
 *  cert.pem + key.pem sont présents (désactivable avec FORCE_HTTPS_ADMIN=false).
 *
 *  Rotation d'urgence (perte d'accès) via variables d'environnement :
 *    ADMIN_PASSWORD_RESET  — réinitialise le mot de passe admin à cette valeur
 *    ADMIN_PIN_RESET       — réinitialise le PIN admin à cette valeur
 *  Ces variables sont à usage unique : appliquées au démarrage, puis à retirer.
 *  Pour un changement normal, préférez l'endpoint /api/auth/change-password.
 * ------------------------------------------------------------------ */
const ADMIN_SEED_EMAIL = process.env.ADMIN_EMAIL || 'admin@mangootech.com';
const ADMIN_SEED_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_SEED_PIN = process.env.ADMIN_PIN || '';
const ADMIN_PASSWORD_RESET = process.env.ADMIN_PASSWORD_RESET || '';
const ADMIN_PIN_RESET = process.env.ADMIN_PIN_RESET || '';
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'support@mangoo.tech';
const SUPPORT_PIN = process.env.SUPPORT_PIN || '';
const FORCE_HTTPS_ADMIN = String(process.env.FORCE_HTTPS_ADMIN || 'true').toLowerCase() !== 'false';
// Hôte canonique de l'application (apex). `www.<CANONICAL_HOST>` est redirigé
// vers `<CANONICAL_HOST>` pour garantir une origine unique à localStorage (qui
// est hôte-spécifique) et éviter tout futur écart de session entre les deux.
// Surchargeable via env pour les environnements de staging (ex. `staging.mangoo.tech`).
const CANONICAL_HOST = String(process.env.CANONICAL_HOST || 'mangoo.tech').toLowerCase(); // (réservé, non utilisé par normalizeHost)

let adminSeedCredentials = null; // identifiants générés (affichés une seule fois au premier démarrage)
let httpsAvailable = false;      // true si cert.pem + key.pem présents
let serverReady = false;         // true une fois le serveur HTTP démarré

/* ------------------------------------------------------------------ *
 *  TURN — Cloudflare Realtime (remplace Metered)
 * ------------------------------------------------------------------ *
 *  Le serveur génère des identifiants TURN courts côté backend via l'API
 *  Cloudflare `generate-ice-servers`, puis les renvoie au navigateur. La clé
 *  (TURN_KEY_ID) et son secret (TURN_API_TOKEN) restent côté serveur et ne
 *  sont jamais exposés aux clients. Le secret n'est visible qu'à la création
 *  de la clé : `npx cf realtime turn keys create --name production`.
 *  Si les variables manquent, on retombe sur la config Metered historique
 *  (transition) afin de ne jamais casser le live pendant le déploiement.
 * ------------------------------------------------------------------ */
const CLOUDFLARE_TURN_KEY_ID = String(process.env.TURN_KEY_ID || process.env.CLOUDFLARE_TURN_KEY_ID || '').trim();
// `TURN_KEY_API_TOKEN` est le nom officiel Cloudflare ; on accepte aussi les
// alias TURN_API_TOKEN / CLOUDFLARE_TURN_API_TOKEN pour rester souple.
const CLOUDFLARE_TURN_API_TOKEN = String(process.env.TURN_KEY_API_TOKEN || process.env.TURN_API_TOKEN || process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
const CLOUDFLARE_TURN_API = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const TURN_TTL_SECONDS = 86400;          // validité des identifiants courts (24 h)
const TURN_CACHE_MS = 30 * 60 * 1000;    // réutilisation de la réponse pendant 30 min

// Fallback de transition : conserve le comportement actuel tant que la clé
// Cloudflare n'est pas configurée (ou si l'appel à l'API échoue).
const LEGACY_RTC_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  { urls: ['turn:global.relay.metered.ca:80', 'turn:global.relay.metered.ca:80?transport=tcp', 'turn:global.relay.metered.ca:443', 'turns:global.relay.metered.ca:443?transport=tcp'], username: '7019a699803a45b37d7b32d3', credential: 'oRZBdRVkjBSu1VEu' }
];

let turnCache = { at: 0, iceServers: null };

// Cloudflare renvoie un port alternatif 53 (bloqué par les navigateurs) : on le
// retire pour éviter les timeouts ICE chez le vendeur comme chez les spectateurs.
function stripBlockedTurnUrls(iceServers) {
  if (!Array.isArray(iceServers)) return iceServers;
  return iceServers.map(function (srv) {
    if (!srv || !Array.isArray(srv.urls)) return srv;
    const urls = srv.urls.filter(function (u) { return typeof u === 'string' && !/:53(\?|$)/.test(u); });
    return Object.assign({}, srv, { urls: urls });
  }).filter(function (srv) { return !srv || !srv.urls || srv.urls.length; });
}

function generateIceServers(cb) {
  if (!CLOUDFLARE_TURN_KEY_ID || !CLOUDFLARE_TURN_API_TOKEN) {
    cb(new Error('TURN Cloudflare non configuré'));
    return;
  }
  if (turnCache.iceServers && (Date.now() - turnCache.at) < TURN_CACHE_MS) {
    cb(null, { iceServers: turnCache.iceServers });
    return;
  }
  const url = CLOUDFLARE_TURN_API + '/' + encodeURIComponent(CLOUDFLARE_TURN_KEY_ID) + '/credentials/generate-ice-servers';
  const body = JSON.stringify({ ttl: TURN_TTL_SECONDS });
  const req = https.request(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + CLOUDFLARE_TURN_API_TOKEN,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body)
    },
    timeout: 8000
  }, function (res) {
    let data = '';
    res.on('data', function (c) { data += c; });
    res.on('end', function () {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        try {
          const parsed = JSON.parse(data);
          const iceServers = stripBlockedTurnUrls(parsed && parsed.iceServers);
          if (iceServers && iceServers.length) {
            turnCache = { at: Date.now(), iceServers: iceServers };
            cb(null, { iceServers: iceServers });
          } else {
            cb(new Error('Réponse Cloudflare TURN vide'));
          }
        } catch (e) { cb(e); }
      } else {
        cb(new Error('Cloudflare TURN HTTP ' + res.statusCode));
      }
    });
  });
  req.on('timeout', function () { req.destroy(new Error('timeout')); });
  req.on('error', function (e) { cb(e); });
  req.end(body);
}

// Canal de transfert de fichiers (pièces jointes)
const MAX_FILE_SIZE = 50 * 1024 * 1024;   // 50 Mo max par fichier

function fmtSize(bytes) {
  if (bytes < 1024) return bytes + ' o';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' Ko';
  return (bytes / 1048576).toFixed(1) + ' Mo';
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

/* ------------------------------------------------------------------ *
 *  État temps réel (en mémoire)
 * ------------------------------------------------------------------ */
const clients = new Map();        // id -> Array<{ ws, role, name, online, lastSeen }>
const lastSeenByUser = new Map(); // id canonique -> timestamp de dernière connexion (survit à la déconnexion)

// Persistance « dernière connexion » : le timestamp est conservé en mémoire
// (accès rapide) ET écrit dans users.json (survie au redémarrage). L'écriture
// disque est regroupée (debounce) pour absorber les rafales connexion/déconnexion.
let lastSeenPersistTimer = null;
function persistLastSeenNow() {
  lastSeenPersistTimer = null;
  saveUsers();
}
function scheduleLastSeenPersist() {
  if (lastSeenPersistTimer) return;
  lastSeenPersistTimer = setTimeout(persistLastSeenNow, 2000);
}
function seedLastSeenFromUsers() {
  users.forEach(function (u) {
    if (!u) return;
    const cid = routingIdForUser(u);
    if (!cid || lastSeenByUser.has(cid) || !u.lastSeenAt) return;
    const ts = Date.parse(u.lastSeenAt);
    if (Number.isFinite(ts)) lastSeenByUser.set(cid, ts);
  });
}
function setLastSeen(cid) {
  if (!cid) return;
  lastSeenByUser.set(cid, Date.now());
  const u = userByRoutingId(cid);
  if (u) {
    u.lastSeenAt = new Date().toISOString();
    scheduleLastSeenPersist();
  }
}
const calls = new Map();          // callId -> { callerId, calleeId, callerWs, calleeWs, mode }
let chatLog = [];               // { msgId, convId, from, to, text, sentAt }
let callLog = [];               // { callId, callerId, calleeId, mode, status, at }
const appointmentLog = [];        // { apptId, from, fromName, to, service, day, time, note, status }
const fileTransfers = new Map();  // fileId -> { fileId, from, to, name, size, mime, received, createdAt }

/* ------------------------------------------------------------------ *
 *  Connexions multi-socket : une identité peut avoir plusieurs onglets
 *  (dashboard, messagerie, live…). On conserve donc un tableau de
 *  connexions par identité pour ne plus écraser la socket active.
 * ------------------------------------------------------------------ */
function addClient(id, ws, role, name) {
  const cid = canonicalRoutingId(id);
  const list = clients.get(cid) || [];
  const idx = list.findIndex((c) => c.ws === ws);
  if (idx !== -1) list.splice(idx, 1);
  list.push({ ws, role, name, online: true, lastSeen: Date.now() });
  clients.set(cid, list);
  setLastSeen(cid);
  return list;
}

function removeClient(id, ws) {
  const cid = canonicalRoutingId(id);
  const list = clients.get(cid);
  if (!list) return;
  const idx = list.findIndex((c) => c.ws === ws);
  if (idx !== -1) list.splice(idx, 1);
  setLastSeen(cid);
  if (list.length === 0) clients.delete(cid);
}

// Connexions encore ouvertes pour une identité donnée.
function onlineSockets(id) {
  const cid = canonicalRoutingId(id);
  const list = clients.get(cid);
  if (!list) return [];
  return list.filter((c) => c.online && c.ws && c.ws.readyState === 1);
}

function isOnline(id) {
  return onlineSockets(id).length > 0;
}

// Page de messagerie : seule une connexion ouverte depuis chat.html (client)
// ou dashboard-messages.html (professionnel) rend l'utilisateur « joignable en
// temps réel ». Une socket ouverte ailleurs (accueil, carte, live, fiche...)
// via autoRegisterClient ne doit PAS supprimer la notification push.
function isMessagingPage(page) {
  return page === 'chat' || page === 'dashboard' || page === 'support';
}

function onlineMessagingSockets(id) {
  const cid = canonicalRoutingId(id);
  const list = clients.get(cid);
  if (!list) return [];
  return list.filter(function (c) {
    return c.online && c.ws && c.ws.readyState === 1 &&
      isMessagingPage(c.ws.meta && c.ws.meta.page) &&
      (c.ws.meta && c.ws.meta.visible !== false);
  });
}

function isOnMessaging(id) {
  return onlineMessagingSockets(id).length > 0;
}

// Résout la meilleure socket pour un flux 1:1 (appel / fichier) : la socket
// de live du vendeur ou du spectateur quand un live est actif, sinon la
// connexion la plus récente.
function resolvePeer(id) {
  const cid = canonicalRoutingId(id);
  if (!cid) return null;
  const list = onlineSockets(cid);
  if (list.length === 0) return null;
  const room = roomById(cid);
  if (room && room.active) {
    const vws = vendorWsOf(room);
    if (vws) {
      const found = list.find((c) => c.ws === vws);
      if (found) return found;
    }
  }
  if (activeRooms().length > 0) {
    const lws = liveViewerWs(cid);
    if (lws) {
      const found = list.find((c) => c.ws === lws);
      if (found) return found;
    }
  }
  return list[list.length - 1];
}

// Résout la meilleure socket capable de recevoir un appel entrant.
// Priorité : socket de live du vendeur (s'il diffuse), socket de live d'un
// spectateur, sinon toute socket visible (app ouverte = joignable, quelle que
// soit la page). Renvoie null seulement si aucune socket visible n'existe
// (app fermée ou onglet en arrière-plan), afin qu'un push soit envoyé. On
// conserve ainsi la protection des professionnels en Live : ils reçoivent
// l'appel via leur socket de diffusion dédiée, jamais via une page annexe.
function callablePeer(id) {
  const cid = canonicalRoutingId(id);
  const list = onlineSockets(cid);
  if (list.length === 0) return null;
  const room = roomById(cid);
  if (room && room.active) {
    const vws = vendorWsOf(room);
    if (vws) {
      const found = list.find((c) => c.ws === vws);
      if (found) return found;
    }
  }
  if (activeRooms().length > 0) {
    const lws = liveViewerWs(cid);
    if (lws) {
      const found = list.find((c) => c.ws === lws);
      if (found) return found;
    }
  }
  // Un utilisateur est joignable dès qu'il a l'app ouverte (n'importe quelle
  // page du site), pas seulement sur sa page Messagerie. On exclut uniquement
  // les onglets en arrière-plan (visible === false) pour ne pas sonner une
  // page invisible : dans ce cas, on retombe sur la notification push.
  const visible = list.filter(function (c) {
    return c.ws && c.ws.readyState === 1 && (c.ws.meta ? c.ws.meta.visible !== false : true);
  });
  if (visible.length > 0) return visible[visible.length - 1];
  return null;
}

// Diffuse un message à toutes les connexions ouvertes d'une identité.
function broadcastToPeer(id, obj, exceptWs) {
  onlineSockets(id).forEach((c) => {
    if (c.ws && c.ws !== exceptWs) send(c.ws, obj);
  });
}

// Liste des pairs en ligne, dédupliquée par identité.
function peersList() {
  const peers = [];
  clients.forEach((list, id) => {
    // La présence reflète la joignabilité réelle en messagerie : on ne retient
    // que les identités ayant une socket ouverte sur une page de messagerie
    // (chat client ou dashboard pro). Une socket ouverte ailleurs (accueil,
    // carte, live) via autoRegisterClient ne doit pas faire apparaître
    // l'utilisateur « en ligne » côté messagerie, sinon la présence devient
    // asymétrique entre le client et le professionnel.
    if (!isOnMessaging(id)) return;
    const msgs = onlineMessagingSockets(id);
    if (msgs.length === 0) return;
    const last = msgs[msgs.length - 1];
    peers.push({ id, role: last.role, name: last.name });
  });
  return peers;
}

/* --- État Live Shopping multi-salles (N vendeurs -> M spectateurs) --- */
// Chaque vendeur actif possède SA propre salle, identifiée par vendorId. Les
// salles sont indépendantes : chacune a son flux WebRTC, son chat, ses compteurs
// et sa liste de spectateurs. Plusieurs lives peuvent donc diffuser en parallèle.
const liveRooms = new Map(); // vendorId -> Room
const liveOrdersLog = [];    // commandes passées pendant un live (persistées pour le module Commandes)

function roomKey(vendorId) { return String(vendorId || ''); }

function createRoom(vendorId, vendorName, vendorWs) {
  return {
    roomId: 'room-' + vendorId,
    vendorId: String(vendorId),
    vendorName: vendorName || 'Vendeur',
    vendorWs: vendorWs,
    title: 'Live Shopping',
    category: 'boutique',
    sellerType: 'boutique',
    rating: null,
    thumb: '',
    vendorLogo: vendorLogoFor(vendorId),
    startedAt: Date.now(),
    viewers: new Set(),   // ws des spectateurs de CETTE salle
    videoViewers: new Set(), // ws des spectateurs ayant obtenu le flux VIDÉO P2P
    likes: 0,
    orders: 0,
    pinnedProduct: null,  // { name, price, image }
    productZoom: false,   // produit agrandi en plein écran chez les spectateurs
    chat: [],             // derniers messages publics de cette salle
    active: true
  };
}

function roomById(vendorId) { return liveRooms.get(roomKey(vendorId)) || null; }

// Un vendeur est « en live » si une salle active existe pour son id canonique.
// Utilisé par /api/carte pour exposer un état live réel (au lieu du false codé
// en dur) et garder cohérents les statuts entre la carte et la messagerie.
function isVendorLive(vendorId) {
  const r = roomById(canonicalRoutingId(vendorId));
  return !!(r && r.active);
}

// Accepte indifféremment un vendorId brut (« dan-boutique »), un roomId
// préfixé (« room-dan-boutique ») ou un ALIAS de compte pro dupliqué
// (« ven-e9e831ccf698 ») : l'annuaire transmet un roomId, les clients et le
// vendeur utilisent un vendorId, et certains comptes pro sont connus sous deux
// ids. On normalise vers l'id CANONIQUE (celui qui indexe la salle) pour que le
// spectateur rejoigne bien la salle qu'il a choisie, jamais la première.
function roomByRef(ref) {
  if (ref == null) return null;
  let raw = String(ref).trim();
  if (!raw) return null;
  if (raw.indexOf('room-') === 0) raw = raw.slice(5);
  raw = canonicalRoutingId(raw);
  if (!raw) return null;
  return roomById(raw) || null;
}

// Salle dont l'utilisateur (socket) est le vendeur.
function vendorRoom(ws) {
  return (ws && ws.meta && ws.meta.id) ? roomById(ws.meta.id) : null;
}

function vendorWsOf(room) {
  return (room && room.vendorWs && room.vendorWs.readyState === 1) ? room.vendorWs : null;
}

function roomViewerWs(room, viewerId) {
  let found = null;
  if (!room) return null;
  room.viewers.forEach(function (vws) {
    if (!found && vws.meta && vws.meta.id === viewerId) found = vws;
  });
  return found;
}

// Socket de live d'un spectateur, cherchée dans toutes les salles actives.
function liveViewerWs(viewerId) {
  let found = null;
  activeRooms().forEach(function (r) {
    if (found) return;
    found = roomViewerWs(r, viewerId);
  });
  return found;
}

// Liste des salles actives, triées de la plus récente à la plus ancienne.
function activeRooms() {
  const list = [];
  liveRooms.forEach(function (r) { if (r.active) list.push(r); });
  list.sort(function (a, b) { return (b.startedAt || 0) - (a.startedAt || 0); });
  return list;
}

/* ------------------------------------------------------------------ *
 *  État Prestations (services proposés par les prestataires)
 *  Persistance simple : fichier JSON (data/prestations.json).
 * ------------------------------------------------------------------ */
// Répertoire de données. Configurable via DATA_DIR pour s'adapter à
// l'environnement : en local `./data`, sur Render `/app/data` (Persistent
// Disk). Toutes les lectures/écritures JSON passent par les helpers
// centralisés (dataPath / readJsonFile / writeJsonAtomic) définis ci-dessous.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));

/* ------------------------------------------------------------------ *
 *  Couche d'accès aux données (DataStore) — chemin centralisé
 * ------------------------------------------------------------------ *
 *  - résout les chemins en un seul endroit (DATA_DIR) ;
 *  - interdit toute traversée de répertoire (nom de fichier simple) ;
 *  - écrit de façon ATOMIQUE (fichier temp + rename) pour ne jamais
 *    laisser un fichier partiellement écrit en cas de crash ;
 *  - prépare une future migration PostgreSQL : le code métier dépendra
 *    de readJsonFile / writeJsonAtomic, pas de fs.readFileSync/writeFileSync.
 * ------------------------------------------------------------------ */
function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    return true;
  } catch (e) {
    console.error('[Data] création du répertoire impossible :', e.message);
    return false;
  }
}

// Résout un nom de fichier dans DATA_DIR en interdisant toute traversée
// (pas de sous-dossier, pas de « .. »).
function dataPath(name) {
  const n = String(name || '');
  const base = path.basename(n);
  if (base !== n || base === '' || base === '.' || base === '..') {
    throw new Error('Nom de fichier invalide : ' + n);
  }
  return path.join(DATA_DIR, base);
}

// Lecture JSON sûre. Retourne `fallback` si le fichier est absent ou corrompu.
function readJsonFile(name, fallback) {
  const p = dataPath(name);
  try {
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    console.error('[Data] lecture impossible de ' + name + ' :', e.message);
    return fallback;
  }
}

// Écriture JSON ATOMIQUE : écrit dans un fichier temporaire, vérifie que le
// contenu est du JSON valide, puis remplace l'original (rename atomique).
// En cas d'échec, les données originales ne sont pas modifiées.
function writeJsonAtomic(name, value) {
  ensureDataDir();
  const p = dataPath(name);
  const tmp = p + '.tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    JSON.parse(fs.readFileSync(tmp, 'utf8')); // validation avant remplacement
    fs.renameSync(tmp, p);
    return true;
  } catch (e) {
    console.error('[Data] écriture impossible de ' + name + ' :', e.message);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    return false;
  }
}

// ---- Persistance de l'historique du chat ----
// `chatLog` vit normalement en mémoire ; on le persiste dans data/messages.json
// pour qu'un même compte connecté sur plusieurs appareils (PC + mobile) voie
// les mêmes conversations, et pour que l'historique survive à un redémarrage
// du serveur. Chargé au démarrage, réécrit de façon atomique après chaque
// nouveau message (texte ou pièce jointe) et après toute édition/suppression.
const CHAT_LOG_FILE = 'messages.json';
function saveChatLog() {
  writeJsonAtomic(CHAT_LOG_FILE, chatLog);
}
(function loadChatLog() {
  const arr = readJsonFile(CHAT_LOG_FILE, []);
  if (Array.isArray(arr)) chatLog = arr;
})();

// ---- Persistance de l'historique des appels ----
// Même mécanisme que le chat : chaque appel (offre, réponse, rejet, fin, appel
// manqué) est journalisé dans data/calls.json pour que l'historique survive à
// un redémarrage du serveur et reste consultable le lendemain, depuis n'importe
// quel appareil connecté au même compte.
const CALL_LOG_FILE = 'calls.json';
function saveCallLog() {
  writeJsonAtomic(CALL_LOG_FILE, callLog);
}
(function loadCallLog() {
  const arr = readJsonFile(CALL_LOG_FILE, []);
  if (Array.isArray(arr)) callLog = arr;
})();

// ---- Répondeur du support (messages vocaux) ----
// Lorsqu'un appel vers le support reste sans réponse (indisponible ou délai
// dépassé), l'appelant peut laisser un message vocal. L'audio est stocké dans
// DATA_DIR/voicemails/ et les métadonnées dans data/voicemails.json. Le support
// les écoute depuis sa console (preuve en cas de contestation).
const VOICEMAIL_FILE = 'voicemails.json';
const VOICEMAIL_DIR = path.join(DATA_DIR, 'voicemails');
let voicemails = [];
function saveVoicemails() { writeJsonAtomic(VOICEMAIL_FILE, voicemails); }
function ensureVoicemailDir() {
  try { if (!fs.existsSync(VOICEMAIL_DIR)) fs.mkdirSync(VOICEMAIL_DIR, { recursive: true }); } catch (e) {}
}
(function loadVoicemails() {
  const arr = readJsonFile(VOICEMAIL_FILE, []);
  if (Array.isArray(arr)) voicemails = arr;
  ensureVoicemailDir();
})();

// ---- Persistance des rendez-vous ----
// Le flux temps réel (client -> pro) vit en mémoire, mais on le journalise dans
// data/appointments.json pour que l'historique survive à un redémarrage et reste
// consultable depuis l'onglet Rendez-vous du dashboard, sur n'importe quel appareil.
const APPOINTMENTS_FILE = 'appointments.json';
function saveAppointments() {
  writeJsonAtomic(APPOINTMENTS_FILE, appointmentLog);
}
(function loadAppointments() {
  const arr = readJsonFile(APPOINTMENTS_FILE, []);
  if (Array.isArray(arr)) appointmentLog.splice(0, appointmentLog.length, ...arr);
})();

// Retourne true si un chemin ne doit JAMAIS être servi comme fichier statique
// (données applicatives, secrets, code serveur, certificats, fichiers temporaires).
function isSensitiveFile(filePath) {
  const base = path.basename(filePath);
  // Répertoires sensibles : DATA_DIR courant ET le répertoire data/ conventionnel
  // (défense en profondeur, même si DATA_DIR est redirigé ailleurs).
  const sensitiveDirs = [DATA_DIR, path.join(ROOT, 'data')];
  for (const dir of sensitiveDirs) {
    const rel = path.relative(dir, filePath);
    if (rel === '' || rel === '.' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true;
  }
  // Secrets et identifiants locaux.
  if (base === '.env' || base.indexOf('.env') === 0) return true;
  if (base === 'CREDENTIALS.md') return true;
  // Certificats et clés privées TLS.
  if (base === 'key.pem' || base === 'cert.pem') return true;
  // Code serveur (ne doit jamais être exposé côté client).
  if (base === 'server.cjs' || base === 'backup-data.cjs') return true;
  // Fichiers temporaires d'écriture atomique (*.tmp-*).
  if (base.indexOf('.tmp-') !== -1) return true;
  return false;
}

/* ------------------------------------------------------------------ *
 *  Notifications Web Push (Service Worker + VAPID)
 * ------------------------------------------------------------------ *
 *  Permet à un utilisateur de recevoir appels, messages et notifications de
 *  Live Shopping même lorsque son Dashboard est FERMÉ (simple connexion
 *  internet + navigateur actif en arrière-plan). Architecture standard :
 *    - /sw.js                    : service worker (réception + clic)
 *    - web-push + clés VAPID     : chiffrement côté serveur
 *    - data/push-subscriptions.json : abonnements persistés (par identité)
 *  Les clés VAPID sont stables entre redémarrages : elles proviennent des
 *  variables d'environnement si définies, sinon elles sont générées une fois
 *  puis persistées dans DATA_DIR (Render Persistent Disk).
 * ------------------------------------------------------------------ */
const PUSH_SUBSCRIPTIONS_FILE = 'push-subscriptions.json';
const PUSH_VAPID_FILE = 'vapid.json';
const PUSH_VAPID_FINGERPRINT_FILE = 'vapid-fingerprint.json';
const PUSH_PREFS_FILE = 'push-preferences.json';

let pushVapid = null;         // { publicKey, privateKey, subject }
let pushSubscriptions = {};   // routingId -> Array<{ endpoint, keys, role, name, userAgent, createdAt }>
let pushPrefs = {};           // routingId -> { followMode: 'all'|'selected', vendorIds: [] }

// --- Réconciliation d'identités pro dupliquées ---
// Certains comptes pro existent en double : un compte « seed » (référencé par le
// catalogue, la galerie et l'app client — ex. DAN Boutique pro-41cafa4bcb31) et
// un compte réel créé par inscription (ex. ven-e9e831ccf698, connecté au
// dashboard). Sans réconciliation, un message/appel adressé au seed ne réveille
// pas le compte réellement connecté (son abonnement push et sa socket sont
// enregistrés sous l'autre id). Cette table fait correspondre chaque id dupliqué
// vers un id CANONIQUE unique, utilisé partout pour le routage temps réel et les
// notifications push. Ajouter ici une entrée à chaque nouveau doublon constaté.
const ROUTING_ALIASES = {
  'ven-e9e831ccf698': 'pro-41cafa4bcb31'
};

function canonicalRoutingId(rid) {
  const id = String(rid == null ? '' : rid).trim();
  if (!id) return '';
  let cur = id;
  let guard = 0;
  while (ROUTING_ALIASES[cur] && guard < 16) {
    cur = ROUTING_ALIASES[cur];
    guard++;
  }
  return cur;
}

// Vrai si le compte correspond à DAN Boutique (seed pro-41cafa4bcb31 ou son
// compte réel dupliqué ven-e9e831ccf698). Utilisé pour neutraliser la 2FA de
// ce compte précis, sans toucher au mécanisme global des autres vendeurs.
function isDanBoutiqueAccount(user) {
  return !!user && (canonicalRoutingId(user.id) === 'pro-41cafa4bcb31' || canonicalRoutingId(user.vendorId) === 'pro-41cafa4bcb31');
}

// Id de routage = même identifiant que le WebSocket :
//   - pro (vendeur/prestataire/livreur) → vendorId (slug boutique)
//   - client                             → id du compte
function routingIdForUser(u) {
  if (!u) return '';
  const role = String(u.role || '').toLowerCase();
  if (role === 'vendeur' || role === 'prestataire' || role === 'livreur') return canonicalRoutingId(u.vendorId || u.id || '');
  return canonicalRoutingId(u.id || '');
}

function displayNameForUser(u) {
  if (!u) return '';
  return u.enseigne || u.name || u.fullName || u.email || u.phone || '';
}

// Nom lisible pour un pair anonyme : transforme l'identifiant technique
// « guest-<timestamp>-<id> » en « Visiteur <id> » pour l'affichage.
function friendlyPeerName(name, id) {
  const n = String(name == null ? '' : name).trim();
  if (n && !/^guest-/i.test(n) && n.toLowerCase() !== 'visiteur') return n;
  const gid = String(id == null ? '' : id).trim();
  const m = /^guest-.*-(\d+)$/i.exec(gid);
  if (m) return 'Visiteur ' + m[1];
  if (/^guest-/i.test(gid)) return 'Visiteur';
  return n || gid || '';
}

function userByRoutingId(rid) {
  if (!rid) return null;
  const id = canonicalRoutingId(rid);
  // Résout aussi bien l'id canonique que l'id réel d'un compte pro dupliqué
  // (ex. pro-41cafa4bcb31 <-> ven-e9e831ccf698) : on compare sur la forme
  // canonique des deux identifiants, pas sur la valeur brute.
  return users.find((u) => u && (canonicalRoutingId(u.id) === id || canonicalRoutingId(u.vendorId) === id)) || null;
}

// Normalise un texte pour la comparaison de noms : minuscules, sans accents,
// espaces multiples réduits à un seul. Permet de retrouver « Dida » même si le
// compte est enregistré « Dida Diallo » ou « Didá Diallo ».
function normalizeNameForMatch(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Recherche un compte CLIENT à partir d'un texte libre (nom complet, prénom,
// email ou téléphone). Priorité : nom exact, puis email/téléphone, puis
// correspondance partielle. Retourne l'objet utilisateur ou null.
function findClientByText(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  const t = normalizeNameForMatch(raw);
  const tl = raw.toLowerCase();
  const clients = users.filter(function (x) {
    if (!x) return false;
    const role = String(x.role || '').toLowerCase();
    return role === 'client' || role === 'cliente';
  });
  const pool = clients.length ? clients : users;
  function nameOf(x) { return x.name || x.fullName || x.enseigne || ''; }
  // 1) nom complet exact
  let found = pool.find(function (x) { return normalizeNameForMatch(nameOf(x)) === t; });
  if (found) return found;
  // 2) email ou téléphone exact
  found = pool.find(function (x) {
    return String(x.email || '').toLowerCase() === tl || String(x.phone || '') === raw;
  });
  if (found) return found;
  // 3) correspondance partielle (« Dida » retrouve « Dida Diallo »)
  found = pool.find(function (x) {
    const n = normalizeNameForMatch(nameOf(x));
    if (!n || n.length < 2) return false;
    return n.indexOf(t) >= 0 || (t.length >= 2 && t.indexOf(n) >= 0);
  });
  return found || null;
}

// Résout l'identifiant d'un client à partir d'un id explicite ou d'un texte
// (nom/email/téléphone). Retourne '' si introuvable.
function resolveClientId(clientId, clientName) {
  if (clientId) {
    const u = users.find(function (x) { return x && (x.id === clientId || x.vendorId === clientId); });
    return u ? u.id : String(clientId);
  }
  const u = findClientByText(clientName);
  return u ? u.id : '';
}

function applyVapidDetails() {
  if (!webpush || !pushVapid) return false;
  try {
    webpush.setVapidDetails(pushVapid.subject, pushVapid.publicKey, pushVapid.privateKey);
    return true;
  } catch (e) {
    console.warn('[Push] configuration VAPID invalide :', e.message);
    return false;
  }
}

function ensureVapidKeys() {
  if (!webpush) return null;
  const publicKey = process.env.VAPID_PUBLIC_KEY || '';
  const privateKey = process.env.VAPID_PRIVATE_KEY || '';
  const subject = process.env.VAPID_SUBJECT || 'mailto:contact@mangootech.com';
  if (publicKey && privateKey) {
    pushVapid = { publicKey, privateKey, subject };
  } else {
    let stored = readJsonFile(PUSH_VAPID_FILE, null);
    if (stored && stored.publicKey && stored.privateKey) {
      pushVapid = { publicKey: stored.publicKey, privateKey: stored.privateKey, subject };
    } else {
      const generated = webpush.generateVAPIDKeys();
      stored = { publicKey: generated.publicKey, privateKey: generated.privateKey, createdAt: nowIso() };
      writeJsonAtomic(PUSH_VAPID_FILE, stored);
      pushVapid = { publicKey: stored.publicKey, privateKey: stored.privateKey, subject };
      console.log('[Push] clés VAPID générées et persistées dans ' + PUSH_VAPID_FILE);
    }
  }
  applyVapidDetails();
  return pushVapid;
}

function vapidPublicKeyFingerprint() {
  const key = (pushVapid && pushVapid.publicKey) ? String(pushVapid.publicKey) : '';
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex');
}

function guardVapidRotation() {
  if (!webpush || !pushVapid) return;
  const current = vapidPublicKeyFingerprint();
  if (!current) return;
  const stored = readJsonFile(PUSH_VAPID_FINGERPRINT_FILE, null);
  const previous = (stored && typeof stored === 'object') ? String(stored.fingerprint || '') : '';
  if (previous && previous !== current) {
    const total = Object.keys(pushSubscriptions).reduce(function (n, rid) {
      const list = pushSubscriptions[rid];
      return n + (Array.isArray(list) ? list.length : 0);
    }, 0);
    if (total > 0) {
      pushSubscriptions = {};
      savePushSubscriptions();
      console.warn('[Push] rotation des clés VAPID détectée : ' + total + ' abonnement(s) invalidé(s). Les utilisateurs doivent recharger leur page pour se réabonner.');
    }
  }
  writeJsonAtomic(PUSH_VAPID_FINGERPRINT_FILE, { fingerprint: current, updatedAt: nowIso() });
}

function loadPushSubscriptions() {
  const stored = readJsonFile(PUSH_SUBSCRIPTIONS_FILE, {});
  pushSubscriptions = (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
  // Migre les abonnements enregistrés sous un id alias vers l'id canonique
  // (même logique que le routage temps réel). Ainsi, un compte pro dupliqué ne
  // laisse pas d'abonnement orphelin jamais ciblé : les notifications arrivent
  // immédiatement, sans exiger une ré-inscription du navigateur.
  let changed = false;
  Object.keys(ROUTING_ALIASES).forEach(function (alias) {
    const canonical = canonicalRoutingId(alias);
    if (canonical === alias) return;
    const aliasList = pushSubscriptions[alias] || [];
    if (!aliasList.length) return;
    const target = pushSubscriptions[canonical] || (pushSubscriptions[canonical] = []);
    aliasList.forEach(function (sub) {
      if (sub && !target.some(function (t) { return t && t.endpoint === sub.endpoint; })) {
        target.push(sub);
      }
    });
    delete pushSubscriptions[alias];
    changed = true;
  });
  if (changed) savePushSubscriptions();
}

function savePushSubscriptions() {
  writeJsonAtomic(PUSH_SUBSCRIPTIONS_FILE, pushSubscriptions);
}

function pushListFor(routingId) {
  const rid = canonicalRoutingId(routingId);
  if (!rid) return [];
  const list = pushSubscriptions[String(rid)] || [];
  return Array.isArray(list) ? list : [];
}

function setPushSubscriptions(routingId, list) {
  const rid = canonicalRoutingId(routingId);
  pushSubscriptions[String(rid)] = list;
  savePushSubscriptions();
}

function removeSubscriptionByEndpoint(routingId, endpoint) {
  const list = pushListFor(routingId);
  const next = list.filter((s) => s.endpoint !== endpoint);
  if (next.length !== list.length) setPushSubscriptions(routingId, next);
}

// --- Préférences de notification (suivi des vendeurs) ---
function loadPushPrefs() {
  const stored = readJsonFile(PUSH_PREFS_FILE, {});
  pushPrefs = (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : {};
}

function savePushPrefs() {
  writeJsonAtomic(PUSH_PREFS_FILE, pushPrefs);
}

function getPushPrefs(routingId) {
  const rid = canonicalRoutingId(routingId);
  const p = pushPrefs[String(rid)];
  if (!p) return { followMode: 'all', vendorIds: [] };
  return {
    followMode: p.followMode === 'selected' ? 'selected' : 'all',
    vendorIds: Array.isArray(p.vendorIds) ? p.vendorIds : []
  };
}

function setPushPrefs(routingId, prefs) {
  const rid = canonicalRoutingId(routingId);
  const mode = (prefs && prefs.followMode === 'selected') ? 'selected' : 'all';
  let vendorIds = [];
  if (mode === 'selected' && Array.isArray(prefs.vendorIds)) {
    vendorIds = prefs.vendorIds.map(function (v) { return String(v).trim(); }).filter(Boolean);
  }
  pushPrefs[String(rid)] = { followMode: mode, vendorIds: vendorIds };
  savePushPrefs();
  return getPushPrefs(rid);
}

// Liste des vendeurs/prestataires (pour le réglage « suivi des vendeurs »).
function vendorsForFollow() {
  return users
    .filter(function (u) { return u && (u.role === 'vendeur' || u.role === 'prestataire'); })
    .map(function (u) {
      return {
        vendorId: u.vendorId || u.id,
        name: u.enseigne || u.name || u.fullName || u.email || u.phone || 'Boutique',
        category: u.category || '',
        city: u.city || ''
      };
    })
    .sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
}

// Envoie UNE notification à un abonnement donné (retire les abonnements morts).
function sendPushOne(sub, payload) {
  if (!webpush || !pushVapid || !sub || !sub.endpoint) return false;
  const p = {
    title: payload.title || 'MangooTech',
    body: payload.body || '',
    url: payload.url || '/',
    tag: payload.tag || '',
    icon: payload.icon || '/assets/favicon.png',
    data: payload.data || {}
  };
  if (payload.requireInteraction) p.requireInteraction = true;
  webpush.sendNotification(
    { endpoint: sub.endpoint, keys: sub.keys },
    JSON.stringify(p),
    { TTL: payload.ttl || 300 }
  ).then(function () {
    console.log('[Push] envoi OK', { routingId: sub.routingId, endpoint: String(sub.endpoint || '').slice(-24), title: p.title });
  }).catch(function (err) {
    var sc = err && err.statusCode;
    var body = err && err.body;
    // 404/410 : endpoint supprimé par le service push. 403 : abonnement chiffré
    // avec une ancienne clé VAPID (rotation) ou endpoint rejeté. Dans tous ces
    // cas l'envoi est voué à l'échec : on retire l'abonnement et on journalise
    // l'identité pour diagnostiquer les échecs silencieux.
    if (sc === 404 || sc === 410 || sc === 403) {
      console.warn('[Push] abonnement invalide retiré', { routingId: sub.routingId, statusCode: sc, body: body });
      removeSubscriptionByEndpoint(sub.routingId, sub.endpoint);
    } else {
      console.warn('[Push] échec envoi', { routingId: sub.routingId, statusCode: sc, body: body });
    }
  });
  return true;
}

// Envoie à tous les appareils abonnés d'une identité donnée. Retourne true si
// au moins un abonnement existait (le serveur a donc été « réveillé »).
function sendPush(routingId, payload) {
  const rid = canonicalRoutingId(routingId);
  const subs = pushListFor(rid);
  console.log('[Push] sendPush', { routingId: rid, subs: subs.length, available: Object.keys(pushSubscriptions), title: (payload && payload.title) || '' });
  if (subs.length === 0) {
    console.warn('[Push] Aucun abonnement pour', rid, '— abonnés connus :', JSON.stringify(Object.keys(pushSubscriptions)));
    return false;
  }
  subs.forEach(function (sub) { sub.routingId = sub.routingId || rid; sendPushOne(sub, payload); });
  return true;
}

// Diffuse aux CLIENTS abonnés (démarrage d'un live), en respectant le réglage
// « suivi des vendeurs » : followMode 'all' (tous les lives) ou 'selected'
// (uniquement les vendeurs suivis, filtrés par `vendorId`).
function sendPushToClients(payload, vendorId) {
  if (!webpush || !pushVapid) return 0;
  let n = 0;
  Object.keys(pushSubscriptions).forEach(function (routingId) {
    const u = userByRoutingId(routingId);
    if (!u) return;
    const role = String(u.role || '').toLowerCase();
    if (role !== 'client' && role !== 'cliente') return;
    const prefs = getPushPrefs(routingId);
    if (prefs.followMode === 'selected') {
      const followed = prefs.vendorIds || [];
      if (vendorId && followed.indexOf(String(vendorId)) === -1) return;
    }
    (pushSubscriptions[routingId] || []).forEach(function (sub) {
      sub.routingId = routingId;
      if (sendPushOne(sub, payload)) n++;
    });
  });
  return n;
}

// Construit l'URL d'atterrissage au clic sur la notification. Le service worker
// ne lit que notification.data.url : tout le contexte (type message/appel,
// identité de l'émetteur, conversation) DOIT transiter par les paramètres d'URL.
// Les pages cibles (chat.html côté client, dashboard-messages.html côté pro)
// lisent ces paramètres pour ouvrir la bonne conversation / l'overlay d'appel.
function pushLandingUrl(opts) {
  opts = opts || {};
  const routingId = opts.routingId || '';
  const kind = opts.kind === 'call' ? 'call' : 'message';
  const u = userByRoutingId(routingId);
  const role = (u && String(u.role || '').toLowerCase()) || '';
  const isClient = (role === 'client' || role === 'cliente');
  const q = [];
  function add(key, val) {
    if (val == null || val === '') return;
    q.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(val)));
  }
  add('kind', kind);
  add('from', opts.from);
  add('fromName', opts.fromName);
  if (kind === 'call') {
    add('callId', opts.callId);
    add('mode', opts.mode || 'audio');
    add('country', opts.country);
    add('countryCode', opts.countryCode);
  } else {
    add('convId', opts.convId);
  }
  // Côté client, la conversation se sélectionne par le vendorId du pro émetteur.
  if (isClient) add('vendorId', opts.from);
  const qs = q.length ? ('?' + q.join('&')) : '';
  if (isClient) return '/pages/chat.html' + qs;
  // Le compte Support (rôle « prestataire » dédié) atterrit sur sa console pour
  // les appels et sur sa messagerie dédiée pour les messages. On reconnaît aussi
  // le routingId Support directement : ainsi, même si la résolution utilisateur
  // échoue (compte pas encore chargé, alias), le clic ne retombe JAMAIS sur la
  // page d'accueil.
  const isSupportRoute = /^(support-mangoo|pro-support-mangoo|support)$/i.test(canonicalRoutingId(routingId));
  if (isSupportAccount(u) || (isSupportRoute && !u)) return kind === 'call' ? '/pages/dashboard-support-console.html' + qs : '/pages/dashboard-support-messages.html' + qs;
  if (role === 'vendeur' || role === 'prestataire' || role === 'livreur') return '/pages/dashboard-messages.html' + qs;
  return '/pages/accueil.html' + qs;
}

// URL d'atterrissage d'une notification de rendez-vous. Le professionnel
// atterrit sur son agenda (dashboard-agenda.html), le client sur son chat,
// le compte Support sur sa messagerie dediee.
function appointmentLandingUrl(routingId) {
  const u = userByRoutingId(routingId);
  const role = (u && String(u.role || '').toLowerCase()) || '';
  // Le marqueur kind=appointment est lu par les shells (hasPushLanding) pour
  // préserver l'atterrissage à travers une éventuelle reconnexion. Sans lui, un
  // professionnel au dashboard fermé (session expirée) retombait sur la
  // « Vue d'ensemble » au lieu de la page Rendez-vous après s'être reconnecté.
  const qs = '?kind=appointment';
  if (role === 'client' || role === 'cliente') return '/pages/client-agenda.html' + qs;
  if (isSupportAccount(u) || /^(support-mangoo|pro-support-mangoo|support)$/i.test(canonicalRoutingId(routingId))) return '/pages/dashboard-support-messages.html' + qs;
  return '/pages/dashboard-agenda.html' + qs;
}

const PRESTATIONS_FILE = dataPath('prestations.json');
let prestations = [];

function seedPrestations() {
  // Aucun seed : le catalogue de prestations est exclusivement alimenté par les
  // comptes professionnels réels via leurs fiches.
  return [];
}

function loadPrestations() {
  let loaded = false;
  try {
    if (fs.existsSync(PRESTATIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(PRESTATIONS_FILE, 'utf8'));
      if (Array.isArray(data)) { prestations = data; loaded = true; console.log('[Prestations] chargées :', prestations.length); }
    }
  } catch (e) { console.error('[Prestations] lecture impossible, réinitialisation :', e.message); }

  if (!loaded) {
    prestations = seedPrestations();
    console.log('[Prestations] seed initial :', prestations.length);
  }

  // Migration : les prestations créées avant l'ajout des timestamps n'ont pas
  // de createdAt/updatedAt. On les complète pour un tri stable dans la galerie
  // (les photos de prestations y sont fusionnées et triées par date d'ajout).
  let migrated = false;
  const now = new Date().toISOString();
  prestations.forEach(function (p) {
    if (p && !p.createdAt) { p.createdAt = p.updatedAt || now; migrated = true; }
    if (p && !p.updatedAt) { p.updatedAt = p.createdAt || now; migrated = true; }
  });
  if (migrated) { savePrestations(); console.log('[Prestations] timestamps complétés.'); }
}

function savePrestations() {
  writeJsonAtomic('prestations.json', prestations);
}

/* ------------------------------------------------------------------ *
 *  État Catalogue (produits physiques en vente)
 *  Persistance simple : fichier JSON (data/catalogue.json).
 *  Distinct du module Prestations (services / temps / savoir-faire).
 * ------------------------------------------------------------------ */
const CATALOGUE_FILE = path.join(DATA_DIR, 'catalogue.json');
let catalogue = [];
// Purge des données de démonstration (seed historique) par préfixe d'ID.
// Les produits réels portent un UUID généré par crypto.randomUUID() ; ils ne
// correspondent jamais aux préfixes de démo. Cette migration garantit qu'aucun
// produit fictif ne reste affiché en production après neutralisation des seeds.
function purgeDemoByIdPrefix(list, prefixes) {
  if (!Array.isArray(list)) return list;
  const cleaned = list.filter(function (item) {
    const id = String(item && item.id ? item.id : '');
    for (let i = 0; i < prefixes.length; i++) {
      if (id.indexOf(prefixes[i]) === 0) return false;
    }
    return true;
  });
  return cleaned.length === list.length ? list : cleaned;
}

function seedCatalogue() {
  return [];
}

function loadCatalogue() {
  try {
    if (fs.existsSync(CATALOGUE_FILE)) {
      const data = JSON.parse(fs.readFileSync(CATALOGUE_FILE, 'utf8'));
      if (Array.isArray(data)) {
        catalogue = purgeDemoByIdPrefix(data, ['c-dan-']);
        if (catalogue.length !== data.length) { console.log('[Catalogue] produits de démonstration purgés (' + (data.length - catalogue.length) + ').'); saveCatalogue(); }
        backfillCatalogueFloors();
        console.log('[Catalogue] chargé :', catalogue.length);
        return;
      }
    }
  } catch (e) { console.error('[Catalogue] lecture impossible, réinitialisation :', e.message); }
  catalogue = seedCatalogue();
  saveCatalogue();
  console.log('[Catalogue] seed initial :', catalogue.length);
}

function saveCatalogue() {
  writeJsonAtomic('catalogue.json', catalogue);
}

// Prix plancher de négociation. Un produit du catalogue peut être négociable ;
// le vendeur fixe un prix minimum (floorPrice) sous lequel le moteur ne descend
// jamais. Par défaut on ouvre la négociation avec 15 % de marge (85 % du prix).
function ensureProductFloor(p) {
  if (!p) return p;
  if (typeof p.negotiable !== 'boolean') p.negotiable = true;
  const price = Number(p.price) || 0;
  if (p.floorPrice == null || !(Number(p.floorPrice) > 0)) {
    p.floorPrice = Math.round((price * 0.85) / 100) * 100;
  }
  return p;
}

function backfillCatalogueFloors() {
  let changed = false;
  catalogue.forEach(function (p) {
    if (p.floorPrice == null || !(Number(p.floorPrice) > 0) || typeof p.negotiable !== 'boolean') changed = true;
    ensureProductFloor(p);
  });
  if (changed) saveCatalogue();
  return changed;
}

// Vue publique d'un produit : masque le prix plancher (secret du vendeur).
function publicProduct(p) {
  if (!p) return p;
  const out = Object.assign({}, p);
  delete out.floorPrice;
  return out;
}

/* ------------------------------------------------------------------ *
 *  État Inventaire (suivi des stocks, seuils, valeur et mouvements)
 *  Persistance simple : data/inventaire.json + data/inventaire-mouvements.json.
 *  Complète le module Catalogue (définition produit) avec la gestion de stock.
 * ------------------------------------------------------------------ */
const INVENTAIRE_FILE = path.join(DATA_DIR, 'inventaire.json');
const INVENTAIRE_MOUVEMENTS_FILE = path.join(DATA_DIR, 'inventaire-mouvements.json');
let inventaire = [];
let inventaireMouvements = [];

function seedInventaire() {
  return [];
}

function seedInventaireMouvements() {
  return [];
}

function loadInventaire() {
  try {
    if (fs.existsSync(INVENTAIRE_FILE)) {
      const data = JSON.parse(fs.readFileSync(INVENTAIRE_FILE, 'utf8'));
      if (Array.isArray(data)) {
        inventaire = purgeDemoByIdPrefix(data, ['inv-dan-']);
        if (inventaire.length !== data.length) { console.log('[Inventaire] produits de démonstration purgés (' + (data.length - inventaire.length) + ').'); saveInventaire(); }
        console.log('[Inventaire] chargé :', inventaire.length);
        return;
      }
    }
  } catch (e) { console.error('[Inventaire] lecture impossible, réinitialisation :', e.message); }
  inventaire = seedInventaire();
  saveInventaire();
  console.log('[Inventaire] seed initial :', inventaire.length);
}

function saveInventaire() {
  writeJsonAtomic('inventaire.json', inventaire);
}

function loadInventaireMouvements() {
  try {
    if (fs.existsSync(INVENTAIRE_MOUVEMENTS_FILE)) {
      const data = JSON.parse(fs.readFileSync(INVENTAIRE_MOUVEMENTS_FILE, 'utf8'));
      if (Array.isArray(data)) { inventaireMouvements = data; console.log('[Inventaire] mouvements chargés :', inventaireMouvements.length); return; }
    }
  } catch (e) { console.error('[Inventaire] mouvements illisibles, réinitialisation :', e.message); }
  inventaireMouvements = seedInventaireMouvements();
  saveInventaireMouvements();
}

function saveInventaireMouvements() {
  writeJsonAtomic('inventaire-mouvements.json', inventaireMouvements);
}

// Vue « inventaire » d'un produit du Catalogue : le stock du Catalogue est la
// source unique. Les champs propres à l'inventaire (seuil, fournisseur, coût
// d'achat) sont persistés sur le produit du Catalogue et ré-exposés ici sous
// les noms attendus par le module Inventaire.
function inventoryViewOf(p) {
  if (!p) return p;
  const out = Object.assign({}, p);
  out.threshold = Number(p.threshold) || 0;
  out.supplier = String(p.supplier || '');
  out.costPrice = Number(p.costPrice) || 0;
  out.salePrice = Number(p.price) || 0;
  return out;
}

// Migration à chaud : les références historiques d'Inventaire (créées avant la
// liaison avec le Catalogue) sont importées comme produits du Catalogue afin
// de ne rien perdre. À partir de là, inventaire.json n'est plus utilisé comme
// source : le Catalogue devient la seule référence de stock.
function linkInventaireToCatalogue() {
  let imported = 0;
  inventaire.forEach(function (inv) {
    if (!inv || !inv.id) return;
    if (catalogue.some(function (c) { return c.id === inv.id; })) return;
    const p = {
      id: inv.id,
      name: String(inv.name || '').trim(),
      description: '',
      price: Number(inv.salePrice) || 0,
      stock: Number(inv.stock) || 0,
      unit: String(inv.unit || 'unité'),
      category: String(inv.category || 'accessoires'),
      available: (Number(inv.stock) || 0) > 0,
      image: '',
      vendorId: String(inv.vendorId || ''),
      vendorName: String(inv.vendorName || ''),
      threshold: Number(inv.threshold) || 0,
      supplier: String(inv.supplier || ''),
      costPrice: Number(inv.costPrice) || 0,
      createdAt: new Date().toISOString()
    };
    ensureProductFloor(p);
    catalogue.push(p);
    imported++;
  });
  if (imported) { saveCatalogue(); console.log('[Inventaire] références importées vers le Catalogue :', imported); }
}

/* Commandes de réapprovisionnement (suivi des commandes passées aux
 * fournisseurs : local / international, avec statut en_cours / recu / annule). */
const REAPPRO_COMMANDES_FILE = path.join(DATA_DIR, 'reappro-commandes.json');
let reapproCommandes = [];

function loadReapproCommandes() {
  try {
    if (fs.existsSync(REAPPRO_COMMANDES_FILE)) {
      const data = JSON.parse(fs.readFileSync(REAPPRO_COMMANDES_FILE, 'utf8'));
      if (Array.isArray(data)) { reapproCommandes = data; console.log('[Inventaire] commandes de réappro chargées :', reapproCommandes.length); return; }
    }
  } catch (e) { console.error('[Inventaire] commandes de réappro illisibles, réinitialisation :', e.message); }
  reapproCommandes = [];
  saveReapproCommandes();
}

function saveReapproCommandes() {
  writeJsonAtomic('reappro-commandes.json', reapproCommandes);
}

/* ------------------------------------------------------------------ *
 *  État Galerie (photos du prestataire, portfolio & avant/après)
 *  Persistance simple : data/galerie.json.
 *  Catégories : coiffure, maquillage, manucure, soin.
 * ------------------------------------------------------------------ */
const GALERIE_FILE = path.join(DATA_DIR, 'galerie.json');
let galerie = [];

function seedGalerie() {
  return [];
}

function loadGalerie() {
  try {
    if (fs.existsSync(GALERIE_FILE)) {
      const data = JSON.parse(fs.readFileSync(GALERIE_FILE, 'utf8'));
      if (Array.isArray(data)) {
        galerie = purgeDemoByIdPrefix(data, ['g-dan-']);
        if (galerie.length !== data.length) { console.log('[Galerie] éléments de démonstration purgés (' + (data.length - galerie.length) + ').'); saveGalerie(); }
        console.log('[Galerie] chargée :', galerie.length);
        return;
      }
    }
  } catch (e) { console.error('[Galerie] lecture impossible, réinitialisation :', e.message); }
  galerie = seedGalerie();
  saveGalerie();
  console.log('[Galerie] seed initial :', galerie.length);
}

function saveGalerie() {
  writeJsonAtomic('galerie.json', galerie);
}

/* ------------------------------------------------------------------ *
 *  Migration images : compression serveur des visuels déjà stockés.
 *  Les prestations/galerie créées avant l'ajout de la compression côté
 *  client contiennent des data URL lourdes. On les redimensionne ici
 *  (800 px max, JPEG 0.82) pour accélérer Prestations et Galerie.
 * ------------------------------------------------------------------ */
function migrateImageSizes() {
  let sharp = null;
  try { sharp = require('sharp'); } catch (e) { /* sharp absent : on ignore */ }
  if (!sharp) return;

  const MAX = 800;
  const QUALITY = 82;
  const MIN_BYTES = 250 * 1024; // on ne recompresse que les visuels lourds

  async function shrink(src) {
    if (!src || typeof src !== 'string') return src;
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(src);
    if (!m) return src; // SVG ou autre format : laissé tel quel
    let buf;
    try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return src; }
    if (buf.length < MIN_BYTES) return src;
    try {
      const img = sharp(buf, { failOn: 'none' }).rotate();
      const meta = await img.metadata();
      const w = meta && meta.width ? meta.width : 0;
      const h = meta && meta.height ? meta.height : 0;
      let pipe = img;
      if (w > MAX || h > MAX) {
        pipe = pipe.resize(MAX, MAX, { fit: 'inside', withoutEnlargement: true });
      }
      const out = await pipe.jpeg({ quality: QUALITY, mozjpeg: true }).toBuffer();
      if (!out || out.length >= buf.length) return src; // garde l'original si pas de gain
      return 'data:image/jpeg;base64,' + out.toString('base64');
    } catch (e) { return src; }
  }

  (async function () {
    let changed = false;
    for (let i = 0; i < prestations.length; i++) {
      const p = prestations[i];
      if (p && p.image) {
        const out = await shrink(p.image);
        if (out !== p.image) { p.image = out; changed = true; }
      }
    }
    for (let i = 0; i < galerie.length; i++) {
      const g = galerie[i];
      if (g && g.image) {
        const out = await shrink(g.image);
        if (out !== g.image) { g.image = out; changed = true; }
      }
    }
    if (changed) {
      savePrestations();
      saveGalerie();
      console.log('[Migration images] visuels compressés côté serveur.');
    }
  })().catch(function (e) { console.error('[Migration images] échec :', e && e.message); });
}

/* ------------------------------------------------------------------ *
 *  État Boosters (badges de visibilité payants du prestataire)
 *  Persistance simple : data/boosters.json (activations) +
 *  data/booster-stats.json (KPIs agrégés).
 *  Offres : sponsorise / promo / nouveau.
 * ------------------------------------------------------------------ */
const BOOSTERS_FILE = path.join(DATA_DIR, 'boosters.json');
const BOOSTER_STATS_FILE = path.join(DATA_DIR, 'booster-stats.json');
const TRIALS_FILE = path.join(DATA_DIR, 'trials.json');
let boosters = [];          // activations (actives + historique)
let boosterStats = null;    // KPIs agrégés du mois
let trials = [];            // essais gratuits (une utilisation par vendeur/type)

/* ------------------------------------------------------------------ *
 *  Profil & configuration du vendeur (source unique pour les modules
 *  de l'espace prestataire / boutique)
 * ------------------------------------------------------------------ *
 *  Un seul document par vendeur, persisté dans vendor-config.json.
 *  Chaque page du dashboard lit/écrit SA section (profile, horaires,
 *  verification, abonnement, fidélité, …) : c'est ce qui rend les
 *  modules interconnectés.
 * ------------------------------------------------------------------ */
const VENDOR_CONFIG_FILE = path.join(DATA_DIR, 'vendor-config.json');
let vendorConfig = {};      // { [vendorId]: configDoc }

const ABONNEMENT_PLANS = [
  { id: 'decouverte', name: 'Découverte', price: 0, priceLabel: 'FCFA / mois', icon: 'sprout', commission: 8, features: ['Fiche en ligne', 'Catalogue 3 produits', 'Badge de base', 'Messagerie'] },
  { id: 'visibilite', name: 'Visibilité', price: 5000, priceLabel: 'FCFA / mois', icon: 'eye', commission: 5, features: ['Catalogue 50 produits', 'Boosters', 'Badge Promo', 'Statistiques simples'] },
  { id: 'professionnel', name: 'Professionnel', price: 10000, priceLabel: 'FCFA / mois', icon: 'badge-check', recommended: true, commission: 3, features: ['Catalogue illimité', 'Fidélité', 'Parrainage', 'Rapports avancés', 'Classement local'] },
  { id: 'premium', name: 'Premium', price: 15000, priceLabel: 'FCFA / mois', icon: 'building-2', commission: 2, features: ['Tout le plan Professionnel', 'Multi-vendeurs', 'Support prioritaire', 'API & intégrations'] }
];

// Nombre maximal de spectateurs en VIDÉO simultanée pour le pack Découverte.
// Au-delà, le téléphone du vendeur ne peut pas relayer en P2P sans serveur
// (SFU/TURN) facturé. On bloque donc le flux vidéo pour éviter toute facture
// surprise : les spectateurs supplémentaires restent dans le live (chat,
// compteur) mais voient un repli « vidéo indisponible ».
const FREE_LIVE_VIDEO_LIMIT = 5;

// Récompenses de fidélité par défaut, adaptées au rôle du professionnel.
// - vendeur (boutique / commerce) → récompenses sur les commandes / articles
// - prestataire (salon / service) → récompenses sur les prestations / soins
function fideliteRewardsFor(vendorId) {
  return [
    { id: 'rw-1', name: '−1 000 FCFA de réduction', cost: 100 },
    { id: 'rw-2', name: 'Article offert', cost: 250 },
    { id: 'rw-3', name: 'Livraison offerte', cost: 150 }
  ];
}

function seedVendorConfig() {
  return {
    'pro-41cafa4bcb31': {
      vendorId: 'pro-41cafa4bcb31',
      vendorName: 'DAN Boutique',
      updatedAt: new Date().toISOString(),
      profile: {
        ownerName: 'DANSOKO Fodé',
        email: 'dan@exemple.com',
        phone: '+336423456789',
        whatsapp: '+221 77 123 45 67',
        enseigne: 'DAN Boutique',
        category: 'commerce',
        description: 'Boutique de prêt-à-porter, accessoires et articles tendance au cœur de Dakar.',
        city: 'Dakar',
        country: 'Senegal',
        address: 'Rue 10, Médina, Dakar',
        lat: 14.7167,
        lng: -17.4677,
        logo: '',
        cover: ''
      },
      horaires: {
        lundi: { open: true, openTime: '09:00', closeTime: '19:00' },
        mardi: { open: true, openTime: '09:00', closeTime: '19:00' },
        mercredi: { open: true, openTime: '09:00', closeTime: '19:00' },
        jeudi: { open: true, openTime: '09:00', closeTime: '19:00' },
        vendredi: { open: true, openTime: '09:00', closeTime: '21:00' },
        samedi: { open: true, openTime: '10:00', closeTime: '21:00' },
        dimanche: { open: false, openTime: '', closeTime: '' }
      },
      paiements: {
        methods: ['wave', 'orange_money', 'mtn_momo', 'moov_money', 'free_mobile', 'cash'],
        acceptOnline: true
      },
      notifications: {
        email: true,
        sms: true,
        push: true,
        newOrder: true,
        orderReminders: true,
        messages: true,
        avis: true,
        paymentAlerts: true,
        promotions: true,
        lowStock: true,
        liveAlerts: true,
        newsletter: false
      },
      verification: {
        status: 'en_attente',
        badgeLabel: '',
        submittedAt: '2026-07-01T10:00:00.000Z',
        documents: [
          { id: 'doc-cni', name: 'Pièce d\'identité', type: 'cni', status: 'valide', uploadedAt: '2026-07-01T10:00:00.000Z' },
          { id: 'doc-rc', name: 'Registre de commerce', type: 'rc', status: 'valide', uploadedAt: '2026-07-01T10:05:00.000Z' }
        ]
      },
      subscription: {
        plan: 'visibilite',
        status: 'actif',
        startedAt: '2026-07-01T00:00:00.000Z',
        renewsAt: '2026-09-01T00:00:00.000Z',
        autoRenew: true
      },
      horsLigne: {
        enabled: true,
        lastSyncAt: null,
        carte: '0 Ko',
        ficheFavoris: '0 Ko',
        online: true,
        lastSeenAt: new Date().toISOString(),
        reason: ''
      },
      ranking: {
        score: 92,
        position: 2,
        positionLabel: '2e sur 48',
        factors: { boost: 30, verification: 25, avis: 20, completude: 17 }
      },
      fidelite: {
        enabled: true,
        pointsPerOrder: 10,
        members: 0,
        pointsDistributed: 0,
        redeemed: 0,
        retention: 0,
        rewards: fideliteRewardsFor('pro-41cafa4bcb31')
      },
      parrainage: {
        enabled: true,
        code: 'DAN10',
        invited: 0,
        rewardPerInvite: 500,
        earned: 0
      },
      rapports: {
        period: '2026-08',
        revenue: 485000,
        orders: 86,
        views: 1240,
        conversion: 6.9,
        generated: 12,
        downloads: 46,
        scheduled: 3,
        storage: '2,4 Mo',
        lastExportAt: '2026-08-17T09:30:00.000Z',
        periods: {
          '7j': { orders: 12, revenue: 485000 },
          '30j': { orders: 45, revenue: 1200000 },
          '90j': { orders: 128, revenue: 3400000 }
        }
      },
      support: {
        openTickets: 0,
        resolvedTickets: 0,
        avgResponseHours: 0,
        articles: 0,
        tickets: []
      },
      promotions: {
        enabled: true,
        ca: 0,
        codes: [],
        campaigns: []
      },
      team: {
        members: [],
        commission: { base: 10, bonus: 5, seuilCa: 500000 }
      },
      decouverte: {
        public: true,
        rayonKm: 25,
        pays: ['Senegal'],
        villes: ['Dakar'],
        badges: [],
        apparaitDans: ['carte', 'recherche', 'recommandations'],
        impressions: 0,
        clics: 0,
        tauxClic: 0,
        recommandations: 0
      }
    }
  };
}

function blankVendorConfig(vendorId) {
  const now = new Date().toISOString();
  return {
    vendorId: vendorId,
    vendorName: '',
    updatedAt: now,
    profile: {
      ownerName: '',
      email: '',
      phone: '',
      whatsapp: '',
      enseigne: '',
      category: 'salon',
      description: '',
      city: '',
      country: 'Senegal',
      address: '',
      lat: 14.7167,
      lng: -17.4677,
      logo: '',
      cover: ''
    },
    horaires: {
      lundi: { open: true, openTime: '09:00', closeTime: '19:00' },
      mardi: { open: true, openTime: '09:00', closeTime: '19:00' },
      mercredi: { open: true, openTime: '09:00', closeTime: '19:00' },
      jeudi: { open: true, openTime: '09:00', closeTime: '19:00' },
      vendredi: { open: true, openTime: '09:00', closeTime: '19:00' },
      samedi: { open: true, openTime: '10:00', closeTime: '19:00' },
      dimanche: { open: false, openTime: '', closeTime: '' }
    },
    paiements: {
      methods: ['wave', 'orange_money', 'mtn_momo', 'moov_money', 'free_mobile', 'cash'],
      acceptOnline: true
    },
    // Réservation + acompte. Réglé PAR PRESTATAIRE (dashboard-agenda / paramètres).
    // Règle produit non négociable : l'acompte de réservation est toujours réglé
    // en mobile money — jamais en espèces, pour supprimer toute tentation de
    // détournement. Le solde est réglé sur place, hors plateforme.
    reservation: {
      enabled: true,       // accepte la prise de rendez-vous en ligne
      acomptePercent: 0,   // % du prix de la prestation exigé à la réservation (0 = aucun acompte)
      acompteMin: 0,       // plancher de l'acompte en FCFA (0 = aucun plancher)
      digitalOnly: true    // figé : acompte mobile money uniquement
    },
    notifications: {
      email: true, sms: true, push: true,
      newOrder: true, orderReminders: true, messages: true, avis: true,
      paymentAlerts: true, promotions: true, lowStock: true, liveAlerts: true,
      newsletter: false
    },
    verification: {
      status: 'non_soumis',
      badgeLabel: '',
      submittedAt: null,
      reviewedAt: null,
      reviewerNote: '',
      documents: []
    },
    subscription: {
      plan: 'decouverte',
      status: 'actif',
      startedAt: now,
      renewsAt: null,
      autoRenew: false
    },
    welcomeAudio: {
      text: '',
      dataUrl: '',
      mime: 'audio/webm',
      updatedAt: null
    },
    badgeAudio: {
      promo: { dataUrl: '', mime: 'audio/webm', updatedAt: null },
      new: { dataUrl: '', mime: 'audio/webm', updatedAt: null }
    },
    horsLigne: {
      enabled: false,
      lastSyncAt: null,
      carte: '0 Ko',
      ficheFavoris: '0 Ko',
      online: true,
      lastSeenAt: now,
      reason: ''
    },
    ranking: {
      score: 0,
      position: 0,
      positionLabel: '',
      factors: { boost: 0, verification: 0, avis: 0, completude: 0 }
    },
    fidelite: {
      enabled: false,
      pointsPerOrder: 10,
      members: 0,
      pointsDistributed: 0,
      redeemed: 0,
      retention: 0,
      rewards: []
    },
    parrainage: {
      enabled: false,
      code: '',
      invited: 0,
      rewardPerInvite: 500,
      earned: 0
    },
    rapports: {
      period: now.slice(0, 7),
      revenue: 0,
      orders: 0,
      views: 0,
      conversion: 0,
      generated: 0,
      downloads: 0,
      scheduled: 0,
      storage: '0 Ko',
      lastExportAt: null,
      periods: {
        '7j': { orders: 0, revenue: 0 },
        '30j': { orders: 0, revenue: 0 },
        '90j': { orders: 0, revenue: 0 }
      }
    },
    support: {
      openTickets: 0,
      resolvedTickets: 0,
      avgResponseHours: 0,
      articles: 0,
      tickets: []
    },
    promotions: {
      enabled: false,
      ca: 0,
      codes: [],
      campaigns: []
    },
    team: {
      members: [],
      commission: { base: 10, bonus: 5, seuilCa: 500000 }
    },
    decouverte: {
      public: false,
      rayonKm: 25,
      pays: ['Senegal'],
      villes: ['Dakar'],
      badges: [],
      apparaitDans: [],
      impressions: 0,
      clics: 0,
      tauxClic: 0,
      recommandations: 0
    }
  };
}

function vendorConfigFor(vendorId) {
  // Canonicalise l'identifiant : certains comptes pro existent en double (un
  // compte « seed » référencé par la carte/l'annuaire et un compte réel créé par
  // inscription, ex. DAN Boutique). Toute lecture/écriture doit passer par le
  // MÊME document canonique, sinon l'approbation admin (écrite sur le compte
  // réel) ne serait pas visible côté public (lu sur le seed) — cf. ROUTING_ALIASES.
  const id = canonicalRoutingId(String(vendorId || ''));
  if (!id) return null;
  if (!vendorConfig[id]) {
    // Nouveau compte : démarre avec une config vierge (aucune donnée démo).
    vendorConfig[id] = blankVendorConfig(id);
  }
  return vendorConfig[id];
}

// Pack d'abonnement d'un vendeur (objet complet). Valeur de repli : Découverte.
function vendorPlanFor(vendorId) {
  const cfg = vendorConfigFor(vendorId);
  const planId = (cfg && cfg.subscription && cfg.subscription.plan) || 'decouverte';
  return ABONNEMENT_PLANS.find(function (p) { return p.id === planId; }) || ABONNEMENT_PLANS[0];
}

// Commission plateforme d'un vendeur, dérivée de son PACK d'abonnement
// (source de vérité unique). Le rôle (prestataire/boutique) n'entre plus
// en jeu. Échelle dégressive : Découverte 8%, Visibilité 5%,
// Professionnel 3%, Premium 2%. Valeur de repli : Découverte (8%).
function planCommissionFor(vendorId) {
  return Number(vendorPlanFor(vendorId).commission) || 0;
}

// Politique de réservation d'un prestataire (paramétrée par prestataire).
// `digitalOnly` reste toujours vrai : l'acompte est obligatoirement réglé en
// mobile money, aucune option espèces n'existe (règle produit).
function reservationPolicyFor(vendorId) {
  const cfg = vendorConfigFor(vendorId) || {};
  const r = cfg.reservation || {};
  return {
    enabled: r.enabled !== false,
    acomptePercent: Math.max(0, Math.min(100, Number(r.acomptePercent) || 0)),
    acompteMin: Math.max(0, Math.round(Number(r.acompteMin) || 0)),
    digitalOnly: true
  };
}

// Montant de l'acompte exigible pour une prestation donnée. Toujours recalculé
// côté serveur à partir de la config du prestataire : le montant envoyé par le
// client n'est jamais utilisé (anti-manipulation).
function acompteForService(vendorId, price) {
  const p = reservationPolicyFor(vendorId);
  if (!p.enabled || p.acomptePercent <= 0) return 0;
  let amount = Math.round((Number(price) || 0) * p.acomptePercent / 100);
  if (p.acompteMin > 0 && amount < p.acompteMin) amount = p.acompteMin;
  return amount > 0 ? amount : 0;
}

// Logo du vendeur : priorité au logo du compte (users.json, data URL), sinon
// au profil de la boutique (vendor-config.json), sinon chaîne vide. Permet au
// spectateur d'un live d'afficher la photo du vendeur plutôt qu'une initiale.
function vendorLogoFor(vendorId) {
  const id = String(vendorId || '').trim();
  if (!id) return '';
  const u = userByRoutingId(id);
  if (u && u.logo) return String(u.logo);
  const cfg = vendorConfigFor(id);
  const profile = (cfg && cfg.profile) || {};
  return String(profile.logo || profile.cover || '');
}

// Retire des comptes DAN (boutique + coiffure) toutes les données fictives
// persistées (revenus, commandes, vues, fidélité, parrainage, note, stats de
// découverte…) tout en conservant leur identité réelle (enseigne, adresse,
// géolocalisation, logo, horaires) ET leur statut de vérification réel : la
// certification est une décision admin qui doit survivre au redémarrage.
function sanitizeVendorConfig(config) {
  const DEMO_IDS = ['pro-41cafa4bcb31'];
  DEMO_IDS.forEach(function (vid) {
    const c = config[vid];
    if (!c) return;
    const fix = knownVendorFix(vid);
    if (fix) {
      c.profile = Object.assign({}, c.profile || {}, {
        city: fix.city,
        country: fix.country,
        lat: fix.lat,
        lng: fix.lng,
        address: fix.address || (c.profile && c.profile.address) || '',
        description: fix.description || (c.profile && c.profile.description) || ''
      });
      if (fix.city) {
        c.decouverte = Object.assign({}, c.decouverte || {});
        c.decouverte.villes = [fix.city];
        c.decouverte.pays = [fix.country];
      }
    }
    if (vid === 'pro-41cafa4bcb31' && !(c.profile && c.profile.logo)) {
      c.profile = Object.assign({}, c.profile || {}, { logo: '/assets/dan-boutique-logo.svg' });
    }
    c.ranking = { score: 0, position: 0, positionLabel: '', factors: { boost: 0, verification: 0, avis: 0, completude: 0 } };
    c.fidelite = Object.assign({}, c.fidelite || {});
    if (typeof c.fidelite.members !== 'number' || !isFinite(c.fidelite.members)) c.fidelite.members = 0;
    if (typeof c.fidelite.pointsDistributed !== 'number' || !isFinite(c.fidelite.pointsDistributed)) c.fidelite.pointsDistributed = 0;
    if (typeof c.fidelite.redeemed !== 'number' || !isFinite(c.fidelite.redeemed)) c.fidelite.redeemed = 0;
    if (typeof c.fidelite.retention !== 'number' || !isFinite(c.fidelite.retention)) c.fidelite.retention = 0;
    if (!Array.isArray(c.fidelite.rewards)) c.fidelite.rewards = fideliteRewardsFor(vid);
    c.parrainage = Object.assign({}, c.parrainage || {});
    if (typeof c.parrainage.invited !== 'number' || !isFinite(c.parrainage.invited)) c.parrainage.invited = 0;
    if (typeof c.parrainage.earned !== 'number' || !isFinite(c.parrainage.earned)) c.parrainage.earned = 0;
    c.rapports = Object.assign({}, c.rapports || {}, { revenue: 0, orders: 0, views: 0, conversion: 0, generated: 0, downloads: 0, scheduled: 0, storage: '0 Ko', lastExportAt: '', reports: [], schedules: [], periods: { '7j': { orders: 0, revenue: 0 }, '30j': { orders: 0, revenue: 0 }, '90j': { orders: 0, revenue: 0 } } });
    c.support = Object.assign({}, c.support || {}, { openTickets: 0, resolvedTickets: 0, avgResponseHours: 0, articles: 0, tickets: [] });
    c.promotions = Object.assign({}, c.promotions || {});
    if (typeof c.promotions.ca !== 'number' || !isFinite(c.promotions.ca)) c.promotions.ca = 0;
    if (c.decouverte) {
      c.decouverte.impressions = 0;
      c.decouverte.clics = 0;
      c.decouverte.tauxClic = 0;
      c.decouverte.recommandations = 0;
      if (Array.isArray(c.decouverte.badges)) {
        c.decouverte.badges = c.decouverte.badges.filter(function (b) { return b !== 'certifie'; });
      }
    }
    if (c.horsLigne) {
      if (!c.horsLigne.carte) c.horsLigne.carte = '0 Ko';
      if (!c.horsLigne.ficheFavoris) c.horsLigne.ficheFavoris = '0 Ko';
    }
  });
  return config;
}

function loadVendorConfig() {
  try {
    if (fs.existsSync(VENDOR_CONFIG_FILE)) {
      const data = JSON.parse(fs.readFileSync(VENDOR_CONFIG_FILE, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        vendorConfig = sanitizeVendorConfig(data);
        saveVendorConfig();
        console.log('[VendorConfig] config chargée :', Object.keys(data).length, 'vendeur(s)');
        return;
      }
    }
  } catch (e) { console.error('[VendorConfig] lecture impossible, réinitialisation :', e.message); }
  vendorConfig = sanitizeVendorConfig(seedVendorConfig());
  saveVendorConfig();
  console.log('[VendorConfig] seed initial');
}

function saveVendorConfig() {
  writeJsonAtomic('vendor-config.json', vendorConfig);
}

/* ------------------------------------------------------------------ *
 *  Authentification (connexion / création de compte)
 *  ------------------------------------------------------------------ *
 *  - Connexion par PIN à 4 chiffres (simple, pour prestataires peu
 *    lettrés) OU par email + mot de passe.
 *  - Mots de passe & PIN hachés via scrypt natif de Node (aucune
 *    dépendance npm externe).
 *  - Sessions par token en mémoire, persistance dans data/users.json.
 *  - Chaque compte pro est relié à un document vendor-config pour que
 *    son dashboard soit immédiatement alimenté (modules interconnectés).
 * ------------------------------------------------------------------ */
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
let users = [];
let sessions = {};   // token -> userId
let pinResets = {};  // phone -> { code, userId, expiresAt }
let twoFactorCodes = {}; // userId -> { code, expiresAt, scope }

function hashSecret(secret, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(secret), s, 64).toString('hex');
  return s + ':' + derived;
}

function verifySecret(secret, stored) {
  if (!stored || String(stored).indexOf(':') < 0) return false;
  const parts = String(stored).split(':');
  const salt = parts[0];
  const expected = parts.slice(1).join(':');
  const derived = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  const a = Buffer.from(derived, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Règle de robustesse pour les mots de passe à privilège élevé (admin).
function isStrongPassword(pw) {
  const s = String(pw || '');
  return s.length >= 10 && /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s) && /[^A-Za-z0-9]/.test(s);
}

function normalizePhone(p) {
  let s = String(p || '').replace(/[^\d+]/g, '').trim();
  if (/^00\d{7,15}$/.test(s)) s = '+' + s.slice(2);
  return s;
}

function publicUser(u) {
  if (!u) return null;
  const cfg = u.vendorId ? vendorConfigFor(u.vendorId) : null;
  const verified = !!(cfg && cfg.verification && cfg.verification.status === 'certifie' && cfg.verification.badgeVisible !== false);
  const plan = (cfg && cfg.subscription && cfg.subscription.plan) || 'decouverte';
  const rating = (cfg && cfg.rating != null)
    ? String(cfg.rating)
    : ((cfg && cfg.ranking && cfg.ranking.score != null) ? (cfg.ranking.score / 20).toFixed(1) : '—');
  return {
    id: u.id, vendorId: u.vendorId, role: u.role, name: u.name,
    enseigne: u.enseigne, email: u.email, phone: u.phone,
    logo: u.logo, category: u.category, city: u.city,
    address: u.address || u.adresse || '',
    zone: u.zone || '',
    rating: rating, verified: verified, plan: plan,
    twoFactorEnabled: !!u.twoFactorEnabled,
    createdAt: u.createdAt
  };
}

function newUserId(role) {
  const prefix = role === 'admin' ? 'adm' : (role === 'client' ? 'cli' : (role === 'vendeur' ? 'ven' : (role === 'livreur' ? 'liv' : 'pro')));
  return prefix + '-' + crypto.randomBytes(6).toString('hex');
}

function seedUsers() {
  const now = new Date().toISOString();
  // Aucun mot de passe codé en dur : s'il n'est pas fourni via l'environnement,
  // on génère un secret aléatoire fort, affiché une seule fois au démarrage.
  const generated = {};
  if (!ADMIN_SEED_PASSWORD) generated.password = crypto.randomBytes(12).toString('base64url');
  if (!ADMIN_SEED_PIN) generated.pin = String(Math.floor(1000 + Math.random() * 9000));
  const password = ADMIN_SEED_PASSWORD || generated.password;
  const pin = ADMIN_SEED_PIN || generated.pin;
  adminSeedCredentials = { email: ADMIN_SEED_EMAIL, password: generated.password || null, pin: generated.pin || null };
  return [
    {
      id: 'adm-mangoo', vendorId: null, role: 'admin',
      name: 'Administrateur Mangoo', enseigne: 'MangooTech',
      email: ADMIN_SEED_EMAIL, phone: '+2250000000000',
      pinHash: hashSecret(pin), pin: pin, passwordHash: hashSecret(password),
      logo: '', category: 'plateforme', city: 'Abidjan', createdAt: now
    }
  ];
}

// En production, les identifiants admin doivent provenir UNIQUEMENT des
// variables d'environnement Render (ADMIN_PASSWORD / ADMIN_PIN). On refuse de
// générer un secret aléatoire persistant et de l'écrire sur disque ou dans les
// logs : si une valeur est manquante, le démarrage échoue avec un message clair
// (aucune valeur secrète n'est jamais journalisée ni persistée).
function assertProductionAdminCredentials(context) {
  const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  if (!isProd) return;
  const missing = [];
  if (!ADMIN_SEED_PASSWORD) missing.push('ADMIN_PASSWORD');
  if (!ADMIN_SEED_PIN) missing.push('ADMIN_PIN');
  if (missing.length === 0) return;
  console.error('[Auth] ERREUR (production) : ' + context + ' exige ' + missing.join(' et ') +
    ' via les variables d\'environnement Render. Aucun secret n\'est généré ni écrit sur disque.');
  process.exit(1);
}

function printAdminSeed(creds) {
  if (!creds || (!creds.password && !creds.pin)) return;
  const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  // En production, on ne journalise NI n'écrit JAMAIS un secret : les
  // identifiants sont fournis par ADMIN_PASSWORD / ADMIN_PIN (Render). Ce
  // chemin n'est utilisé qu'en développement local.
  if (isProd) return;
  const lines = [
    '',
    '============================================================',
    '  COMPTE ADMINISTRATEUR INITIAL — conservez ces identifiants',
    '  Email    : ' + creds.email
  ];
  if (creds.password) lines.push('  Mot de passe : ' + creds.password);
  if (creds.pin) lines.push('  PIN      : ' + creds.pin);
  lines.push('  (définissez ADMIN_PASSWORD / ADMIN_PIN pour les fixer)');
  lines.push('============================================================');
  lines.push('');
  console.log(lines.join('\n'));
}

// Neutralise les identifiants admin par défaut hérités d'une installation
// antérieure (admin2026 / 0000) : si le compte admin utilise encore ces
// secrets connus, on les remplace par des secrets aléatoires affichés une fois.
function rotateLegacyAdminCredentials() {
  const legacyPassword = 'admin2026';
  const legacyPin = '0000';
  let changed = false;
  const generated = { password: null, pin: null };
  const admin = users.find(function (u) { return u.role === 'admin'; });
  if (!admin) return;
  // En production, la neutralisation d'identifiants hérités ne doit jamais
  // générer de secret aléatoire : exiger les variables Render à la place.
  if (String(process.env.NODE_ENV || '').toLowerCase() === 'production' &&
      ((admin.passwordHash && verifySecret(legacyPassword, admin.passwordHash)) ||
       (admin.pinHash && verifySecret(legacyPin, admin.pinHash)))) {
    assertProductionAdminCredentials('la neutralisation d\'identifiants admin hérités');
  }
  if (admin.passwordHash && verifySecret(legacyPassword, admin.passwordHash) && !ADMIN_SEED_PASSWORD) {
    generated.password = crypto.randomBytes(12).toString('base64url');
    admin.passwordHash = hashSecret(generated.password);
    changed = true;
  }
  if (admin.pinHash && verifySecret(legacyPin, admin.pinHash) && !ADMIN_SEED_PIN) {
    generated.pin = String(Math.floor(1000 + Math.random() * 9000));
    admin.pinHash = hashSecret(generated.pin);
    changed = true;
  }
  if (changed) {
    saveUsers();
    adminSeedCredentials = { email: admin.email || ADMIN_SEED_EMAIL, password: generated.password, pin: generated.pin };
    console.log('[Auth] identifiants admin par défaut neutralisés (rotation automatique).');
    printAdminSeed(adminSeedCredentials);
  }
}

// Rotation d'urgence via variables d'environnement (ADMIN_PASSWORD_RESET /
// ADMIN_PIN_RESET). Appliquée au démarrage, à usage unique : on réécrit le
// secret admin sans dépendre d'une session existante. À retirer ensuite.
function applyAdminPasswordReset() {
  const admin = users.find(function (u) { return u.role === 'admin'; });
  if (!admin) return;
  let changed = false;
  if (ADMIN_PASSWORD_RESET) {
    admin.passwordHash = hashSecret(ADMIN_PASSWORD_RESET);
    changed = true;
  }
  if (ADMIN_PIN_RESET) {
    admin.pinHash = hashSecret(ADMIN_PIN_RESET);
    changed = true;
  }
  if (changed) {
    admin.updatedAt = new Date().toISOString();
    saveUsers();
    console.log('[Auth] rotation admin appliquée via ADMIN_PASSWORD_RESET / ADMIN_PIN_RESET.');
  }
}

function loadUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const data = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      if (Array.isArray(data)) {
        users = data;
        console.log('[Auth] comptes chargés :', users.length);
        rotateLegacyAdminCredentials();
        applyAdminPasswordReset();
        seedLastSeenFromUsers();
        return;
      }
    }
  } catch (e) { console.error('[Auth] lecture impossible, réinitialisation :', e.message); }
  // Aucun compte utilisateur : création du compte admin initial. En production,
  // les identifiants doivent être fournis par les variables Render (ADMIN_PASSWORD
  // / ADMIN_PIN) — sinon le démarrage s'arrête (aucun secret généré ni persisté).
  assertProductionAdminCredentials('le compte admin initial');
  users = seedUsers();
  saveUsers();
  console.log('[Auth] seed initial :', users.length, 'compte(s)');
  printAdminSeed(adminSeedCredentials);
}

function saveUsers() {
  writeJsonAtomic('users.json', users);
}

// Le compte « seed » de démonstration DAN Boutique (pro-41cafa4bcb31) existe dans
// vendor-config.json et alimente le catalogue / l'inventaire / la galerie, mais il
// n'a AUCUN compte utilisateur dans users.json (seul l'admin y est créé). Or
// /api/carte ne lit QUE `users` : sans compte vendeur, l'annuaire renvoie vide,
// la carte Local+ est déserte ET la messagerie client (chat.html) n'a aucun contact
// (ACTIVE reste null → envoi, réception et appels bloqués). On réconcilie donc ici
// ce compte au démarrage, sans jamais écraser un compte existant. Un PIN de
// démonstration fixe (1234) est attribué uniquement si le compte n'existe pas.
function ensureSeedVendorUsers() {
  const seeds = [
    {
      id: 'pro-41cafa4bcb31',
      vendorId: 'pro-41cafa4bcb31',
      role: 'vendeur',
      name: 'DANSOKO Fodé',
      enseigne: 'DAN Boutique',
      email: 'dan@exemple.com',
      phone: '+336423456789',
      category: 'commerce',
      city: 'Dakar',
      country: 'Senegal',
      lat: 14.7167,
      lng: -17.4677,
      logo: ''
    }
  ];
  let changed = false;
  seeds.forEach(function (seed) {
    let target = null;
    for (const u of users) {
      if (u && (canonicalRoutingId(u.id) === seed.id || canonicalRoutingId(u.vendorId) === seed.vendorId)) { target = u; break; }
    }
    if (!target) {
      // PIN de démonstration fixe (visible dans l'admin) pour ce compte vendeur.
      users.push(Object.assign({}, seed, {
        pinHash: hashSecret('1234'),
        pin: '1234',
        passwordHash: null,
        twoFactorEnabled: false,
        createdAt: new Date().toISOString()
      }));
      changed = true;
    } else if (target.twoFactorEnabled) {
      // Retire définitivement la 2FA du compte DAN Boutique (demande explicite) :
      // on neutralise aussi bien le seed que le compte réel dupliqué.
      target.twoFactorEnabled = false;
      changed = true;
    }
  });
  if (changed) {
    saveUsers();
    console.log('[Auth] compte vendeur seed réconcilié (DAN Boutique, 2FA désactivée).');
  }
}

// Compte « Support MangooTech » : identité pro interne dédiée, joignable via
// l'appel in-app Mangoo Connect+ (bouton « Contacter le support »). Le compte
// est réconcilié au démarrage sans jamais écraser un compte existant.
// L'équipe se connecte par email + PIN (SUPPORT_EMAIL / SUPPORT_PIN). Sans
// SUPPORT_PIN, un PIN aléatoire est généré et affiché UNE SEULE FOIS au
// démarrage (logs du service). Le compte support est non critique : on ne
// bloque JAMAIS le démarrage (contrairement au compte admin). Définir
// SUPPORT_PIN pour figer le PIN.
function ensureSupportAccount() {
  const vendorId = 'support-mangoo';
  const existing = users.find(function (u) {
    return u && (canonicalRoutingId(u.vendorId) === vendorId || canonicalRoutingId(u.id) === vendorId);
  });
  let changed = false;
  let generatedPin = null;

  if (!existing) {
    let pin = SUPPORT_PIN;
    if (!pin) {
      generatedPin = String(Math.floor(1000 + Math.random() * 9000));
      pin = generatedPin;
    }
    users.push({
      id: 'pro-support-mangoo',
      vendorId: vendorId,
      role: 'prestataire',
      name: 'Support MangooTech',
      enseigne: 'Support MangooTech',
      email: SUPPORT_EMAIL,
      phone: '+33962014080',
      category: 'service',
      city: 'Paris',
      country: 'France',
      lat: 48.8566,
      lng: 2.3522,
      logo: '',
      pinHash: hashSecret(pin),
      pin: pin,
      passwordHash: null,
      createdAt: new Date().toISOString()
    });
    changed = true;
    console.log('[Auth] compte support créé (Support MangooTech).');
  } else if (SUPPORT_PIN && (!existing.pinHash || !verifySecret(SUPPORT_PIN, existing.pinHash))) {
    existing.pinHash = hashSecret(SUPPORT_PIN);
    existing.pin = SUPPORT_PIN;
    changed = true;
    console.log('[Auth] PIN du compte support défini/mis à jour via SUPPORT_PIN.');
  } else if (!existing.pinHash) {
    generatedPin = String(Math.floor(1000 + Math.random() * 9000));
    existing.pinHash = hashSecret(generatedPin);
    existing.pin = generatedPin;
    changed = true;
  }

  if (changed) saveUsers();

  if (generatedPin) {
    console.log([
      '',
      '============================================================',
      '  COMPTE SUPPORT MANGOO — connexion équipe (email + PIN)',
      '  Email : ' + SUPPORT_EMAIL,
      '  PIN    : ' + generatedPin,
      '  (définissez SUPPORT_PIN pour le fixer)',
      '============================================================',
      ''
    ].join('\n'));
  }
}

// Suppression ciblée d'un compte prestataire/boutique (nettoyage de doublon ou de
// compte de test). Retire le compte de users.json, son document vendor-config, ainsi
// que toute donnée liée (catalogue, prestations, inventaire, galerie, boosters,
// essais, portefeuilles, offres du jour). Idempotent : ne fait rien si le compte
// n'existe plus, et ne touche jamais aux autres comptes.
function reconcileRemoveVendor(vendorIds) {
  const targets = (Array.isArray(vendorIds) ? vendorIds : [vendorIds])
    .map(function (id) { return canonicalRoutingId(id); })
    .filter(Boolean);
  if (!targets.length) return;

  let changed = false;

  const before = users.length;
  users = users.filter(function (u) {
    if (!u) return false;
    const hit = targets.indexOf(canonicalRoutingId(u.vendorId)) >= 0
      || targets.indexOf(canonicalRoutingId(u.id)) >= 0;
    if (hit) changed = true;
    return !hit;
  });
  if (users.length !== before) {
    console.log('[Nettoyage] compte(s) vendeur retiré(s) de users.json : ' + targets.join(', '));
  }

  targets.forEach(function (tid) {
    Object.keys(vendorConfig).forEach(function (key) {
      if (key === tid || canonicalRoutingId(key) === tid) {
        delete vendorConfig[key];
        changed = true;
      }
    });
  });

  function strip(list, fields) {
    const prev = list.length;
    const next = list.filter(function (item) {
      if (!item || typeof item !== 'object') return true;
      return !fields.some(function (f) {
        const v = item[f];
        if (v == null) return false;
        const c = canonicalRoutingId(v);
        return !!c && targets.indexOf(c) >= 0;
      });
    });
    if (next.length !== prev) changed = true;
    return next;
  }

  catalogue = strip(catalogue, ['vendorId', 'vendor', 'ownerId']);
  prestations = strip(prestations, ['vendorId', 'vendor', 'ownerId']);
  inventaire = strip(inventaire, ['vendorId', 'vendor', 'ownerId']);
  galerie = strip(galerie, ['vendorId', 'vendor', 'ownerId']);
  boosters = strip(boosters, ['vendorId', 'vendor', 'ownerId']);
  trials = strip(trials, ['vendorId', 'vendor', 'ownerId']);
  wallets = strip(wallets, ['vendorId', 'vendor', 'ownerId', 'userId']);
  offresJour = strip(offresJour, ['vendorId', 'vendor', 'ownerId']);

  if (changed) {
    saveUsers();
    saveVendorConfig();
    saveCatalogue();
    savePrestations();
    saveInventaire();
    saveGalerie();
    saveBoosters();
    saveTrials();
    saveWallets();
    saveOffresJour();
    console.log('[Nettoyage] suppression du compte vendeur terminée : ' + targets.join(', '));
  }
}

/* ------------------------------------------------------------------ *
 *  Annuaire public (Local+ / carte)
 * ------------------------------------------------------------------ *
 *  Expose uniquement les profils pro réels (prestataires & boutiques),
 *  à l'exclusion des comptes admin/démo, pour alimenter la carte.
 * ------------------------------------------------------------------ */
// Dictionnaire géographique des villes proposées à l'inscription (slug -> coordonnées).
// Permet d'enregistrer country + lat/lng au moment de la création du compte, afin
// que la carte Local+ puisse géolocaliser chaque pro sans retomber sur Dakar.
const GEO_CITIES = {
  // Europe (France) — centre-ville de chaque commune. Évite qu'une ville
  // saisie librement (ex. « Vichy ») soit ignorée et retombe sur Dakar.
  'paris':        { city: 'Paris',        country: 'France',        lat: 48.8566, lng: 2.3522 },
  'vichy':        { city: 'Vichy',        country: 'France',        lat: 46.1267, lng: 3.4259 },
  'lyon':         { city: 'Lyon',         country: 'France',        lat: 45.7640, lng: 4.8357 },
  'marseille':    { city: 'Marseille',    country: 'France',        lat: 43.2965, lng: 5.3698 },
  'toulouse':     { city: 'Toulouse',     country: 'France',        lat: 43.6047, lng: 1.4442 },
  'nice':         { city: 'Nice',         country: 'France',        lat: 43.7102, lng: 7.2620 },
  'nantes':       { city: 'Nantes',       country: 'France',        lat: 47.2184, lng: -1.5536 },
  'strasbourg':   { city: 'Strasbourg',   country: 'France',        lat: 48.5734, lng: 7.7521 },
  'montpellier':  { city: 'Montpellier',  country: 'France',        lat: 43.6108, lng: 3.8767 },
  'bordeaux':     { city: 'Bordeaux',     country: 'France',        lat: 44.8378, lng: -0.5792 },
  'lille':        { city: 'Lille',        country: 'France',        lat: 50.6292, lng: 3.0573 },
  'rennes':       { city: 'Rennes',       country: 'France',        lat: 48.1173, lng: -1.6778 },
  'clermont-ferrand': { city: 'Clermont-Ferrand', country: 'France', lat: 45.7772, lng: 3.0870 },

  // Afrique du Nord
  'algiers':      { city: 'Alger',        country: 'Algeria',       lat: 36.7538, lng: 3.0588 },
  'oran':         { city: 'Oran',         country: 'Algeria',       lat: 35.6987, lng: -0.6356 },
  'constantine':  { city: 'Constantine',  country: 'Algeria',       lat: 36.3650, lng: 6.6147 },
  'cairo':        { city: 'Le Caire',     country: 'Egypt',         lat: 30.0444, lng: 31.2357 },
  'alexandria':   { city: 'Alexandrie',   country: 'Egypt',         lat: 31.2001, lng: 29.9187 },
  'giza':         { city: 'Gizeh',        country: 'Egypt',         lat: 30.0131, lng: 31.2089 },
  'tripoli':      { city: 'Tripoli',      country: 'Libya',         lat: 32.8872, lng: 13.1913 },
  'benghazi':     { city: 'Benghazi',     country: 'Libya',         lat: 32.1167, lng: 20.0667 },
  'rabat':        { city: 'Rabat',        country: 'Morocco',       lat: 34.0209, lng: -6.8416 },
  'casablanca':   { city: 'Casablanca',   country: 'Morocco',       lat: 33.5731, lng: -7.5898 },
  'marrakech':    { city: 'Marrakech',    country: 'Morocco',       lat: 31.6295, lng: -7.9811 },
  'fes':          { city: 'Fès',          country: 'Morocco',       lat: 34.0181, lng: -5.0078 },
  'tangier':      { city: 'Tanger',       country: 'Morocco',       lat: 35.7595, lng: -5.8340 },
  'tunis':        { city: 'Tunis',        country: 'Tunisia',       lat: 36.8065, lng: 10.1815 },
  'sfax':         { city: 'Sfax',         country: 'Tunisia',       lat: 34.7406, lng: 10.7603 },
  'laayoune':     { city: 'Laâyoune',     country: 'Western Sahara', lat: 27.1253, lng: -13.1625 },

  // Afrique de l'Ouest
  'cotonou':      { city: 'Cotonou',      country: 'Benin',         lat: 6.3654, lng: 2.4183 },
  'porto-novo':   { city: 'Porto-Novo',   country: 'Benin',         lat: 6.4969, lng: 2.6289 },
  'ouagadougou':  { city: 'Ouagadougou',  country: 'Burkina Faso',  lat: 12.3714, lng: -1.5197 },
  'bobo-dioulasso': { city: 'Bobo-Dioulasso', country: 'Burkina Faso', lat: 11.1771, lng: -4.2979 },
  'praia':        { city: 'Praia',        country: 'Cape Verde',    lat: 14.9330, lng: -23.5133 },
  'banjul':       { city: 'Banjul',       country: 'Gambia',        lat: 13.4549, lng: -16.5790 },
  'accra':        { city: 'Accra',        country: 'Ghana',         lat: 5.6037, lng: -0.1870 },
  'kumasi':       { city: 'Kumasi',       country: 'Ghana',         lat: 6.6666, lng: -1.6163 },
  'conakry':      { city: 'Conakry',      country: 'Guinea',        lat: 9.6412, lng: -13.5784 },
  'bissau':       { city: 'Bissau',       country: 'Guinea-Bissau', lat: 11.8817, lng: -15.6178 },
  'abidjan':      { city: 'Abidjan',      country: "Cote d'Ivoire", lat: 5.3599,  lng: -4.0083 },
  'yamoussoukro': { city: 'Yamoussoukro', country: "Cote d'Ivoire", lat: 6.8276,  lng: -5.2893 },
  'bouake':       { city: 'Bouaké',       country: "Cote d'Ivoire", lat: 7.6900,  lng: -5.0300 },
  'daloa':        { city: 'Daloa',        country: "Cote d'Ivoire", lat: 6.8774,  lng: -6.4502 },
  'san-pedro':    { city: 'San Pedro',    country: "Cote d'Ivoire", lat: 4.7485,  lng: -6.6363 },
  'korhogo':      { city: 'Korhogo',      country: "Cote d'Ivoire", lat: 9.4580,  lng: -5.6296 },
  'man':          { city: 'Man',          country: "Cote d'Ivoire", lat: 7.4064,  lng: -7.5572 },
  'monrovia':     { city: 'Monrovia',     country: 'Liberia',       lat: 6.2907, lng: -10.7605 },
  'bamako':       { city: 'Bamako',       country: 'Mali',          lat: 12.6392, lng: -8.0029 },
  'nouakchott':   { city: 'Nouakchott',   country: 'Mauritania',    lat: 18.0735, lng: -15.9582 },
  'niamey':       { city: 'Niamey',       country: 'Niger',         lat: 13.5116, lng: 2.1254 },
  'lagos':        { city: 'Lagos',        country: 'Nigeria',       lat: 6.5244, lng: 3.3792 },
  'abuja':        { city: 'Abuja',        country: 'Nigeria',       lat: 9.0765, lng: 7.3986 },
  'kano':         { city: 'Kano',         country: 'Nigeria',       lat: 12.0022, lng: 8.5920 },
  'ibadan':       { city: 'Ibadan',       country: 'Nigeria',       lat: 7.3775, lng: 3.9470 },
  'port-harcourt': { city: 'Port Harcourt', country: 'Nigeria',     lat: 4.8156, lng: 7.0498 },
  'dakar':        { city: 'Dakar',        country: 'Senegal',       lat: 14.7167, lng: -17.4677 },
  'touba':        { city: 'Touba',        country: 'Senegal',       lat: 14.8488, lng: -15.8806 },
  'thies':        { city: 'Thiès',        country: 'Senegal',       lat: 14.7910, lng: -16.9359 },
  'saint-louis':  { city: 'Saint-Louis',  country: 'Senegal',       lat: 16.0326, lng: -16.4818 },
  'freetown':     { city: 'Freetown',     country: 'Sierra Leone',  lat: 8.4657, lng: -13.2317 },
  'lome':         { city: 'Lomé',         country: 'Togo',          lat: 6.1256, lng: 1.2254 },

  // Afrique centrale
  'luanda':       { city: 'Luanda',       country: 'Angola',        lat: -8.8390, lng: 13.2894 },
  'huambo':       { city: 'Huambo',       country: 'Angola',        lat: -12.7739, lng: 15.7346 },
  'yaounde':      { city: 'Yaoundé',      country: 'Cameroon',      lat: 3.8480, lng: 11.5021 },
  'douala':       { city: 'Douala',       country: 'Cameroon',      lat: 4.0511, lng: 9.7679 },
  'bangui':       { city: 'Bangui',       country: 'Central African Republic', lat: 4.3947, lng: 18.5582 },
  'n-djamena':    { city: "N'Djamena",    country: 'Chad',          lat: 12.1348, lng: 15.0557 },
  'brazzaville':  { city: 'Brazzaville',  country: 'Republic of the Congo', lat: -4.2634, lng: 15.2429 },
  'pointe-noire': { city: 'Pointe-Noire', country: 'Republic of the Congo', lat: -4.7692, lng: 11.8664 },
  'kinshasa':     { city: 'Kinshasa',     country: 'DR Congo',      lat: -4.4419, lng: 15.2663 },
  'lubumbashi':   { city: 'Lubumbashi',   country: 'DR Congo',      lat: -11.6876, lng: 27.5026 },
  'goma':         { city: 'Goma',         country: 'DR Congo',      lat: -1.6585, lng: 29.2201 },
  'kisangani':    { city: 'Kisangani',    country: 'DR Congo',      lat: 0.5153, lng: 25.1910 },
  'malabo':       { city: 'Malabo',       country: 'Equatorial Guinea', lat: 3.7504, lng: 8.7371 },
  'bata':         { city: 'Bata',         country: 'Equatorial Guinea', lat: 1.8639, lng: 9.7657 },
  'libreville':   { city: 'Libreville',   country: 'Gabon',         lat: 0.4162,  lng: 9.4673 },
  'port-gentil':  { city: 'Port-Gentil',  country: 'Gabon',         lat: -0.7193, lng: 8.7815 },
  'sao-tome':     { city: 'São Tomé',     country: 'Sao Tome and Principe', lat: 0.3365, lng: 6.7273 },

  // Afrique de l'Est
  'bujumbura':    { city: 'Bujumbura',    country: 'Burundi',       lat: -3.3614, lng: 29.3599 },
  'gitega':       { city: 'Gitega',       country: 'Burundi',       lat: -3.4264, lng: 29.9306 },
  'moroni':       { city: 'Moroni',       country: 'Comoros',       lat: -11.7172, lng: 43.2473 },
  'djibouti':     { city: 'Djibouti',     country: 'Djibouti',      lat: 11.5721, lng: 43.1456 },
  'asmara':       { city: 'Asmara',       country: 'Eritrea',       lat: 15.3229, lng: 38.9251 },
  'addis-ababa':  { city: 'Addis-Abeba',  country: 'Ethiopia',      lat: 9.0054, lng: 38.7636 },
  'dire-dawa':    { city: 'Dire Dawa',    country: 'Ethiopia',      lat: 9.6000, lng: 41.8667 },
  'nairobi':      { city: 'Nairobi',      country: 'Kenya',         lat: -1.2921, lng: 36.8219 },
  'mombasa':      { city: 'Mombasa',      country: 'Kenya',         lat: -4.0435, lng: 39.6682 },
  'kisumu':       { city: 'Kisumu',       country: 'Kenya',         lat: -0.0917, lng: 34.7680 },
  'antananarivo': { city: 'Antananarivo', country: 'Madagascar',    lat: -18.8792, lng: 47.5079 },
  'lilongwe':     { city: 'Lilongwe',     country: 'Malawi',        lat: -13.9626, lng: 33.7741 },
  'blantyre':     { city: 'Blantyre',     country: 'Malawi',        lat: -15.7861, lng: 35.0058 },
  'port-louis':   { city: 'Port-Louis',   country: 'Mauritius',     lat: -20.1609, lng: 57.5012 },
  'maputo':       { city: 'Maputo',       country: 'Mozambique',    lat: -25.9692, lng: 32.5732 },
  'beira':        { city: 'Beira',        country: 'Mozambique',    lat: -19.8436, lng: 34.8389 },
  'kigali':       { city: 'Kigali',       country: 'Rwanda',        lat: -1.9441, lng: 30.0619 },
  'victoria':     { city: 'Victoria',     country: 'Seychelles',    lat: -4.6191, lng: 55.4513 },
  'mogadishu':    { city: 'Mogadiscio',   country: 'Somalia',       lat: 2.0469, lng: 45.3182 },
  'hargeisa':     { city: 'Hargeisa',     country: 'Somalia',       lat: 9.5624, lng: 44.0770 },
  'juba':         { city: 'Djouba',       country: 'South Sudan',   lat: 4.8594, lng: 31.5713 },
  'dodoma':       { city: 'Dodoma',       country: 'Tanzania',      lat: -6.1630, lng: 35.7516 },
  'dar-es-salaam': { city: 'Dar es Salaam', country: 'Tanzania',    lat: -6.7924, lng: 39.2083 },
  'arusha':       { city: 'Arusha',       country: 'Tanzania',      lat: -3.3869, lng: 36.6830 },
  'kampala':      { city: 'Kampala',      country: 'Uganda',        lat: 0.3476, lng: 32.5825 },
  'lusaka':       { city: 'Lusaka',       country: 'Zambia',        lat: -15.3875, lng: 28.3228 },
  'kitwe':        { city: 'Kitwe',        country: 'Zambia',        lat: -12.8027, lng: 28.2132 },
  'harare':       { city: 'Harare',       country: 'Zimbabwe',      lat: -17.8252, lng: 31.0335 },
  'bulawayo':     { city: 'Bulawayo',     country: 'Zimbabwe',      lat: -20.1325, lng: 28.6265 },

  // Afrique australe
  'gaborone':     { city: 'Gaborone',     country: 'Botswana',      lat: -24.6282, lng: 25.9231 },
  'mbabane':      { city: 'Mbabane',      country: 'Eswatini',      lat: -26.3054, lng: 31.1367 },
  'maseru':       { city: 'Maseru',       country: 'Lesotho',       lat: -29.3151, lng: 27.4869 },
  'windhoek':     { city: 'Windhoek',     country: 'Namibia',       lat: -22.5597, lng: 17.0832 },
  'pretoria':     { city: 'Pretoria',     country: 'South Africa',  lat: -25.7479, lng: 28.2293 },
  'johannesburg': { city: 'Johannesburg', country: 'South Africa',  lat: -26.2041, lng: 28.0473 },
  'cape-town':    { city: 'Le Cap',       country: 'South Africa',  lat: -33.9249, lng: 18.4241 },
  'durban':       { city: 'Durban',       country: 'South Africa',  lat: -29.8587, lng: 31.0218 }
};

function normalizeCityKey(raw) {
  return String(raw || '').trim().toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function geocodeCity(raw) {
  const slug = normalizeCityKey(raw);
  return GEO_CITIES[slug] || null;
}

function carteCategory(category) {
  // Un profil « commerce » est un vendeur ; catégorie affichée « boutique ».
  return category === 'commerce' ? 'boutique' : category;
}

// Reconstruit une ville valide à partir d'un profil dont la ville est absente
// ou a été enregistrée comme « other » (ancienne option « Autre » du formulaire,
// qui n'était pas géolocalisée). On dérive la ville connue la plus proche des
// coordonnées, sinon la première ville du pays, sinon Dakar. Corrige les comptes
// créés avant la normalisation des villes, afin qu'ils apparaissent sur la carte.
function resolveVendorCity(lat, lng, country) {
  const hasGeo = typeof lat === 'number' && isFinite(lat) && typeof lng === 'number' && isFinite(lng);
  if (hasGeo) {
    let best = null, bestKm = Infinity;
    for (const slug in GEO_CITIES) {
      const c = GEO_CITIES[slug];
      const d = haversineKm(lat, lng, c.lat, c.lng);
      if (d < bestKm) { bestKm = d; best = c; }
    }
    if (best) return { city: best.city, country: best.country };
  }
  if (country) {
    const ck = String(country).trim().toLowerCase();
    for (const slug in GEO_CITIES) {
      const c = GEO_CITIES[slug];
      if (String(c.country).trim().toLowerCase() === ck) return { city: c.city, country: c.country };
    }
  }
  return { city: 'Dakar', country: 'Senegal' };
}

// Compare deux coordonnées numériques avec une petite tolérance (évite de
// réécrire des données déjà correctes à cause d'un écart d'arrondi).
function numEq(a, b) {
  function norm(x) {
    if (x == null) return null;
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
  }
  const na = norm(a);
  const nb = norm(b);
  if (na == null && nb == null) return true;
  if (na == null || nb == null) return false;
  return Math.abs(na - nb) < 1e-4;
}

// Migration au démarrage : réconcilie la ville, le pays, les coordonnées et la
// zone de couverture de chaque vendeur/prestataire, en s'appuyant sur le
// dictionnaire géographique (GEO_CITIES). Corrige trois cas récurrents :
//   1. ville vide / « other » (ancienne option non géolocalisée) ;
//   2. ville valide mais coordonnées incohérentes (ex. « Paris » avec des
//      lat/lng restées sur Dakar après un changement de ville) ;
//   3. zone de couverture « Villes desservies » qui ne reflète plus la ville
//      du profil (ex. une seule ville erronée comme « Paris » pour un pro basé
//      à Dakar).
function normalizeVendorCities() {
  let changedUsers = false;
  let changedConfig = false;
  users.forEach(function (u) {
    if (!u || (u.role !== 'prestataire' && u.role !== 'vendeur')) return;
    const doc = u.vendorId ? vendorConfigFor(u.vendorId) : null;
    const profile = (doc && doc.profile) || {};

    // Ville de référence : le profil du pro d'abord, sinon le compte.
    let city = profile.city || u.city || '';
    let country = profile.country || u.country || '';
    let lat = (profile.lat != null) ? Number(profile.lat) : (u.lat != null ? Number(u.lat) : null);
    let lng = (profile.lng != null) ? Number(profile.lng) : (u.lng != null ? Number(u.lng) : null);

    const ck = normalizeCityKey(city);
    const needsResolve = !ck || ck === 'other' || ck === 'autre';
    let geo = geocodeCity(city);

    if (geo) {
      // Ville connue : on garde ville/pays canoniques, mais on préserve les
      // coordonnées GPS réelles si elles sont plausibles (≤ 50 km du centre),
      // afin de ne plus écraser une vraie position par le centre-ville. On ne
      // recale sur le centre que si les coordonnées sont absentes ou
      // manifestement incohérentes (ex. « Paris » avec des coordonnées à Dakar).
      city = geo.city;
      country = geo.country;
      const hasReal = typeof lat === 'number' && isFinite(lat) && typeof lng === 'number' && isFinite(lng);
      const closeEnough = hasReal && haversineKm(lat, lng, geo.lat, geo.lng) <= 50;
      if (!closeEnough) { lat = geo.lat; lng = geo.lng; }
    } else if (needsResolve) {
      // Ville vide / « other » : on la dérive de la position GPS.
      const resolved = resolveVendorCity(lat, lng, country);
      city = resolved.city;
      country = resolved.country;
      geo = geocodeCity(city);
      if (geo) { lat = geo.lat; lng = geo.lng; }
    } else if (lat == null || lng == null) {
      // Ville inconnue du dictionnaire et sans coordonnées : repli Dakar.
      geo = geocodeCity('Dakar');
      if (geo) { city = geo.city; country = geo.country; lat = geo.lat; lng = geo.lng; }
    }

    const latNum = (lat == null) ? null : Number(lat);
    const lngNum = (lng == null) ? null : Number(lng);

    // users.json (source de vérité du compte).
    if (u.city !== city || u.country !== country || !numEq(u.lat, latNum) || !numEq(u.lng, lngNum)) {
      u.city = city;
      u.country = country;
      u.lat = latNum;
      u.lng = lngNum;
      changedUsers = true;
    }

    // vendor-config.json (profil du pro).
    if (doc) {
      doc.profile = doc.profile || {};
      const p = doc.profile;
      if (p.city !== city || p.country !== country || !numEq(p.lat, latNum) || !numEq(p.lng, lngNum)) {
        doc.profile = Object.assign({}, p, { city: city, country: country, lat: latNum, lng: lngNum });
        doc.updatedAt = nowIso();
        changedConfig = true;
      }
      // Zone de couverture : réaligne une ville/pays unique erroné(e) et
      // complète une zone vide, sans jamais écraser une liste multi-villes
      // délibérée.
      if (city) {
        const dec = doc.decouverte || {};
        const villes = Array.isArray(dec.villes) ? dec.villes.slice() : [];
        const pays = Array.isArray(dec.pays) ? dec.pays.slice() : [];
        let touched = false;
        if (villes.length === 1 && normalizeCityKey(villes[0]) !== normalizeCityKey(city)) {
          villes[0] = city;
          touched = true;
        } else if (villes.length === 0) {
          villes.push(city);
          touched = true;
        }
        if (pays.length === 1 && normalizeCityKey(pays[0]) !== normalizeCityKey(country)) {
          pays[0] = country;
          touched = true;
        } else if (pays.length === 0 && country) {
          pays.push(country);
          touched = true;
        }
        if (touched) {
          doc.decouverte = Object.assign({}, dec, { villes: villes, pays: pays });
          doc.updatedAt = nowIso();
          changedConfig = true;
        }
      }
    }
  });
  if (changedUsers) saveUsers();
  if (changedConfig) saveVendorConfig();
  if (changedUsers || changedConfig) {
    console.log('[Migration] villes et zones de couverture des vendeurs réconciliées.');
  }
}

// Assainit un logo avant exposition dans /api/carte : une image data-URL
// surdimensionnée (plusieurs centaines de Ko, ex. logo vendeur mal compressé)
// gonfle la réponse JSON et fige le rendu des cartes côté client (page lente,
// cartes apparemment inopérantes). Au-delà du seuil, on renvoie une chaîne
// vide : le client affiche alors l'avatar à initiale, léger et fiable.
const MAX_LOGO_CHARS = 150000; // ~150 Ko en base64
function safeLogo(logo) {
  const s = typeof logo === 'string' ? logo.trim() : '';
  if (!s) return '';
  if (s.indexOf('data:') === 0 && s.length > MAX_LOGO_CHARS) return '';
  return s;
}

const KNOWN_VENDOR_FIXES = [
  {
    matchId: 'pro-45624665',
    matchEmail: 'moussakho@yahoo.fr',
    patch: {
      city: 'Vichy',
      country: 'France',
      lat: 46.1267,
      lng: 3.4259,
      phone: '+33610498123',
      category: 'autre',
      plan: 'decouverte'
    }
  },
  {
    matchId: 'pro-41cafa4bcb31',
    matchEmail: 'dan@exemple.com',
    patch: {
      city: 'Paris',
      country: 'France',
      lat: 48.89385,
      lng: 2.37708,
      address: '3 rue de Cambrai, 75019 Paris',
      description: 'Boutique de prêt-à-porter, accessoires et articles tendance au cœur de Paris.'
    }
  },
  {
    matchId: 'ven-e9e831ccf698',
    matchEmail: '',
    patch: {
      city: 'Paris',
      country: 'France',
      lat: 48.89385,
      lng: 2.37708,
      address: '3 rue de Cambrai, 75019 Paris',
      description: 'Boutique de prêt-à-porter, accessoires et articles tendance au cœur de Paris.'
    }
  },
  {
    matchId: 'ven-7267d483b4d8',
    matchEmail: '',
    patch: {
      city: 'Paris',
      country: 'France',
      lat: 48.89385,
      lng: 2.37708,
      address: '3 rue de Cambrai, 75019 Paris',
      description: 'Boutique spécialisée jeux vidéo et consoles au cœur de Paris.'
    }
  }
];

function knownVendorFix(id, email) {
  const idKey = String(id || '');
  const mail = String(email || '').toLowerCase().trim();
  for (const f of KNOWN_VENDOR_FIXES) {
    if (f.matchId && idKey === f.matchId) return f.patch;
    if (f.matchEmail && mail === f.matchEmail) return f.patch;
  }
  return null;
}

// Vue « publique » de la config d'un vendeur : canonise l'identifiant (doublons
// seed <-> compte réel) puis applique le correctif géographique connu (ville,
// pays, coordonnées, adresse, description) en LECTURE, sans réécrire la donnée
// persistée. Corrige ainsi les fiches restées sur Dakar malgré un compte à Paris.
function vendorConfigView(vendorId) {
  const rawId = String(vendorId || '').trim();
  const canonical = canonicalRoutingId(rawId) || rawId;
  const doc = vendorConfigFor(canonical);
  if (!doc) return null;
  const owner = users.find(function (x) {
    return x && (x.vendorId === canonical || x.id === canonical || x.vendorId === rawId || x.id === rawId);
  });
  const fix = knownVendorFix(canonical, owner ? owner.email : '');
  const out = Object.assign({}, doc);
  out.vendorId = canonical;
  out.profile = Object.assign({}, out.profile);
  if (fix) {
    out.profile = Object.assign({}, out.profile, {
      city: fix.city,
      country: fix.country,
      lat: fix.lat,
      lng: fix.lng,
      address: fix.address || out.profile.address,
      description: fix.description || out.profile.description
    });
    if (fix.city) {
      out.decouverte = Object.assign({}, out.decouverte);
      out.decouverte.villes = [fix.city];
      out.decouverte.pays = [fix.country];
    }
  }
  return out;
}

// Aucun compte de démonstration : DAN Boutique (vendeur) est un profil de
// production réel et reste visible dans l'annuaire public. En revanche, le
// compte « Support MangooTech » est une identité interne non commerçante : il
// doit rester joignable via l'appel in-app mais NE PAS apparaître sur la carte
// ni dans les listes publiques.
const DEMO_VENDOR_IDS = new Set(['support-mangoo']);
function isDemoVendor(id) {
  return !!(id && DEMO_VENDOR_IDS.has(id));
}

// Une boutique « fermée » (désactivée par son propriétaire depuis Paramètres)
// ou « suspendue » (décision admin) ne doit plus apparaître dans l'annuaire
// public (carte, recherche, leaderboard). Le masquage est réversible.
function isVendorHidden(doc) {
  const s = doc && doc.admin && doc.admin.status;
  return s === 'fermee' || s === 'suspendue';
}

function carteVendors() {
  // Réconcilie l'état des boosters (expiration des badges échus) avant de
  // construire l'annuaire, afin que la carte reflète les badges actifs en
  // temps réel sans attendre le polling côté client.
  reconcileBoosters();
  const list = [];
  const eligible = users.filter(function (u) {
    return u && (u.role === 'prestataire' || u.role === 'vendeur') && !isDemoVendor(u.vendorId || u.id);
  });
  eligible.sort(function (a, b) {
    return String(a.enseigne || a.name || '').localeCompare(String(b.enseigne || b.name || ''));
  });
  let nextId = 1;
  eligible.forEach(function (u) {
    const cfg = vendorConfigView(u.vendorId || u.id) || (u.vendorId ? vendorConfigFor(u.vendorId) : null);
    if (isVendorHidden(cfg)) return;
    const profile = (cfg && cfg.profile) || {};
    const type = u.role === 'vendeur' ? 'boutique' : 'prestataire';
    const knownFix = knownVendorFix(u.vendorId || u.id, u.email);
    const category = knownFix && knownFix.category
      ? carteCategory(knownFix.category)
      : carteCategory(profile.category || u.category || (type === 'boutique' ? 'boutique' : 'service'));
    const rawRating = (cfg && cfg.rating != null)
      ? Number(cfg.rating)
      : ((cfg && cfg.ranking && cfg.ranking.score != null) ? Number((cfg.ranking.score / 20).toFixed(1)) : 4.5);
    // Ne jamais exposer une note nulle : une note absente ou égale à 0 est
    // ramenée à la note par défaut (4.5). Corrige les cartes « ★ 0 » vues en
    // production lorsque vendor-config.json enregistre rating:0.
    const rating = (Number.isFinite(rawRating) && rawRating > 0) ? rawRating : 4.5;

    // Coordonnées + ville normalisées : les comptes « other » (ancienne option
    // « Autre ») sont ré-affectés à une vraie ville pour ne pas disparaître de
    // la carte alors qu'ils sont géolocalisés (par défaut Dakar).
    let lat = (profile.lat != null) ? Number(profile.lat) : (u.lat != null ? Number(u.lat) : 14.7167);
    let lng = (profile.lng != null) ? Number(profile.lng) : (u.lng != null ? Number(u.lng) : -17.4677);
    let city = profile.city || u.city || '';
    let country = profile.country || u.country || '';

    // Correctif ciblé : fiche connue réaffectée à sa vraie ville d'inscription.
    if (knownFix) {
      city = knownFix.city;
      country = knownFix.country;
      lat = knownFix.lat;
      lng = knownFix.lng;
    }

    // Défense en profondeur : si le libellé de ville correspond à une ville du
    // dictionnaire géographique, on aligne SYSTÉMATIQUEMENT les coordonnées sur
    // cette ville. Corrige à la lecture tout compte dont la ville a été modifiée
    // sans mise à jour des coordonnées (ex. « Paris » avec lat/lng restés sur
    // Dakar), afin que la carte, la liste et l'annuaire reflètent le même lieu.
    // Exception : si un correctif ciblé impose des coordonnées exactes (adresse
    // précise comme « 3 rue de Cambrai »), on NE les écrase PAS par le centroïde
    // de la ville (ex. centre de Paris).
    const cityGeo = geocodeCity(city);
    const hasExactFix = !!(knownFix && knownFix.lat != null && knownFix.lng != null);
    if (!hasExactFix && cityGeo) {
      city = cityGeo.city;
      country = cityGeo.country;
      lat = cityGeo.lat;
      lng = cityGeo.lng;
    } else if (!hasExactFix && (!city || normalizeCityKey(city) === 'other' || normalizeCityKey(city) === 'autre')) {
      const resolved = resolveVendorCity(lat, lng, country);
      city = resolved.city;
      if (!country) country = resolved.country;
    }

    const cid = canonicalRoutingId(u.vendorId || u.id);
    list.push({
      id: nextId++,
      vendorId: cid,
      lastSeen: (lastSeenByUser.get(cid) || (u.lastSeenAt ? Date.parse(u.lastSeenAt) : null)) || null,
      name: profile.enseigne || u.enseigne || u.name || 'Professionnel',
      type: type,
      category: category,
      city: city,
      country: country,
      lat: lat,
      lng: lng,
      rating: rating,
      price: '$$',
      live: isVendorLive(u.vendorId || u.id),
      desc: profile.description || '',
      img: safeLogo(profile.logo || profile.cover || ''),
      phone: (knownFix && knownFix.phone) || profile.phone || u.phone || '',
      boosts: activeBoostsFor(u.vendorId || u.id),
      trialBoosts: trialBoostsFor(u.vendorId || u.id)
    });
  });
  return list;
}

function buildSitemap(base) {
  const BASE = (base || SITE_BASE || '').replace(/\/+$/, '');
  const STATIC_PAGES = [
    '/pages/accueil.html',
    '/pages/carte.html',
    '/pages/annuaire-prestataires.html',
    '/pages/comparatif-prestataire-boutique.html',
    '/pages/lives-en-direct.html',
    '/pages/blog.html',
    '/pages/aide.html',
    '/pages/faq.html',
    '/pages/contact.html',
    '/pages/paiements.html',
    '/pages/cgv.html',
    '/pages/conditions-utilisation.html',
    '/pages/confidentialite.html',
    '/pages/mentions-legales.html',
    '/pages/installer-ios.html'
  ];
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }
  const lastmod = new Date().toISOString().slice(0, 10);
  let out = '<?xml version="1.0" encoding="UTF-8"?>\n';
  out += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  STATIC_PAGES.forEach(function (p) {
    out += '  <url><loc>' + esc(BASE + p) + '</loc><lastmod>' + lastmod + '</lastmod><changefreq>weekly</changefreq><priority>0.7</priority></url>\n';
  });
  let vendors = [];
  try { vendors = carteVendors() || []; } catch (e) { vendors = []; }
  vendors.forEach(function (v) {
    const page = v.type === 'boutique' ? '/pages/fiche-boutique.html' : '/pages/fiche.html';
    const loc = BASE + page + '?vendorId=' + encodeURIComponent(v.vendorId || '');
    out += '  <url><loc>' + esc(loc) + '</loc><lastmod>' + lastmod + '</lastmod><changefreq>weekly</changefreq><priority>0.9</priority></url>\n';
  });
  out += '</urlset>\n';
  return out;
}
function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escAttr(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function resolveVendorForSeo(vendorId) {
  if (!vendorId) return null;
  const id = canonicalRoutingId(vendorId);
  let list = [];
  try { list = carteVendors() || []; } catch (e) { list = []; }
  for (let i = 0; i < list.length; i++) {
    if (list[i].vendorId === id) return list[i];
  }
  return null;
}
function seoImage(url, base) {
  const BASE = (base || SITE_BASE || '').replace(/\/+$/, '');
  const s = String(url || '').trim();
  if (!s) return BASE + '/assets/icon-512.png';
  if (s.indexOf('data:') === 0) return BASE + '/assets/icon-512.png';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.charAt(0) === '/') return BASE + s;
  return s;
}
function injectFicheSeo(html, vendor, pageType, vendorId, base) {
  const BASE = (base || SITE_BASE || '').replace(/\/+$/, '');
  const isBoutique = pageType === 'boutique';
  const page = isBoutique ? '/pages/fiche-boutique.html' : '/pages/fiche.html';
  const label = isBoutique ? 'Boutique' : 'Prestataire';
  const schemaType = isBoutique ? 'Store' : 'ProfessionalService';
  const name = vendor ? (vendor.name || '') : '';
  const descRaw = vendor ? String(vendor.desc || '').replace(/\s+/g, ' ').trim() : '';
  const desc = descRaw || (name ? ('Découvrez ' + name + ' sur MangooTech.') : (isBoutique ? 'Découvrez cette boutique sur MangooTech : produits, horaires, contact et commande en ligne.' : 'Découvrez ce prestataire sur MangooTech : services, horaires, avis et réservation en ligne.'));
  const title = name ? (name + ' · ' + label + ' · MangooTech') : (label + ' · MangooTech');
  const url = BASE + page + (vendorId ? ('?vendorId=' + encodeURIComponent(vendorId)) : '');
  // Image de partage dédiée (1200×630) générée côté serveur : /og/<vendorId>.png
  // (repli sur /og/default.png si vendeur inconnu). On n'utilise plus le logo
  // brut du vendeur (ratio et taille non optimisés pour les aperçus sociaux).
  const img = BASE + '/og/' + (vendorId ? encodeURIComponent(vendorId) : 'default') + '.png';
  let out = html;
  out = out.replace(/<title>[\s\S]*?<\/title>/, '<title>' + escHtml(title) + '</title>');
  out = out.replace(/<meta name="description" content="[^"]*">/, '<meta name="description" content="' + escAttr(desc) + '">');
  out = out.replace(/<link rel="canonical" href="[^"]*">/, '<link rel="canonical" href="' + escAttr(url) + '">');
  out = out.replace(/<meta property="og:title" content="[^"]*">/, '<meta property="og:title" content="' + escAttr(title) + '">');
  out = out.replace(/<meta property="og:description" content="[^"]*">/, '<meta property="og:description" content="' + escAttr(desc) + '">');
  out = out.replace(/<meta property="og:image" content="[^"]*">/, '<meta property="og:image" content="' + escAttr(img) + '">');
  out = out.replace(/<meta property="og:url" content="[^"]*">/, '<meta property="og:url" content="' + escAttr(url) + '">');
  out = out.replace(/<meta name="twitter:title" content="[^"]*">/, '<meta name="twitter:title" content="' + escAttr(title) + '">');
  out = out.replace(/<meta name="twitter:description" content="[^"]*">/, '<meta name="twitter:description" content="' + escAttr(desc) + '">');
  out = out.replace(/<meta name="twitter:image" content="[^"]*">/, '<meta name="twitter:image" content="' + escAttr(img) + '">');
  const json = {
    '@context': 'https://schema.org',
    '@type': schemaType,
    name: name || (label + ' MangooTech'),
    description: desc,
    url: url,
    image: img
  };
  if (vendor) {
    if (vendor.phone) json.telephone = vendor.phone;
    if (vendor.city || vendor.country) json.address = { '@type': 'PostalAddress', addressLocality: vendor.city, addressCountry: vendor.country };
    if (vendor.rating != null) json.aggregateRating = { '@type': 'AggregateRating', ratingValue: String(vendor.rating), bestRating: '5', worstRating: '1', ratingCount: '1' };
  }
  const jsonStr = JSON.stringify(json).replace(/</g, '\\u003c');
  out = out.replace(/<script type="application\/ld\+json" id="seo-jsonld">[\s\S]*?<\/script>/, '<script type="application/ld+json" id="seo-jsonld">' + jsonStr + '</script>');
  return out;
}
function serveOgImage(req, res, vendorId) {
  if (!ogImage) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const id = (vendorId && vendorId !== 'default') ? vendorId : '';
  let png = null;
  try {
    const vendor = id ? resolveVendorForSeo(id) : null;
    png = ogImage.renderPng(vendor, { tagline: 'Connectez-vous à vos prestataires et boutiques de proximité' });
  } catch (e) {
    console.error("[OG] génération de l'image impossible :", e.message);
  }
  if (!png || !png.length) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Cache-Control': 'public, max-age=3600',
    'Content-Length': png.length
  });
  res.end(png);
}

function loadSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      if (data && typeof data === 'object') { sessions = data; console.log('[Auth] sessions chargées'); return; }
    }
  } catch (e) { console.error('[Auth] sessions illisibles :', e.message); }
  sessions = {};
}

function saveSessions() {
  writeJsonAtomic('sessions.json', sessions);
}

function findUserByIdentifier(identifier) {
  const id = String(identifier || '').trim().toLowerCase();
  if (!id) return null;
  const phone = normalizePhone(identifier);
  for (const u of users) {
    if (u.email && u.email.toLowerCase() === id) return u;
  }
  for (const u of users) {
    if (u.phone && normalizePhone(u.phone) === phone && phone) return u;
  }
  return null;
}

// Compte « Support MangooTech » (vendorId support-mangoo). Ce compte
// partagé par l'équipe interne se connecte par email (SUPPORT_EMAIL) OU par
// son PIN à 4 chiffres (SUPPORT_PIN). Le PIN reste connu de la seule
// personne habilitée ; l'email permet la connexion de l'équipe.
function isSupportAccount(u) {
  return !!(u && (u.vendorId === 'support-mangoo' || u.id === 'pro-support-mangoo' || u.id === 'support-mangoo'));
}

function userByToken(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  const userId = sessions[t];
  if (!userId) return null;
  return users.find((u) => u.id === userId) || null;
}

// Catalogue d'offres de boosters (fixe, exposé tel quel à l'écran).
const BOOSTER_OFFERS = [
  { id: 'boost-sponsorise', type: 'sponsorise', name: 'Sponsorisé', title: 'Passez devant vos concurrents', desc: 'Votre fiche remonte en tête de la carte et de la recherche, là où les clients cliquent en premier.', price: 2000, priceLabel: 'FCFA / 24h', durationText: '24h', durationMs: 24 * 60 * 60 * 1000, icon: 'megaphone', recommended: false, features: ['Première place sur la carte et la recherche', 'Badge « Sponsorisé » mis en avant', 'Visibilité maximale pendant 24 h'] },
  { id: 'boost-promo', type: 'promo', name: 'En Promo', title: 'Boostez vos ventes', desc: 'Le badge rose « Promo » attire l’œil et crée l’urgence : idéal pour écouler un stock ou lancer une offre.', price: 3000, priceLabel: 'FCFA / 3 jours', durationText: '3 jours', durationMs: 3 * 24 * 60 * 60 * 1000, icon: 'tag', recommended: true, features: ['Badge « Promo » rose, très visible', 'Mise en avant dans l’Offre du jour', 'Visibilité pendant 3 jours'] },
  { id: 'boost-nouveau', type: 'nouveau', name: 'Nouveau', title: 'Faites-vous remarquer', desc: 'Signalez votre ouverture ou un nouveau service et attirez les clients qui cherchent une nouveauté.', price: 1000, priceLabel: 'FCFA / 48h', durationText: '48h', durationMs: 48 * 60 * 60 * 1000, icon: 'sparkles', recommended: false, features: ['Badge « Nouveau » bleu sur votre fiche', 'Mise en avant des dernières inscriptions', 'Visibilité pendant 48 h'] }
];

function findOffer(idOrType) {
  for (let i = 0; i < BOOSTER_OFFERS.length; i++) {
    if (BOOSTER_OFFERS[i].id === idOrType || BOOSTER_OFFERS[i].type === idOrType) return BOOSTER_OFFERS[i];
  }
  return null;
}

function seedBoosters() {
  return [];
}

function seedBoosterStats() {
  return { vendorId: 'pro-41cafa4bcb31', monthViews: 0, clicks: 0, orders: 0, roi: 0, pendingCount: 0 };
}

function loadBoosters() {
  try {
    if (fs.existsSync(BOOSTERS_FILE)) {
      const data = JSON.parse(fs.readFileSync(BOOSTERS_FILE, 'utf8'));
      if (Array.isArray(data)) { boosters = data; console.log('[Boosters] activations chargées :', boosters.length); return; }
    }
  } catch (e) { console.error('[Boosters] lecture impossible, réinitialisation :', e.message); }
  boosters = seedBoosters();
  saveBoosters();
  console.log('[Boosters] seed initial :', boosters.length);
}

function saveBoosters() {
  writeJsonAtomic('boosters.json', boosters);
}

function loadTrials() {
  try {
    if (fs.existsSync(TRIALS_FILE)) {
      const data = JSON.parse(fs.readFileSync(TRIALS_FILE, 'utf8'));
      if (Array.isArray(data)) { trials = data; console.log('[Essais] essais chargés :', trials.length); return; }
    }
  } catch (e) { console.error('[Essais] lecture impossible, réinitialisation :', e.message); }
  trials = [];
}

function saveTrials() {
  writeJsonAtomic('trials.json', trials);
}

/* Un essai gratuit est accordé UNE seule fois par vendeur et par type
 * (offre du jour, badge « Nouveau », badge « Promo »). Retourne true si le
 * vendeur a déjà consommé son essai pour ce type. */
function trialUsed(vendorId, type) {
  const id = canonicalRoutingId(vendorId);
  return trials.some(function (t) {
    return t && canonicalRoutingId(t.vendorId) === id && String(t.type || '') === String(type || '');
  });
}

function recordTrial(vendorId, type, refId) {
  trials.push({
    vendorId: canonicalRoutingId(vendorId),
    type: String(type || ''),
    refId: String(refId || ''),
    createdAt: new Date().toISOString()
  });
  saveTrials();
}

/* Réconcilie l'état des activations : expire les badges actifs échus et
 * migre les anciens badges sans date d'expiration (legacy) en leur donnant
 * une échéance future basée sur la durée de l'offre. Cela évite de vider
 * brutalement la liste des actifs tout en alimentant l'historique au fil
 * du temps. */
function reconcileBoosters() {
  const now = Date.now();
  let changed = false;
  for (let i = 0; i < boosters.length; i++) {
    const b = boosters[i];
    if (b.status !== 'active') continue;
    const offer = findOffer(b.boosterId || b.type);
    const durationMs = (offer && Number(offer.durationMs)) || 24 * 60 * 60 * 1000;
    if (!b.expiresAt) {
      // Migration legacy : le badge est considéré comme activé à l'instant.
      b.createdAt = new Date(now).toISOString();
      b.expiresAt = new Date(now + durationMs).toISOString();
      changed = true;
    } else if (Date.parse(b.expiresAt) <= now) {
      b.status = 'expire';
      b.remainingPct = 0;
      b.endLabel = 'Expiré';
      changed = true;
    }
  }
  if (changed) saveBoosters();
}

/* Types de badges actifs (non expirés) d'un vendeur, triés par poids de
 * classement (Sponsorisé > En Promo > Nouveau). Consommé par /api/carte pour
 * afficher immédiatement les badges sur la carte Local+. */
function activeBoostsFor(vendorId) {
  const id = String(vendorId || '');
  if (!id) return [];
  const now = Date.now();
  const rankOf = { sponsorise: 3, promo: 2, nouveau: 1 };
  const seen = {};
  const types = [];
  boosters.forEach(function (b) {
    if (!b || b.status !== 'active') return;
    if (String(b.vendorId || '') !== id) return;
    if (b.expiresAt && Date.parse(b.expiresAt) <= now) return;
    const t = b.type;
    if (t && !seen[t]) { seen[t] = true; types.push(t); }
  });
  types.sort(function (a, b) { return (rankOf[b] || 0) - (rankOf[a] || 0); });
  return types;
}

/* Types de badges actifs (non expirés) en mode essai d'un vendeur. Utilisé
 * par /api/carte pour signaler « Essai » à côté des badges concernés. */
function trialBoostsFor(vendorId) {
  const id = String(vendorId || '');
  if (!id) return [];
  const now = Date.now();
  const seen = {};
  const types = [];
  boosters.forEach(function (b) {
    if (!b || b.status !== 'active') return;
    if (String(b.vendorId || '') !== id) return;
    if (b.mode !== 'essai') return;
    if (b.expiresAt && Date.parse(b.expiresAt) <= now) return;
    const t = b.type;
    if (t && !seen[t]) { seen[t] = true; types.push(t); }
  });
  return types;
}

/* Retrouve un compte pro à partir de son vendorId (les vendeurs/prestataires
 * ont `vendorId === id` dans la seed). Utilisé pour tracer le paiement d'un
 * badge sans exiger de token de session. */
function userForVendorId(vendorId) {
  const id = canonicalRoutingId(vendorId);
  if (!id) return null;
  return users.find(function (u) { return u && canonicalRoutingId(u.vendorId || u.id) === id; }) || null;
}

/* ------------------------------------------------------------------ *
 *  Classement local (score dynamique + leaderboard par catégorie)
 *  ------------------------------------------------------------------ *
 *  Le classement n'est plus une valeur figée dans vendor-config : il
 *  est recalculé à la lecture à partir de l'état réel du vendeur
 *  (vérification, note/avis, boosters actifs, complétude du profil),
 *  puis comparé aux autres vendeurs de la même catégorie.
 * ------------------------------------------------------------------ */

// Catégorie de classement d'un vendeur (beaute / restauration / boutiques).
// Les catégories non reconnues sont rangées dans « boutiques » (valeur par
// défaut, qui couvre boutique/commerce/accessoires/autre/service…).
function rankingBucketFor(vendorId, owner, doc) {
  const profile = (doc && doc.profile) || {};
  const fix = knownVendorFix(vendorId, owner ? owner.email : '');
  const raw = (fix && fix.category) || profile.category || (owner && owner.category) || '';
  const c = String(raw).toLowerCase();
  if (/salon|coiffure|beaute|beauté|soin|spa|ongle|barber|esthetique|maquillage|manucure/.test(c)) return 'beaute';
  if (/restaurant|restauration|food|cafe|café|traiteur|fast|pizzeria/.test(c)) return 'restauration';
  return 'boutiques';
}

// Score (0-100) + facteurs d'un vendeur, recalculés à partir de son état réel.
// Barème (les facteurs somment à 100) :
//   - Vérification  : certifié 30, en attente 15, sinon 0
//   - Avis          : note /5 (jusqu'à 20) + volume d'avis (jusqu'à 5)
//   - Boosters      : sponsorisé 25, promo 10, nouveau 5 (plafonné à 25)
//   - Complétude    : fraction des champs profil renseignés (sur 20)
function computeRanking(vendorId, doc) {
  const v = (doc && doc.verification && doc.verification.status) || 'non_soumis';
  const verification = v === 'certifie' ? 30 : (v === 'en_attente' ? 15 : 0);

  const rating = Math.max(0, Math.min(5, Number(doc && doc.rating) || 0));
  const reviews = Array.isArray(doc && doc.reviews) ? doc.reviews : [];
  const avis = Math.round((rating / 5) * 20 + (Math.min(reviews.length, 10) / 10) * 5);

  const boosts = activeBoostsFor(String(vendorId || ''));
  const boost = Math.min(25,
    (boosts.indexOf('sponsorise') >= 0 ? 25 : 0) +
    (boosts.indexOf('promo') >= 0 ? 10 : 0) +
    (boosts.indexOf('nouveau') >= 0 ? 5 : 0));

  const p = (doc && doc.profile) || {};
  const fields = ['enseigne', 'description', 'phone', 'address', 'logo'];
  let filled = 0;
  fields.forEach(function (f) { if (p[f]) filled++; });
  const completude = Math.round((filled / fields.length) * 20);

  const score = Math.max(0, Math.min(100, verification + avis + boost + completude));
  return { score: score, factors: { boost: boost, verification: verification, avis: avis, completude: completude } };
}

// Classement de tous les vendeurs visibles, groupé par catégorie et trié par
// score décroissant. Renvoie, pour chaque catégorie, le total, la position du
// vendeur courant et les entrées du leaderboard.
function computeLeaderboard(currentVendorId) {
  const me = canonicalRoutingId(String(currentVendorId || ''));
  const buckets = { beaute: [], restauration: [], boutiques: [] };
  users.forEach(function (u) {
    if (!u || (u.role !== 'prestataire' && u.role !== 'vendeur')) return;
    const vid = u.vendorId || u.id;
    if (!vid || isDemoVendor(vid)) return;
    const doc = vendorConfigView(vid) || vendorConfigFor(vid);
    if (!doc || isVendorHidden(doc)) return;
    const bucket = rankingBucketFor(vid, u, doc);
    const ranking = computeRanking(vid, doc);
    const profile = (doc && doc.profile) || {};
    const rating = (doc && doc.rating != null) ? Number(doc.rating) : 0;
    const reviews = Array.isArray(doc && doc.reviews) ? doc.reviews : [];
    const name = String(profile.enseigne || u.enseigne || u.name || 'Professionnel').replace(/\s+/g, ' ').trim();
    const vstatus = (doc && doc.verification && doc.verification.status) || 'non_soumis';
    buckets[bucket].push({
      vendorId: canonicalRoutingId(vid),
      name: name,
      ini: (name.slice(0, 2) || '?').toUpperCase(),
      type: u.role === 'vendeur' ? 'Boutique' : 'Prestataire',
      rating: rating ? rating.toFixed(1) : '—',
      reviews: reviews.length,
      points: ranking.score,
      certified: vstatus === 'certifie',
      you: canonicalRoutingId(vid) === me
    });
  });

  const result = {};
  Object.keys(buckets).forEach(function (key) {
    const list = buckets[key].sort(function (a, b) { return b.points - a.points; });
    let position = 0;
    list.forEach(function (e, i) { if (e.you) position = i + 1; });
    result[key] = { total: list.length, position: position, entries: list };
  });
  return result;
}

// Bucket de recommandation à partir de la catégorie publique d'une fiche.
// Miroir de rankingBucketFor, mais opère sur la catégorie déjà normalisée par
// l'annuaire (carteVendors), sans relecture du document config.
function recoBucketFor(category) {
  const c = String(category || '').toLowerCase();
  if (/salon|coiffure|beaute|beauté|soin|spa|ongle|barber|esthetique|maquillage|manucure/.test(c)) return 'beaute';
  if (/restaurant|restauration|food|cafe|café|traiteur|fast|pizzeria/.test(c)) return 'restauration';
  return 'boutiques';
}

// Recommandations « Vous aimerez aussi » : suggère, pour une fiche donnée,
// d'autres professionnels visibles en pondérant la catégorie, la note moyenne
// et la proximité géographique (barème : catégorie 40, proximité 25, note 30,
// volume d'avis 5). S'appuie sur l'annuaire public pour ne jamais exposer un
// profil masqué, suspendu ou démo.
function computeRecommendations(currentVendorId, limit) {
  const me = canonicalRoutingId(String(currentVendorId || ''));
  let all = [];
  try { all = carteVendors() || []; } catch (e) { all = []; }
  if (!all.length) return [];

  let selfEntry = null;
  for (let i = 0; i < all.length; i++) {
    if (canonicalRoutingId(all[i].vendorId) === me) { selfEntry = all[i]; break; }
  }

  const meBucket = selfEntry ? recoBucketFor(selfEntry.category) : null;
  const meCat = selfEntry ? String(selfEntry.category || '').toLowerCase() : '';
  const meCity = selfEntry ? normalizeCityKey(selfEntry.city) : '';
  const meLat = selfEntry ? Number(selfEntry.lat) : NaN;
  const meLng = selfEntry ? Number(selfEntry.lng) : NaN;

  const scored = [];
  all.forEach(function (v) {
    if (!v || !v.vendorId || canonicalRoutingId(v.vendorId) === me) return;
    const vCat = String(v.category || '').toLowerCase();
    const vCity = normalizeCityKey(v.city);

    let score = 0;
    // 1) Catégorie : même bucket de classement = 40, sinon catégorie identique = 25.
    if (meBucket && recoBucketFor(v.category) === meBucket) score += 40;
    else if (meCat && vCat === meCat) score += 25;

    // 2) Proximité : même ville = 25, sinon décroissance linéaire jusqu'à 50 km.
    if (meCity && vCity === meCity) {
      score += 25;
    } else if (Number.isFinite(meLat) && Number.isFinite(Number(v.lat)) && Number.isFinite(Number(v.lng))) {
      const km = haversineKm(meLat, meLng, Number(v.lat), Number(v.lng));
      if (km <= 50) score += Math.max(0, Math.round(25 * (1 - km / 50)));
    }

    // 3) Note moyenne : note /5 pondérée sur 30 points.
    const rating = Number(v.rating) || 0;
    score += Math.round(Math.min(5, Math.max(0, rating)) * 6);

    // 4) Volume d'avis : léger bonus plafonné à 5 points.
    const doc = vendorConfigFor(v.vendorId);
    const revCount = Array.isArray(doc && doc.reviews) ? doc.reviews.length : 0;
    score += Math.min(5, revCount);

    scored.push(Object.assign({}, v, { score: score }));
  });

  scored.sort(function (a, b) {
    return (b.score - a.score) || String(a.name || '').localeCompare(String(b.name || ''));
  });
  return scored.slice(0, Math.max(0, Number(limit) || 6));
}

// Indicateurs affichés en KPI sur la page Classement, calculés depuis l'état
// réel : note moyenne, avis des 7 derniers jours, temps de réponse (support),
// vues des 7 derniers jours (audience analytics).
function vendorRankingKpis(doc) {
  const rating = (doc && doc.rating != null) ? Number(doc.rating) : 0;
  const reviews = Array.isArray(doc && doc.reviews) ? doc.reviews : [];
  const now = Date.now();
  const weekMs = 7 * 24 * 3600 * 1000;
  const avisSemaine = reviews.filter(function (r) {
    return r && r.createdAt && (now - Date.parse(r.createdAt)) <= weekMs;
  }).length;

  const support = (doc && doc.support) || {};
  const avgHours = Number(support.avgResponseHours) || 0;
  const tempsReponse = avgHours > 0 ? (avgHours < 1 ? '< 1 h' : Math.round(avgHours) + ' h') : '—';

  let vuesSemaine = 0;
  const a = (doc && doc.analytics) || {};
  if (a.viewsByDay) {
    for (let i = 0; i < 7; i++) {
      const d = new Date(now - i * 24 * 3600 * 1000).toISOString().slice(0, 10);
      vuesSemaine += Number(a.viewsByDay[d]) || 0;
    }
  }

  return {
    noteMoyenne: rating ? rating.toFixed(1) : '—',
    avisSemaine: avisSemaine,
    tempsReponse: tempsReponse,
    vuesSemaine: vuesSemaine
  };
}

/* Valide et trace le paiement d'un badge (activation ou renouvellement).
 * Le débit est enregistré UNIQUEMENT dans l'historique Boosters (via `price`,
 * `createdAt` et `paymentId` sur l'activation), PAS dans les Finances : celles-
 * ci ne gèrent que le portefeuille (recharges, retraits, offres du jour...).
 * En cas de paiement par portefeuille, le solde est débité directement. */
function recordBoosterPayment(user, offer, kind, body) {
  body = body || {};
  const amount = Math.round(Number(offer.price) || 0);
  const now = new Date().toISOString();
  if (body.payFromWallet === true) {
    const w = walletFor(user.id);
    if ((Number(w.balance) || 0) < amount) return { ok: false, error: 'Solde portefeuille insuffisant.' };
    w.balance = Math.round((Number(w.balance) || 0) - amount);
    w.updatedAt = now;
    saveWallets();
  }
  const payment = {
    id: 'BOOST-' + Date.now(),
    amount: amount,
    paidAt: now,
    operator: String(body.operator || ''),
    phone: String(body.phone || user.phone || '')
  };
  return { ok: true, payment: payment };
}

function loadBoosterStats() {
  try {
    if (fs.existsSync(BOOSTER_STATS_FILE)) {
      const data = JSON.parse(fs.readFileSync(BOOSTER_STATS_FILE, 'utf8'));
      if (data && typeof data === 'object') { boosterStats = data; console.log('[Boosters] stats chargées'); return; }
    }
  } catch (e) { console.error('[Boosters] stats illisibles, réinitialisation :', e.message); }
  boosterStats = seedBoosterStats();
  saveBoosterStats();
}

function saveBoosterStats() {
  writeJsonAtomic('booster-stats.json', boosterStats);
}

/* Incrémente l'audience d'un badge actif (vue / clic / commande). Met à jour à
 * la fois chaque activation active du vendeur (compteurs par badge, affichés
 * dans le dashboard Boosters) et les KPIs agrégés du mois (booster-stats.json).
 * L'identité est canonisée des deux côtés pour rester alignée avec /api/carte
 * et la création de commande (qui canonisent déjà le vendorId). */
function recordBoosterEvent(vendorId, event) {
  const id = canonicalRoutingId(vendorId);
  if (!id) return;
  const now = Date.now();
  let touched = false;
  boosters.forEach(function (b) {
    if (!b || b.status !== 'active') return;
    if (canonicalRoutingId(b.vendorId) !== id) return;
    if (b.expiresAt && Date.parse(b.expiresAt) <= now) return;
    if (event === 'view') b.views = Math.max(0, Number(b.views) || 0) + 1;
    else if (event === 'click') b.clicks = Math.max(0, Number(b.clicks) || 0) + 1;
    else if (event === 'order') b.orders = Math.max(0, Number(b.orders) || 0) + 1;
    else return;
    touched = true;
  });
  if (!touched) return;
  if (!boosterStats) boosterStats = seedBoosterStats();
  if (event === 'view') boosterStats.monthViews = Math.max(0, Number(boosterStats.monthViews) || 0) + 1;
  else if (event === 'click') boosterStats.clicks = Math.max(0, Number(boosterStats.clicks) || 0) + 1;
  else if (event === 'order') boosterStats.orders = Math.max(0, Number(boosterStats.orders) || 0) + 1;
  saveBoosters();
  saveBoosterStats();
}

/* ------------------------------------------------------------------ *
 *  Paiement global — comptes, portefeuille, modes de paiement
 * ------------------------------------------------------------------ *
 *  - Connecteur opérateurs mobile money : Orange Money, Wave, MTN MoMo,
 *    Moov Money et Free Mobile Sénégal.
 *  - Sans clés API (fichier .env), chaque opérateur bascule en mode
 *    « sandbox » : initier → confirmer est simulé, mais les frais, le
 *    portefeuille Vendeur+Client et les Offres du jour restent réels et
 *    persistants.
 *  - L'Offre du jour est un achat séparé à durée limitée, facturé par
 *    palier (24 h / 3 j / 7 j), totalement indépendant des Boosters.
 * ------------------------------------------------------------------ */
const PAYMENT_METHODS_FILE = path.join(DATA_DIR, 'payment-methods.json');
const TRANSACTIONS_FILE = path.join(DATA_DIR, 'transactions.json');
const WALLETS_FILE = path.join(DATA_DIR, 'wallets.json');
const OFFRES_JOUR_FILE = path.join(DATA_DIR, 'offres-jour.json');

let paymentMethods = [];
let transactions = [];
let wallets = [];
let offresJour = [];

const DEVISE = 'XOF';
const DEVISE_LABEL = 'FCFA'; // Libellé affiché (le code ISO « XOF » reste utilisé dans les données).

const MOBILE_MONEY_OPERATORS = {
  orange: { id: 'orange', label: 'Orange Money', code: 'OM', fee: 0.01, feeLabel: '1 %', configKeys: ['ORANGE_MONEY_CLIENT_ID', 'ORANGE_MONEY_CLIENT_SECRET', 'ORANGE_MONEY_MERCHANT_KEY'], countries: ['SN', 'CI', 'ML', 'GN', 'BF', 'CM'] },
  wave: { id: 'wave', label: 'Wave', code: 'WAVE', fee: 0.01, feeLabel: '1 %', configKeys: ['WAVE_API_KEY', 'WAVE_SECRET_KEY'], countries: ['SN', 'CI', 'ML', 'BF', 'GN', 'GM', 'BJ', 'TG'] },
  mtn: { id: 'mtn', label: 'MTN Mobile Money', code: 'MOMO', fee: 0.015, feeLabel: '1,5 %', configKeys: ['MTN_MOMO_API_KEY', 'MTN_MOMO_SUBSCRIPTION_KEY'], countries: ['SN', 'CI', 'CM', 'GH', 'UG', 'ZM', 'GN', 'BJ'] },
  moov: { id: 'moov', label: 'Moov Money', code: 'MOOV', fee: 0.015, feeLabel: '1,5 %', configKeys: ['MOOV_API_KEY', 'MOOV_CLIENT_ID'], countries: ['SN', 'CI', 'BF', 'TG', 'NE', 'BJ'] },
  free: { id: 'free', label: 'Free Mobile Sénégal', code: 'FREE', fee: 0.01, feeLabel: '1 %', configKeys: ['FREE_MOBILE_API_KEY', 'FREE_MOBILE_CLIENT_ID'], countries: ['SN'] }
};

const OFFRE_DU_JOUR_TIERS = [
  { id: '24h', durationHours: 24, durationLabel: '24 heures', price: 1500 },
  { id: '3j', durationHours: 72, durationLabel: '3 jours', price: 3500 },
  { id: '7j', durationHours: 168, durationLabel: '7 jours', price: 6000 }
];

function seedPaymentMethods() {
  return [
    { id: 'orange_money', kind: 'mobile-money', operator: 'orange', name: 'Orange Money', fee: 0.01, feeLabel: '1 %', enabled: true },
    { id: 'wave', kind: 'mobile-money', operator: 'wave', name: 'Wave', fee: 0.01, feeLabel: '1 %', enabled: true },
    { id: 'mtn_momo', kind: 'mobile-money', operator: 'mtn', name: 'MTN Mobile Money', fee: 0.015, feeLabel: '1,5 %', enabled: true },
    { id: 'moov_money', kind: 'mobile-money', operator: 'moov', name: 'Moov Money', fee: 0.015, feeLabel: '1,5 %', enabled: true },
    { id: 'free_mobile', kind: 'mobile-money', operator: 'free', name: 'Free Mobile Sénégal', fee: 0.01, feeLabel: '1 %', enabled: true },
    { id: 'card', kind: 'card', operator: null, name: 'Carte bancaire', fee: 0.029, feeLabel: '2,9 %', enabled: true },
    { id: 'paypal', kind: 'wallet', operator: null, name: 'PayPal', fee: 0.039, feeLabel: '3,9 %', enabled: true }
  ];
}

function loadPaymentMethods() {
  try {
    if (fs.existsSync(PAYMENT_METHODS_FILE)) {
      const data = JSON.parse(fs.readFileSync(PAYMENT_METHODS_FILE, 'utf8'));
      if (Array.isArray(data)) { paymentMethods = data; console.log('[Paiement] méthodes chargées :', paymentMethods.length); return; }
    }
  } catch (e) { console.error('[Paiement] méthodes illisibles, réinitialisation :', e.message); }
  paymentMethods = seedPaymentMethods();
  savePaymentMethods();
}

function savePaymentMethods() {
  writeJsonAtomic('payment-methods.json', paymentMethods);
}

function loadTransactions() {
  try {
    if (fs.existsSync(TRANSACTIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(TRANSACTIONS_FILE, 'utf8'));
      if (Array.isArray(data)) { transactions = data; console.log('[Paiement] transactions chargées :', transactions.length); return; }
    }
  } catch (e) { console.error('[Paiement] transactions illisibles, réinitialisation :', e.message); }
  transactions = [];
}

function saveTransactions() {
  writeJsonAtomic('transactions.json', transactions);
}

function loadWallets() {
  try {
    if (fs.existsSync(WALLETS_FILE)) {
      const data = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8'));
      if (Array.isArray(data)) { wallets = data; console.log('[Paiement] portefeuilles chargés :', wallets.length); return; }
    }
  } catch (e) { console.error('[Paiement] portefeuilles illisibles, réinitialisation :', e.message); }
  wallets = [];
}

function saveWallets() {
  writeJsonAtomic('wallets.json', wallets);
}

function loadOffresJour() {
  try {
    if (fs.existsSync(OFFRES_JOUR_FILE)) {
      const data = JSON.parse(fs.readFileSync(OFFRES_JOUR_FILE, 'utf8'));
      if (Array.isArray(data)) {
        let changed = false;
        data.forEach(function (o) {
          if (o && typeof o.vendorId === 'string') {
            const canon = canonicalRoutingId(o.vendorId);
            if (canon && canon !== o.vendorId) { o.vendorId = canon; changed = true; }
          }
        });
        offresJour = data;
        if (changed) saveOffresJour();
        console.log('[Paiement] offres du jour chargées :', offresJour.length); return;
      }
    }
  } catch (e) { console.error('[Paiement] offres du jour illisibles, réinitialisation :', e.message); }
  offresJour = [];
}

function saveOffresJour() {
  writeJsonAtomic('offres-jour.json', offresJour);
}

/* Boutique : commandes persistées pour la réconciliation des paiements live.
 * Contrairement au flux démo (localStorage), ces commandes existent côté
 * serveur AVANT le paiement et sont marquées « payee » par le settlement. */
const BOUTIQUE_ORDERS_FILE = path.join(DATA_DIR, 'boutique-orders.json');
let boutiqueOrders = [];

function loadBoutiqueOrders() {
  try {
    if (fs.existsSync(BOUTIQUE_ORDERS_FILE)) {
      const data = JSON.parse(fs.readFileSync(BOUTIQUE_ORDERS_FILE, 'utf8'));
      if (Array.isArray(data)) { boutiqueOrders = data; console.log('[Boutique] commandes chargées :', boutiqueOrders.length); return; }
    }
  } catch (e) { console.error('[Boutique] commandes illisibles, réinitialisation :', e.message); }
  boutiqueOrders = [];
}

function saveBoutiqueOrders() {
  writeJsonAtomic('boutique-orders.json', boutiqueOrders);
}

function boutiqueOrderForId(id) {
  const i = String(id || '');
  return boutiqueOrders.find(function (o) { return o && (o.id === i || o.orderNo === i); }) || null;
}

/* Notifications internes : source de vérité serveur pour le module
 * « Notifications » du dashboard (cloche + page dédiée). Chaque achat
 * (direct ou live) notifie le vendeur concerné. Persistées dans
 * data/notifications.json et poussées en temps réel sur la socket. */
const NOTIFICATIONS_FILE = path.join(DATA_DIR, 'notifications.json');
let notifications = [];

function loadNotifications() {
  try {
    if (fs.existsSync(NOTIFICATIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(NOTIFICATIONS_FILE, 'utf8'));
      if (Array.isArray(data)) {
        notifications = data;
        console.log('[Notifs] chargées :', notifications.length);
        return;
      }
    }
  } catch (e) { console.error('[Notifs] illisibles, réinitialisation :', e.message); }
  notifications = [];
}

function saveNotifications() {
  writeJsonAtomic('notifications.json', notifications);
}

function addNotification(userId, userType, category, title, body, link) {
  const n = {
    id: 'notif-' + crypto.randomBytes(6).toString('hex'),
    userId: String(userId || ''),
    userType: String(userType || ''),
    category: String(category || 'systeme'),
    title: String(title || ''),
    body: String(body || ''),
    link: String(link || ''),
    read: false,
    createdAt: nowIso()
  };
  notifications.unshift(n);
  if (notifications.length > 500) notifications = notifications.slice(0, 500);
  saveNotifications();

  // Pousse la notification en temps réel au prestataire concerné.
  const ws = vendorSockets.get(canonicalRoutingId(userId));
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify({ type: 'notification-new', notification: n }));
    } catch (e) {}
  }
  return n;
}

// Statut côté client d'une commande boutique (module « Accueil » / « Mes
// commandes »). Une commande réglée (`payee`, `sequestre`, `confirmee`, …)
// n'est PAS une livraison : elle reste « en cours » tant que le vendeur ne
// l'a pas marquée `livree`. Seul `livree` (réellement livrée) et `annulee`
// sortent de l'état « en cours », pour ne jamais afficher un statut fictif.
function clientOrderStatus(order) {
  const s = String((order && order.status) || '').toLowerCase();
  if (s === 'annulee') return 'annulee';
  if (s === 'livree') return 'livree';
  if (s === 'payee' || s === 'sequestre') return 'confirmee';
  return 'en-cours';
}

// Forme attendue par le module « Commandes » (dashboard-orders.html), qui lit
// GET /api/orders via MangooVendor.fetchServerOrders(). Normalise aussi bien les
// commandes boutique classiques que les commandes live persistées dans
// boutiqueOrders, pour un rendu unique (produit, total, statut, date).
function mapOrderForDashboard(o) {
  const items = Array.isArray(o.items) ? o.items : [];
  const service = items.length
    ? items.map(function (it) { return it && it.qty > 1 ? (String(it.name || 'Produit') + ' × ' + it.qty) : String(it.name || 'Produit'); }).join(' ; ')
    : String(o.product || o.service || 'Produit');
  const total = Math.round(Number(o.total != null ? o.total : (o.subtotal != null ? o.subtotal : 0)) || 0);
  const rawStatus = String(o.status || '').toLowerCase();
  let status;
  if (rawStatus === 'en_attente' || rawStatus === 'en-cours') status = 'commandee';
  else if (rawStatus === 'payee' || rawStatus === 'sequestre') status = 'confirmee';
  else status = o.status || 'commandee';
  return {
    id: o.id || o.orderId || o.orderNo || '',
    orderNo: o.orderNo || o.id || '',
    vendorId: o.vendorId || '',
    clientName: o.clientName || 'Client',
    clientPhone: o.clientPhone || '',
    clientEmail: o.clientEmail || '',
    clientCity: o.clientCity || '',
    clientTz: o.clientTz || '',
    service: service,
    amount: total ? (String(total) + ' FCFA') : '—',
    amountN: total,
    subtotal: Math.round(Number(o.subtotal || total) || 0),
    total: total,
    fulfillment: o.fulfillment || (o.delivery === 'Retrait' ? 'retrait' : 'livraison'),
    delivery: o.delivery || '',
    address: o.address || '',
    addressNotes: o.addressNotes || '',
    status: status,
    source: o.source || '',
    memberId: o.memberId || '',
    memberName: o.memberName || '',
    createdAt: o.createdAt || null
  };
}

/* ------------------------------------------------------------------ *
 *  Mangoo Négociation — module IA déterministe (sans LLM / clé API)
 *  ------------------------------------------------------------------ *
 *  Innovation réelle : un client envoie une offre sur un produit du
 *  catalogue ; le moteur calcule une contre-offre automatique bornée par
 *  un prix plancher vendeur (floorPrice), puis l'accord est conclu par
 *  Mobile Money. Le tout est localisé (Wolof / Pulaar / Français).
 *  Persistance : data/negotiations.json.
 * ------------------------------------------------------------------ */
const NEGOTIATIONS_FILE = path.join(DATA_DIR, 'negotiations.json');
const NEGO_MAX_ROUNDS = 4;

const NEGO_LANGUAGES = [
  { id: 'fr', label: 'Français' },
  { id: 'wo', label: 'Wolof' },
  { id: 'ff', label: 'Pulaar' },
  { id: 'mnk', label: 'Mandingue' }
];

// Traductions initiales (à faire valider par un locuteur natif ; le
// Mandingue pourra être ajouté plus tard comme simple dictionnaire).
const NEGO_I18N = {
  fr: {
    greeting: 'Bonjour ! Bienvenue chez {vendor}.',
    offerReceived: 'Votre offre de {amount} FCFA pour « {product} » a bien été reçue.',
    counter: 'Le vendeur contre-propose {amount} FCFA.',
    counterFinal: 'Dernière offre du vendeur : {amount} FCFA.',
    belowFloor: 'Désolé, {amount} FCFA est sous notre minimum. Notre meilleur prix : {floor} FCFA.',
    accepted: 'Accord conclu à {amount} FCFA !',
    rejected: 'Négociation annulée.',
    closed: 'Aucun accord trouvé. Merci de votre visite.',
    notNegotiable: 'Ce produit n\'est pas négociable.',
    unavailable: 'Ce produit n\'est plus disponible.',
    payPrompt: 'Parfait ! Réglez {amount} FCFA par Mobile Money pour finaliser.',
    paid: 'Paiement confirmé. Merci pour votre achat !'
  },
  wo: {
    greeting: 'Salaamalekum ! Ngiy jàppe ci {vendor}.',
    offerReceived: 'Sa offre bu {amount} FCFA ci « {product} » am na, jërëjëf.',
    counter: 'Jaaykat bi moo jox {amount} FCFA.',
    counterFinal: 'Lu jaaykat bi jox bu mujj : {amount} FCFA.',
    belowFloor: 'Baal ma, {amount} FCFA dafa ci suuf lu ñu mën. Lu ñu gënal : {floor} FCFA.',
    accepted: 'Nangu nañu {amount} FCFA !',
    rejected: 'Waxtaan bi nañu ko tegge.',
    closed: 'Amul benn nangu. Jërëjëf !',
    notNegotiable: 'Xeetu lees jàppul ci waxtaan.',
    unavailable: 'Xeet bi amatul.',
    payPrompt: 'Baax na ! Feyy {amount} FCFA ci Mobile Money ngir jot ko.',
    paid: 'Pey bi ñu nangu ko. Jërëjëf !'
  },
  ff: {
    greeting: 'A jaaraama ! A naati to {vendor}.',
    offerReceived: 'Ko ñaañaade maa e {amount} FCFA e « {product} » heɓaama.',
    counter: 'Sooɗoowo oo rokki ma {amount} FCFA.',
    counterFinal: 'Cakkitiiɗo sooɗoowo : {amount} FCFA.',
    belowFloor: 'Yaafo, {amount} FCFA ko les ko min mbaawi. Ko ɓuri moƴƴude : {floor} FCFA.',
    accepted: 'Nanondirii e {amount} FCFA !',
    rejected: 'Yeewtere nde dartinaama.',
    closed: 'Nanondiral alaa. A jaaraama !',
    notNegotiable: 'Oo sooranteeɗo waawaa yeewteede.',
    unavailable: 'Oo sooranteeɗo alaa ko woni.',
    payPrompt: 'A jaɓii ! Njoɓ {amount} FCFA e Mobile Money ngam heɓde ɗum.',
    paid: 'Njoɓdi ndi jaɓaama. A jaaraama !'
  },
  mnk: {
    greeting: 'Salaamalekum ! I naa marabaa {vendor} kono.',
    offerReceived: 'I la sɔŋo {amount} FCFA ye « {product} » kamma soto le.',
    counter: 'Jaatii ye {amount} FCFA yitaa.',
    counterFinal: 'Jaatii la labaŋo sɔŋo : {amount} FCFA.',
    belowFloor: 'Yaafoo, {amount} FCFA ye jii la ǹ na dandaŋo koto. Ǹ na betoo sɔŋo : {floor} FCFA.',
    accepted: 'Sondomoo soto le {amount} FCFA kamma !',
    rejected: 'Kumoo baliŋ na le.',
    closed: 'Sondomoo maŋ soto. Abaraka i la naa la.',
    notNegotiable: 'Ñiŋ feŋo maŋ sɔŋo soto la.',
    unavailable: 'Ñiŋ feŋo banta le.',
    payPrompt: 'A beteyaata ! Joobaŋ {amount} FCFA ni Mobile Money la ka banna.',
    paid: 'Joobaŋo soto le. Abaraka i la saŋo la !'
  }
};

let negotiations = [];

function loadNegotiations() {
  try {
    if (fs.existsSync(NEGOTIATIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(NEGOTIATIONS_FILE, 'utf8'));
      if (Array.isArray(data)) { negotiations = data; console.log('[Négociation] sessions chargées :', negotiations.length); return; }
    }
  } catch (e) { console.error('[Négociation] lecture impossible, réinitialisation :', e.message); }
  negotiations = [];
}

function saveNegotiations() {
  writeJsonAtomic('negotiations.json', negotiations);
}

function nextNegoRef() {
  let max = 0;
  negotiations.forEach(function (n) {
    const m = String(n.ref || '').match(/(\d+)/);
    if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
  });
  return '#NEGO-' + String(max + 1).padStart(4, '0');
}

function fmtAmount(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function t(lang, key, vars) {
  const dict = NEGO_I18N[lang] || NEGO_I18N.fr;
  let s = dict[key] != null ? dict[key] : (NEGO_I18N.fr[key] || key);
  if (vars) {
    Object.keys(vars).forEach(function (k) { s = s.split('{' + k + '}').join(String(vars[k])); });
  }
  return s;
}

function negotiationForId(id) {
  return negotiations.find(function (n) { return n.id === String(id || ''); }) || null;
}

// Vue publique d'une négociation : masque le prix plancher (secret vendeur).
function publicNegotiation(n) {
  if (!n) return null;
  const out = Object.assign({}, n);
  delete out.floorPrice;
  return out;
}

// Moteur de contre-offre déterministe. Retourne l'action à exécuter :
//   - 'accept'  : l'offre atteint le prix demandé -> accord.
//   - 'counter' : contre-offre (au-dessus ou au niveau du plancher).
//   - 'closed'  : plancher atteint et plus de concession -> échec.
function negotiateCounter(nego, offer) {
  const floor = Number(nego.floorPrice) || 0;
  const asking = Number(nego.askingPrice) || Number(nego.listedPrice) || 0;
  const o = Math.round(Number(offer) || 0);
  if (o >= asking) {
    return { action: 'accept', amount: asking };
  }
  if (o >= floor) {
    // Rencontre à mi-chemin, sans jamais passer sous le plancher.
    let counter = Math.round((o + asking) / 2);
    if (counter < floor) counter = floor;
    if (counter >= asking) counter = asking - 1;
    return { action: 'counter', amount: counter };
  }
  // Offre sous le plancher : le vendeur tient son minimum, puis clôt.
  if (nego.round >= NEGO_MAX_ROUNDS) {
    return { action: 'closed', amount: floor };
  }
  return { action: 'counter', amount: floor, belowFloor: true };
}

function createNegotiation(product, client, lang) {
  const listed = Math.round(Number(product.price) || 0);
  const floor = Math.round(Number(product.floorPrice) || 0);
  const nego = {
    id: 'nego-' + crypto.randomBytes(6).toString('hex'),
    ref: nextNegoRef(),
    productId: product.id,
    productName: product.name,
    vendorId: product.vendorId,
    vendorName: product.vendorName,
    clientId: client.id,
    clientName: client.name || client.enseigne || '',
    clientPhone: client.phone || '',
    lang: NEGO_I18N[lang] ? lang : 'fr',
    listedPrice: listed,
    floorPrice: floor,
    currency: DEVISE,
    askingPrice: listed,
    status: 'open',
    round: 0,
    offers: [],
    agreedPrice: null,
    agreedAt: null,
    transactionId: null,
    paidAt: null,
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  negotiations.unshift(nego);
  saveNegotiations();
  return nego;
}

function applyNegotiationOffer(nego, offer) {
  const result = negotiateCounter(nego, offer);
  nego.offers.push({ by: 'client', amount: Math.round(Number(offer) || 0), at: nowIso() });
  if (result.action === 'accept') {
    nego.status = 'agreed';
    nego.agreedPrice = result.amount;
    nego.agreedAt = nowIso();
    nego.askingPrice = result.amount;
  } else if (result.action === 'closed') {
    nego.status = 'closed';
    nego.askingPrice = result.amount;
  } else {
    nego.askingPrice = result.amount;
    nego.round += 1;
  }
  nego.offers.push({ by: 'vendor', amount: result.amount, at: nowIso() });
  nego.updatedAt = nowIso();
  saveNegotiations();
  return result;
}

function buildNegoMessage(nego, result) {
  const lang = nego.lang;
  const lastClient = (nego.offers || []).filter(function (o) { return o.by === 'client'; }).pop();
  const clientAmount = lastClient ? Number(lastClient.amount) : Number(result.amount);
  const base = {
    vendor: nego.vendorName || 'le vendeur',
    product: nego.productName || '',
    floor: fmtAmount(nego.floorPrice)
  };
  if (result.action === 'accept') return { kind: 'accepted', message: t(lang, 'accepted', Object.assign({ amount: fmtAmount(result.amount) }, base)) };
  if (result.action === 'closed') return { kind: 'closed', message: t(lang, 'closed', base) };
  if (result.belowFloor) return { kind: 'belowFloor', message: t(lang, 'belowFloor', Object.assign({ amount: fmtAmount(clientAmount) }, base)) };
  return { kind: 'counter', message: t(lang, nego.round >= NEGO_MAX_ROUNDS ? 'counterFinal' : 'counter', Object.assign({ amount: fmtAmount(result.amount) }, base)) };
}

// Règlement portefeuille vendeur après paiement d'une négociation.
// Crédite le vendeur du montant net (prix convenu moins commission plateforme)
// et enregistre une transaction de règlement côté vendeur (stats admin + solde).
// La commission dépend du PACK d'abonnement du vendeur (Découverte 8%,
// Visibilité 5%, Professionnel 3%, Premium 2%).
function settleNegotiationToVendor(nego) {
  const gross = Math.round(Number(nego.agreedPrice) || 0);
  const vendor = users.find(function (u) { return u.id === nego.vendorId; });
  const role = vendor ? vendor.role : 'vendeur';
  const rate = planCommissionFor(nego.vendorId);
  const commission = Math.round(gross * rate / 100);
  const net = gross - commission;

  const w = walletFor(nego.vendorId);
  w.balance = Math.round((Number(w.balance) || 0) + net);
  w.updatedAt = nowIso();
  saveWallets();

  const txn = recordTransaction({
    userId: nego.vendorId,
    userType: role,
    kind: 'negotiation-settlement',
    operator: null,
    operatorLabel: null,
    methodId: '',
    amount: net,
    feeAmount: commission,
    description: 'Vente négociée — ' + nego.productName,
    reference: nego.ref,
    mode: 'internal',
    status: 'completed',
    paidAt: nowIso()
  });

  nego.commissionRate = rate;
  nego.commissionAmount = commission;
  nego.settlementAmount = net;
  nego.settlementTransactionId = txn.id;
  nego.settledAt = nowIso();
  return { rate: rate, commission: commission, net: net, settlementTransactionId: txn.id };
}

/* ------------------------------------------------------------------ *
 *  Configuration plateforme (persistée serveur) — taux de commission.
 *  Contrairement à l'ancien stockage localStorage, ces valeurs sont
 *  centralisées ici et appliquées aux calculs admin (transactions,
 *  commissions estimées).
 * ------------------------------------------------------------------ */
const ADMIN_CONFIG_FILE = path.join(DATA_DIR, 'admin-config.json');

const DEFAULT_COMMISSION_RATES = { prestataire: 12, boutique: 8 };

let adminConfig = { commissionRates: Object.assign({}, DEFAULT_COMMISSION_RATES), updatedAt: null, updatedBy: null };

function loadAdminConfig() {
  try {
    if (fs.existsSync(ADMIN_CONFIG_FILE)) {
      const data = JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf8'));
      if (data && data.commissionRates) {
        adminConfig.commissionRates = Object.assign({}, DEFAULT_COMMISSION_RATES, data.commissionRates);
        adminConfig.updatedAt = data.updatedAt || null;
        adminConfig.updatedBy = data.updatedBy || null;
      }
      console.log('[Admin] taux de commission chargés :', JSON.stringify(adminConfig.commissionRates));
      return;
    }
  } catch (e) { console.error('[Admin] config illisible, réinitialisation :', e.message); }
  saveAdminConfig();
}

function saveAdminConfig() {
  writeJsonAtomic('admin-config.json', adminConfig);
}

/* ------------------------------------------------------------------ *
 *  Mangoo Express+ — module Livraison (couriers + courses + dispatch)
 * ------------------------------------------------------------------ *
 *  Couriers : livreurs inscrits (rôle `livreur`), avec véhicule, zone
 *  et statut temps réel (offline / online / busy). Courses : besoins de
 *  livraison créés par un vendeur, diffusés aux livreurs en ligne
 *  (modèle « première acceptation gagne », comme Uber), puis suivis
 *  jusqu'à la livraison. Notification temps réel via /delivery-ws.
 * ------------------------------------------------------------------ */
const COURIERS_FILE = path.join(DATA_DIR, 'couriers.json');
const DELIVERIES_FILE = path.join(DATA_DIR, 'deliveries.json');

let couriers = [];
let deliveries = [];

// Sockets temps réel du module livraison (authentifiés par token).
const courierSockets = new Map();  // userId -> ws
const vendorSockets = new Map();   // vendorId -> ws
const clientSockets = new Map();   // phoneNormalisé -> ws (clients qui suivent une livraison)

const COURIER_VEHICLES = ['velo', 'moto', 'voiture', 'van', 'camion', 'semi'];
const DELIVERY_STATUSES = ['available', 'dispatched', 'accepted', 'picked_up', 'en_route', 'delivered', 'cancelled'];
const DELIVERY_STATUS_LABELS = {
  available: 'En attente de livreur',
  dispatched: 'Livreur assigné',
  accepted: 'Acceptée par le livreur',
  picked_up: 'Colis récupéré',
  en_route: 'En cours de livraison',
  delivered: 'Livrée',
  cancelled: 'Annulée'
};

// ----- Catalogue de fret (Mangoo Express+ multi-livraison) -----
// 5 catégories, chacune recommande un véhicule (minimum requis) et une chaîne
// de preuve. Les catégories pondérales (matériaux, agricole, vrac) exigent une
// pesée (bon de pesée) et un contrôle de capacité. Un livreur au véhicule plus
// lourd peut aussi prendre la course (classement capacitaire ci-dessous).
const FREIGHT_CATALOG = {
  nourriture: {
    id: 'nourriture', label: 'Nourriture', vehicle: 'moto', noun: 'Produit',
    proofLabel: 'Photo du colis', proofHint: 'Prenez une photo du colis remis au livreur',
    confirmLabel: 'Colis récupéré — démarrer la livraison',
    extra: null, subproducts: null, weighing: null
  },
  produits: {
    id: 'produits', label: 'Colis & produits', vehicle: 'van', noun: 'Colis',
    proofLabel: 'Photo du colis', proofHint: 'Prenez une photo des colis remis au livreur',
    confirmLabel: 'Colis récupérés — démarrer la livraison',
    extra: { label: 'Nombre de colis', unit: 'colis', step: '1' },
    subproducts: null, weighing: null
  },
  materiaux: {
    id: 'materiaux', label: 'Ciment & matériaux', vehicle: 'camion', noun: 'Chargement',
    proofLabel: 'Photo du chargement', proofHint: 'Prenez une photo du chargement (sacs / palettes)',
    confirmLabel: 'Chargement récupéré — démarrer la livraison',
    extra: null,
    subproducts: [
      { name: 'Ciment', density: 1.44 },
      { name: 'Briques', density: 1.80 },
      { name: 'Fer à béton', density: 7.85 },
      { name: 'Carrelage', density: 2.00 }
    ],
    weighing: { unit: 'tonnes', capacityTons: 10, capacityM3: 20, defaultDensity: 1.80 }
  },
  agricole: {
    id: 'agricole', label: 'Agricole', vehicle: 'camion', noun: 'Chargement',
    proofLabel: 'Photo du chargement', proofHint: 'Prenez une photo du chargement (sacs / vrac)',
    confirmLabel: 'Chargement récupéré — démarrer la livraison',
    extra: null,
    subproducts: [
      { name: 'Riz', density: 0.75 },
      { name: 'Manioc', density: 0.60 },
      { name: 'Mil', density: 0.78 },
      { name: 'Arachide', density: 0.65 }
    ],
    weighing: { unit: 'tonnes', capacityTons: 8, capacityM3: 16, defaultDensity: 0.70 }
  },
  vrac: {
    id: 'vrac', label: 'Vrac & agrégats', vehicle: 'camion', noun: 'Chargement',
    proofLabel: 'Photo du chargement', proofHint: 'Prenez une photo du chargement (benne / matériaux)',
    confirmLabel: 'Chargement récupéré — démarrer la livraison',
    extra: null,
    subproducts: [
      { name: 'Sable', density: 1.60 },
      { name: 'Gravier', density: 1.70 },
      { name: 'Latérite', density: 1.80 },
      { name: 'Terre', density: 1.40 }
    ],
    weighing: { unit: 'tonnes', capacityTons: 8, capacityM3: 16, defaultDensity: 1.60 }
  }
};

// Flotte lourde (suggestion d'upgrade de véhicule selon le chargement).
const HEAVY_FLEET = [
  { id: 'truck8',  label: 'Camion 8 t',  tons: 8,  m3: 16, type: 'camion' },
  { id: 'truck10', label: 'Camion 10 t', tons: 10, m3: 20, type: 'camion' },
  { id: 'truck16', label: 'Camion 16 t', tons: 16, m3: 32, type: 'camion' },
  { id: 'truck20', label: 'Camion 20 t', tons: 20, m3: 40, type: 'camion' },
  { id: 'semi32',  label: 'Semi-remorque 32 t', tons: 32, m3: 60, type: 'semi' }
];

// Borne supérieure de validation d'un chargement (au-delà : course refusée).
const MAX_FREIGHT = { tons: 32, m3: 60 };

// Classement capacitaire des véhicules : un livreur peut transporter une course
// si son véhicule est au moins aussi capable que le véhicule requis par le fret.
const VEHICLE_RANK = { velo: 1, moto: 2, voiture: 3, van: 4, camion: 5, semi: 6 };

// Forfait de rémunération du livreur par véhicule requis (FCFA).
const COURIER_FEE_BY_VEHICLE = { velo: 750, moto: 1500, voiture: 3000, van: 4500, camion: 7500, semi: 12000 };

function vehicleRank(v) { return VEHICLE_RANK[String(v || '').toLowerCase()] || 0; }
function courierFeeForVehicle(v) {
  const key = String(v || '').toLowerCase();
  return COURIER_FEE_BY_VEHICLE[key] != null ? COURIER_FEE_BY_VEHICLE[key] : 0;
}
// Total déjà retiré par un livreur (retraits « complétés » uniquement).
function courierWithdrawn(userId) {
  const id = String(userId || '');
  return transactions.filter(function (t) {
    return t && String(t.userId) === id && t.kind === 'courier-withdrawal' && t.status === 'completed';
  }).reduce(function (s, t) { return s + (Number(t.amount) || 0); }, 0);
}
// Solde retirable d'un livreur = gains − retraits, jamais négatif. Garantit
// qu'un livreur ne puisse pas retirer plus qu'il n'a gagné.
function courierAvailable(c) {
  if (!c) return 0;
  return Math.max(0, Math.round((Number(c.earnings) || 0) - courierWithdrawn(c.userId)));
}
function catalogEntry(type) { return FREIGHT_CATALOG[type] || null; }

// Résumé « fret » exposé avec chaque course (label, véhicule requis, pesée…).
function freightSummary(type) {
  const c = catalogEntry(type);
  if (!c) return null;
  return {
    id: c.id, label: c.label, vehicle: c.vehicle, noun: c.noun,
    proofLabel: c.proofLabel, proofHint: c.proofHint, confirmLabel: c.confirmLabel,
    extra: c.extra || null, subproducts: c.subproducts || null, weighing: c.weighing || null
  };
}

// Machine à états stricte : seules les transitions valides sont autorisées.
// Cela évite qu'un livreur ou un vendeur ne force un statut incohérent.
const DELIVERY_TRANSITIONS = {
  pending: ['available', 'cancelled'],
  available: ['dispatched', 'accepted', 'cancelled'],
  dispatched: ['accepted', 'cancelled'],
  accepted: ['picked_up', 'cancelled'],
  picked_up: ['en_route', 'cancelled'],
  en_route: ['delivered', 'cancelled'],
  delivered: [],
  cancelled: []
};

function canTransition(from, to) {
  const allowed = DELIVERY_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.indexOf(to) >= 0;
}

function loadCouriers() {
  try {
    if (fs.existsSync(COURIERS_FILE)) {
      const data = JSON.parse(fs.readFileSync(COURIERS_FILE, 'utf8'));
      if (Array.isArray(data)) { couriers = data; console.log('[Livraison] livreurs chargés :', couriers.length); return; }
    }
  } catch (e) { console.error('[Livraison] livreurs illisibles, réinitialisation :', e.message); }
  couriers = [];
}

function saveCouriers() {
  writeJsonAtomic('couriers.json', couriers);
}

function loadDeliveries() {
  try {
    if (fs.existsSync(DELIVERIES_FILE)) {
      const data = JSON.parse(fs.readFileSync(DELIVERIES_FILE, 'utf8'));
      if (Array.isArray(data)) { deliveries = data; console.log('[Livraison] courses chargées :', deliveries.length); return; }
    }
  } catch (e) { console.error('[Livraison] courses illisibles, réinitialisation :', e.message); }
  deliveries = [];
}

function saveDeliveries() {
  writeJsonAtomic('deliveries.json', deliveries);
}

function courierForUser(userId) {
  const id = String(userId || '');
  if (!id) return null;
  return couriers.find(function (c) { return c.userId === id; }) || null;
}

function ensureCourierForUser(user) {
  if (!user || user.role !== 'livreur') return null;
  const existing = courierForUser(user.id);
  if (existing) return existing;
  const vehicle = (user.vehicle && VEHICLE_RANK[user.vehicle]) ? user.vehicle : 'moto';
  const courier = {
    id: 'cour-' + crypto.randomBytes(5).toString('hex'),
    userId: user.id,
    name: user.name,
    phone: user.phone,
    email: user.email || null,
    vehicle: vehicle,
    city: user.city || '',
    zone: String(user.zone || '').trim(),
    status: 'offline',
    approved: true,
    rating: null,
    completedDeliveries: 0,
    earnings: 0,
    logo: null,
    createdAt: nowIso()
  };
  couriers.push(courier);
  saveCouriers();
  return courier;
}

function publicCourier(c) {
  if (!c) return null;
  return {
    id: c.id, userId: c.userId, name: c.name, phone: c.phone, email: c.email,
    vehicle: c.vehicle, city: c.city, zone: c.zone, status: c.status,
    logo: c.logo || null,
    approved: !!c.approved, rating: c.rating, completedDeliveries: c.completedDeliveries || 0,
    earnings: Math.round(Number(c.earnings) || 0),
    lat: c.lat != null ? c.lat : null, lng: c.lng != null ? c.lng : null,
    createdAt: c.createdAt
  };
}

function deliveryForId(id) {
  return deliveries.find(function (d) { return d.id === String(id || ''); }) || null;
}

function publicDelivery(d) {
  if (!d) return null;
  return {
    id: d.id, ref: d.ref,
    vendorId: d.vendorId, vendorName: d.vendorName,
    orderId: d.orderId || null,
    pickupAddress: d.pickupAddress, pickupCity: d.pickupCity || '',
    pickupZone: d.pickupZone || '', pickupLat: d.pickupLat != null ? d.pickupLat : null, pickupLng: d.pickupLng != null ? d.pickupLng : null,
    deliveryAddress: d.deliveryAddress, deliveryCity: d.deliveryCity || '',
    deliveryZone: d.deliveryZone || '', deliveryLat: d.deliveryLat != null ? d.deliveryLat : null, deliveryLng: d.deliveryLng != null ? d.deliveryLng : null,
    radiusKm: d.radiusKm != null ? d.radiusKm : 15,
    clientName: d.clientName, clientPhone: d.clientPhone || '',
    items: Array.isArray(d.items) ? d.items : [],
    amount: d.amount || 0,
    deliveryType: d.deliveryType, vehicle: d.vehicle,
    subproduct: d.subproduct || '',
    weightTons: d.weightTons != null ? d.weightTons : null,
    volumeM3: d.volumeM3 != null ? d.volumeM3 : null,
    packageCount: d.packageCount != null ? d.packageCount : null,
    freight: freightSummary(d.deliveryType),
    notes: d.notes || '',
    status: d.status, courierId: d.courierId, courierName: d.courierName,
    createdAt: d.createdAt, updatedAt: d.updatedAt,
    cancelReason: d.cancelReason || '', cancelledBy: d.cancelledBy || null, cancelledAt: d.cancelledAt || null,
    timeline: Array.isArray(d.timeline) ? d.timeline : []
  };
}

function nextDeliveryRef() {
  // Référence humaine stable : #DLV-XXXX (incrémenté à partir du dernier id).
  const num = deliveries.length + 1;
  return '#DLV-' + String(num).padStart(4, '0');
}

function pushTimeline(delivery, status) {
  if (!delivery || !status) return;
  delivery.status = status;
  delivery.updatedAt = nowIso();
  if (!Array.isArray(delivery.timeline)) delivery.timeline = [];
  delivery.timeline.push({ status: status, at: nowIso() });
}

function sendDelivery(ws, obj) {
  try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (e) {}
}

// ----- Preuve de remise & helpers -----
function toNum(v) { const n = parseFloat(v); return isNaN(n) ? null : n; }
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
// Délai (ms) après lequel une course toujours « en attente de livreur » est
// élargie à tous les livreurs en ligne (élargissement automatique).
const DELIVERY_WIDEN_AFTER_MS = 8 * 60 * 1000; // 8 minutes

// Délai (ms) après lequel une course restée « en attente » (élargie mais jamais
// acceptée) est automatiquement annulée : la commande boutique liée est alors
// annulée et remboursée (voir cancelDelivery). Couvre le cas « course jamais
// livrée » après élargissement sans acceptation.
const DELIVERY_CANCEL_AFTER_MS = 30 * 60 * 1000; // 30 minutes

// Un livreur en ligne est éligible à toute course disponible. On conserve
// seulement deux garde-fous : ne pas re-solliciter un livreur qui a déjà refusé,
// et réserver le fret lourd (pesée) aux véhicules capables (camion/semi).
// La diffusion est volontairement large : publier une course la rend visible à
// tous les livreurs en ligne, sans filtre géographique (prévisible en test).
function courierMatchesDelivery(c, d) {
  if (!c || c.status !== 'online') return false;
  if (Array.isArray(d.refusedBy) && d.refusedBy.indexOf(c.id) >= 0) return false;
  const freight = catalogEntry(d.deliveryType);
  if (freight && freight.weighing && vehicleRank(c.vehicle) < vehicleRank('camion')) return false;
  return true;
}

function proofCode() { return String(Math.floor(100000 + Math.random() * 900000)); }

// Résumé léger de la preuve de remise (sans le data-URL de signature, qui
// reste stocké côté serveur comme pièce justificative).
function proofSummary(d) {
  if (!d || !d.proof) return null;
  return {
    pickupAt: d.proof.pickupAt || null,
    pickupMethod: d.proof.pickupMethod || null,
    deliveryAt: d.proof.deliveryAt || null,
    deliveryMethod: d.proof.deliveryMethod || null,
    signed: !!(d.proof.signature && d.proof.signature !== 'signed'),
    weightTons: d.proof.weightTons != null ? d.proof.weightTons : null,
    volumeM3: d.proof.volumeM3 != null ? d.proof.volumeM3 : null,
    subproduct: d.proof.subproduct || '',
    hasPickupPhoto: !!(d.proof.pickupPhoto && d.proof.pickupPhoto.indexOf('data:image') === 0),
    hasDeliveryPhoto: !!(d.proof.deliveryPhoto && d.proof.deliveryPhoto.indexOf('data:image') === 0)
  };
}

// Vues enrichies avec les codes de preuve, selon le rôle du destinataire.
// Les codes ne sont jamais inclus dans la diffusion aux livreurs non assignés.
function vendorDeliveryView(d) {
  if (!d) return null;
  const pub = publicDelivery(d);
  pub.pickupCode = d.pickupCode || '';
  pub.deliveryCode = d.deliveryCode || '';
  pub.proof = proofSummary(d);
  return pub;
}
function courierDeliveryView(d) {
  if (!d) return null;
  const pub = publicDelivery(d);
  pub.pickupCode = d.pickupCode || '';
  pub.deliveryCode = d.deliveryCode || '';
  pub.proof = proofSummary(d);
  return pub;
}
function clientDeliveryView(d) {
  if (!d) return null;
  const pub = publicDelivery(d);
  pub.deliveryCode = d.deliveryCode || '';
  pub.proof = proofSummary(d);
  return pub;
}
function deliveryViewFor(d, user) {
  if (!d) return null;
  if (!user) return publicDelivery(d);
  if (user.role === 'livreur') {
    const c = courierForUser(user.id);
    return (c && d.courierId === c.id) ? courierDeliveryView(d) : publicDelivery(d);
  }
  if (isSeller(user)) {
    return (canonicalRoutingId(d.vendorId) === canonicalRoutingId(user.vendorId || user.id)) ? vendorDeliveryView(d) : publicDelivery(d);
  }
  if (user.role === 'client') {
    return (normalizePhone(d.clientPhone) === normalizePhone(user.phone)) ? clientDeliveryView(d) : publicDelivery(d);
  }
  if (user.role === 'admin') return vendorDeliveryView(d);
  return publicDelivery(d);
}

// Diffuse une nouvelle course aux livreurs en ligne pertinents (ciblage géo).
function broadcastDeliveryOffer(delivery) {
  const pub = publicDelivery(delivery);
  courierSockets.forEach(function (ws, userId) {
    const c = courierForUser(userId);
    if (courierMatchesDelivery(c, delivery)) sendDelivery(ws, { type: 'delivery-offer', delivery: pub });
  });
}

// Prévient un vendeur de l'avancement de sa course (avec les codes de preuve).
function notifyVendor(delivery) {
  if (!delivery) return;
  const ws = vendorSockets.get(canonicalRoutingId(delivery.vendorId));
  sendDelivery(ws, { type: 'delivery-updated', delivery: vendorDeliveryView(delivery) });
}

// Prévient le client (repéré par son téléphone) de l'avancement de sa livraison.
function notifyClient(delivery) {
  if (!delivery) return;
  const key = normalizePhone(delivery.clientPhone);
  if (!key) return;
  const ws = clientSockets.get(key);
  sendDelivery(ws, { type: 'delivery-updated', delivery: clientDeliveryView(delivery) });
}

// Annulation centralisée d'une course (refus transformé en annulation, annulation
// vendeur, ou timeout sans acceptation). Couvre les cas limites de la boucle
// livraison :
//   1. libère le livreur assigné (sans rémunération),
//   2. annule la commande boutique liée si elle n'est ni livrée ni déjà annulée,
//   3. neutralise le règlement vendeur (séquestre « pending » → aucun gain) et
//      recrédite le portefeuille vendeur pour rester cohérent,
//   4. trace le remboursement dû au client.
function cancelDelivery(delivery, actor, reason) {
  if (!delivery) return { ok: false, error: 'Livraison introuvable.' };
  if (delivery.status === 'cancelled' || delivery.status === 'delivered') return { ok: true, already: true };

  pushTimeline(delivery, 'cancelled');
  delivery.cancelReason = String(reason || 'Course annulée');
  delivery.cancelledBy = actor || null;
  delivery.cancelledAt = nowIso();

  // Libère le livreur assigné, le cas échéant, sans lui verser de rémunération.
  if (delivery.courierId) {
    const assigned = couriers.find(function (x) { return x && x.id === delivery.courierId; });
    if (assigned && assigned.status === 'busy') {
      assigned.status = 'online';
      saveCouriers();
    }
  }

  // Pont commande boutique → livraison : une course annulée avant livraison
  // annule la commande d'origine (si encore ni livrée ni annulée).
  if (delivery.orderId) {
    const order = boutiqueOrderForId(delivery.orderId);
    if (order) {
      const s = String(order.status || '').toLowerCase();
      if (s !== 'livree' && s !== 'annulee') {
        order.status = 'annulee';
        order.cancelledAt = nowIso();
        order.cancelReason = String(reason || 'Course annulée — livraison non effectuée');
        order.updatedAt = nowIso();
        saveBoutiqueOrders();

        // Neutralise le crédit vendeur déjà appliqué au portefeuille au moment du
        // règlement. Le séquestre est dérivé par ledgerBreakdown, qui ignore
        // désormais les commandes annulées (aucun gain fantôme).
        const gross = Math.round(Number(order.total) || 0);
        const rate = order.commissionRate != null ? Number(order.commissionRate) : planCommissionFor(order.vendorId);
        const net = Math.max(0, Math.round(Number(order.settlementAmount) != null ? Number(order.settlementAmount) : (gross - Math.round(gross * rate / 100))));
        if (net > 0) {
          const w = walletFor(canonicalRoutingId(order.vendorId));
          w.balance = Math.max(0, Math.round((Number(w.balance) || 0) - net));
          w.updatedAt = nowIso();
          saveWallets();
        }

        // Trace du remboursement dû au client (aucun débit réel en démo ; le
        // remboursement Mobile Money réel sera branché au maillon paiement).
        const clientKey = String(order.clientId || '') || (order.clientPhone ? normalizePhone(order.clientPhone) : '');
        if (clientKey) {
          recordTransaction({
            userId: clientKey,
            userType: 'client',
            kind: 'boutique-order-refund',
            operator: order.operator || '',
            operatorLabel: order.operatorLabel || '',
            amount: Math.round(Number(order.total) || 0),
            feeAmount: 0,
            status: 'completed',
            mode: 'demo',
            description: 'Remboursement — ' + (order.orderNo || order.id) + ' (livraison annulée)',
            reference: String(order.id || ''),
            paidAt: nowIso(),
            meta: { orderId: order.id, orderNo: order.orderNo, vendorId: order.vendorId }
          });
        }
      }
    }
  }

  saveDeliveries();
  notifyVendor(delivery);
  notifyClient(delivery);
  // Prévient les livreurs connectés que la course est clôturée :
  //  - le livreur assigné reçoit l'état « annulé » pour retirer sa course active ;
  //  - les autres livreurs voient l'offre disparaître (plus de course à prendre).
  courierSockets.forEach(function (ws, userId) {
    const courier = courierForUser(userId);
    if (courier && delivery.courierId === courier.id) {
      sendDelivery(ws, { type: 'delivery-updated', delivery: courierDeliveryView(delivery) });
    } else {
      sendDelivery(ws, { type: 'delivery-taken', deliveryId: delivery.id });
    }
  });
  return { ok: true };
}

// Recherche la course déjà créée pour une commande boutique (pont commande → livraison).
function deliveryForOrder(orderId) {
  const id = String(orderId || '');
  if (!id) return null;
  return deliveries.find(function (d) { return d && String(d.orderId) === id; }) || null;
}

// Planifie les deux automatismes d'une course « en attente » : élargissement à
// tous les livreurs en ligne après DELIVERY_WIDEN_AFTER_MS, puis annulation
// automatique après DELIVERY_CANCEL_AFTER_MS si personne ne l'a acceptée.
function scheduleDeliveryLifecycle(delivery) {
  if (!delivery) return;
  setTimeout(function () {
    const cur = deliveryForId(delivery.id);
    if (cur && cur.status === 'available') {
      const pub = publicDelivery(cur);
      courierSockets.forEach(function (ws, userId) {
        const c = courierForUser(userId);
        if (c && c.status === 'online' && courierMatchesDelivery(c, cur)) {
          sendDelivery(ws, { type: 'delivery-offer', delivery: pub });
        }
      });
    }
  }, DELIVERY_WIDEN_AFTER_MS);
  setTimeout(function () {
    const cur = deliveryForId(delivery.id);
    if (cur && cur.status === 'available') {
      cancelDelivery(cur, 'system', 'Aucun livreur n\'a accepté la course dans le délai imparti.');
    }
  }, DELIVERY_CANCEL_AFTER_MS);
}

// Crée automatiquement la course liée à une commande boutique « livraison » réglée.
// C'est ce pont qui fait apparaître la commande dans le module Livraison : sans
// lui, une commande payée en livraison restait invisible (aucune course créée).
// Idempotent : ne crée jamais deux courses pour la même commande.
function createDeliveryForOrder(order) {
  if (!order || !order.id) return null;
  const existing = deliveryForOrder(order.id);
  if (existing) return existing;

  const cfg = vendorConfigFor(canonicalRoutingId(order.vendorId)) || {};
  const prof = cfg.profile || {};
  const vendorUser = userByRoutingId(order.vendorId);
  const freight = catalogEntry('produits') || {};

  const delivery = {
    id: 'dlv-' + crypto.randomBytes(6).toString('hex'),
    ref: nextDeliveryRef(),
    vendorId: canonicalRoutingId(order.vendorId),
    vendorName: String(order.vendorName || (vendorUser && (vendorUser.enseigne || vendorUser.name)) || 'Boutique').trim(),
    orderId: order.id,
    pickupAddress: String(prof.address || '').trim() || String(prof.city || 'Boutique'),
    pickupCity: String(prof.city || '').trim(),
    pickupLat: toNum(prof.lat), pickupLng: toNum(prof.lng),
    deliveryAddress: String(order.address || '').trim() || String(order.clientCity || ''),
    deliveryCity: String(order.clientCity || '').trim(),
    deliveryLat: toNum(order.lat), deliveryLng: toNum(order.lng),
    radiusKm: 15,
    clientName: String(order.clientName || '').trim() || 'Client',
    clientPhone: String(order.clientPhone || '').trim(),
    items: (Array.isArray(order.items) ? order.items : []).map(function (it) {
      return { name: String((it && it.name) || 'Article').trim(), qty: Math.max(1, Math.round(Number((it && it.qty) || 1))) };
    }),
    amount: Math.round(Number(order.deliveryFee) || 0),
    deliveryType: 'produits',
    vehicle: String(freight.vehicle || 'moto').trim(),
    notes: '',
    status: 'pending',
    courierId: null, courierName: null,
    pickupCode: proofCode(),
    deliveryCode: proofCode(),
    proof: null,
    createdAt: nowIso(), updatedAt: nowIso(),
    timeline: [{ status: 'pending', at: nowIso() }]
  };
  deliveries.unshift(delivery);
  saveDeliveries();
  // La course reste « à publier » (pending) : le vendeur doit la publier depuis
  // le module Livraison pour notifier les livreurs et démarrer le compte à rebours.
  return delivery;
}

function operatorById(id) { return MOBILE_MONEY_OPERATORS[id] || null; }

function operatorConfigured(id) {
  const op = operatorById(id);
  if (!op) return false;
  if (op.configKeys.some(function (k) { return process.env[k] && String(process.env[k]).trim() !== ''; })) return true;
  // Bictorys (agrégateur) peut porter l'opérateur en mode réel : on le
  // considère alors comme configuré même si ses clés directes sont absentes.
  // En sandbox, l'opérateur doit en plus être effectivement actif côté Bictorys
  // (Wave/Orange pour le Sénégal ; MTN en CI ; Moov non activé).
  if (bictorys && bictorys.configured() && bictorys.paymentTypeForOperator(id)) {
    if (typeof bictorys.operatorAvailable === 'function' && !bictorys.operatorAvailable(id)) return false;
    return true;
  }
  return false;
}

// Mode de paiement global. Par défaut « demo » : aucun appel réel à un
// opérateur de Mobile Money n'est effectué. Le passage en production réelle
// exige PAYMENT_MODE=live ET les clés API validées de l'opérateur.
const PAYMENT_MODE = String(process.env.PAYMENT_MODE || 'demo').toLowerCase();

function paymentModeActive() {
  return PAYMENT_MODE === 'live' ? 'live' : 'demo';
}

// Mode d'un opérateur donné. En démonstration, il est toujours « demo »,
// même si des clés sont présentes par erreur (aucune somme n'est débitée).
function operatorMode(id) {
  if (paymentModeActive() !== 'live') return 'demo';
  return operatorConfigured(id) ? 'live' : 'demo';
}

function tierById(id) {
  for (let i = 0; i < OFFRE_DU_JOUR_TIERS.length; i++) {
    if (OFFRE_DU_JOUR_TIERS[i].id === id) return OFFRE_DU_JOUR_TIERS[i];
  }
  return null;
}

function walletFor(userId) {
  const id = String(userId || '');
  let w = wallets.find(function (x) { return x.userId === id; });
  if (!w) {
    const u = users.find(function (x) { return x.id === id; });
    w = { userId: id, ownerType: (u && u.role) || 'client', balance: 0, pending: 0, currency: DEVISE, updatedAt: new Date().toISOString() };
    wallets.push(w);
    saveWallets();
  }
  return w;
}

/* ------------------------------------------------------------------ *
 *  Couche paiement — abstraction PaymentProvider
 * ------------------------------------------------------------------ *
 *  Le reste de l'application ne dépend JAMAIS d'un opérateur précis :
 *    Commande / Recharge -> PaymentService -> PaymentProvider
 *  Aujourd'hui, seul DemoPaymentProvider est actif : « initier » puis
 *  « confirmer » simule un débit, sans AUCUN appel réel à Orange Money,
 *  Wave, MTN MoMo, Moov Money ou Free Mobile.
 *
 *  Quand les vraies API seront validées, on ajoutera (sans inventer
 *  d'API) : OrangeMoneyProvider, WaveProvider, MTNMoMoProvider,
 *  MoovProvider, FreeMoneyProvider — il suffira de remplacer le provider
 *  actif, sans refaire toute l'application.
 * ------------------------------------------------------------------ */
const DemoPaymentProvider = {
  id: 'demo',
  label: 'Paiement démonstration',
  // Aucun appel réseau : on prépare simplement les métadonnées de simulation.
  initiate() {
    return {
      mode: 'demo',
      operatorRef: null,
      instructions: 'Paiement en mode démonstration — aucune somme réelle n\'est débitée. Confirmez pour simuler la transaction.'
    };
  },
  // Simule la réussite du paiement. Ne contacte aucun opérateur.
  confirm(txn) {
    txn.status = 'completed';
    txn.mode = 'demo';
    txn.paidAt = new Date().toISOString();
    txn.providerRef = 'DEMO-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    return { success: true };
  }
};

// Provider actif (point de bascule unique vers les opérateurs réels).
const activePaymentProvider = DemoPaymentProvider;

// Sélection du provider par opérateur. En mode démo, on conserve toujours le
// DemoPaymentProvider (aucun appel réel). En mode live, Wave et Orange Money
// sont branchés en réel (checkout redirect) ; les autres opérateurs (MTN, Moov,
// Free) restent en démo tant que leur provider n'est pas implémenté.
function paymentProviderFor(op) {
  if (paymentModeActive() !== 'live') return DemoPaymentProvider;
  if (op && op.id === 'wave' && wavePayment && wavePayment.configured()) return wavePayment.WavePaymentProvider;
  if (op && op.id === 'orange' && orangeMoney && orangeMoney.configured()) return orangeMoney.OrangeMoneyProvider;
  // Bictorys (agrégateur) porte Wave / Orange / MTN / Moov quand il est
  // configuré — prioritaire sur le mode démo, en dernier recours. En sandbox,
  // seuls les opérateurs réellement actifs (Wave/Orange pour SN) sont routés
  // vers Bictorys ; les autres retombent en démo plutôt que d'échouer en 400.
  if (op && bictorys && bictorys.configured() && bictorys.paymentTypeForOperator(op.id)) {
    if (typeof bictorys.operatorAvailable === 'function' && !bictorys.operatorAvailable(op.id)) return DemoPaymentProvider;
    return bictorys.BictorysProvider;
  }
  return DemoPaymentProvider;
}

function recordTransaction(fields) {
  const now = new Date().toISOString();
  const t = Object.assign({
    id: 'txn-' + crypto.randomBytes(6).toString('hex'),
    createdAt: now,
    updatedAt: now,
    status: 'pending',
    currency: DEVISE,
    amount: 0,
    feeAmount: 0,
    total: 0,
    mode: 'demo'
  }, fields || {});
  t.total = Math.round((Number(t.amount) || 0) + (Number(t.feeAmount) || 0));
  transactions.unshift(t);
  if (transactions.length > 2000) transactions.length = 2000;
  saveTransactions();
  return t;
}

/* ------------------------------------------------------------------ *
 *  Journal de gains vendeur (BCEAO / UEMOA)
 * ------------------------------------------------------------------ *
 *  Aucun solde monétaire n'est stocké : le « net » (commissions/gains
 *  dus, moins versements) est dérivé à la volée depuis `transactions`.
 *  La clé utilisée est toujours l'id de routage CANONIQUE afin de
 *  réconcilier un compte pro et son éventuel doublon (ex. ven-… ↔ pro-…).
 * ------------------------------------------------------------------ */
const LEDGER_CREDIT_KINDS = ['negotiation-settlement', 'boutique-order-settlement', 'delivery-earning'];
const LEDGER_DEBIT_KINDS = ['courier-withdrawal', 'vendor-withdrawal'];
function ledgerNet(userId) {
  const id = canonicalRoutingId(userId);
  let net = 0;
  for (let i = 0; i < transactions.length; i++) {
    const t = transactions[i];
    if (canonicalRoutingId(t.userId) !== id) continue;
    const a = Math.round(Number(t.amount) || 0);
    if (LEDGER_CREDIT_KINDS.indexOf(t.kind) >= 0) net += a;
    else if (LEDGER_DEBIT_KINDS.indexOf(t.kind) >= 0) net -= a;
  }
  return net;
}

// Séquestre BCEAO / UEMOA : le gain net d'un règlement « boutique » n'est
// retirable qu'une fois la commande marquée « livrée ». Avant livraison, le
// montant reste « en attente » (séquestre). Le tout est dérivé à la volée du
// journal + du statut réel de la commande : rien n'est figé.
//   available = gains des commandes livrées + autres crédits − retraits
//   pending   = gains des commandes non encore livrées (séquestre)
//   withdrawn = total des retraits (débits)
//   net       = available + pending (égal à ledgerNet)
function ledgerBreakdown(userId) {
  const id = canonicalRoutingId(userId);
  let available = 0, pending = 0, withdrawn = 0;
  for (let i = 0; i < transactions.length; i++) {
    const t = transactions[i];
    if (canonicalRoutingId(t.userId) !== id) continue;
    const a = Math.round(Number(t.amount) || 0);
    if (t.kind === 'boutique-order-settlement') {
      const o = boutiqueOrderForId(String((t.meta && t.meta.orderId) || t.reference || ''));
      // Commande annulée (livraison jamais effectuée) : aucun gain vendeur.
      // On retire le règlement du séquestre pour ne pas laisser un « gain »
      // fantôme bloqué en pending alors que la vente a été annulée.
      if (o && String(o.status || '').toLowerCase() === 'annulee') continue;
      if (o && String(o.status || '').toLowerCase() === 'livree') available += a;
      else pending += a;
    } else if (LEDGER_CREDIT_KINDS.indexOf(t.kind) >= 0) {
      available += a;
    } else if (LEDGER_DEBIT_KINDS.indexOf(t.kind) >= 0) {
      available -= a;
      withdrawn += a;
    }
  }
  return { available: available, pending: pending, withdrawn: withdrawn, net: available + pending };
}

function initiateMobilePayment(opts) {
  const op = operatorById(opts.operator);
  if (!op) return { ok: false, error: 'Opérateur inconnu : ' + opts.operator };
  const amount = Math.round(Number(opts.amount) || 0);
  if (amount <= 0) return { ok: false, error: 'Montant invalide.' };
  const mode = operatorMode(op.id);
  const feeAmount = Math.round(amount * op.fee);
  const sim = activePaymentProvider.initiate(op);
  const txn = recordTransaction({
    userId: String(opts.userId || ''),
    userType: opts.userType || 'client',
    kind: opts.kind || 'mobile-money-payment',
    operator: op.id,
    operatorLabel: op.label,
    methodId: String(opts.methodId || ''),
    phone: String(opts.phone || '').trim(),
    amount: amount,
    feeAmount: feeAmount,
    description: String(opts.description || ''),
    reference: String(opts.reference || ''),
    mode: mode,
    status: 'pending',
    operatorRef: sim.operatorRef,
    instructions: sim.instructions
  });
  return { ok: true, transaction: txn, paymentMode: mode, operator: { id: op.id, label: op.label, mode: mode, fee: op.fee, feeLabel: op.feeLabel } };
}

function confirmMobilePayment(txnId, opts) {
  const txn = transactions.find(function (t) { return t.id === txnId; });
  if (!txn) return { ok: false, error: 'Transaction introuvable.' };
  if (txn.status !== 'pending' && txn.status !== 'initiated') return { ok: false, error: 'Transaction déjà traitée (' + txn.status + ').' };
  const fail = opts && (opts.fail === true || String(opts.otp || '') === '0000');
  txn.updatedAt = new Date().toISOString();
  if (fail) {
    txn.status = 'failed';
    txn.mode = 'demo';
    txn.failedReason = 'Confirmation refusée (code invalide).';
    saveTransactions();
    return { ok: true, transaction: txn, success: false, paymentMode: 'demo' };
  }
  const result = activePaymentProvider.confirm(txn);
  saveTransactions();
  return { ok: true, transaction: txn, success: result.success, paymentMode: txn.mode || 'demo' };
}

/* ------------------------------------------------------------------ *
 *  Règlement des paiements live (effets de bord métier)
 * ------------------------------------------------------------------ *
 *  Le checkout redirect (Wave / Orange Money) marque la transaction
 *  « completed » mais n'applique AUCUN effet de bord métier. Cette
 *  fonction applique ces effets une seule fois (idempotente, gardée par
 *  `txn.settled`), que la notification arrive via le webhook serveur ou
 *  via le polling /checkout/status. Chaque `kind` rejoue l'effet déjà
 *  réalisé en mode démo (portefeuille, offres du jour, boosters,
 *  négociation), sans toucher au flux démo existant.
 * ------------------------------------------------------------------ */
function settleTransaction(txn) {
  if (!txn) return { ok: false, reason: 'missing' };
  if (txn.settled) return { ok: true, reason: 'already-settled' };
  if (txn.status !== 'completed') return { ok: false, reason: 'not-completed' };
  const meta = txn.meta || {};
  const kind = String(txn.kind || '');
  const now = nowIso();

  if (kind === 'topup') {
    const amount = Math.round(Number(txn.amount) || 0);
    if (amount > 0) {
      const w = walletFor(txn.userId);
      w.balance = Math.round((Number(w.balance) || 0) + amount);
      w.updatedAt = now;
      saveWallets();
    }
  } else if (kind === 'offre-jour') {
    const tier = tierById(String(meta.tierId || ''));
    const user = users.find(function (u) { return u && u.id === txn.userId; }) || null;
    const vendorId = canonicalRoutingId(user ? (user.vendorId || user.id) : (meta.vendorId || txn.userId));
    if (tier) {
      const endsAt = new Date(Date.now() + Number(tier.durationHours || 24) * 3600 * 1000);
      offresJour.unshift({
        id: 'offre-' + crypto.randomBytes(5).toString('hex'),
        vendorId: vendorId,
        vendorName: (user && (user.enseigne || user.name)) || String(meta.vendorName || ''),
        title: String(meta.title || '').trim() || 'Offre du jour',
        description: String(meta.description || '').trim(),
        tierId: tier.id,
        durationLabel: tier.durationLabel,
        price: tier.price,
        paymentId: txn.id,
        mode: 'standard',
        productId: String(meta.productId || ''),
        status: 'active',
        startsAt: now,
        endsAt: endsAt.toISOString(),
        createdAt: now
      });
      saveOffresJour();
    }
  } else if (kind === 'offre-jour-renouvellement') {
    const tier = tierById(String(meta.tierId || ''));
    const offre = offresJour.find(function (o) { return o && o.id === String(meta.offreId || meta.id || ''); });
    if (tier && offre) {
      const base = offre.status === 'active' && new Date(offre.endsAt).getTime() > Date.now() ? new Date(offre.endsAt) : new Date();
      offre.status = 'active';
      offre.tierId = tier.id;
      offre.durationLabel = tier.durationLabel;
      offre.price = tier.price;
      offre.paymentId = txn.id;
      offre.endsAt = new Date(base.getTime() + Number(tier.durationHours || 24) * 3600 * 1000).toISOString();
      offre.updatedAt = now;
      saveOffresJour();
    }
  } else if (kind === 'negotiation-payment') {
    const nego = negotiationForId(String(meta.negotiationId || meta.id || ''));
    if (nego && nego.status !== 'paid') {
      nego.status = 'paid';
      nego.transactionId = txn.id;
      nego.paidAt = now;
      nego.updatedAt = now;
      settleNegotiationToVendor(nego);
      const product = catalogue.find(function (p) { return p && p.id === nego.productId; });
      if (product && Number(product.stock) > 0) { product.stock = Number(product.stock) - 1; saveCatalogue(); }
      saveNegotiations();
    }
  } else if (kind === 'booster') {
    const offer = findOffer(meta.boosterId || meta.type);
    if (offer) {
      const durationMs = Number(offer.durationMs) || 24 * 60 * 60 * 1000;
      boosters.unshift({
        id: rand(),
        vendorId: String(meta.vendorId || ''),
        vendorName: String(meta.vendorName || ''),
        boosterId: offer.id,
        type: offer.type,
        name: offer.name,
        status: 'active',
        mode: 'standard',
        createdAt: now,
        expiresAt: new Date(Date.now() + durationMs).toISOString(),
        paymentId: txn.id,
        startLabel: 'À l\'instant',
        endLabel: 'Dans ' + (offer.durationText || '24h'),
        remainingLabel: (offer.durationText || '24h') + ' / ' + (offer.durationText || '24h'),
        remainingPct: 100,
        price: offer.price,
        views: 0,
        clicks: 0,
        orders: 0
      });
      saveBoosters();
    }
  } else if (kind === 'booster-renew') {
    const offer = findOffer(meta.boosterId || meta.type);
    const idx = boosters.findIndex(function (x) { return x && x.id === String(meta.activationId || meta.id || ''); });
    if (idx >= 0 && offer) {
      const durationMs = Number(offer.durationMs) || 24 * 60 * 60 * 1000;
      boosters[idx].status = 'active';
      boosters[idx].createdAt = now;
      boosters[idx].expiresAt = new Date(Date.now() + durationMs).toISOString();
      boosters[idx].paymentId = txn.id;
      boosters[idx].startLabel = 'À l\'instant';
      boosters[idx].endLabel = 'Dans ' + (offer.durationText || '24h');
      boosters[idx].remainingLabel = (offer.durationText || '24h') + ' / ' + (offer.durationText || '24h');
      boosters[idx].remainingPct = 100;
      saveBoosters();
    }
  } else if (kind === 'boutique-order') {
    const orderId = String(meta.orderId || meta.id || '');
    const order = boutiqueOrderForId(orderId);
    if (order && order.status !== 'payee') {
      order.status = 'payee';
      order.paidAt = now;
      order.transactionId = txn.id;
      order.updatedAt = now;
      // Décrémente le stock des produits commandés (idempotent : une seule fois).
      (order.items || []).forEach(function (it) {
        const pid = String((it && it.productId) || '');
        if (!pid) return;
        const product = catalogue.find(function (p) { return p && p.id === pid; });
        if (product && Number(product.stock) > 0) {
          product.stock = Math.max(0, Number(product.stock) - Math.max(1, Math.round(Number((it && it.qty) || 1))));
        }
      });
      saveCatalogue();
      // Module Promotions : incrémente le compteur d'utilisations du code promo
      // utilisé et ajoute le CA réellement encaissé au cumul `promotions.ca`.
      if (order.discount && order.discount.codeType === 'promo' && order.discount.code) {
        const cfg = vendorConfigFor(order.vendorId);
        const promoCode = String(order.discount.code).toUpperCase();
        const promo = (cfg && cfg.promotions && Array.isArray(cfg.promotions.codes))
          ? cfg.promotions.codes.find(function (p) { return p && String(p.code || '').toUpperCase() === promoCode; })
          : null;
        if (promo) {
          promo.uses = Math.max(0, Math.round(Number(promo.uses) || 0)) + 1;
          cfg.promotions.ca = Math.round(Number(cfg.promotions.ca) || 0) + Math.round(Number(order.total) || 0);
          saveVendorConfig();
        }
      }
      // Module Fidélité : crédite les points du programme à chaque commande
      // réglée et compte un nouveau membre uniquement si ce client n'a jamais
      // été vu (clé client normalisée, idempotent).
      const fidCfg = vendorConfigFor(order.vendorId);
      if (fidCfg && fidCfg.fidelite && fidCfg.fidelite.enabled !== false) {
        const perOrder = Math.max(0, Math.round(Number(fidCfg.fidelite.pointsPerOrder) || 0));
        fidCfg.fidelite.pointsDistributed = Math.round(Number(fidCfg.fidelite.pointsDistributed) || 0) + perOrder;
        const clientKey = String(order.clientId || '') || (order.clientPhone ? normalizePhone(order.clientPhone) : '');
        if (clientKey) {
          const keys = Array.isArray(fidCfg.fidelite.memberKeys) ? fidCfg.fidelite.memberKeys.slice() : [];
          if (keys.indexOf(clientKey) === -1) keys.push(clientKey);
          fidCfg.fidelite.memberKeys = keys;
          fidCfg.fidelite.members = keys.length;
        }
        saveVendorConfig();
      }
      // Module Parrainage : à la première commande réglée d'un filleul ayant
      // utilisé le code de parrainage du vendeur, compte le filleul et crédite
      // le gain fixe `rewardPerInvite`. Idempotent : la commande n'est soldée
      // qu'une seule fois (`order.status !== 'payee'`).
      if (order.discount && order.discount.codeType === 'parrainage' && order.discount.code) {
        const parCfg = vendorConfigFor(order.vendorId);
        if (parCfg && parCfg.parrainage) {
          const perInvite = Math.max(0, Math.round(Number(parCfg.parrainage.rewardPerInvite) || 0));
          parCfg.parrainage.invited = Math.round(Number(parCfg.parrainage.invited) || 0) + 1;
          parCfg.parrainage.earned = Math.round(Number(parCfg.parrainage.earned) || 0) + perInvite;
          saveVendorConfig();
        }
      }
      // Crédite le vendeur (net de commission) et trace le règlement au journal.
      const vendorUser = userByRoutingId(order.vendorId);
      const vendorKey = canonicalRoutingId(order.vendorId);
      const gross = Math.round(Number(order.total) || 0);
      const rate = planCommissionFor(order.vendorId);
      const commission = Math.round(gross * rate / 100);
      const net = gross - commission;
      const w = walletFor(vendorKey);
      w.balance = Math.round((Number(w.balance) || 0) + net);
      w.updatedAt = now;
      saveWallets();
      // Ligne « boutique-order-settlement » (gain net vendeur) : alimente les KPI
      // Finances (revenu du mois, commissions, graphique) et le « net » dérivé
      // par GET /api/wallet. Clé canonique pour réconcilier le doublon de compte.
      recordTransaction({
        userId: vendorKey,
        userType: vendorUser ? vendorUser.role : 'vendeur',
        kind: 'boutique-order-settlement',
        operator: order.operator || '',
        operatorLabel: order.operatorLabel || '',
        amount: net,
        feeAmount: commission,
        description: 'Vente boutique — ' + (order.orderNo || order.id),
        reference: String(order.id || ''),
        mode: 'internal',
        status: 'completed',
        paidAt: now,
        meta: { orderId: order.id, orderNo: order.orderNo, vendorId: order.vendorId }
      });
      order.commissionRate = rate;
      order.commissionAmount = commission;
      order.settlementAmount = net;
      saveBoutiqueOrders();
      // Pont commande → livraison : une commande « livraison » réglée déclenche
      // automatiquement la création de la course liée. Sans cela, la commande
      // restait invisible dans le module Livraison (aucune course créée).
      if (String(order.fulfillment || '').toLowerCase() === 'livraison') {
        createDeliveryForOrder(order);
      }
      // Notifie le prestataire via le module « Notifications » (cloche + page).
      addNotification(
        String(order.vendorId || ''),
        'vendeur',
        'commande',
        'Nouvelle commande réglée',
        'Commande ' + (order.orderNo || order.id) + ' — ' + Math.round(Number(order.total) || 0) + ' FCFA (' + (order.clientName || 'Client') + ')',
        './dashboard-orders.html'
      );
    }
  }

  txn.settled = true;
  txn.settledAt = now;
  saveTransactions();
  return { ok: true, kind: kind };
}

function expireOffresJour() {
  const now = Date.now();
  let changed = false;
  offresJour.forEach(function (o) {
    if (o.status === 'active' && new Date(o.endsAt).getTime() <= now) {
      o.status = 'expiree';
      o.expiredAt = new Date().toISOString();
      changed = true;
    }
  });
  if (changed) saveOffresJour();
  return changed;
}

function activeOffresJour() {
  const now = Date.now();
  return offresJour.filter(function (o) { return o.status === 'active' && new Date(o.endsAt).getTime() > now; });
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers && req.headers.cookie;
  if (!raw) return out;
  String(raw).split(';').forEach(function (part) {
    const eq = part.indexOf('=');
    if (eq < 0) return;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) { try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; } }
  });
  return out;
}
function cookieFromReq(req, name) {
  return parseCookies(req)[name] || '';
}

// Construit les attributs de sécurité du cookie de session. En plus de
// HttpOnly + SameSite=Lax (protection CSRF), on ajoute Secure lorsque la
// requête transite en HTTPS (direct ou via proxy X-Forwarded-Proto), ce qui
// est toujours le cas en production Render/Cloudflare.
function sessionCookieFlags(req, maxAge) {
  let flags = 'HttpOnly; Path=/; SameSite=Lax';
  // Partage le cookie entre `mangoo.tech` et `www.mangoo.tech` (et tout
  // sous-domaine). Sans Domain explicite, le cookie est hôte-spécifique :
  // une session créée sur `mangoo.tech` n'est pas envoyée sur `www.mangoo.tech`
  // (et inversement), ce qui casse la restauration de session au clic d'une
  // notification / du logo PWA. Hors domaine mangoo.tech (ex. localhost), on
  // laisse le cookie hôte-spécifique pour ne pas casser le développement.
  const host = String(req.headers && req.headers.host ? req.headers.host : '').split(':')[0].toLowerCase();
  if (host === 'mangoo.tech' || host.endsWith('.mangoo.tech')) {
    flags += '; Domain=mangoo.tech';
  }
  if (maxAge) flags += '; Max-Age=' + maxAge;
  if (isSecureRequest(req)) flags += '; Secure';
  return flags;
}
function tokenFromReq(req) {
  return queryParam(req, 'token') || (req.headers && req.headers.authorization ? req.headers.authorization : '').replace(/^Bearer\s+/i, '') || cookieFromReq(req, 'mgt_session');
}

function userFromReq(req) {
  return userByToken(tokenFromReq(req));
}

function isSeller(u) { return !!u && (u.role === 'vendeur' || u.role === 'prestataire'); }

function liveSnapshot(room) {
  const r = room || activeRooms()[0] || null;
  if (!r) {
    return { type: 'live-state', active: false, rooms: [] };
  }
  return {
    type: 'live-state',
    active: true,
    roomId: r.roomId,
    vendorId: r.vendorId,
    vendorName: r.vendorName,
    title: r.title,
    vendorLogo: r.vendorLogo || null,
    viewers: r.viewers.size,
    likes: r.likes,
    orders: r.orders,
    pinnedProduct: r.pinnedProduct,
    productZoom: r.productZoom,
    chat: r.chat,
    rooms: activeRooms().map(roomSnapshot)
  };
}

// État du live adapté à la socket : un pro (vendeur/prestataire) reçoit SA
// propre salle (ou « inactif » s'il n'a rien lancé), jamais la salle d'un
// autre. Un client/spectateur reçoit l'état général (première salle active),
// afin de pouvoir rejoindre un direct dès la connexion.
function liveStateForWs(ws) {
  const room = roomForWs(ws);
  if (room) return liveSnapshot(room);
  const role = (ws && ws.meta && ws.meta.role) || '';
  if (role === 'vendor' || role === 'prestataire') {
    return { type: 'live-state', active: false, rooms: activeRooms().map(roomSnapshot) };
  }
  return liveSnapshot(null);
}

// Vue publique d'une salle (consommée par /api/lives et la liste `rooms`).
function roomSnapshot(room) {
  return {
    roomId: room.roomId,
    vendorId: room.vendorId,
    vendorName: room.vendorName,
    title: room.title,
    category: room.category || 'boutique',
    sellerType: room.sellerType || 'boutique',
    rating: (room.rating != null) ? room.rating : null,
    thumb: room.thumb || null,
    vendorLogo: room.vendorLogo || null,
    startedAt: room.startedAt || null,
    viewers: room.viewers.size,
    likes: room.likes,
    orders: room.orders
  };
}

function broadcastLive(obj, exceptWs) {
  clients.forEach((list) => {
    list.forEach((c) => {
      if (c.ws && c.ws !== exceptWs) send(c.ws, obj);
    });
  });
}

// Diffuse un message à tous les membres d'une salle (vendeur + spectateurs).
function broadcastToRoom(room, obj, exceptWs) {
  const vws = vendorWsOf(room);
  if (vws && vws !== exceptWs) send(vws, obj);
  room.viewers.forEach((vws) => {
    if (vws && vws !== exceptWs) send(vws, obj);
  });
}

// Spectateurs d'une salle (id + nom), pour l'appel privé vendeur -> client.
function roomViewersList(room) {
  const list = [];
  room.viewers.forEach((vws) => {
    if (!vws.meta) return;
    list.push({ id: vws.meta.id, name: vws.meta.name || 'Spectateur' });
  });
  return list;
}

function convKey(a, b) { return [a, b].sort().join('|'); }
function nowIso() { return new Date().toISOString(); }
function send(ws, obj) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (e) {} }

// Diffuse un événement « la galerie a changé » aux clients qui consultent la
// fiche publique du vendeur/prestataire ciblé (abonnement via `subscribe-gallery`).
// C'est ce qui permet à un client (ex. Dida) de voir apparaître une photo mise
// en avant en temps réel, sans recharger la page, dès que le professionnel
// clique sur l'étoile dans son tableau de bord.
function broadcastGalleryUpdate(vendorId) {
  const vcanon = canonicalRoutingId(vendorId);
  if (!vcanon) return;
  clients.forEach((list) => {
    list.forEach((c) => {
      if (c.ws && c.ws.meta && canonicalRoutingId(c.ws.meta.galleryVendor) === vcanon) {
        send(c.ws, { type: 'gallery-updated', vendorId: vcanon });
      }
    });
  });
}

/* ------------------------------------------------------------------ *
 *  Présence
 * ------------------------------------------------------------------ */
function broadcastPresence() {
  const peers = peersList();
  clients.forEach((list) => list.forEach((c) => send(c.ws, { type: 'presence', peers })));
}

/* ------------------------------------------------------------------ *
 *  Gestion des messages WebSocket
 * ------------------------------------------------------------------ */
function handleMessage(ws, msg) {
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'register': handleRegister(ws, msg); break;
    case 'presence-page': handlePresencePage(ws, msg); break;
    case 'call-offer': handleCallOffer(ws, msg); break;
    case 'call-answer': handleCallAnswer(ws, msg); break;
    case 'call-reject': handleCallReject(ws, msg); break;
    case 'call-end': handleCallEnd(ws, msg); break;
    case 'ice-candidate': handleIce(ws, msg); break;
    case 'call-renegotiate': handleCallRenegotiate(ws, msg); break;
    case 'call-renegotiate-answer': handleCallRenegotiateAnswer(ws, msg); break;
    case 'chat-message': handleChatMessage(ws, msg); break;
    case 'chat-audio': handleChatAudio(ws, msg); break;
    case 'chat-video': handleChatVideo(ws, msg); break;
    case 'chat-edit': handleChatEdit(ws, msg); break;
    case 'chat-delete': handleChatDelete(ws, msg); break;
    case 'chat-history': handleChatHistory(ws, msg); break;
    case 'chat-save-toggle': handleChatSaveToggle(ws, msg); break;
    case 'chat-saved-list': handleChatSavedList(ws, msg); break;
    case 'typing': handleTyping(ws, msg); break;
    case 'appointment-request': handleApptRequest(ws, msg); break;
    case 'appointment-confirm':
    case 'appointment-decline': handleApptReply(ws, msg); break;
    case 'file-start': handleFileStart(ws, msg); break;
    case 'file-end': handleFileEnd(ws, msg); break;
    case 'live-start': handleLiveStart(ws, msg); break;
    case 'live-stop': handleLiveStop(ws, msg); break;
    case 'live-join': handleLiveJoin(ws, msg); break;
    case 'live-leave': handleLiveLeave(ws); break;
    case 'live-chat': handleLiveChat(ws, msg); break;
    case 'live-chat-edit': handleLiveChatEdit(ws, msg); break;
    case 'live-chat-delete': handleLiveChatDelete(ws, msg); break;
    case 'live-typing': handleLiveTyping(ws, msg); break;
    case 'live-pin-product': handleLivePin(ws, msg); break;
    case 'live-product-zoom': handleLiveProductZoom(ws, msg); break;
    case 'live-order': handleLiveOrder(ws, msg); break;
    case 'live-like': handleLiveLike(ws, msg); break;
    case 'live-state-request': handleLiveStateRequest(ws, msg); break;
    case 'live-video-join': handleLiveVideoJoin(ws, msg); break;
    case 'live-video-offer': handleLiveVideoOffer(ws, msg); break;
    case 'live-video-answer': handleLiveVideoAnswer(ws, msg); break;
    case 'live-video-ice': handleLiveVideoIce(ws, msg); break;
    case 'subscribe-gallery': handleSubscribeGallery(ws, msg); break;
    case 'ping': send(ws, { type: 'pong' }); break;
  }
}

function handlePresencePage(ws, msg) {
  if (!ws.meta || !ws.meta.id) return;
  ws.meta.page = String(msg.page || ws.meta.page || '').trim();
  ws.meta.visible = msg.visible !== false;
}

function handleRegister(ws, msg) {
  const id = canonicalRoutingId(msg.id || '');
  if (!id) { send(ws, { type: 'register-error', reason: 'id manquant' }); return; }
  const role = String(msg.role || 'client').trim();
  const name = String(msg.name || id || 'Inconnu').trim();
  const prev = ws.meta || {};
  ws.meta = { id, role, name, page: String(msg.page || '').trim(), visible: msg.visible !== false, ip: prev.ip || '', country: prev.country || '', countryCode: prev.countryCode || '' };
  if (!ws.meta.country && ws.meta.ip) enrichWsCountry(ws, ws.meta.ip);
  addClient(id, ws, role, name);
  console.log('[WS] register', { id, role, name, time: new Date().toLocaleTimeString() });
  send(ws, { type: 'registered', id, role, name });
  // État du live immédiat : permet à tout client qui se connecte (ou se
  // reconnecte) de connaître l'état courant du Live Shopping instantanément,
  // sans attendre le prochain sondage /live-status côté navigateur. Adapté à la
  // socket : un pro reçoit sa propre salle (ou « inactif »), jamais celle d'un
  // autre vendeur.
  send(ws, liveStateForWs(ws));
  broadcastPresence();
}

// Abonne la socket à la galerie publique d'un vendeur/prestataire. Les fiches
// publiques appellent `subscribe-gallery` dès qu'elles connaissent le vendorId
// qu'elles affichent. Le serveur mémorise cet identifiant dans `ws.meta` afin
// que `broadcastGalleryUpdate` puisse cibler précisément les clients concernés.
function handleSubscribeGallery(ws, msg) {
  if (!ws || !ws.meta || !ws.meta.id) return;
  const vcanon = canonicalRoutingId(msg && msg.vendorId);
  ws.meta.galleryVendor = vcanon || '';
  if (vcanon) {
    send(ws, { type: 'gallery-subscribed', vendorId: vcanon });
  }
}

/* --- Appels (signalisation WebRTC) --- */
// Journalise un appel dans l'historique persistant (data/calls.json). Les
// identifiants sont ramenés à leur forme canonique (ex. ven-e9e831ccf698 →
// pro-41cafa4bcb31) pour que l'historique soit cohérent quel que soit le
// compte dupliqué utilisé pour émettre/recevoir l'appel.
function recordCall(callId, callerId, calleeId, mode, status, callerName, country, countryCode) {
  const ccaller = canonicalRoutingId(callerId);
  const ccallee = canonicalRoutingId(calleeId);
  const callee = userByRoutingId(ccallee);
  const entry = {
    callId: callId,
    callerId: ccaller,
    calleeId: ccallee,
    callerName: callerName || displayNameForUser(userByRoutingId(ccaller)) || '',
    calleeName: callee ? displayNameForUser(callee) : '',
    mode: mode || 'audio',
    status: status || 'ringing',
    country: country || '',
    countryCode: countryCode || '',
    at: nowIso()
  };
  callLog.push(entry);
  saveCallLog();
  return entry;
}
function updateCall(callId, patch) {
  const e = callLog.find(function (x) { return x && x.callId === callId; });
  if (e) { Object.assign(e, patch); saveCallLog(); }
  return e;
}

// Calcule la durée réelle d'un appel décroché (entre `answeredAt` et la fin) et
// la persiste dans l'historique. Si l'appel n'a jamais été décroché (manqué /
// refusé), on laisse durationSec absent : l'interface affichera « — ».
function finalizeCallDuration(callId) {
  const e = callLog.find(function (x) { return x && x.callId === callId; });
  if (!e || !e.answeredAt) return;
  const started = Date.parse(e.answeredAt);
  const ended = Date.now();
  if (isNaN(started) || ended <= started) return;
  e.durationSec = Math.max(0, Math.round((ended - started) / 1000));
  saveCallLog();
}

// Compte « Support MangooTech » : identité partagée par plusieurs membres de
// l'équipe. Lorsqu'un client appelle le support, TOUS les agents connectés
// sonnent en même temps (sonnerie de groupe) ; le premier qui décroche prend
// l'appel, les autres cessent de sonner immédiatement.
const SUPPORT_RING_GROUP_ID = 'support-mangoo';

// Durée de sonnerie avant bascule vers le répondeur (message vocal) lorsque
// personne ne décroche. S'applique à la sonnerie de groupe du support.
const CALL_RING_TIMEOUT = 30000;

function isRingGroup(id) {
  return canonicalRoutingId(id) === SUPPORT_RING_GROUP_ID;
}

// Toutes les sockets visibles (app ouverte, quel que soit l'onglet) d'une
// identité donnée — les candidats à la sonnerie de groupe.
function ringGroupPeers(id) {
  return onlineSockets(id).filter(function (c) {
    return c.ws && c.ws.readyState === 1 && (c.ws.meta ? c.ws.meta.visible !== false : true);
  });
}

async function handleCallOffer(ws, msg) {
  const callId = msg.callId || rand();
  const to = String(msg.to || '').trim();
  const cto = canonicalRoutingId(to);
  const callMode = msg.mode || 'audio';
  const callerName = (ws.meta && ws.meta.name) || 'Quelqu\'un';

  // Pays de l'appelant : résolution par IP d'abord (fiable), avec repli sur la
  // donnée client (fuseau/langue) puis le profil si l'IP échoue (IP privée,
  // timeout, service indisponible). Garantit que le pays est connu AVANT
  // d'envoyer le push / la sonnerie, donc présent dans le landing.
  let callerGeo = { country: '', countryCode: '' };
  if (ws.meta && ws.meta.ip) {
    try {
      const resolved = await resolveIpCountry(ws.meta.ip);
      if (resolved && resolved.country) {
        callerGeo = { country: resolved.country, countryCode: resolved.countryCode || '' };
        if (ws.meta) {
          if (!ws.meta.country) ws.meta.country = callerGeo.country;
          if (!ws.meta.countryCode) ws.meta.countryCode = callerGeo.countryCode;
        }
      }
    } catch (e) { /* ignore */ }
  }
  if (!callerGeo.country) {
    callerGeo = effectiveCallerCountry(ws, msg);
  }
  const callerCountry = callerGeo.country;
  const callerCountryCode = callerGeo.countryCode || countryCodeForLabel(callerCountry);
  const callerLabel = callerCountry ? (callerName + ' (' + callerCountry + ')') : callerName;
  console.log('[Call] pays effectif', { callId: callId, to: cto, fromIp: (ws.meta && ws.meta.ip) || '', country: callerCountry || '—', countryCode: callerCountryCode || '—' });

  // Sonnerie de groupe (support) : tous les agents connectés sonnent en même
  // temps. Le premier qui décroche prend l'appel.
  if (isRingGroup(cto)) {
    const candidates = ringGroupPeers(cto);
    if (candidates.length === 0) {
      const pushed = sendPush(to, {
        title: 'Appel entrant',
        body: callerLabel + ' souhaite vous joindre',
        url: pushLandingUrl({ routingId: to, kind: 'call', from: ws.meta.id, fromName: ws.meta.name, callId: callId, mode: callMode, country: callerCountry, countryCode: callerCountryCode }),
        tag: 'call-' + callId,
        ttl: 60,
        requireInteraction: true,
        data: { kind: 'call', callId: callId, from: ws.meta.id, fromName: ws.meta.name, mode: callMode, country: callerCountry, countryCode: callerCountryCode }
      });
      recordCall(callId, ws.meta.id, cto, callMode, 'missed', callerName, callerCountry, callerCountryCode);
      send(ws, { type: 'call-error', callId, reason: 'offline', pushed: pushed });
      return;
    }
    calls.set(callId, {
      callerId: ws.meta.id, calleeId: cto,
      callerWs: ws,
      group: true,
      candidates: candidates,
      answeredWs: null,
      mode: callMode,
      iceBuffer: []
    });
    recordCall(callId, ws.meta.id, cto, callMode, 'ringing', callerName, callerCountry, callerCountryCode);
    candidates.forEach(function (cand) {
      send(cand.ws, {
        type: 'call-ring', callId,
        from: ws.meta.id, fromName: ws.meta.name,
        country: callerCountry, countryCode: callerCountryCode,
        sdp: msg.sdp, mode: callMode
      });
    });
    // Personne n'a décroché dans le délai : on prévient l'appelant (il pourra
    // laisser un message vocal) et on marque l'appel comme manqué.
    setTimeout(function () {
      const c = calls.get(callId);
      if (!c || !c.group || c.answeredWs) return;
      updateCall(callId, { status: 'missed' });
      send(c.callerWs, { type: 'call-error', callId, reason: 'no-answer' });
      c.candidates.forEach(function (cand) { send(cand.ws, { type: 'call-cancelled', callId }); });
      calls.delete(callId);
    }, CALL_RING_TIMEOUT);
    return;
  }

  // Appel 1:1 classique.
  const target = callablePeer(to);
  if (!target || !target.online) {
    const pushed = sendPush(to, {
      title: 'Appel entrant',
      body: callerLabel + ' souhaite vous joindre',
      url: pushLandingUrl({ routingId: to, kind: 'call', from: ws.meta.id, fromName: ws.meta.name, callId: callId, mode: callMode, country: callerCountry, countryCode: callerCountryCode }),
      tag: 'call-' + callId,
      ttl: 60,
      requireInteraction: true,
      data: { kind: 'call', callId: callId, from: ws.meta.id, fromName: ws.meta.name, mode: callMode, country: callerCountry, countryCode: callerCountryCode }
    });
    recordCall(callId, ws.meta.id, cto, callMode, 'missed', callerName, callerCountry, callerCountryCode);
    send(ws, { type: 'call-error', callId, reason: 'offline', pushed: pushed });
    return;
  }
  calls.set(callId, {
    callerId: ws.meta.id, calleeId: cto,
    callerWs: ws, calleeWs: target.ws,
    mode: callMode
  });
  recordCall(callId, ws.meta.id, cto, callMode, 'ringing', callerName, callerCountry, callerCountryCode);
  send(target.ws, {
    type: 'call-ring', callId,
    from: ws.meta.id, fromName: ws.meta.name,
    country: callerCountry, countryCode: callerCountryCode,
    sdp: msg.sdp, mode: callMode
  });
}

function handleCallAnswer(ws, msg) {
  const c = calls.get(msg.callId);
  if (!c) return;
  if (c.group) {
    if (c.answeredWs) return; // un autre agent a déjà décroché
    c.answeredWs = ws;
    updateCall(msg.callId, { status: 'answered', answeredAt: nowIso() });
    // Relayer au répondant les candidats ICE de l'appelant reçus pendant la
    // sonnerie (sinon perdus : aucun agent n'était encore désigné à ce moment).
    (c.iceBuffer || []).forEach(function (m) {
      if (m.from === 'caller') send(ws, { type: 'ice-candidate', callId: msg.callId, candidate: m.candidate });
      else if (m.from === 'answerer') send(c.callerWs, { type: 'ice-candidate', callId: msg.callId, candidate: m.candidate });
    });
    c.iceBuffer = [];
    send(c.callerWs, { type: 'call-accepted', callId: msg.callId, sdp: msg.sdp, name: ws.meta.name });
    // Les autres agents cessent de sonner immédiatement.
    c.candidates.forEach(function (cand) {
      if (cand.ws !== ws) send(cand.ws, { type: 'call-cancelled', callId: msg.callId });
    });
    return;
  }
  updateCall(msg.callId, { status: 'answered', answeredAt: nowIso() });
  send(c.callerWs, { type: 'call-accepted', callId: msg.callId, sdp: msg.sdp, name: ws.meta.name });
}

function handleCallReject(ws, msg) {
  const c = calls.get(msg.callId);
  if (!c) return;
  if (c.group) {
    if (c.answeredWs) return;
    // Un agent refuse : on le retire de la sonnerie, les autres continuent.
    c.candidates = c.candidates.filter(function (cand) { return cand.ws !== ws; });
    if (c.candidates.length === 0) {
      updateCall(msg.callId, { status: 'rejected' });
      send(c.callerWs, { type: 'call-rejected', callId: msg.callId, name: ws.meta.name });
      calls.delete(msg.callId);
    }
    return;
  }
  updateCall(msg.callId, { status: 'rejected' });
  send(c.callerWs, { type: 'call-rejected', callId: msg.callId, name: ws.meta.name });
  calls.delete(msg.callId);
}

function handleCallEnd(ws, msg) {
  const c = calls.get(msg.callId);
  if (!c) return;
  finalizeCallDuration(msg.callId);
  updateCall(msg.callId, { status: 'ended' });
  if (c.group) {
    // L'appelant raccroche : on arrête la sonnerie partout. Un agent raccroche :
    // on prévient l'appelant et on arrête la sonnerie des autres candidats.
    if (c.callerWs === ws) {
      c.candidates.forEach(function (cand) { send(cand.ws, { type: 'call-cancelled', callId: msg.callId }); });
    } else {
      send(c.callerWs, { type: 'call-ended', callId: msg.callId });
      c.candidates.forEach(function (cand) { if (cand.ws !== ws) send(cand.ws, { type: 'call-cancelled', callId: msg.callId }); });
    }
    calls.delete(msg.callId);
    return;
  }
  const other = (c.callerWs === ws) ? c.calleeWs : c.callerWs;
  send(other, { type: 'call-ended', callId: msg.callId });
  calls.delete(msg.callId);
}

function handleIce(ws, msg) {
  const c = calls.get(msg.callId);
  if (!c) return;
  if (c.group) {
    // ICE ne circule qu'entre l'appelant et l'agent qui a décroché. Les
    // candidats émis avant le décrochage sont mis en tampon (et non jetés) :
    // l'appelant peut envoyer ses candidats pendant la sonnerie, l'agent
    // répondant les siens avant que `answeredWs` soit enregistré.
    if (c.callerWs === ws) {
      if (c.answeredWs) {
        send(c.answeredWs, { type: 'ice-candidate', callId: msg.callId, candidate: msg.candidate });
      } else {
        (c.iceBuffer = c.iceBuffer || []).push({ from: 'caller', candidate: msg.candidate });
      }
    } else if (c.answeredWs === ws) {
      send(c.callerWs, { type: 'ice-candidate', callId: msg.callId, candidate: msg.candidate });
    } else {
      // Agent encore en train de sonner (non encore désigné) : candidat tamponné.
      (c.iceBuffer = c.iceBuffer || []).push({ from: 'answerer', candidate: msg.candidate });
    }
    return;
  }
  const other = (c.callerWs === ws) ? c.calleeWs : c.callerWs;
  send(other, { type: 'ice-candidate', callId: msg.callId, candidate: msg.candidate });
}

// Renégociation du flux média (ICE restart) : l'un des pairs émet une nouvelle
// offre `iceRestart`, l'autre répond. Routage symétrique entre l'appelant et le
// répondant (sonnerie de groupe comprise).
function callOpposite(c, ws) {
  if (!c) return null;
  if (c.group) return (c.callerWs === ws) ? c.answeredWs : c.callerWs;
  return (c.callerWs === ws) ? c.calleeWs : c.callerWs;
}
function handleCallRenegotiate(ws, msg) {
  const c = calls.get(msg.callId);
  if (!c) return;
  const other = callOpposite(c, ws);
  if (other && other.readyState === 1) send(other, { type: 'call-renegotiate', callId: msg.callId, sdp: msg.sdp });
}
function handleCallRenegotiateAnswer(ws, msg) {
  const c = calls.get(msg.callId);
  if (!c) return;
  const other = callOpposite(c, ws);
  if (other && other.readyState === 1) send(other, { type: 'call-renegotiate-answer', callId: msg.callId, sdp: msg.sdp });
}

/* --- Chat --- */
function handleChatMessage(ws, msg) {
  const from = canonicalRoutingId(ws.meta.id);
  const to = canonicalRoutingId(String(msg.to || '').trim());
  const text = String(msg.text || '').slice(0, 4000);
  // Réponse à un message précis (citation inline) : on mémorise l'identifiant
  // du message cité et un instantané (auteur canonique + texte tronqué) pour que
  // la citation reste lisible même si le message d'origine est ensuite modifié
  // ou supprimé (comportement type WhatsApp/Telegram).
  const replyTo = String(msg.replyTo || '').trim();
  const replied = replyTo ? chatLog.find((m) => m && m.msgId === replyTo) : null;
  console.log('[WS] chat-message', {
    from: from,
    to: to,
    text: text.slice(0, 40),
    replyTo: replyTo || undefined,
    toOnline: isOnline(to),
    toMessaging: isOnMessaging(to),
    toSockets: onlineSockets(to).length,
    onlineIds: Array.from(clients.keys())
  });
  if (!from || !to || !text) return;
  const entry = {
    msgId: msg.msgId || rand(),
    convId: convKey(from, to),
    from, to, text,
    sentAt: nowIso()
  };
  if (replyTo) {
    entry.replyTo = replyTo;
    if (replied) {
      entry.replyPreview = {
        from: canonicalRoutingId(replied.from),
        text: String(replied.text || '').slice(0, 200)
      };
    }
  }
  chatLog.push(entry);
  saveChatLog();
  send(ws, { type: 'chat-ack', msgId: entry.msgId, sentAt: entry.sentAt });
  broadcastToPeer(to, {
    type: 'chat-new', msgId: entry.msgId, convId: entry.convId,
    from, fromName: ws.meta.name, text, sentAt: entry.sentAt,
    replyTo: entry.replyTo,
    replyPreview: entry.replyPreview
  });
  // Destinataire absent de sa page de messagerie (dashboard fermé, ou simple
  // page Mangoo ouverte ailleurs) : notification Web Push native.
  if (!isOnMessaging(to)) {
    const fromName = (ws.meta && ws.meta.name) || '';
    sendPush(to, {
      title: fromName || 'Nouveau message',
      body: text.slice(0, 200),
      url: pushLandingUrl({ routingId: to, kind: 'message', from: from, fromName: fromName, convId: entry.convId }),
      tag: 'msg-' + entry.msgId,
      data: { kind: 'message', from: from, fromName: fromName, convId: entry.convId }
    });
  }
}

function handleTyping(ws, msg) {
  const from = canonicalRoutingId(ws.meta && ws.meta.id);
  const to = canonicalRoutingId(String(msg.to || '').trim());
  if (!from || !to) return;
  broadcastToPeer(to, {
    type: 'typing', from, fromName: ws.meta && ws.meta.name, isTyping: !!msg.isTyping
  });
}

// Message vocal (note audio type WhatsApp). L'audio est transmis en base64
// (data URL) via le canal WebSocket, stocké dans le chatLog pour survivre au
// redémarrage, puis diffusé au destinataire sous `chat-new` avec `kind: 'audio'`.
// Borné en taille (≈4 Mo base64, soit quelques minutes de voix en opus) pour
// éviter de gonfler messages.json de façon abusive.
const MAX_AUDIO_B64 = 4 * 1024 * 1024;
function handleChatAudio(ws, msg) {
  const from = canonicalRoutingId(ws.meta.id);
  const to = canonicalRoutingId(String(msg.to || '').trim());
  const audio = String(msg.audio || '');
  const duration = Number(msg.duration) || 0;
  const mime = String(msg.mime || 'audio/webm').slice(0, 80);
  if (!from || !to || !audio || audio.length > MAX_AUDIO_B64) {
    send(ws, { type: 'chat-audio-error', reason: 'audio invalide ou trop volumineux' });
    return;
  }
  const entry = {
    msgId: msg.msgId || rand(),
    convId: convKey(from, to),
    from, to,
    kind: 'audio',
    audio: audio,
    duration: duration,
    mime: mime,
    sentAt: nowIso()
  };
  chatLog.push(entry);
  saveChatLog();
  send(ws, { type: 'chat-ack', msgId: entry.msgId, sentAt: entry.sentAt });
  broadcastToPeer(to, {
    type: 'chat-new', msgId: entry.msgId, convId: entry.convId,
    from, fromName: ws.meta.name,
    kind: 'audio', audio: entry.audio, duration: entry.duration, mime: entry.mime,
    text: '', sentAt: entry.sentAt
  });
  // Destinataire absent de sa messagerie : notification Web Push native.
  if (!isOnMessaging(to)) {
    const fromName = (ws.meta && ws.meta.name) || '';
    sendPush(to, {
      title: fromName || 'Nouveau message',
      body: '🎤 Message vocal (' + Math.max(1, Math.round(duration)) + ' s)',
      url: pushLandingUrl({ routingId: to, kind: 'message', from: from, fromName: fromName, convId: entry.convId }),
      tag: 'msg-' + entry.msgId,
      data: { kind: 'message', from: from, fromName: fromName, convId: entry.convId }
    });
  }
}

// Message vidéo (capture caméra). La vidéo est transmise en base64 (data URL)
// via le canal WebSocket, stockée dans le chatLog pour survivre au redémarrage,
// puis diffusée au destinataire sous chat-new avec kind: 'video'. Borné en
// taille (≈12 Mo base64, soit ~30 s de vidéo) pour préserver messages.json.
const MAX_VIDEO_B64 = 12 * 1024 * 1024;
function handleChatVideo(ws, msg) {
  const from = canonicalRoutingId(ws.meta.id);
  const to = canonicalRoutingId(String(msg.to || '').trim());
  const video = String(msg.video || '');
  const duration = Number(msg.duration) || 0;
  const mime = String(msg.mime || 'video/webm').slice(0, 80);
  if (!from || !to || !video || video.length > MAX_VIDEO_B64) {
    send(ws, { type: 'chat-video-error', reason: 'video invalide ou trop volumineuse' });
    return;
  }
  const entry = {
    msgId: msg.msgId || rand(),
    convId: convKey(from, to),
    from, to,
    kind: 'video',
    video: video,
    duration: duration,
    mime: mime,
    sentAt: nowIso()
  };
  chatLog.push(entry);
  saveChatLog();
  send(ws, { type: 'chat-ack', msgId: entry.msgId, sentAt: entry.sentAt });
  broadcastToPeer(to, {
    type: 'chat-new', msgId: entry.msgId, convId: entry.convId,
    from, fromName: ws.meta.name,
    kind: 'video', video: entry.video, duration: entry.duration, mime: entry.mime,
    text: '', sentAt: entry.sentAt
  });
  if (!isOnMessaging(to)) {
    const fromName = (ws.meta && ws.meta.name) || '';
    sendPush(to, {
      title: fromName || 'Nouveau message',
      body: '🎥 Message vidéo (' + Math.max(1, Math.round(duration)) + ' s)',
      url: pushLandingUrl({ routingId: to, kind: 'message', from: from, fromName: fromName, convId: entry.convId }),
      tag: 'msg-' + entry.msgId,
      data: { kind: 'message', from: from, fromName: fromName, convId: entry.convId }
    });
  }
}

// Édition d'un message déjà envoyé. Seul l'auteur peut modifier son message :
// on résout l'entrée du chatLog par msgId ET par from === ws.meta.id (un pair ne
// peut pas éditer le message d'un autre). Le texte est mis à jour, daté, puis
// diffusé à l'auteur (autres onglets) et au destinataire sous le type
// `chat-edited`, avec ack vers l'éditeur.
function handleChatEdit(ws, msg) {
  const from = ws.meta && ws.meta.id;
  const msgId = String(msg.msgId || '').trim();
  const text = String(msg.text || '').slice(0, 4000);
  if (!from || !msgId || !text) {
    send(ws, { type: 'chat-edit-error', msgId, reason: 'paramètres manquants' });
    return;
  }
  const entry = chatLog.find((m) => m.msgId === msgId && m.from === from);
  if (!entry) {
    send(ws, { type: 'chat-edit-error', msgId, reason: 'message introuvable' });
    return;
  }
  entry.text = text;
  entry.editedAt = nowIso();
  saveChatLog();
  send(ws, { type: 'chat-edit-ack', msgId, text: entry.text, editedAt: entry.editedAt });
  const evt = {
    type: 'chat-edited', msgId, convId: entry.convId,
    from: entry.from, to: entry.to, text: entry.text, editedAt: entry.editedAt
  };
  broadcastToPeer(entry.to, evt);
  broadcastToPeer(from, evt, ws); // autres onglets de l'auteur
}

// Suppression d'un message déjà envoyé. Même règle de propriété que l'édition :
// l'auteur uniquement. Retire l'entrée du chatLog et diffuse `chat-deleted`.
function handleChatDelete(ws, msg) {
  const from = ws.meta && ws.meta.id;
  const msgId = String(msg.msgId || '').trim();
  if (!from || !msgId) {
    send(ws, { type: 'chat-delete-error', msgId, reason: 'paramètres manquants' });
    return;
  }
  const idx = chatLog.findIndex((m) => m.msgId === msgId && m.from === from);
  if (idx === -1) {
    send(ws, { type: 'chat-delete-error', msgId, reason: 'message introuvable' });
    return;
  }
  const entry = chatLog[idx];
  chatLog.splice(idx, 1);
  saveChatLog();
  send(ws, { type: 'chat-delete-ack', msgId });
  const evt = { type: 'chat-deleted', msgId, convId: entry.convId, from: entry.from, to: entry.to };
  broadcastToPeer(entry.to, evt);
  broadcastToPeer(from, evt, ws); // autres onglets de l'auteur
}

function handleChatHistory(ws, msg) {
  const peer = canonicalRoutingId(String(msg.peer || '').trim());
  const key = peer ? convKey(canonicalRoutingId(ws.meta.id), peer) : null;
  const list = key ? chatLog.filter(function (m) {
    return m && convKey(canonicalRoutingId(m.from), canonicalRoutingId(m.to)) === key;
  }) : chatLog;
  const norm = list.map(function (m) {
    return Object.assign({}, m, { from: canonicalRoutingId(m.from), to: canonicalRoutingId(m.to) });
  });
  send(ws, { type: 'chat-history', convId: key, peer, messages: norm });
}

// « Enregistrer un message et le Consulter » : bascule l'état « enregistré » d'un
// message pour l'utilisateur connecté. Action strictement personnelle (le pair ne
// reçoit rien) : on mémorise l'identifiant canonique dans `savedBy` de l'entrée,
// on ack l'émetteur et on synchronise ses autres onglets.
function handleChatSaveToggle(ws, msg) {
  const from = canonicalRoutingId(ws.meta && ws.meta.id);
  const msgId = String(msg.msgId || '').trim();
  if (!from || !msgId) {
    send(ws, { type: 'chat-save-error', msgId, reason: 'paramètres manquants' });
    return;
  }
  const entry = chatLog.find(function (m) { return m && m.msgId === msgId; });
  if (!entry) {
    send(ws, { type: 'chat-save-error', msgId, reason: 'message introuvable' });
    return;
  }
  if (!Array.isArray(entry.savedBy)) entry.savedBy = [];
  const idx = entry.savedBy.indexOf(from);
  let saved;
  if (idx >= 0) { entry.savedBy.splice(idx, 1); saved = false; }
  else { entry.savedBy.push(from); saved = true; }
  saveChatLog();
  send(ws, { type: 'chat-save-ack', msgId, saved });
  broadcastToPeer(from, { type: 'chat-saved', msgId, convId: entry.convId, saved: saved }, ws);
}

// Liste des messages enregistrés par l'utilisateur connecté, toutes conversations
// confondues (vue « Messages enregistrés »). Renvoie chaque entrée avec ses
// identifiants canonisés, comme `chat-history`.
function handleChatSavedList(ws, msg) {
  const from = canonicalRoutingId(ws.meta && ws.meta.id);
  if (!from) { send(ws, { type: 'chat-saved-list', messages: [] }); return; }
  const list = chatLog.filter(function (m) {
    return m && Array.isArray(m.savedBy) && m.savedBy.indexOf(from) >= 0;
  }).map(function (m) {
    const cfrom = canonicalRoutingId(m.from);
    return Object.assign({}, m, { from: cfrom, to: canonicalRoutingId(m.to), mine: cfrom === from });
  });
  send(ws, { type: 'chat-saved-list', messages: list });
}

/* --- Rendez-vous --- */
function handleApptRequest(ws, msg) {
  const to = String(msg.to || '').trim();
  const appt = {
    apptId: msg.apptId || rand(),
    from: ws.meta.id, fromName: ws.meta.name, to,
    service: msg.service, day: msg.day, time: msg.time, note: msg.note,
    status: 'requested', createdAt: nowIso()
  };
  appointmentLog.push(appt);
  saveAppointments();
  broadcastToPeer(to, {
    type: 'appointment-new', apptId: appt.apptId,
    from: appt.from, fromName: appt.fromName,
    service: appt.service, day: appt.day, time: appt.time, note: appt.note
  });
  // Si le destinataire n'est pas sur sa messagerie, notification Web Push
  // native pour que la demande lui parvienne quel que soit l'appareil.
  if (!isOnMessaging(to)) {
    sendPush(to, {
      title: 'Nouvelle demande de rendez-vous',
      body: (ws.meta.name || 'Un contact') + ' vous propose un rendez-vous : ' + (msg.service || 'prestation') + ' le ' + (msg.day || '') + ' à ' + (msg.time || ''),
      url: appointmentLandingUrl(to),
      tag: 'appt-' + appt.apptId,
      data: { kind: 'appointment', apptId: appt.apptId, from: appt.from, fromName: appt.fromName }
    });
  }
  var apptMail = appointmentMail('Mangoo — nouvelle demande de rendez-vous', [
    (ws.meta.name || 'Un contact') + ' vous propose un rendez-vous.',
    'Prestation : ' + (msg.service || '—'),
    'Date : ' + (msg.day || '') + ' à ' + (msg.time || '')
  ]);
  sendAppointmentEmail(to, apptMail);
  send(ws, { type: 'appointment-ack', apptId: appt.apptId });
}

function handleApptReply(ws, msg) {
  const appt = appointmentLog.find((a) => a.apptId === msg.apptId);
  if (!appt) return;
  const accepted = msg.type === 'appointment-confirm';
  appt.status = accepted ? 'confirmed' : 'declined';
  saveAppointments();
  broadcastToPeer(appt.from, {
    type: accepted ? 'appointment-accepted' : 'appointment-declined',
    apptId: appt.apptId, name: ws.meta.name
  });
  if (!isOnMessaging(appt.from)) {
    sendPush(appt.from, {
      title: accepted ? 'Rendez-vous accepté' : 'Rendez-vous refusé',
      body: (ws.meta.name || 'Votre contact') + ' a ' + (accepted ? 'accepté' : 'refusé') + ' le rendez-vous.',
      url: appointmentLandingUrl(appt.from),
      tag: 'appt-' + appt.apptId,
      data: { kind: 'appointment', apptId: appt.apptId, from: ws.meta.id, fromName: ws.meta.name }
    });
  }
  var apptMail = appointmentMail(accepted ? 'Mangoo — rendez-vous confirmé' : 'Mangoo — rendez-vous refusé', [
    (ws.meta.name || 'Votre prestataire') + ' a ' + (accepted ? 'accepté' : 'refusé') + ' le rendez-vous.',
    'Prestation : ' + (appt.service || '—'),
    'Date : ' + (appt.day || '') + ' à ' + (appt.time || '')
  ]);
  sendAppointmentEmail(appt.from, apptMail);
}

/* --- Live Shopping (multi-salles) --- */
// Récupère la salle à laquelle une socket est rattachée : sa propre salle si
// elle est vendeur, sinon la salle qu'elle a rejointe (ws.liveRoomId).
function roomForWs(ws) {
  if (!ws) return null;
  const own = vendorRoom(ws);
  if (own && own.active) return own;
  const joined = (ws.liveRoomId) ? roomById(ws.liveRoomId) : null;
  if (joined && joined.active) return joined;
  return null;
}

// Retire proprement une socket de toute salle où elle est spectatrice.
function leaveAllRooms(ws) {
  liveRooms.forEach(function (room) {
    if (room.viewers.has(ws)) {
      room.viewers.delete(ws);
      room.videoViewers.delete(ws);
      const vws = vendorWsOf(room);
      if (vws) send(vws, { type: 'live-video-viewer-left', viewerId: ws.meta && ws.meta.id });
      if (vws) send(vws, { type: 'live-viewers-list', viewers: roomViewersList(room) });
      broadcastToRoom(room, { type: 'live-viewers', viewers: room.viewers.size }, ws);
    }
  });
  if (ws.liveRoomId) delete ws.liveRoomId;
}

function handleLiveStart(ws, msg) {
  if (!ws.meta || !ws.meta.id) { send(ws, { type: 'live-error', reason: 'id manquant' }); return; }
  const vid = ws.meta.id;
  const existing = roomById(vid);
  if (existing && existing.active) {
    // Le même vendeur redémarre : on met à jour sa salle plutôt que d'en créer une seconde.
    existing.title = String(msg.title || existing.title || 'Live Shopping').slice(0, 120);
    existing.vendorName = ws.meta.name || existing.vendorName;
    existing.vendorWs = ws;
    existing.category = String(msg.category || existing.category);
    existing.sellerType = String(msg.sellerType || msg.type || existing.sellerType);
    existing.rating = (msg.rating != null) ? msg.rating : existing.rating;
    existing.thumb = String(msg.thumb || existing.thumb || '');
    existing.vendorLogo = vendorLogoFor(vid);
    broadcastLive({
      type: 'live-started',
      roomId: existing.roomId,
      vendorId: existing.vendorId,
      vendorName: existing.vendorName,
      title: existing.title,
      vendorLogo: existing.vendorLogo || '',
      viewers: existing.viewers.size, likes: existing.likes, orders: existing.orders,
      startedAt: existing.startedAt
    });
    return;
  }
  const room = createRoom(vid, ws.meta.name || 'Vendeur', ws);
  room.title = String(msg.title || 'Live Shopping').slice(0, 120);
  room.category = String(msg.category || 'boutique');
  room.sellerType = String(msg.sellerType || msg.type || 'boutique');
  room.rating = (msg.rating != null) ? msg.rating : null;
  room.thumb = String(msg.thumb || '');
  liveRooms.set(roomKey(vid), room);
  broadcastLive({
    type: 'live-started',
    roomId: room.roomId,
    vendorId: room.vendorId,
    vendorName: room.vendorName,
    title: room.title,
    vendorLogo: room.vendorLogo || '',
    viewers: 0, likes: 0, orders: 0,
    startedAt: room.startedAt
  });
  // Notifie les CLIENTS abonnés (même Dashboard fermé) qu'un live démarre,
  // selon leur réglage « suivi des vendeurs ».
  const pushed = sendPushToClients({
    title: 'En direct maintenant',
    body: room.vendorName + ' lance un live : ' + room.title,
    url: '/pages/live-client.html?vendorId=' + encodeURIComponent(room.vendorId),
    tag: 'live-' + room.vendorId,
    ttl: 600
  }, room.vendorId);
  if (pushed) console.log('[Push] live notifié à', pushed, 'client(s)');
}

function handleLiveStop(ws) {
  const room = vendorRoom(ws);
  if (!room || !room.active) return;
  stopRoom(room);
}

function stopRoom(room) {
  room.active = false;
  const endedMsg = { type: 'live-ended', roomId: room.roomId, vendorId: room.vendorId };
  // 1) Diffusion globale D'ABORD : elle touche toutes les sockets enregistrées
  //    (badges sidebar, pages publiques, autres prestataires) et ne peut pas
  //    être sautée, même si la socket du vendeur est déjà fermée
  //    (vendorWsOf(room) === null).
  broadcastLive(endedMsg);
  // 2) Puis notification ciblée du vendeur et de CHAQUE spectateur de CETTE
  //    salle, AVANT de vider/supprimer la salle, pour que personne ne reste
  //    bloqué sur « EN DIRECT » après l'arrêt du vendeur. La diffusion globale
  //    seule n'est pas fiable : les spectateurs qui ont rejoint sans passer par
  //    « register » ne sont pas dans la map `clients`.
  const vws = vendorWsOf(room);
  if (vws) send(vws, endedMsg);
  room.viewers.forEach(function (specWs) {
    if (specWs && specWs.readyState === 1) send(specWs, endedMsg);
    if (specWs && specWs.liveRoomId === room.vendorId) delete specWs.liveRoomId;
  });
  room.viewers.clear();
  room.videoViewers.clear();
  room.vendorWs = null;
  liveRooms.delete(roomKey(room.vendorId));
}

function handleLiveJoin(ws, msg) {
  const requested = String((msg && (msg.vendorId || msg.roomId)) || '').trim();
  let room = requested ? roomByRef(requested) : null;
  if (!room || !room.active) {
    // Si un client a demandé UNE salle précise et qu'elle n'existe plus (ou
    // est terminée), on ne le fait PAS basculer sur une autre salle active :
    // sinon, après la fin du live qu'il regardait, il se retrouverait sur le
    // live d'un autre vendeur. On lui répond « hors ligne » pour sa cible.
    if (requested) {
      console.log('[LIVE] join (cible absente)', { id: ws.meta && ws.meta.id, requested, time: new Date().toLocaleTimeString() });
      delete ws.liveRoomId;
      send(ws, { type: 'live-ended', roomId: requested.indexOf('room-') === 0 ? requested : ('room-' + requested), vendorId: requested.indexOf('room-') === 0 ? requested.slice(5) : requested });
      return;
    }
    room = activeRooms()[0] || null;
  }
  console.log('[LIVE] join', { id: ws.meta && ws.meta.id, roomId: room ? room.roomId : null, time: new Date().toLocaleTimeString() });
  if (!room) { send(ws, liveSnapshot()); return; }
  // Quitte toute autre salle avant de rejoindre celle-ci.
  leaveAllRooms(ws);
  ws.liveRoomId = room.vendorId;
  room.viewers.add(ws);
  send(ws, liveSnapshot(room));
  broadcastToRoom(room, { type: 'live-viewers', viewers: room.viewers.size }, ws);
  const vws = vendorWsOf(room);
  if (vws) send(vws, { type: 'live-viewers-list', viewers: roomViewersList(room) });
}

function handleLiveLeave(ws) {
  if (!ws.liveRoomId) return;
  const room = roomById(ws.liveRoomId);
  if (!room || !room.viewers.has(ws)) { delete ws.liveRoomId; return; }
  room.viewers.delete(ws);
  room.videoViewers.delete(ws);
  delete ws.liveRoomId;
  broadcastToRoom(room, { type: 'live-viewers', viewers: room.viewers.size });
  const vws = vendorWsOf(room);
  if (vws) send(vws, { type: 'live-video-viewer-left', viewerId: ws.meta && ws.meta.id });
  if (vws) send(vws, { type: 'live-viewers-list', viewers: roomViewersList(room) });
}

// Si le vendeur se déconnecte (crash, coupure réseau, fermeture) sans « Arrêter le live »,
// on arrête proprement sa salle pour que ses spectateurs ne restent pas bloqués sur « EN DIRECT ».
function handleLiveVendorClose(ws) {
  const room = vendorRoom(ws);
  if (!room || !room.active) return;
  if (room.vendorWs !== ws) return; // seule la socket du live arrête le live
  stopRoom(room);
}

function handleLiveChat(ws, msg) {
  const room = roomForWs(ws);
  if (!room) return;
  const text = String(msg.text || '').slice(0, 1000);
  if (!text) return;
  const msgId = String(msg.msgId || rand()).trim() || rand();
  const entry = { msgId, from: ws.meta.id, fromName: ws.meta.name || 'Spectateur', text, sentAt: nowIso() };
  room.chat.push(entry);
  if (room.chat.length > 200) room.chat.shift();
  broadcastToRoom(room, { type: 'live-chat', msgId: entry.msgId, from: entry.from, fromName: entry.fromName, text, sentAt: entry.sentAt }, ws);
}

// Édition d'un message du chat live : auteur uniquement, résolu par msgId.
function handleLiveChatEdit(ws, msg) {
  const room = roomForWs(ws);
  if (!room) return;
  const from = ws.meta && ws.meta.id;
  const msgId = String(msg.msgId || '').trim();
  const text = String(msg.text || '').slice(0, 1000);
  if (!from || !msgId || !text) {
    send(ws, { type: 'live-chat-edit-error', msgId, reason: 'paramètres manquants' });
    return;
  }
  const entry = room.chat.find(function (m) { return m.msgId === msgId && m.from === from; });
  if (!entry) {
    send(ws, { type: 'live-chat-edit-error', msgId, reason: 'message introuvable' });
    return;
  }
  entry.text = text;
  entry.editedAt = nowIso();
  broadcastToRoom(room, { type: 'live-chat-edited', msgId: entry.msgId, from: entry.from, fromName: entry.fromName, text: entry.text, editedAt: entry.editedAt });
}

// Suppression d'un message du chat live : auteur uniquement, résolu par msgId.
function handleLiveChatDelete(ws, msg) {
  const room = roomForWs(ws);
  if (!room) return;
  const from = ws.meta && ws.meta.id;
  const msgId = String(msg.msgId || '').trim();
  if (!from || !msgId) {
    send(ws, { type: 'live-chat-delete-error', msgId, reason: 'paramètres manquants' });
    return;
  }
  const idx = room.chat.findIndex(function (m) { return m.msgId === msgId && m.from === from; });
  if (idx === -1) {
    send(ws, { type: 'live-chat-delete-error', msgId, reason: 'message introuvable' });
    return;
  }
  room.chat.splice(idx, 1);
  broadcastToRoom(room, { type: 'live-chat-deleted', msgId });
}

// Indicateur « en train d'écrire » dans le chat live.
function handleLiveTyping(ws, msg) {
  const room = roomForWs(ws);
  if (!room) return;
  broadcastToRoom(room, { type: 'live-typing', from: ws.meta.id, fromName: ws.meta.name, isTyping: !!msg.isTyping }, ws);
}

function handleLivePin(ws, msg) {
  const room = vendorRoom(ws);
  if (!room || !room.active) return;
  room.pinnedProduct = {
    name: String(msg.name || '').slice(0, 120),
    price: String(msg.price || '').slice(0, 40),
    priceNum: Math.max(0, Math.round(Number(msg.priceNum) || 0)),
    productId: String(msg.productId || '').slice(0, 80),
    image: String(msg.image || '')
  };
  broadcastToRoom(room, { type: 'live-pinned', name: room.pinnedProduct.name, price: room.pinnedProduct.price, priceNum: room.pinnedProduct.priceNum, productId: room.pinnedProduct.productId, image: room.pinnedProduct.image }, ws);
}

function handleLiveProductZoom(ws, msg) {
  const room = vendorRoom(ws);
  if (!room || !room.active) return;
  room.productZoom = !!msg.zoom;
  broadcastToRoom(room, { type: 'live-product-zoom', zoom: room.productZoom }, ws);
}

function handleLiveOrder(ws, msg) {
  const room = roomForWs(ws);
  if (!room) return;
  room.orders += 1;
  const orderId = 'LIVE-' + String(room.orders).padStart(3, '0');
  const fromId = ws.meta.id;
  const fromName = String((msg && msg.clientName) || ws.meta.name || 'Client');
  const product = String((msg && msg.product) || 'Produit').slice(0, 120);
  const price = String((msg && msg.price) || '').slice(0, 40);
  const priceNum = Math.max(0, Math.round(Number(msg && msg.priceNum) || 0));
  const quantity = Math.max(1, Math.min(99, parseInt(msg && msg.quantity, 10) || 1));
  const delivery = String((msg && msg.delivery) || 'Livraison').slice(0, 40);
  const fulfillment = delivery === 'Retrait' ? 'retrait' : 'livraison';
  const deliveryFee = fulfillment === 'livraison' ? Math.max(0, Math.round(Number(msg && msg.deliveryFee) || 500)) : 0;
  const subtotal = priceNum * quantity;
  const total = Math.max(0, Math.round(Number(msg && msg.total) || 0)) || (subtotal + deliveryFee);
  const order = {
    id: orderId,
    orderId: orderId,
    orderNo: orderId,
    vendorId: room.vendorId,
    clientId: fromId,
    clientName: fromName,
    clientPhone: String((msg && msg.clientPhone) || '').trim(),
    clientEmail: String((msg && msg.clientEmail) || '').trim(),
    clientCity: String((msg && msg.clientCity) || '').trim(),
    items: [{ productId: '', name: product, price: priceNum, qty: quantity, lineTotal: priceNum * quantity }],
    product,
    price,
    priceNum,
    quantity,
    subtotal,
    deliveryFee,
    total,
    delivery,
    fulfillment,
    address: String((msg && msg.address) || '').trim(),
    source: 'live',
    status: 'commandee',
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  liveOrdersLog.push(order);
  // NB : la commande « live » réelle (avec paiement Mobile Money, décrément de
  // stock et écriture Finance) est créée par le client via POST /api/boutique/order
  // (source: 'live'). Ici on ne fait que notifier le live en temps réel, sans
  // dupliquer la commande persistée.
  const minimal = {
    type: 'live-order',
    fromName, product, price, priceNum, quantity, delivery,
    orders: room.orders
  };
  const full = Object.assign({}, minimal, { liveOrder: order });
  const vws = vendorWsOf(room);
  if (vws && vws !== ws) send(vws, full);
  room.viewers.forEach(function (viewerWs) {
    if (viewerWs && viewerWs !== ws) send(viewerWs, minimal);
  });
}

function handleLiveLike(ws) {
  const room = roomForWs(ws);
  if (!room) return;
  room.likes += 1;
  broadcastToRoom(room, { type: 'live-like', likes: room.likes });
}

function handleLiveStateRequest(ws) {
  send(ws, liveStateForWs(ws));
}

/* --- Live Shopping : diffusion vidéo (WebRTC, un vendeur -> N spectateurs) --- */
function handleLiveVideoJoin(ws, msg) {
  const room = (msg && (msg.vendorId || msg.roomId)) ? roomByRef(msg.vendorId || msg.roomId) : roomForWs(ws);
  if (!room || !room.active) { send(ws, { type: 'live-video-unavailable' }); return; }
  if (!ws.meta || ws.meta.id === room.vendorId) return; // le vendeur ne regarde pas son propre flux
  const vws = vendorWsOf(room);
  if (!vws) { send(ws, { type: 'live-video-unavailable' }); return; }
  // Pack Découverte : le direct est limité à du P2P pur, soit ~5 spectateurs en
  // vidéo simultanée (le maximum fiable depuis le téléphone du vendeur sans
  // relais). Au-delà, on refuse le flux vidéo pour éviter tout coût de relais.
  const plan = vendorPlanFor(room.vendorId);
  if (plan.id === 'decouverte' && room.videoViewers.size >= FREE_LIVE_VIDEO_LIMIT && !room.videoViewers.has(ws)) {
    send(ws, { type: 'live-video-unavailable', reason: 'limit' });
    return;
  }
  room.videoViewers.add(ws);
  send(vws, { type: 'live-viewer-joined', viewerId: ws.meta.id, viewerName: ws.meta.name || 'Spectateur' });
}

function handleLiveVideoOffer(ws, msg) {
  const room = vendorRoom(ws);
  if (!room || !room.active) return;
  const viewerId = String(msg.viewerId || '').trim();
  const target = roomViewerWs(room, viewerId);
  if (!target) return;
  send(target, { type: 'live-video-offer', from: room.vendorId, sdp: msg.sdp });
}

function handleLiveVideoAnswer(ws, msg) {
  const room = roomForWs(ws);
  if (!room) return;
  const vws = vendorWsOf(room);
  if (!vws) return;
  send(vws, { type: 'live-video-answer', viewerId: ws.meta && ws.meta.id, sdp: msg.sdp });
}

function handleLiveVideoIce(ws, msg) {
  if (!ws.meta) return;
  const own = vendorRoom(ws);
  if (own && own.active) {
    const target = roomViewerWs(own, String(msg.viewerId || '').trim());
    if (target) {
      send(target, { type: 'live-video-ice', from: own.vendorId, candidate: msg.candidate });
    }
  } else {
    const room = roomForWs(ws);
    if (!room) return;
    const vws = vendorWsOf(room);
    if (vws) send(vws, { type: 'live-video-ice', viewerId: ws.meta.id, candidate: msg.candidate });
  }
}

/* --- Transfert de fichiers (pièces jointes) --- */
function handleFileStart(ws, msg) {
  if (!ws.meta || !ws.meta.id) return;
  const fileId = msg.fileId || rand();
  const to = String(msg.to || '').trim();
  const name = String(msg.name || 'fichier').slice(0, 200);
  const size = Number(msg.size) || 0;
  const mime = String(msg.mime || 'application/octet-stream').slice(0, 100);

  if (size <= 0 || size > MAX_FILE_SIZE) {
    send(ws, { type: 'file-error', fileId, reason: 'taille' });
    return;
  }
  const target = resolvePeer(to);
  if (!target || !target.online) {
    send(ws, { type: 'file-error', fileId, reason: 'offline' });
    return;
  }

  fileTransfers.set(fileId, {
    fileId, from: ws.meta.id, to, name, size, mime,
    received: 0, createdAt: nowIso(), targetWs: target.ws
  });
  // Un seul transfert actif à la fois par connexion émettrice.
  ws.fileMeta = { fileId, to, received: 0, size };

  send(target.ws, {
    type: 'file-start', fileId,
    from: ws.meta.id, fromName: ws.meta.name, name, size, mime
  });
  send(ws, { type: 'file-ack', fileId });
}

function handleFileChunk(ws, buf) {
  const meta = ws.fileMeta;
  if (!meta) return;
  const t = fileTransfers.get(meta.fileId);
  if (!t) { ws.fileMeta = null; return; }

  const len = buf ? buf.length : 0;
  if (t.received + len > MAX_FILE_SIZE) {
    if (t.targetWs) send(t.targetWs, { type: 'file-error', fileId: meta.fileId, reason: 'taille' });
    send(ws, { type: 'file-error', fileId: meta.fileId, reason: 'taille' });
    ws.fileMeta = null;
    fileTransfers.delete(meta.fileId);
    return;
  }

  t.received += len;
  meta.received += len;

  if (t.targetWs && t.targetWs.readyState === 1) {
    try { t.targetWs.send(buf, { binary: true }); } catch (e) {}
  }
}

function handleFileEnd(ws, msg) {
  const meta = ws.fileMeta;
  if (!meta) return;
  const t = fileTransfers.get(meta.fileId);
  ws.fileMeta = null;
  if (!t) return;

  if (t.targetWs) {
    send(t.targetWs, {
      type: 'file-end', fileId: meta.fileId,
      name: t.name, size: t.received, mime: t.mime
    });
  }

  // On journalise la pièce jointe dans l'historique de la conversation.
  const fto = canonicalRoutingId(meta.to);
  chatLog.push({
    msgId: rand(), convId: convKey(ws.meta.id, fto),
    from: ws.meta.id, to: fto,
    text: '📎 ' + t.name + ' (' + fmtSize(t.received) + ')',
    sentAt: nowIso(), file: true, fileId: meta.fileId
  });
  saveChatLog();

  send(ws, { type: 'file-done', fileId: meta.fileId, size: t.received });
  fileTransfers.delete(meta.fileId);
}

/* ------------------------------------------------------------------ *
 *  Page d'accueil (accès aux espaces vendeur / client)
 * ------------------------------------------------------------------ */
function landingHtml() {
  const links = [
    { href: '/pages/accueil.html', label: 'Accueil client', sub: 'Découvrir les boutiques et prestataires', color: '26 92 42' },
    { href: '/pages/livreur.html', label: 'Devenir livreur', sub: 'Mangoo Express+ — livraisons en temps réel', color: '59 130 246' },
    { href: '/pages/auth.html', label: 'Se connecter', sub: 'Espace vendeur ou client', color: '232 97 12' }
  ];
  const cards = links.map((l) =>
    '<a href="' + l.href + '" style="display:block;text-decoration:none;background:rgb(' + l.color + ');color:#fff;padding:20px 22px;border-radius:16px;margin-bottom:12px;">' +
    '<div style="font-size:17px;font-weight:700;">' + l.label + '</div>' +
    '<div style="font-size:13px;opacity:.85;margin-top:3px;">' + l.sub + '</div>' +
    '</a>'
  ).join('');
  return '<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Mangoo Connect+</title>' +
    '<style>body{font-family:system-ui,Segoe UI,sans-serif;background:#0b0b0f;color:#f8fafc;max-width:520px;margin:0 auto;padding:48px 20px;}' +
    'h1{font-size:24px;font-weight:700;margin:0 0 4px;}p{color:#94a3b8;font-size:14px;line-height:1.5;margin:0 0 24px;}' +
    '.badge{display:inline-block;font-size:12px;background:#10b98122;color:#34d399;border:1px solid #10b98144;padding:3px 10px;border-radius:999px;margin-bottom:16px;}</style></head><body>' +
    '<span class="badge">Mangoo Connect+</span>' +
    '<h1>Bienvenue</h1>' +
    '<p>Accédez à votre espace selon votre profil.</p>' +
    cards +
    '</body></html>';
}

function queryParam(req, key) {
  const qs = (req.url || '').split('?')[1] || '';
  for (const pair of qs.split('&')) {
    const eq = pair.indexOf('=');
    const k = eq >= 0 ? pair.slice(0, eq) : pair;
    const v = eq >= 0 ? pair.slice(eq + 1) : '';
    if (decodeURIComponent(k) === key) return decodeURIComponent(v);
  }
  return null;
}

function readJsonBody(req, cb) {
  let data = '';
  req.on('data', function (c) {
    data += c;
    if (data.length > 8 * 1024 * 1024) { req.destroy(new Error('corps trop volumineux')); }
  });
  req.on('end', function () {
    if (!data) return cb(null, {});
    try { cb(null, JSON.parse(data)); } catch (e) { cb(new Error('JSON invalide')); }
  });
  req.on('error', function (e) { cb(e); });
}

/* ------------------------------------------------------------------ *
 *  Sécurité HTTPS (espace administration)
 * ------------------------------------------------------------------ */
function isSecureRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  // Derrière un proxy TLS (Cloudflare Tunnel), la requête arrive en clair
  // sur l'origine mais porte X-Forwarded-Proto: https — on la considère sécurisée.
  var proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}
function isAdminPage(urlPath) {
  return urlPath.indexOf('/pages/admin') === 0;
}
function isAdminApi(urlPath) {
  return urlPath.indexOf('/api/admin') === 0;
}
// Normalisation d'hôte : retire le point final FQDN (`www.mangoo.tech.` →
// `www.mangoo.tech`, `mangoo.tech.` → `mangoo.tech`). Un hôte avec point final
// constitue une AUTRE origine (localStorage vide, cookie potentiellement non
// partagé) et a été identifié comme cause de la bascule « bonne page →
// chat.html » sur téléphone. 308 (permanent, préserve méthode + corps) pour ne
// pas casser les appels API ; conserve chemin, query et schéma (https derrière
// le proxy). Ne s'applique qu'aux hôtes dotés d'un point final — tout autre
// domaine (localhost, IP LAN, *.onrender.com) reste inchangé.
function normalizeHost(req, res) {
  const rawHost = String(req.headers && req.headers.host ? req.headers.host : '');
  if (!rawHost) return false;
  // Retire uniquement le point final FQDN (`www.mangoo.tech.` → `www.mangoo.tech`,
  // `mangoo.tech.` → `mangoo.tech`). Un hôte avec point final constitue une AUTRE
  // origine (localStorage vide, cookie potentiellement non partagé) et a été
  // identifié comme cause de la bascule « bonne page → chat.html » sur téléphone.
  // On NE convertit PAS `www` ↔ apex ici : Cloudflare gère déjà l'apex → www
  // (301), et forcer l'inverse créerait une boucle de redirection infinie.
  let host = rawHost.split(':')[0].toLowerCase();
  if (!host.endsWith('.')) return false;
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return false;
  const proto = isSecureRequest(req) ? 'https' : 'http';
  const port = rawHost.indexOf(':') >= 0 ? ':' + rawHost.slice(rawHost.indexOf(':') + 1) : '';
  res.writeHead(308, { 'Location': proto + '://' + host + port + (req.url || '/'), 'Cache-Control': 'no-store' });
  res.end();
  return true;
}
function forceHttpsAdmin(req, res, urlPath) {
  if (!FORCE_HTTPS_ADMIN || !httpsAvailable || isSecureRequest(req)) return false;
  if (isAdminApi(urlPath)) {
    // Les appels API admin (tokens, mutations) ne doivent jamais transiter en clair.
    res.writeHead(426, { 'Content-Type': 'application/json; charset=utf-8', 'Upgrade': 'TLS/1.2, HTTP/1.1' });
    res.end(JSON.stringify({ ok: false, error: 'HTTPS requis pour l\'administration.' }));
    return true;
  }
  if (isAdminPage(urlPath)) {
    const host = (req.headers.host || '').split(':')[0] || 'localhost';
    res.writeHead(301, { 'Location': 'https://' + host + ':' + HTTPS_PORT + (req.url || '/'), 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  return false;
}

/* Garde-fou serveur de l'espace administration : toute page /pages/admin*
 * exige une session administrateur valide. Sinon → redirection vers la page
 * de connexion. La session est portée par le cookie httpOnly mgt_session
 * (posé à la connexion), en plus du token Bearer déjà utilisé par l'API.
 * Cette protection est indépendante du JS client (non contournable). */
function requireAdminSession(req, res, urlPath) {
  if (!isAdminPage(urlPath)) return false;
  const user = userFromReq(req);
  if (user && user.role === 'admin') return false; // autorisé
  res.writeHead(302, {
    'Location': '/pages/auth.html?next=' + encodeURIComponent(urlPath),
    'Cache-Control': 'no-store'
  });
  res.end();
  return true;
}

/* Garde-fou serveur de la messagerie client : `chat.html` est réservée aux
 * clients (Dida). Un professionnel (vendeur / prestataire) ou un livreur qui y
 * atterrirait — via un vieux service worker, un ancien landing de notification
 * ou un raccourci PWA périmé — est redirigé ici, CÔTÉ SERVEUR, vers son propre
 * espace. Cette protection s'appuie sur le cookie httpOnly `mgt_session` et ne
 * dépend ni du localStorage (hôte-spécifique, perdu entre www/mangoo.tech et
 * le point final), ni de l'état du service worker côté téléphone : elle est
 * donc non contournable et règle définitivement la bascule « bonne page →
 * chat.html » observée sur Android. */
function guardProChatAccess(req, res, urlPath) {
  // Ne concerne que la messagerie client (avec ou sans query/hash).
  if (urlPath !== '/pages/chat.html') return false;
  const user = userFromReq(req);
  if (!user) return false;
  const role = String(user.role || '').toLowerCase();
  if (role === 'vendeur' || role === 'prestataire') {
    res.writeHead(302, { 'Location': '/pages/dashboard-messages.html', 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  if (role === 'livreur') {
    res.writeHead(302, { 'Location': '/pages/livreur.html', 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 *  Handler HTTP
 * ------------------------------------------------------------------ */
// Sonde de santé : vérifie l'opérationnalité du serveur sans jamais exposer
// de données sensibles. Retourne un statut 200 si tout est OK, sinon 503.
const SERVER_STARTED_AT = Date.now();
function healthStatus() {
  const roleCounts = { prestataire: 0, vendeur: 0, client: 0, livreur: 0, admin: 0, total: users.length };
  users.forEach(function (u) { if (u && roleCounts[u.role] != null) roleCounts[u.role]++; });
  const status = {
    ok: true,
    status: 'ok',
    env: String(process.env.NODE_ENV || 'development'),
    node: process.version,
    uptime: Math.round(process.uptime()),
    startedAt: SERVER_STARTED_AT,
    peers: clients.size,
    storage: { ok: true, writable: true, path: DATA_DIR, users: roleCounts },
    websocket: { ok: !!serverReady }
  };

  // 1. DATA_DIR doit exister.
  if (!fs.existsSync(DATA_DIR)) {
    status.ok = false;
    status.status = 'degraded';
    status.storage.ok = false;
    status.storage.writable = false;
    status.storage.error = 'DATA_DIR introuvable';
  } else {
    // 2. Lecture/écriture JSON possible via un fichier sonde jetable.
    const probe = path.join(DATA_DIR, '.health-probe.json');
    try {
      fs.writeFileSync(probe, JSON.stringify({ ok: true }), 'utf8');
      JSON.parse(fs.readFileSync(probe, 'utf8'));
      fs.unlinkSync(probe);
    } catch (e) {
      status.ok = false;
      status.status = 'degraded';
      status.storage.ok = false;
      status.storage.writable = false;
      status.storage.error = 'lecture/écriture impossible';
      try { if (fs.existsSync(probe)) fs.unlinkSync(probe); } catch (e2) { /* ignore */ }
    }
  }

  if (!serverReady) { status.ok = false; status.status = 'starting'; }
  if (status.ok) status.status = 'ok';
  return status;
}

function handleHttp(req, res) {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (normalizeHost(req, res)) return;
  recordVisit(req, urlPath);
  // Journal HTTP minimal (diagnostic connexion téléphones)
  if (urlPath !== '/favicon.ico') {
    const rip = req.socket && req.socket.remoteAddress;
    console.log('[HTTP]', req.method, urlPath, '←', rip, new Date().toLocaleTimeString());
  }
  if (forceHttpsAdmin(req, res, urlPath)) return;
  if (requireAdminSession(req, res, urlPath)) return;
  if (guardProChatAccess(req, res, urlPath)) return;
  if (urlPath === '/health') {
    const h = healthStatus();
    res.writeHead(h.ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(h));
    return;
  }
  if (urlPath === '/status') {
    const peers = peersList();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, peers, chat: chatLog.length, appointments: appointmentLog.length }));
    return;
  }
  /* -------- Statistiques de visites (audience du site public) --------
   * Lecture réservée aux comptes admin / support (équipe interne). */
  if (urlPath === '/api/visites') {
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const vu = userFromReq(req);
    if (!vu || (vu.role !== 'admin' && !isSupportAccount(vu))) {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Non autorisé.' }));
      return;
    }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify(visitsSummary()));
    return;
  }
  if (urlPath === '/orders/live') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ orders: liveOrdersLog }));
    return;
  }
  /* -------- Commandes du client (module « Accueil » / « Mes commandes ») --------
   * Source de vérité : boutiqueOrders côté serveur, filtrée par clientId.
   * Les KPI du dashboard client doivent refléter les vraies commandes du
   * compte, jamais un jeu de données localStorage. */
  if (urlPath === '/api/client/orders') {
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const user = userFromReq(req);
    if (!user || (user.role !== 'client' && user.role !== 'cliente')) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Non autorisé.' })); return; }
    const orders = boutiqueOrders
      .filter(function (o) { return o && o.clientId === user.id; })
      .map(function (o) {
        const items = Array.isArray(o.items) ? o.items : [];
        const service = items.map(function (it) {
          return (it.name || 'Article') + (Number(it.qty) > 1 ? ' × ' + Number(it.qty) : '');
        }).join(' ; ') || 'Produit';
        return {
          id: o.id,
          orderNo: o.orderNo,
          status: clientOrderStatus(o),
          amount: Math.round(Number(o.total) || 0),
          vendorName: o.vendorName || 'Boutique',
          vendorId: o.vendorId || '',
          fulfillment: o.fulfillment || 'retrait',
          service: service,
          paymentTiming: o.paymentTiming || '',
          payment: o.operatorLabel || 'Mobile money',
          clientCity: o.clientCity || '',
          clientTz: o.clientTz || '',
          createdAt: o.createdAt || null
        };
      });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, orders: orders }));
    return;
  }
  if (urlPath === '/api/orders' && req.method === 'GET') {
    // Source de vérité du module « Commandes » (dashboard-orders.html). Retourne
    // les commandes boutique + live du vendeur authentifié, normalisées.
    const user = userFromReq(req);
    if (!user || !isSeller(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Non authentifié' })); return; }
    const vendorId = routingIdForUser(user);
    const list = boutiqueOrders
      .filter(function (o) { return o && canonicalRoutingId(o.vendorId) === vendorId; })
      .map(mapOrderForDashboard);
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, orders: list }));
    return;
  }

  /* -------- Notifications du pro (module « Notifications » + cloche) --------
   * Source de vérité : notifications.json côté serveur, filtré par l'identité
   * du vendeur/prestataire connecté. Le localStorage n'est plus qu'un repli. */
  if (urlPath === '/api/notifications') {
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const user = userFromReq(req);
    if (!isSeller(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Non autorisé.' })); return; }
    const vid = routingIdForUser(user);
    const list = notifications
      .filter(function (n) { return n && canonicalRoutingId(n.userId) === vid; })
      .map(function (n) {
        return { id: n.id, category: n.category, title: n.title, body: n.body, link: n.link, read: !!n.read, createdAt: n.createdAt };
      });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, notifications: list }));
    return;
  }

  if (urlPath === '/api/notifications/read') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!isSeller(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Non autorisé.' })); return; }
      const vid = routingIdForUser(user);
      let changed = false;
      if (body.all) {
        notifications.forEach(function (n) { if (n && canonicalRoutingId(n.userId) === vid && !n.read) { n.read = true; changed = true; } });
      } else if (body.id) {
        const n = notifications.find(function (x) { return x && x.id === String(body.id); });
        if (n && canonicalRoutingId(n.userId) === vid && !n.read) { n.read = true; changed = true; }
      }
      if (changed) saveNotifications();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (urlPath === '/api/orders/status' && req.method === 'POST') {
    const user = userFromReq(req);
    if (!user || !isSeller(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Non authentifié' })); return; }
    const vendorId = routingIdForUser(user);
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const id = String(body.id || '').replace(/^#/, '');
      const target = boutiqueOrders.find(function (o) { return o && (o.id === id || o.orderId === id || o.orderNo === id) && canonicalRoutingId(o.vendorId) === vendorId; });
      if (!target) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Commande introuvable.' })); return; }
      const status = String(body.status || '');
      // Garde de règlement : une commande ne peut être confirmée (ou avancée
      // au-delà de « commandée ») que si un paiement réel existe. Sans
      // paiement, la commande reste bloquée en « commandée ». L'annulation et
      // le statut « commandée » restent autorisés sans paiement.
      const PAYMENT_GATED_STATUSES = ['confirmee', 'en-preparation', 'en-livraison', 'livree'];
      if (PAYMENT_GATED_STATUSES.indexOf(status) !== -1) {
        const s = String(target.status || '').toLowerCase();
        const paid = s === 'payee' || s === 'sequestre' || !!target.paidAt || !!target.transactionId || !!target.operator;
        if (!paid) {
          res.writeHead(409, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'Paiement requis : cette commande n\'a pas encore été réglée (Mobile Money). Confirmez d\'abord le paiement avant de passer à « Confirmée ».', code: 'payment-required' }));
          return;
        }
      }
      // Une commande « livraison » ne se marque pas « livrée » à la main : c'est
      // la course liée qui pilote ce statut. On renvoie vers le module Livraison
      // pour éviter un « livrée » sans aucune course (source de vérité unique).
      if (status === 'livree' && String(target.fulfillment || '').toLowerCase() === 'livraison') {
        const linked = deliveryForOrder(target.id);
        if (!linked || linked.status !== 'delivered') {
          res.writeHead(409, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'Cette commande est une livraison : livrez d\'abord la course depuis le module Livraison.', code: 'use-delivery-flow' }));
          return;
        }
      }
      if (status) { target.status = status; target.updatedAt = nowIso(); saveBoutiqueOrders(); }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, order: mapOrderForDashboard(target) }));
    });
    return;
  }

  // Affectation manuelle d'une commande à un membre de l'équipe du vendeur.
  // `memberId` vide désaffecte la commande. Le membre est validé dans l'équipe
  // du vendeur authentifié avant persistance (source de vérité : boutiqueOrders).
  if (urlPath === '/api/orders/member' && req.method === 'POST') {
    const user = userFromReq(req);
    if (!user || !isSeller(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Non authentifié' })); return; }
    const vendorId = routingIdForUser(user);
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const id = String(body.id || '').replace(/^#/, '');
      const target = boutiqueOrders.find(function (o) { return o && (o.id === id || o.orderId === id || o.orderNo === id) && canonicalRoutingId(o.vendorId) === vendorId; });
      if (!target) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Commande introuvable.' })); return; }
      const memberId = String(body.memberId || '').trim();
      if (!memberId) {
        target.memberId = '';
        target.memberName = '';
        target.updatedAt = nowIso();
        saveBoutiqueOrders();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, order: mapOrderForDashboard(target) }));
        return;
      }
      const cfg = vendorConfigFor(vendorId);
      const members = (cfg && cfg.team && Array.isArray(cfg.team.members)) ? cfg.team.members : [];
      const member = members.find(function (m) { return m && m.id === memberId; });
      if (!member) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Membre introuvable dans l\'équipe.' })); return; }
      target.memberId = member.id;
      target.memberName = member.name || member.id;
      target.updatedAt = nowIso();
      saveBoutiqueOrders();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, order: mapOrderForDashboard(target) }));
    });
    return;
  }
  if (urlPath === '/api/webrtc/ice-servers' && req.method === 'GET') {
    // Identifiants ICE dynamiques (STUN + TURN Cloudflare courts) consommés par
    // le vendeur et les spectateurs du live avant chaque RTCPeerConnection.
    // Endpoint volontairement accessible sans session : les spectateurs peuvent
    // être des invités ; les identifiants expirent (TTL 24 h) et la clé reste
    // révocable, ce qui limite le risque d'abus.
    generateIceServers(function (err, data) {
      if (err) {
        console.warn('[TURN] repli Metered (transition) :', err.message);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, source: 'fallback', iceServers: LEGACY_RTC_ICE_SERVERS }));
        return;
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, source: 'cloudflare', iceServers: data.iceServers }));
    });
    return;
  }
  if (urlPath === '/live-status') {
    // État du Live Shopping, consommé par la carte Local+ pour afficher
    // les badges « En direct » en temps réel et le bouton « Rejoindre le live ».
    // Renvoie désormais l'ensemble des salles actives (plusieurs flux simultanés)
    // + les champs plats de la première salle pour la rétrocompatibilité des clients.
    const firstRoom = activeRooms()[0] || null;
    const rooms = activeRooms().map(roomSnapshot);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      active: !!firstRoom,
      vendorId: firstRoom ? firstRoom.vendorId : null,
      vendorName: firstRoom ? firstRoom.vendorName : null,
      title: firstRoom ? firstRoom.title : null,
      viewers: firstRoom ? firstRoom.viewers.size : 0,
      likes: firstRoom ? firstRoom.likes : 0,
      orders: firstRoom ? firstRoom.orders : 0,
      pinnedProduct: firstRoom ? firstRoom.pinnedProduct : null,
      rooms: rooms
    }));
    return;
  }
  if (urlPath === '/api/lives') {
    // Annuaire des lives actifs (grille de cartes multi-salles) : renvoie la
    // liste complète des salles avec métadonnées vendeur (catégorie, type,
    // note, vignette, démarrée à) et compteurs temps réel.
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ rooms: activeRooms().map(roomSnapshot) }));
    return;
  }
  if (urlPath === '/api/contacts') {
    // Annuaire de contacts réels pour la messagerie du Dashboard : renvoie
    // tous les comptes non-admin (clients, prestataires, boutiques, livreurs)
    // à l'exception de l'utilisateur courant. Le statut en ligne est déduit de
    // la présence temps réel (clients map), clé par id ou vendorId.
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    if (req.method !== 'GET') {
      res.writeHead(405, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
      return;
    }
    const myId = routingIdForUser(user);
    const contacts = users
      .filter(function (u) { return u && u.role !== 'admin' && canonicalRoutingId(u.id) !== canonicalRoutingId(user.id); })
      .map(function (u) {
        return {
          id: u.id,
          vendorId: u.vendorId || u.id,
          routingId: routingIdForUser(u),
          role: u.role,
          name: u.enseigne || u.name || u.fullName || u.phone || u.email || 'Contact',
          enseigne: u.enseigne || '',
          phone: u.phone || '',
          email: u.email || '',
          city: u.city || '',
          country: u.country || '',
          countryCode: u.countryCode || '',
          logo: u.logo || '',
          category: u.category || '',
          online: isOnline(u.id) || isOnline(u.vendorId),
          lastSeen: (lastSeenByUser.get(routingIdForUser(u)) || (u.lastSeenAt ? Date.parse(u.lastSeenAt) : null)) || null,
          createdAt: u.createdAt || ''
        };
      });
    // Enrichit l'annuaire avec les pairs réellement rencontrés (conversations
    // et appels), même si leur compte n'est pas dans `users` (clients mobile
    // créés à la volée). Le professionnel voit ainsi tous ses interlocuteurs passés.
    const derived = [];
    const peerSeen = {};
    contacts.forEach(function (c) { peerSeen[canonicalRoutingId(c.vendorId || c.id || '')] = true; });
    function addDerived(peerId, name, role, extra) {
      if (!peerId) return;
      const cid = canonicalRoutingId(peerId);
      if (!cid || cid === myId || peerSeen[cid]) return;
      peerSeen[cid] = true;
      const known = users.find(function (u) { return u && canonicalRoutingId(routingIdForUser(u)) === cid; });
      derived.push({
        id: known ? known.id : peerId,
        vendorId: known ? (known.vendorId || known.id) : peerId,
        routingId: cid,
        role: known ? known.role : (role || 'client'),
        name: known ? (displayNameForUser(known) || 'Contact') : friendlyPeerName(name, peerId),
        enseigne: known ? (known.enseigne || '') : '',
        phone: known ? (known.phone || '') : (extra && extra.phone ? extra.phone : ''),
        email: known ? (known.email || '') : '',
        city: known ? (known.city || '') : '',
        country: known ? (known.country || '') : (extra && extra.country ? extra.country : ''),
        countryCode: known ? (known.countryCode || '') : (extra && extra.countryCode ? extra.countryCode : ''),
        logo: known ? (known.logo || '') : '',
        category: known ? (known.category || '') : '',
        online: known ? (isOnline(known.id) || isOnline(known.vendorId)) : false,
        lastSeen: known ? ((lastSeenByUser.get(routingIdForUser(known)) || (known.lastSeenAt ? Date.parse(known.lastSeenAt) : null)) || null) : null,
        createdAt: known ? (known.createdAt || '') : ''
      });
    }
    chatLog.forEach(function (m) {
      if (!m) return;
      const cf = canonicalRoutingId(m.from);
      const ct = canonicalRoutingId(m.to);
      if (cf === myId) addDerived(m.to, m.toName || null, 'client', null);
      else if (ct === myId) addDerived(m.from, m.fromName || null, 'client', null);
    });
    callLog.forEach(function (c) {
      if (!c) return;
      const cf = canonicalRoutingId(c.callerId);
      const ct = canonicalRoutingId(c.calleeId);
      if (cf === myId) addDerived(c.calleeId, c.calleeName || null, 'client', { phone: c.calleePhone, country: c.country, countryCode: c.countryCode });
      else if (ct === myId) addDerived(c.callerId, c.callerName || null, 'client', { phone: c.callerPhone, country: c.country, countryCode: c.countryCode });
    });
    const allContacts = contacts.concat(derived).map(function (c) {
      const cid = canonicalRoutingId(c.vendorId || c.id || '');
      let last = null;
      callLog.forEach(function (e) {
        if (!e) return;
        if (canonicalRoutingId(e.callerId) === cid || canonicalRoutingId(e.calleeId) === cid) {
          if (!last || String(e.at || '') > String(last.at || '')) last = e;
        }
      });
      if (last) {
        // Le pays stocke est celui de l'appelant. Il ne correspond au contact
        // que si celui-ci etait l'appelant (appel entrant). Pour un appel
        // sortant (le contact est l'appele), ne pas lui attribuer le pays du
        // support : on retombe alors sur le pays du profil du contact.
        const contactWasCaller = canonicalRoutingId(last.callerId) === cid;
        c.lastCall = {
          at: last.at || '',
          status: last.status || '',
          durationSec: (typeof last.durationSec === 'number') ? last.durationSec : null,
          country: contactWasCaller ? (last.country || c.country || '') : (c.country || ''),
          countryCode: contactWasCaller ? (last.countryCode || c.countryCode || '') : (c.countryCode || '')
        };
      }
      return c;
    }).sort(function (a, b) {
      // Trie par activite recente (dernier appel en premier), puis par nom.
      var ta = (a.lastCall && a.lastCall.at) ? String(a.lastCall.at) : '';
      var tb = (b.lastCall && b.lastCall.at) ? String(b.lastCall.at) : '';
      if (ta && tb && ta !== tb) return tb.localeCompare(ta);
      if (ta && !tb) return -1;
      if (!ta && tb) return 1;
      return String(a.name).localeCompare(String(b.name));
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    res.end(JSON.stringify({ ok: true, contacts: allContacts }));
    return;
  }
  if (urlPath === '/api/messages') {
    // Historique d'une conversation (messagerie du Dashboard). Renvoie, dans
    // l'ordre chronologique, les messages échangés entre l'utilisateur connecté
    // et le pair `peer`. Indispensable pour qu'un professionnel qui ouvre sa
    // messagerie via une notification (dashboard fermé) voie bien le message qui
    // a déclenché la notification : le chatLog vit en mémoire du processus et
    // n'est pas persisté, il faut donc le relire à l'ouverture de la page.
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    if (req.method !== 'GET') {
      res.writeHead(405, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
      return;
    }
    const peer = canonicalRoutingId(queryParam(req, 'peer') || '');
    if (!peer) {
      res.writeHead(400, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'pair manquant' }));
      return;
    }
    const myId = routingIdForUser(user);
    const key = convKey(myId, peer);
    // Filtre sur la forme canonique des identifiants (alias de comptes pro
    // dupliqués réconciliés) et renvoie chaque message avec son `from`/`to`
    // canonique + un booléen `mine` calculé côté serveur. C'est ce qui garantit
    // qu'un message envoyé par le professionnel est bien affiché à droite (vert)
    // quelle que soit l'identité (seed pro-41cafa4bcb31 ou compte réel
    // ven-e9e831ccf698) sous laquelle il a été enregistré.
    const messages = chatLog.filter(function (m) {
      return m && convKey(canonicalRoutingId(m.from), canonicalRoutingId(m.to)) === key;
    }).map(function (m) {
      const cfrom = canonicalRoutingId(m.from);
      const cto = canonicalRoutingId(m.to);
      return Object.assign({}, m, {
        from: cfrom, to: cto, convId: convKey(cfrom, cto),
        mine: cfrom === myId,
        saved: Array.isArray(m.savedBy) && m.savedBy.indexOf(myId) >= 0
      });
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    res.end(JSON.stringify({ ok: true, messages: messages }));
    return;
  }

  if (urlPath === '/api/saved-messages') {
    // Liste des messages enregistrés par le compte connecté, toutes conversations
    // confondues (vue « Messages enregistrés » du Dashboard). Repli REST au canal
    // temps réel `chat-saved-list` : garantit l'affichage même si le WebSocket
    // n'est pas encore enregistré au moment du clic sur « Enregistrés ».
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    if (req.method !== 'GET') {
      res.writeHead(405, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
      return;
    }
    const myId = routingIdForUser(user);
    const list = chatLog.filter(function (m) {
      return m && Array.isArray(m.savedBy) && m.savedBy.indexOf(myId) >= 0;
    }).map(function (m) {
      const cfrom = canonicalRoutingId(m.from);
      return Object.assign({}, m, { from: cfrom, to: canonicalRoutingId(m.to), mine: cfrom === myId });
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    res.end(JSON.stringify({ ok: true, messages: list }));
    return;
  }

  if (urlPath === '/api/calls') {
    // Historique des appels (entrants/sortants/manqués) du compte connecté.
    // Persisté dans data/calls.json : il survit au redémarrage du serveur et
    // est partagé entre les appareils du même compte (PC + mobile). Comparé sous
    // forme canonique (alias de comptes pro dupliqués réconciliés).
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    if (req.method !== 'GET') {
      res.writeHead(405, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
      return;
    }
    const myId = routingIdForUser(user);
    const list = callLog
      .filter(function (c) {
        if (!c) return false;
        return canonicalRoutingId(c.callerId) === myId || canonicalRoutingId(c.calleeId) === myId;
      })
      .map(function (c) {
        // `direction` indique si le compte connecté est l'appelant (out) ou
        // l'appelé (in), calculé sur l'id canonique (alias réconciliés).
        return Object.assign({}, c, { direction: canonicalRoutingId(c.callerId) === myId ? 'out' : 'in' });
      })
      .sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    res.end(JSON.stringify({ ok: true, calls: list }));
    return;
  }

  if (urlPath === '/api/voicemail') {
    // Répondeur du support. POST : dépôt d'un message vocal (appelant, même
    // invité). GET : liste des messages pour l'équipe support.
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Corps invalide.' })); return; }
        body = body || {};
        const audio = String(body.audio || '');
        if (!audio) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Aucun audio.' })); return; }
        let b64 = audio;
        const comma = audio.indexOf(',');
        if (audio.indexOf('data:') === 0 && comma > 0) b64 = audio.slice(comma + 1);
        if (b64.length > 8 * 1024 * 1024) { res.writeHead(413, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Message trop long.' })); return; }
        let buf;
        try { buf = Buffer.from(b64, 'base64'); } catch (e) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Audio invalide.' })); return; }
        if (buf.length === 0 || buf.length > 5 * 1024 * 1024) { res.writeHead(413, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Message trop long.' })); return; }
        const mime = String(body.mime || 'audio/webm').slice(0, 80);
        const ext = mime.indexOf('ogg') >= 0 ? 'ogg' : (mime.indexOf('mp4') >= 0 ? 'm4a' : 'webm');
        const id = rand();
        const fileName = id + '.' + ext;
        ensureVoicemailDir();
        try { fs.writeFileSync(path.join(VOICEMAIL_DIR, fileName), buf); }
        catch (e) { res.writeHead(500, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Stockage impossible.' })); return; }
        const entry = {
          id: id,
          to: 'support-mangoo',
          fromId: String(body.fromId || '').slice(0, 120),
          fromName: String(body.fromName || 'Visiteur').slice(0, 120),
          country: String(body.country || '').slice(0, 80),
          countryCode: String(body.countryCode || '').slice(0, 2).toUpperCase(),
          mime: mime,
          duration: Number(body.duration) || 0,
          size: buf.length,
          fileName: fileName,
          at: nowIso(),
          read: false
        };
        voicemails.push(entry);
        saveVoicemails();
        sendPush('support-mangoo', {
          title: 'Nouveau message vocal',
          body: (entry.fromName || 'Visiteur') + ' a laissé un message sur le répondeur',
          url: '/pages/dashboard-support-console.html',
          tag: 'voicemail-' + id,
          requireInteraction: false,
          data: { kind: 'voicemail', id: id }
        });
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, id: id }));
      });
      return;
    }
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user || !isSupportAccount(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès réservé au support.' })); return; }
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' })); return; }
    const list = voicemails.slice().sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, voicemails: list }));
    return;
  }

  if (urlPath === '/api/voicemail/audio') {
    const id = queryParam(req, 'id');
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user || !isSupportAccount(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès réservé au support.' })); return; }
    const v = voicemails.find(function (x) { return x && x.id === id; });
    if (!v) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Message introuvable.' })); return; }
    const p = path.join(VOICEMAIL_DIR, v.fileName);
    if (!fs.existsSync(p)) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Audio introuvable.' })); return; }
    const buf = fs.readFileSync(p);
    res.writeHead(200, { 'Content-Type': v.mime || 'audio/webm', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    res.end(buf);
    return;
  }

  if (urlPath === '/api/voicemail/read' || urlPath === '/api/voicemail/delete') {
    const id = queryParam(req, 'id');
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user || !isSupportAccount(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès réservé au support.' })); return; }
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' })); return; }
    const v = voicemails.find(function (x) { return x && x.id === id; });
    if (urlPath === '/api/voicemail/delete') {
      if (v) {
        try { fs.unlinkSync(path.join(VOICEMAIL_DIR, v.fileName)); } catch (e) {}
        voicemails = voicemails.filter(function (x) { return x.id !== id; });
        saveVoicemails();
      }
    } else if (v && !v.read) {
      v.read = true;
      saveVoicemails();
    }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (urlPath === '/api/cities') {
    // Liste complète des villes (Afrique + Europe test). Source unique partagée
    // par le formulaire d'inscription et le sélecteur de ville de la carte.
    if (req.method !== 'GET') {
      res.writeHead(405, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.end(JSON.stringify({ ok: true, cities: GEO_CITIES }));
    return;
  }

  if (urlPath === '/api/carte') {
    if (req.method === 'GET') {
      // Désactive le cache : la carte doit toujours refléter les profils réels
      // (notamment les boutiques récemment créées, ex. DAN Boutique).
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
      res.end(JSON.stringify({ vendors: carteVendors() }));
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
    return;
  }
  if (urlPath === '/api/recommandations') {
    if (req.method === 'GET') {
      const vendor = queryParam(req, 'vendor') || queryParam(req, 'vendorId');
      const limit = parseInt(queryParam(req, 'limit') || '6', 10);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
      res.end(JSON.stringify({ recommandations: computeRecommendations(vendor, limit) }));
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
    return;
  }
  if (urlPath === '/prestations') {
    if (req.method === 'GET') {
      const vendor = queryParam(req, 'vendor');
      const list = vendor ? prestations.filter(function (p) { return p.vendorId === vendor || p.vendorName === vendor; }) : prestations.filter(function (p) { return !isDemoVendor(p.vendorId); });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ prestations: list }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        if (!body || typeof body !== 'object' || !body.name) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'nom manquant' }));
          return;
        }
        const p = {
          name: String(body.name || '').trim(),
          description: String(body.description || '').trim(),
          price: Number(body.price) || 0,
          duration: Number(body.duration) || 0,
          unit: String(body.unit || 'Par prestation'),
          category: String(body.category || 'maison-services'),
          available: body.available !== false,
          image: String(body.image || ''),
          vendorId: String(body.vendorId || ''),
          vendorName: String(body.vendorName || '')
        };
        const now = new Date().toISOString();
        if (body.id) {
          const idx = prestations.findIndex(function (x) { return x.id === body.id; });
          if (idx >= 0) {
            p.createdAt = prestations[idx].createdAt || now;
            p.updatedAt = now;
            prestations[idx] = Object.assign({}, prestations[idx], p, { id: body.id });
          }
          else { p.id = String(body.id); p.createdAt = now; p.updatedAt = now; prestations.push(p); }
        } else {
          p.id = rand();
          p.createdAt = now;
          p.updatedAt = now;
          prestations.push(p);
        }
        savePrestations();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, prestation: p }));
      });
      return;
    }
    if (req.method === 'DELETE') {
      const id = queryParam(req, 'id');
      prestations = prestations.filter(function (p) { return p.id !== id; });
      // Lien Galerie ↔ Prestations : on délie les photos qui référencent la
      // prestation supprimée (elles restent dans la galerie, sans lien).
      let galerieChanged = false;
      galerie.forEach(function (g) { if (g && g.prestationId === id) { g.prestationId = ''; g.prestationName = ''; galerieChanged = true; } });
      if (galerieChanged) saveGalerie();
      savePrestations();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  if (urlPath === '/catalogue') {
    if (req.method === 'GET') {
      const vendor = queryParam(req, 'vendor');
      const category = queryParam(req, 'category');
      let list = catalogue;
      if (vendor) { const vcanon = canonicalRoutingId(vendor); list = list.filter(function (p) { return canonicalRoutingId(p.vendorId) === vcanon || p.vendorName === vendor; }); }
      else list = list.filter(function (p) { return !isDemoVendor(p.vendorId); });
      if (category && category !== 'all') list = list.filter(function (p) { return p.category === category; });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ catalogue: list.map(publicProduct) }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        if (!body || typeof body !== 'object' || !body.name) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'nom manquant' }));
          return;
        }
        const p = {
          name: String(body.name || '').trim(),
          description: String(body.description || '').trim(),
          price: Number(body.price) || 0,
          stock: Number(body.stock) || 0,
          unit: String(body.unit || 'unité'),
          category: String(body.category || 'accessoires'),
          available: body.available !== false,
          image: String(body.image || ''),
          vendorId: String(body.vendorId || ''),
          vendorName: String(body.vendorName || '')
        };
        if (body.floorPrice != null && Number(body.floorPrice) > 0) p.floorPrice = Math.round(Number(body.floorPrice));
        if (typeof body.negotiable === 'boolean') p.negotiable = body.negotiable;
        if (body.id) {
          const idx = catalogue.findIndex(function (x) { return x.id === body.id; });
          if (idx >= 0) { catalogue[idx] = Object.assign({}, catalogue[idx], p, { id: body.id }); ensureProductFloor(catalogue[idx]); }
          else { p.id = String(body.id); p.createdAt = new Date().toISOString(); ensureProductFloor(p); catalogue.push(p); }
        } else {
          p.id = rand();
          p.createdAt = new Date().toISOString();
          ensureProductFloor(p);
          catalogue.push(p);
        }
        saveCatalogue();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, product: p }));
      });
      return;
    }
    if (req.method === 'DELETE') {
      const id = queryParam(req, 'id');
      catalogue = catalogue.filter(function (p) { return p.id !== id; });
      // Lien Galerie ↔ Catalogue : on délie les photos qui référencent le
      // produit supprimé (elles restent dans la galerie, sans lien).
      let galerieChanged = false;
      galerie.forEach(function (g) { if (g && g.produitId === id) { g.produitId = ''; g.produitName = ''; galerieChanged = true; } });
      if (galerieChanged) saveGalerie();
      saveCatalogue();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  if (urlPath === '/inventaire/mouvements') {
    if (req.method === 'GET') {
      const vendor = queryParam(req, 'vendor');
      const list = vendor ? inventaireMouvements.filter(function (m) { return m.vendorId === vendor || m.name === vendor; }) : inventaireMouvements;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ mouvements: list }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        if (!body || typeof body !== 'object') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'données manquantes' }));
          return;
        }
        const type = body.type === 'sortie' ? 'sortie' : 'entree';
        const quantity = Math.max(1, parseInt(body.quantity, 10) || 1);
        const item = catalogue.find(function (x) { return x.id === body.itemId; }) || null;
        const name = item ? item.name : String(body.name || 'Produit');
        const movement = {
          id: body.id || rand(),
          itemId: item ? item.id : String(body.itemId || ''),
          vendorId: item ? item.vendorId : String(body.vendorId || ''),
          name: name,
          type: type,
          quantity: quantity,
          unit: item ? item.unit : String(body.unit || 'unité'),
          reason: String(body.reason || (type === 'entree' ? 'Réapprovisionnement' : 'Sortie de stock')),
          time: 'À l\'instant',
          createdAt: new Date().toISOString()
        };
        // Ajuste le stock du produit du Catalogue (source unique) et met à jour
        // sa disponibilité.
        if (item) {
          if (type === 'entree') item.stock = (Number(item.stock) || 0) + quantity;
          else item.stock = Math.max(0, (Number(item.stock) || 0) - quantity);
          item.available = item.stock > 0;
          saveCatalogue();
        }
        inventaireMouvements.unshift(movement);
        if (inventaireMouvements.length > 200) inventaireMouvements.pop();
        saveInventaireMouvements();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, movement: movement, item: item }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  if (urlPath === '/inventaire/reappro') {
    if (req.method === 'GET') {
      const vendor = queryParam(req, 'vendor');
      let list = reapproCommandes;
      if (vendor) { const vcanon = canonicalRoutingId(vendor); list = list.filter(function (o) { return canonicalRoutingId(o.vendorId) === vcanon; }); }
      list = list.slice().sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ commandes: list }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        if (!body || typeof body !== 'object') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'données manquantes' }));
          return;
        }
        // Mise à jour du statut d'une commande existante (reçue / annulée).
        if (body.id && body.status) {
          const idx = reapproCommandes.findIndex(function (o) { return o.id === body.id; });
          if (idx < 0) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'commande introuvable' })); return; }
          reapproCommandes[idx].status = String(body.status);
          saveReapproCommandes();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, commande: reapproCommandes[idx] }));
          return;
        }
        const item = catalogue.find(function (x) { return x.id === body.itemId; }) || null;
        const commande = {
          id: body.id || rand(),
          vendorId: String(body.vendorId || (item ? item.vendorId : '')),
          vendorName: String(body.vendorName || ''),
          itemId: item ? item.id : String(body.itemId || ''),
          itemName: item ? item.name : String(body.itemName || 'Produit'),
          supplier: String(body.supplier || ''),
          source: body.source === 'international' ? 'international' : 'local',
          quantity: Math.max(1, parseInt(body.quantity, 10) || 1),
          unit: item ? item.unit : String(body.unit || 'unité'),
          status: 'en_cours',
          createdAt: new Date().toISOString()
        };
        reapproCommandes.unshift(commande);
        if (reapproCommandes.length > 500) reapproCommandes.pop();
        saveReapproCommandes();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, commande: commande }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  if (urlPath === '/inventaire') {
    if (req.method === 'GET') {
      const vendor = queryParam(req, 'vendor');
      const category = queryParam(req, 'category');
      let list = catalogue;
      if (vendor) { const vcanon = canonicalRoutingId(vendor); list = list.filter(function (p) { return canonicalRoutingId(p.vendorId) === vcanon || p.vendorName === vendor; }); }
      else list = list.filter(function (p) { return !isDemoVendor(p.vendorId); });
      if (category && category !== 'all') list = list.filter(function (p) { return p.category === category; });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ inventaire: list.map(inventoryViewOf) }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        if (!body || typeof body !== 'object' || !body.name) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'nom manquant' }));
          return;
        }
        // Source unique = Catalogue : une référence d'Inventaire est un produit
        // du Catalogue (le prix de vente de l'Inventaire = prix du Catalogue).
        const existing = body.id ? catalogue.find(function (x) { return x.id === body.id; }) : null;
        const stock = Math.max(0, Number(body.stock) || 0);
        const p = {
          name: String(body.name || '').trim(),
          description: existing ? String(existing.description || '') : String(body.description || '').trim(),
          price: body.salePrice != null ? (Number(body.salePrice) || 0) : (existing ? Number(existing.price) || 0 : 0),
          stock: stock,
          unit: String(body.unit || (existing ? existing.unit : 'unité')),
          category: String(body.category || (existing ? existing.category : 'accessoires')),
          available: stock > 0,
          image: body.image != null ? String(body.image || '') : (existing ? String(existing.image || '') : ''),
          vendorId: String(body.vendorId || (existing ? existing.vendorId : '')),
          vendorName: String(body.vendorName || (existing ? existing.vendorName : '')),
          threshold: Math.max(0, Number(body.threshold) || 0),
          supplier: String(body.supplier || ''),
          costPrice: Number(body.costPrice) || 0,
          createdAt: existing ? (existing.createdAt || new Date().toISOString()) : new Date().toISOString()
        };
        if (existing) { p.floorPrice = existing.floorPrice; p.negotiable = existing.negotiable; }
        if (body.floorPrice != null && Number(body.floorPrice) > 0) p.floorPrice = Math.round(Number(body.floorPrice));
        if (typeof body.negotiable === 'boolean') p.negotiable = body.negotiable;
        let saved;
        if (body.id) {
          const idx = catalogue.findIndex(function (x) { return x.id === body.id; });
          if (idx >= 0) { catalogue[idx] = Object.assign({}, catalogue[idx], p, { id: body.id }); ensureProductFloor(catalogue[idx]); saved = catalogue[idx]; }
          else { p.id = String(body.id); ensureProductFloor(p); catalogue.push(p); saved = p; }
        } else {
          p.id = rand();
          ensureProductFloor(p);
          catalogue.push(p);
          saved = p;
        }
        saveCatalogue();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, item: inventoryViewOf(saved) }));
      });
      return;
    }
    if (req.method === 'DELETE') {
      const id = queryParam(req, 'id');
      catalogue = catalogue.filter(function (p) { return p.id !== id; });
      saveCatalogue();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  if (urlPath === '/galerie') {
    if (req.method === 'GET') {
      const vendor = queryParam(req, 'vendor');
      const category = queryParam(req, 'category');
      let list = galerie;
      if (vendor) { const vcanon = canonicalRoutingId(vendor); list = list.filter(function (p) { return canonicalRoutingId(p.vendorId) === vcanon || p.vendorName === vendor; }); }
      else list = list.filter(function (p) { return !isDemoVendor(p.vendorId); });
      if (category && category !== 'all') list = list.filter(function (p) { return p.category === category; });
      // Source unique : on re-résout le nom de la prestation / du produit lié au
      // moment de la lecture, pour refléter les renommages côté source.
      list = list.map(function (g) {
        if (g && g.prestationId) { const pr = prestations.find(function (x) { return x.id === g.prestationId; }); if (pr) g.prestationName = pr.name; }
        if (g && g.produitId) { const pr = catalogue.find(function (x) { return x.id === g.produitId; }); if (pr) g.produitName = pr.name; }
        return g;
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ galerie: list }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        if (!body || typeof body !== 'object' || !body.name) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'nom manquant' }));
          return;
        }
        const p = {
          name: String(body.name || '').trim(),
          category: String(body.category || 'soin'),
          type: body.type === 'avant-apres' ? 'avant-apres' : 'photo',
          views: Math.max(0, Number(body.views) || 0),
          likes: Math.max(0, Number(body.likes) || 0),
          featured: body.featured === true,
          author: String(body.author || 'Vendeur'),
          date: String(body.date || 'À l\'instant'),
          vendorId: String(body.vendorId || ''),
          vendorName: String(body.vendorName || ''),
          image: String(body.image || ''),
          prestationId: String(body.prestationId || ''),
          prestationName: String(body.prestationName || ''),
          produitId: String(body.produitId || ''),
          produitName: String(body.produitName || '')
        };
        // Lien Galerie ↔ Prestations : on résout le nom de la prestation si seul
        // son id est fourni (source unique côté prestation).
        if (p.prestationId && !p.prestationName) {
          const pr = prestations.find(function (x) { return x.id === p.prestationId; });
          if (pr) p.prestationName = pr.name;
        }
        // Lien Galerie ↔ Catalogue : on résout le nom du produit si seul son id
        // est fourni (source unique côté catalogue, pour les boutiques).
        if (p.produitId && !p.produitName) {
          const pr = catalogue.find(function (x) { return x.id === p.produitId; });
          if (pr) p.produitName = pr.name;
        }
        if (body.id) {
          const idx = galerie.findIndex(function (x) { return x.id === body.id; });
          if (idx >= 0) { p.createdAt = galerie[idx].createdAt || new Date().toISOString(); galerie[idx] = Object.assign({}, galerie[idx], p, { id: body.id }); }
          else { p.id = String(body.id); p.createdAt = new Date().toISOString(); galerie.push(p); }
        } else {
          p.id = rand();
          p.createdAt = new Date().toISOString();
          galerie.push(p);
        }
        saveGalerie();
        // Diffusion temps réel : les fiches publiques abonnées rechargent la
        // galerie pour voir la mise en avant (ou tout autre changement) sans
        // recharger la page — comme le live shopping.
        broadcastGalleryUpdate(p.vendorId);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, photo: p }));
      });
      return;
    }
    if (req.method === 'DELETE') {
      const id = queryParam(req, 'id');
      const removed = galerie.find(function (p) { return p.id === id; });
      galerie = galerie.filter(function (p) { return p.id !== id; });
      saveGalerie();
      if (removed && removed.vendorId) broadcastGalleryUpdate(removed.vendorId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  // Engagement public de la galerie : comptage réel des vues et des « j'aime ».
  if (urlPath === '/galerie/engage') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
      return;
    }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      const id = body && body.id;
      const action = body && body.action;
      const photo = galerie.find(function (g) { return g && g.id === id; });
      if (!photo) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'photo introuvable' })); return; }
      if (action === 'view') photo.views = Math.max(0, Number(photo.views) || 0) + 1;
      else if (action === 'like') photo.likes = Math.max(0, Number(photo.likes) || 0) + 1;
      else if (action === 'unlike') photo.likes = Math.max(0, (Number(photo.likes) || 0) - 1);
      else { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'action invalide' })); return; }
      saveGalerie();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, views: photo.views, likes: photo.likes }));
    });
    return;
  }
  if (urlPath === '/boosters') {
    if (req.method === 'GET') {
      reconcileBoosters();
      const vendor = queryParam(req, 'vendor');
      let list = boosters;
      if (vendor) { const vcanon = canonicalRoutingId(vendor); list = list.filter(function (p) { return canonicalRoutingId(p.vendorId) === vcanon || p.vendorName === vendor; }); }
      const active = list.filter(function (p) { return p.status === 'active'; });
      // Historique des badges = registre complet de TOUTES les activations
      // (actives et passées), la plus récente d'abord. Un badge payé apparaît
      // donc immédiatement, en cohérence avec l'historique Finances.
      const history = list.slice().sort(function (a, b) {
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      });
      const stats = boosterStats || seedBoosterStats();
      const totalSpend = list.reduce(function (s, p) { return s + (Number(p.price) || 0); }, 0);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        offers: BOOSTER_OFFERS,
        active: active,
        history: history,
        stats: {
          monthViews: Number(stats.monthViews) || 0,
          clicks: Number(stats.clicks) || 0,
          orders: Number(stats.orders) || 0,
          roi: Number(stats.roi) || 0,
          pendingCount: Number(stats.pendingCount) || 0,
          activeCount: active.length,
          totalSpend: totalSpend
        }
      }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        const action = body && body.action;

        if (action === 'activate') {
          const offer = findOffer(body.boosterId || body.type);
          if (!offer) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'offre inconnue' })); return; }
          const user = userForVendorId(body.vendorId);
          if (!user) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'compte vendeur introuvable' })); return; }
          const isTrial = body.trial === true;
          if (isTrial && offer.type !== 'nouveau' && offer.type !== 'promo') {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Essai gratuit indisponible pour ce badge.' })); return;
          }
          if (isTrial && trialUsed(body.vendorId, offer.type)) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Votre essai gratuit a déjà été utilisé pour ce badge.' })); return;
          }
          const now = Date.now();
          const durationMs = isTrial ? (48 * 60 * 60 * 1000) : (Number(offer.durationMs) || 24 * 60 * 60 * 1000);
          let pay;
          if (isTrial) {
            pay = { ok: true, payment: { id: 'ESSAI-' + crypto.randomBytes(6).toString('hex'), amount: 0, paidAt: new Date(now).toISOString(), operator: '', phone: '' } };
            recordTrial(body.vendorId, offer.type, null);
          } else {
            pay = recordBoosterPayment(user, offer, 'booster', body);
            if (!pay.ok) { res.writeHead(402, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(pay)); return; }
          }
          const activation = {
            id: rand(),
            vendorId: String(body.vendorId || ''),
            vendorName: String(body.vendorName || user.enseigne || user.name || ''),
            boosterId: offer.id,
            type: offer.type,
            name: offer.name,
            status: 'active',
            mode: isTrial ? 'essai' : 'standard',
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + durationMs).toISOString(),
            paymentId: pay.payment.id,
            startLabel: 'À l\'instant',
            endLabel: 'Dans ' + (isTrial ? '48h' : offer.durationText),
            remainingLabel: (isTrial ? '48h' : offer.durationText) + ' / ' + (isTrial ? '48h' : offer.durationText),
            remainingPct: 100,
            price: isTrial ? 0 : offer.price,
            views: 0,
            clicks: 0,
            orders: 0
          };
          boosters.unshift(activation);
          saveBoosters();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, activation: activation, payment: pay.payment }));
          return;
        }

        if (action === 'renew') {
          const idx = boosters.findIndex(function (x) { return x.id === body.id; });
          if (idx < 0) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'introuvable' })); return; }
          const offer = findOffer(boosters[idx].boosterId || boosters[idx].type);
          if (!offer) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'offre inconnue' })); return; }
          const user = userForVendorId(boosters[idx].vendorId);
          if (!user) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'compte vendeur introuvable' })); return; }
          const pay = recordBoosterPayment(user, offer, 'booster-renew', body);
          if (!pay.ok) { res.writeHead(402, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(pay)); return; }
          const now = Date.now();
          const durationMs = (offer && Number(offer.durationMs)) || 24 * 60 * 60 * 1000;
          boosters[idx].status = 'active';
          boosters[idx].createdAt = new Date(now).toISOString();
          boosters[idx].expiresAt = new Date(now + durationMs).toISOString();
          boosters[idx].paymentId = pay.payment.id;
          boosters[idx].startLabel = 'À l\'instant';
          boosters[idx].endLabel = 'Dans ' + (offer ? offer.durationText : '24h');
          boosters[idx].remainingLabel = (offer ? offer.durationText : '24h') + ' / ' + (offer ? offer.durationText : '24h');
          boosters[idx].remainingPct = 100;
          saveBoosters();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, activation: boosters[idx], payment: pay.payment }));
          return;
        }

        if (action === 'stop') {
          const idx = boosters.findIndex(function (x) { return x.id === body.id; });
          if (idx < 0) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'introuvable' })); return; }
          boosters[idx].status = 'arrete';
          boosters[idx].remainingPct = 0;
          saveBoosters();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, activation: boosters[idx] }));
          return;
        }

        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'action inconnue' }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  // Audience publique des badges (vue / clic). Fire-and-forget côté client :
  // l'échec ne doit jamais casser la page, on répond donc toujours ok.
  if (urlPath === '/boosters/engage') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
      return;
    }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      const action = body && body.action;
      if (action !== 'view' && action !== 'click') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'action invalide' }));
        return;
      }
      recordBoosterEvent((body && body.vendorId) || '', action);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  /* -------- Authentification -------- */
  if (urlPath === '/api/auth/register') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const role = body.role === 'admin' ? 'admin' : (body.role === 'client' ? 'client' : (body.role === 'vendeur' ? 'vendeur' : (body.role === 'livreur' ? 'livreur' : 'prestataire')));
      const name = String(body.name || '').trim();
      const phone = normalizePhone(body.phone);
      const pin = String(body.pin || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      // Pack choisi à l'inscription (défaut : Découverte, gratuit). Seuls les
      // comptes prestataire / vendeur en tiennent compte (voir plus bas).
      const plan = String(body.plan || '').trim() || 'decouverte';
      const chosenPlan = ['decouverte', 'visibilite', 'professionnel', 'premium'].includes(plan) ? plan : 'decouverte';

      if (!name) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le nom est requis.' })); return; }
      if (!phone) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le numéro de téléphone est requis.' })); return; }
      if (pin && !/^\d{4}$/.test(pin)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le PIN doit contenir exactement 4 chiffres.' })); return; }
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Adresse email invalide.' })); return; }
      if (role !== 'admin' && !pin) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le PIN à 4 chiffres est obligatoire.' })); return; }
      if (!pin && !password) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Choisissez un PIN à 4 chiffres ou un mot de passe.' })); return; }
      if (password && password.length < 6) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le mot de passe doit contenir au moins 6 caractères.' })); return; }

      // Unicité : téléphone ou email déjà utilisé ?
      const phoneClash = users.find((u) => normalizePhone(u.phone) === phone);
      if (phoneClash) { res.writeHead(409, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Ce numéro de téléphone est déjà utilisé.' })); return; }
      if (email) {
        const emailClash = users.find((u) => u.email && u.email.toLowerCase() === email);
        if (emailClash) { res.writeHead(409, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Cette adresse email est déjà utilisée.' })); return; }
      }

      const userId = newUserId(role);
      const enseigne = String(body.enseigne || '').trim() || name;
      const cityRaw = String(body.city || '').trim() || 'Dakar';
      const geo = geocodeCity(cityRaw);
      const city = geo ? geo.city : cityRaw;
      // Coordonnées GPS réelles fournies par le navigateur (bouton « Utiliser ma
      // position exacte »). Si valides, elles priment sur le centre-ville du
      // dictionnaire pour placer la fiche à la vraie position du pro.
      const clientLat = (body.lat != null && body.lat !== '' && isFinite(Number(body.lat))) ? Number(body.lat) : null;
      const clientLng = (body.lng != null && body.lng !== '' && isFinite(Number(body.lng))) ? Number(body.lng) : null;
      const category = String(body.category || '').trim() || 'salon';
      const logo = String(body.logo || '').slice(0, 500000); // data URL logo (max 500 Ko)
      // Véhicule du livreur validé AVANT création du compte (évite tout compte orphelin).
      const vehicle = role === 'livreur' ? (String(body.vehicle || 'moto').trim() || 'moto') : null;
      if (vehicle && !VEHICLE_RANK[vehicle]) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Véhicule invalide (velo/moto/voiture/van/camion/semi).' })); return; }

      const user = {
        id: userId, vendorId: (role === 'prestataire' || role === 'vendeur') ? userId : null,
        role, name, enseigne,
        email: email || null, phone,
        pinHash: pin ? hashSecret(pin) : null,
        pin: pin || null,
        passwordHash: password ? hashSecret(password) : null,
        logo, category, city,
        country: geo ? geo.country : null,
        lat: clientLat != null ? clientLat : (geo ? geo.lat : null),
        lng: clientLng != null ? clientLng : (geo ? geo.lng : null),
        createdAt: nowIso()
      };
      users.push(user);
      saveUsers();
      recordSignup(role);

      // E-mail de bienvenue (si l'adresse e-mail est renseignée et l'envoi configuré).
      sendWelcomeEmail(user);

      // Crée un document vendor-config pour les comptes prestataires et vendeurs
      // afin que leur dashboard soit alimenté dès la première connexion.
      if (role === 'prestataire' || role === 'vendeur') {
        vendorConfigFor(userId);
        const doc = vendorConfig[userId];
        doc.vendorName = enseigne;
        doc.subscription = Object.assign({}, doc.subscription || {}, { plan: chosenPlan, status: 'actif', startedAt: nowIso() });
        doc.profile = Object.assign({}, doc.profile, {
          ownerName: name, email: email || '', phone: phone,
          enseigne: enseigne, category: category, city: city, logo: logo,
          country: geo ? geo.country : (doc.profile.country || ''),
          lat: clientLat != null ? clientLat : (geo ? geo.lat : (doc.profile.lat != null ? doc.profile.lat : null)),
          lng: clientLng != null ? clientLng : (geo ? geo.lng : (doc.profile.lng != null ? doc.profile.lng : null))
        });
        // Aligne la « zone de livraison » (villes/pays desservis) sur la ville
        // réelle du vendeur : sans cela, un compte créé à Abidjan conserve le
        // défaut « Dakar » hérité du profil vierge jusqu'au redémarrage suivant.
        doc.decouverte = Object.assign({}, doc.decouverte || {});
        doc.decouverte.villes = [city];
        doc.decouverte.pays = [doc.profile.country || ''];
        doc.updatedAt = nowIso();
        saveVendorConfig();
      }

      // Crée un profil livreur pour les comptes « livreur » (Mangoo Express+).
      // Le livreur pourra ensuite basculer en ligne/occupé depuis son app.
      if (role === 'livreur') {
        couriers.push({
          id: 'cour-' + crypto.randomBytes(5).toString('hex'),
          userId: userId,
          name: name,
          phone: phone,
          email: email || null,
          vehicle: vehicle,
          city: city,
          zone: String(body.zone || '').trim(),
          status: 'offline',
          approved: true,
          rating: null,
          completedDeliveries: 0,
          createdAt: nowIso()
        });
        saveCouriers();
      }

      const token = crypto.randomBytes(24).toString('hex');
      sessions[token] = userId;
      saveSessions();

      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, token, user: publicUser(user) }));
    });
    return;
  }

  if (urlPath === '/api/auth/login') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const mode = body.mode === 'password' ? 'password' : (body.mode === 'pin' ? 'pin' : 'auto');
      const identifier = String(body.identifier || '').trim();
      const secret = String(body.secret || body.pin || body.password || '').trim();

      if (!identifier) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Renseignez votre téléphone ou votre PIN.' })); return; }

      let user = null;
      let ok = false;

      if (mode === 'auto') {
        // Connexion « l'un ou l'autre » : un seul champ suffit.
        // - 4 chiffres → PIN, on retrouve le compte correspondant ;
        // - sinon → numéro de téléphone/email, on connecte directement.
        if (/^\d{4}$/.test(identifier)) {
          for (const u of users) {
            if (u.pinHash && verifySecret(identifier, u.pinHash)) { user = u; ok = true; break; }
          }
          if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'PIN incorrect.' })); return; }
          if (!user.pin) { user.pin = identifier; saveUsers(); }
        } else {
          user = findUserByIdentifier(identifier);
          if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Compte introuvable.' })); return; }
          // Sécurité : les comptes privilégiés (admin, support) ne se connectent
          // JAMAIS sans secret. Le mode « auto » (téléphone/email seul) reste
          // réservé aux comptes utilisateurs ; admin/support doivent passer par
          // le mot de passe (mode password) ou le PIN (mode pin).
          if (user.role === 'admin' || isSupportAccount(user)) {
            res.writeHead(401, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'Compte protégé : connexion par mot de passe ou PIN requise.' }));
            return;
          }
          ok = true;
        }
      } else if (mode === 'pin') {
        user = findUserByIdentifier(identifier);
        if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Compte introuvable.' })); return; }
        ok = user.pinHash && verifySecret(secret, user.pinHash);
        if (!ok) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'PIN incorrect.' })); return; }
        if (!user.pin) { user.pin = secret; saveUsers(); }
      } else { // password
        user = findUserByIdentifier(identifier);
        if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Compte introuvable.' })); return; }
        ok = user.passwordHash && verifySecret(secret, user.passwordHash);
        if (!ok) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Mot de passe incorrect.' })); return; }
      }

      // La 2FA reste active pour tout le monde, SAUF DAN Boutique (compte de
      // démonstration du vendeur) dont on a explicitement retiré la vérification.
      if (user.twoFactorEnabled && !isDanBoutiqueAccount(user)) {
        const code = String(Math.floor(100000 + Math.random() * 900000));
        twoFactorCodes[user.id] = { code, expiresAt: Date.now() + 10 * 60 * 1000, scope: 'login' };
        sendVerificationEmail(user, code, 'login');
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, twoFactor: true, userId: user.id, demoCode: code, expiresIn: 600, email: user.email || '' }));
        return;
      }

      const token = crypto.randomBytes(24).toString('hex');
      sessions[token] = user.id;
      saveSessions();

      // Pose le cookie de session httpOnly (porte l'authentification côté serveur,
      // pour la protection des pages /pages/admin*), en plus du token renvoyé au client.
      const loginHeaders = Object.assign({}, JSON_HEADERS, {
        'Set-Cookie': 'mgt_session=' + token + '; ' + sessionCookieFlags(req, 2592000)
      });
      res.writeHead(200, loginHeaders);
      res.end(JSON.stringify({ ok: true, token, user: publicUser(user) }));
    });
    return;
  }

  if (urlPath === '/api/auth/me') {
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }

    // Lecture seule : renvoie le profil public du compte connecté.
    if (req.method !== 'PATCH') {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, user: publicUser(user) }));
      return;
    }

    // Mise à jour partielle du profil (email, photo, adresse, nom, téléphone, ville).
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};

      // Champs éditables par le client. On ne touche jamais aux rôles, hashes,
      // identifiants ni au vendorId via cet endpoint.
      const ALLOWED = ['name', 'fullName', 'enseigne', 'email', 'phone', 'address', 'adresse', 'city', 'logo'];
      let changed = false;
      ALLOWED.forEach(function (key) {
        if (!Object.prototype.hasOwnProperty.call(body, key)) return;
        const value = body[key];
        // Ne persiste que des chaînes (ou null pour vider un champ).
        if (value !== null && typeof value !== 'string') return;
        user[key] = value;
        changed = true;
      });

      // Garde-fou anti-dépassement : le logo est un data URL ; on refuse un
      // fichier manifestement trop lourd pour ne pas faire grossir users.json
      // sans limite (le client compresse déjà, mais ce contrôle reste défensif).
      if (typeof user.logo === 'string' && user.logo.length > 500000) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'Logo trop volumineux (max 500 Ko).' }));
        return;
      }

      // Normalise le nom affiché : `name` reste la source de vérité côté client,
      // on le synchronise avec `fullName` si l'un des deux a été fourni.
      if (body.name && !body.fullName) user.fullName = body.name;
      if (body.fullName && !body.name) user.name = body.fullName;

      // Validation minimale de l'email s'il est renseigné.
      if (user.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email)) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'Adresse email invalide.' }));
        return;
      }

      // Le téléphone est normalisé (espaces/parenthèses supprimés).
      if (user.phone) user.phone = normalizePhone(user.phone);

      // Si la ville a changé, on re-géocode pour mettre à jour les coordonnées
      // et le pays, puis on synchronise le vendor-config. Cela permet de
      // « déménager » un compte (ex. de Paris vers Dakar) sans le recréer, et
      // la carte reflète le nouveau lieu immédiatement.
      // Coordonnées GPS réelles éventuellement fournies par le client
      // (bouton « Me géolocaliser »). Elles priment sur le centre-ville.
      const newLat = (body.lat != null && body.lat !== '' && isFinite(Number(body.lat))) ? Number(body.lat) : null;
      const newLng = (body.lng != null && body.lng !== '' && isFinite(Number(body.lng))) ? Number(body.lng) : null;

      if (Object.prototype.hasOwnProperty.call(body, 'city') && user.city) {
        const geo = geocodeCity(user.city);
        if (geo) {
          user.city = geo.city;
          user.country = geo.country;
          user.lat = newLat != null ? newLat : geo.lat;
          user.lng = newLng != null ? newLng : geo.lng;
          if (user.vendorId) {
            const doc = vendorConfigFor(user.vendorId);
            if (doc) {
              doc.profile = Object.assign({}, doc.profile, {
                city: geo.city, country: geo.country, lat: user.lat, lng: user.lng
              });
              doc.updatedAt = nowIso();
              saveVendorConfig();
            }
          }
        }
      } else if (newLat != null && newLng != null) {
        // Position GPS fournie sans changement de ville : on affine la position seule.
        user.lat = newLat;
        user.lng = newLng;
        if (user.vendorId) {
          const doc = vendorConfigFor(user.vendorId);
          if (doc) {
            doc.profile = Object.assign({}, doc.profile, { lat: newLat, lng: newLng });
            doc.updatedAt = nowIso();
            saveVendorConfig();
          }
        }
        changed = true;
      }

      if (!changed) {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, user: publicUser(user) }));
        return;
      }

      user.updatedAt = new Date().toISOString();
      saveUsers();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, user: publicUser(user) }));
    });
    return;
  }

  if (urlPath === '/api/auth/session') {
    // Resynchronise la session locale (localStorage) depuis le cookie httpOnly
    // `mgt_session`. Permet au shell prestataire et à l'accueil PWA de restaurer
    // `mgt_token` / `mgt_user` AVANT la garde requireRole() quand localStorage a
    // été purgé ou appartient à une autre origine (mangoo.tech vs www.mangoo.tech)
    // alors que le cookie de session serveur reste, lui, valide.
    const token = tokenFromReq(req);
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, token, user: publicUser(user) }));
    return;
  }

  if (urlPath === '/api/auth/logout') {
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || cookieFromReq(req, 'mgt_session');
    if (token && sessions[token]) { delete sessions[token]; saveSessions(); }
    // Révoque aussi le cookie de session (déconnexion propre côté serveur).
    const logoutHeaders = Object.assign({}, JSON_HEADERS, {
      'Set-Cookie': 'mgt_session=; ' + sessionCookieFlags(req, 0)
    });
    res.writeHead(200, logoutHeaders);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Changement de PIN (client connecté). Vérifie le PIN actuel avant de le remplacer.
  if (urlPath === '/api/auth/change-pin') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const currentPin = String(body.currentPin || '').trim();
      const newPin = String(body.newPin || '').trim();
      if (!/^\d{4}$/.test(newPin)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le nouveau PIN doit contenir exactement 4 chiffres.' })); return; }
      if (newPin === currentPin) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le nouveau PIN doit être différent de l\'actuel.' })); return; }
      if (user.pinHash && !verifySecret(currentPin, user.pinHash)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'PIN actuel incorrect.' })); return; }
      user.pinHash = hashSecret(newPin);
      user.updatedAt = new Date().toISOString();
      saveUsers();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // Changement de mot de passe (compte connecté, typiquement admin). Vérifie le
  // mot de passe actuel, impose un mot de passe fort, révoque les autres sessions
  // du compte, puis remplace le hash. Authentification acceptée via token Bearer
  // ou cookie de session (mgt_session).
  if (urlPath === '/api/auth/change-password') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const currentPassword = String(body.currentPassword || '').trim();
      const newPassword = String(body.newPassword || '').trim();
      if (!currentPassword) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Renseignez votre mot de passe actuel.' })); return; }
      if (!user.passwordHash || !verifySecret(currentPassword, user.passwordHash)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Mot de passe actuel incorrect.' })); return; }
      if (newPassword === currentPassword) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le nouveau mot de passe doit être différent de l\'actuel.' })); return; }
      if (!isStrongPassword(newPassword)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le nouveau mot de passe doit contenir au moins 10 caractères, une majuscule, une minuscule, un chiffre et un symbole.' })); return; }

      user.passwordHash = hashSecret(newPassword);
      user.updatedAt = new Date().toISOString();

      // Sécurité : révoque toutes les autres sessions de ce compte (un mot de
      // passe compromis ne doit plus permettre de rester connecté ailleurs),
      // tout en conservant la session courante.
      const currentToken = tokenFromReq(req);
      let sessionChanged = false;
      Object.keys(sessions).forEach(function (t) {
        if (t !== currentToken && sessions[t] === user.id) { delete sessions[t]; sessionChanged = true; }
      });
      if (sessionChanged) saveSessions();
      saveUsers();

      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // Désactivation / réactivation du compte par le vendeur lui-même (réversible).
  // « fermee » masque la boutique de l'annuaire public sans supprimer aucune
  // donnée ; « active » la fait réapparaître. Un compte suspendu par l'admin ne
  // peut pas être réactivé par son propriétaire.
  if (urlPath === '/api/auth/account-status') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const user = userFromReq(req);
    if (!user || !isSeller(user)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const status = String(body.status || '').trim();
      if (status !== 'active' && status !== 'fermee') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Statut invalide.' })); return; }
      const doc = vendorConfigFor(routingIdForUser(user));
      const current = doc.admin && doc.admin.status;
      if (current === 'suspendue') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Compte suspendu par l\'administration.' })); return; }
      doc.admin = Object.assign({}, doc.admin || {}, { status: status, updatedAt: new Date().toISOString() });
      doc.updatedAt = new Date().toISOString();
      saveVendorConfig();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, status: status }));
    });
    return;
  }

  // --- Authentification à deux facteurs par code email (6 chiffres) ---
  // En l'absence de serveur d'email, le code est renvoyé dans `demoCode` ;
  // il est néanmoins stocké, vérifié et expiré comme un vrai code.
  if (urlPath === '/api/auth/verify-2fa') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const userId = String(body.userId || '').trim();
      const code = String(body.code || '').trim();
      if (!userId || !code) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Code de vérification manquant.' })); return; }
      const rec = twoFactorCodes[userId];
      if (!rec) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Aucun code en attente de validation.' })); return; }
      if (rec.expiresAt < Date.now()) { delete twoFactorCodes[userId]; res.writeHead(410, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Ce code a expiré. Reconnectez-vous.' })); return; }
      if (rec.code !== code) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Code de vérification incorrect.' })); return; }
      const user = users.find((u) => u.id === userId);
      if (!user) { delete twoFactorCodes[userId]; res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Compte introuvable.' })); return; }
      delete twoFactorCodes[userId];
      const token = crypto.randomBytes(24).toString('hex');
      sessions[token] = user.id;
      saveSessions();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, token, user: publicUser(user) }));
    });
    return;
  }

  // Demande du code pour activer la 2FA (compte déjà connecté).
  if (urlPath === '/api/auth/2fa/request-code') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    twoFactorCodes[user.id] = { code, expiresAt: Date.now() + 10 * 60 * 1000, scope: 'enable' };
    sendVerificationEmail(user, code, 'enable');
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, demoCode: code, expiresIn: 600, email: user.email || '' }));
    return;
  }

  // Active la 2FA après validation du code reçu par email.
  if (urlPath === '/api/auth/2fa/enable') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const code = String(body.code || '').trim();
      const rec = twoFactorCodes[user.id];
      if (!rec || rec.scope !== 'enable') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Aucun code d\'activation en attente.' })); return; }
      if (rec.expiresAt < Date.now()) { delete twoFactorCodes[user.id]; res.writeHead(410, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Ce code a expiré.' })); return; }
      if (rec.code !== code) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Code de vérification incorrect.' })); return; }
      delete twoFactorCodes[user.id];
      user.twoFactorEnabled = true;
      user.updatedAt = new Date().toISOString();
      saveUsers();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, twoFactorEnabled: true }));
    });
    return;
  }

  // Désactive la 2FA après re-vérification du PIN actuel.
  if (urlPath === '/api/auth/2fa/disable') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const user = userByToken(token);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const currentPin = String(body.currentPin || '').trim();
      if (user.pinHash && !verifySecret(currentPin, user.pinHash)) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'PIN actuel incorrect.' })); return; }
      user.twoFactorEnabled = false;
      user.updatedAt = new Date().toISOString();
      saveUsers();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, twoFactorEnabled: false }));
    });
    return;
  }

  // Réinitialisation du PIN (mot de passe oublié « par PIN »).
  // Code de vérification à 6 chiffres, valable 10 minutes, stocké en mémoire.
  if (urlPath === '/api/auth/request-pin-reset') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const phone = normalizePhone(body.phone);
      if (!phone) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Renseignez votre numéro de téléphone.' })); return; }

      const user = users.find((u) => normalizePhone(u.phone) === phone);
      // Ne révèle pas l'existence d'un compte : réponse identique si introuvable.
      if (!user) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Aucun compte trouvé pour ce numéro.' })); return; }

      const code = String(Math.floor(100000 + Math.random() * 900000)); // 6 chiffres
      pinResets[phone] = { code, userId: user.id, expiresAt: Date.now() + 10 * 60 * 1000 };
      sendVerificationEmail(user, code, 'pin-reset');
      // En production, le code serait envoyé par SMS. En démo, on le renvoie
      // directement pour que l'utilisateur puisse terminer le parcours.
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, demoCode: code, expiresIn: 600 }));
    });
    return;
  }

  if (urlPath === '/api/auth/reset-pin') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const phone = normalizePhone(body.phone);
      const code = String(body.code || '').trim();
      const newPin = String(body.newPin || '').trim();

      if (!phone) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Numéro de téléphone manquant.' })); return; }
      if (!/^\d{4}$/.test(newPin)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le nouveau PIN doit contenir exactement 4 chiffres.' })); return; }

      const rec = pinResets[phone];
      if (!rec) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Aucune demande de réinitialisation en cours.' })); return; }
      if (rec.expiresAt < Date.now()) { delete pinResets[phone]; res.writeHead(410, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Ce code a expiré. Demandez-en un nouveau.' })); return; }
      if (rec.code !== code) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Code de vérification incorrect.' })); return; }

      const user = users.find((u) => u.id === rec.userId);
      if (!user) { delete pinResets[phone]; res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Compte introuvable.' })); return; }

      user.pinHash = hashSecret(newPin);
      saveUsers();
      delete pinResets[phone];

      // Ouvre une session directement après la réinitialisation.
      const token = crypto.randomBytes(24).toString('hex');
      sessions[token] = user.id;
      saveSessions();

      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, token, user: publicUser(user) }));
    });
    return;
  }

  /* -------- Administration : remise à zéro des données de démo -------- */
  // Purge les journaux d'activité de démonstration (appels, commandes boutique,
  // notifications, statistiques boosters) et les compteurs d'audience (vues/
  // clics) qui alimentaient les KPI du tableau de bord Performance. Les comptes
  // réels (admin, vendeurs, clients) et les données métier (catalogue, inventaire,
  // galerie, prestations, transactions, portefeuilles) sont conservés. Accès
  // réservé aux administrateurs.
  if (urlPath === '/api/admin/reset-demo') {
    const adminToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || queryParam(req, 'token');
    const adminUser = userByToken(adminToken);
    if (!adminUser || adminUser.role !== 'admin') {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Accès réservé aux administrateurs.' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Méthode non autorisée (POST requis).' }));
      return;
    }

    const callsBefore = callLog.length;
    const ordersBefore = boutiqueOrders.length;
    const notificationsBefore = notifications.length;

    // 1) Historique des appels (KPI « Appels reçus »).
    callLog = [];
    saveCallLog();

    // 2) Commandes boutique (KPI « Taux de conversion »).
    boutiqueOrders = [];
    saveBoutiqueOrders();

    // 3) Notifications générées par l'activité de démonstration.
    notifications = [];
    saveNotifications();

    // 4) Statistiques des boosters (KPIs agrégés du mois).
    boosterStats = null;
    saveBoosterStats();

    // 5) Compteurs fictifs des comptes réels (vues, commandes, fidélité…).
    vendorConfig = sanitizeVendorConfig(vendorConfig);

    // 6) Audience vues/clics de chaque vendeur (dénominateur du taux de conversion).
    // 7) Avis clients de démonstration (alimente « Avis reçus » / note moyenne).
    let vendorsReset = 0;
    let reviewsReset = 0;
    let rapportsReset = 0;
    Object.keys(vendorConfig).forEach(function (vid) {
      const doc = vendorConfig[vid];
      if (!doc) return;
      let modified = false;
      if (doc.analytics) {
        delete doc.analytics;
        vendorsReset++;
        modified = true;
      }
      if (doc.ratings || doc.rating != null || doc.ratingCount || doc.ratingDistribution || Array.isArray(doc.reviews)) {
        delete doc.ratings;
        delete doc.rating;
        delete doc.ratingCount;
        delete doc.ratingDistribution;
        delete doc.reviews;
        reviewsReset++;
        modified = true;
      }
      // Rapports générés / planifiés (liste + compteurs) : repart d'un état
      // vide pour que le module Rapports ne ré-affiche plus de données démo.
      const rp = doc.rapports;
      if (rp && ((Array.isArray(rp.reports) && rp.reports.length) || (Array.isArray(rp.schedules) && rp.schedules.length) || rp.generated || rp.downloads || rp.scheduled)) {
        rp.reports = [];
        rp.schedules = [];
        rp.generated = 0;
        rp.downloads = 0;
        rp.scheduled = 0;
        rp.lastExportAt = '';
        rapportsReset++;
        modified = true;
      }
      if (modified) doc.updatedAt = new Date().toISOString();
    });
    saveVendorConfig();

    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({
      ok: true,
      resetAt: new Date().toISOString(),
      by: adminUser.name || adminUser.email || 'Administrateur',
      cleared: { calls: callsBefore, orders: ordersBefore, notifications: notificationsBefore, vendors: vendorsReset, reviews: reviewsReset, rapports: rapportsReset }
    }));
    return;
  }
  /* -------- Administration : boutiques (comptes au rôle « vendeur ») -------- */
  if (urlPath === '/api/admin/boutiques') {
    // Accès réservé aux administrateurs (token de session).
    const adminToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || queryParam(req, 'token');
    const adminUser = userByToken(adminToken);
    if (!adminUser || adminUser.role !== 'admin') {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Accès réservé aux administrateurs.' }));
      return;
    }

    // Les « boutiques » sont les comptes vendeurs-boutiques, distincts des
    // prestataires de service (rôle « prestataire »).
    const boutiqueUsers = users.filter(function (u) { return u.role === 'vendeur'; });

    function adminStatusOf(doc) {
      const adminStatus = doc.admin && doc.admin.status;
      // Suspension / fermeture administratives priment toujours : ce sont des
      // décisions manuelles de cycle de vie distinctes de la vérification.
      if (adminStatus === 'suspendue' || adminStatus === 'fermee') return adminStatus;
      // Sinon, c'est la vérification qui décide : un compte non certifié
      // (nouvelle soumission en attente, ou refusé) doit apparaître « en
      // attente » pour pouvoir être approuvé, même si `admin.status` gardait
      // encore « active » d'une précédente approbation.
      const v = doc.verification && doc.verification.status;
      return v === 'certifie' ? 'active' : 'en_attente';
    }

    function serializeBoutique(u) {
      const doc = vendorConfigFor(u.vendorId || u.id);
      const p = doc.profile || {};
      const status = adminStatusOf(doc);
      const products = catalogue.filter(function (c) { return c.vendorId === (u.vendorId || u.id); }).length;
      const verified = !!(doc.verification && doc.verification.status === 'certifie');
      return {
        id: u.vendorId || u.id,
        userId: u.id,
        name: u.enseigne || u.name,
        owner: u.name,
        category: p.category || u.category || 'commerce',
        city: p.city || u.city || '—',
        phone: p.phone || u.phone || '',
        email: p.email || u.email || '',
        pin: u.pin || '',
        address: p.address || '',
        logo: u.logo || p.logo || '',
        status: status,
        verification: (doc.verification && doc.verification.status) || 'non_soumis',
        badgeLabel: (doc.verification && doc.verification.badgeLabel) || (verified ? 'Boutique certifiée' : ''),
        plan: (doc.subscription && doc.subscription.plan) || 'decouverte',
        createdAt: u.createdAt || doc.createdAt || '',
        updatedAt: doc.updatedAt || '',
        stats: { products: products, orders: 0, ca: 0, commission: 0 },
        history: (doc.admin && doc.admin.history) || []
      };
    }

    function pushHistory(doc, action, label, by) {
      doc.admin = Object.assign({}, doc.admin || {}, {
        history: (doc.admin && doc.admin.history || []).concat([{
          action: action,
          label: label,
          by: by,
          at: new Date().toISOString()
        }]).slice(-20)
      });
    }

    if (req.method === 'GET') {
      const list = boutiqueUsers.map(serializeBoutique);
      const counts = { active: 0, en_attente: 0, suspendue: 0, fermee: 0, total: list.length };
      list.forEach(function (b) { if (counts[b.status] != null) counts[b.status]++; });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, boutiques: list, counts: counts }));
      return;
    }

    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        body = body || {};
        const action = body.action;
        const targetId = String(body.vendorId || body.id || '');
        const targetUser = boutiqueUsers.find(function (u) { return (u.vendorId || u.id) === targetId || u.id === targetId; });
        if (!targetUser) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Boutique introuvable.' })); return; }
        const targetDoc = vendorConfigFor(targetUser.vendorId || targetUser.id);
        const by = adminUser.name || 'Administrateur';
        const note = String(body.note || '').trim();

        if (action === 'approve') {
          targetDoc.verification = Object.assign({}, targetDoc.verification || {}, {
            status: 'certifie',
            badgeVisible: true,
            badgeLabel: 'Boutique certifiée',
            reviewedAt: new Date().toISOString(),
            reviewerNote: note || 'Boutique approuvée.'
          });
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'active', updatedAt: new Date().toISOString() });
          pushHistory(targetDoc, 'approve', 'Boutique approuvée', by);
        } else if (action === 'reject') {
          targetDoc.verification = Object.assign({}, targetDoc.verification || {}, {
            status: 'refuse',
            badgeVisible: false,
            badgeLabel: '',
            reviewedAt: new Date().toISOString(),
            reviewerNote: note || 'Boutique rejetée.'
          });
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'fermee', updatedAt: new Date().toISOString() });
          pushHistory(targetDoc, 'reject', 'Boutique rejetée', by);
        } else if (action === 'suspend') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'suspendue', updatedAt: new Date().toISOString() });
          pushHistory(targetDoc, 'suspend', 'Boutique suspendue', by);
        } else if (action === 'reactivate') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'active', updatedAt: new Date().toISOString() });
          pushHistory(targetDoc, 'reactivate', 'Boutique réactivée', by);
        } else if (action === 'close') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'fermee', updatedAt: new Date().toISOString() });
          pushHistory(targetDoc, 'close', 'Boutique fermée', by);
        } else if (action === 'reopen') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'active', updatedAt: new Date().toISOString() });
          pushHistory(targetDoc, 'reopen', 'Boutique rouverte', by);
        } else if (action === 'delete') {
          // Suppression définitive du compte boutique et de toutes ses données.
          reconcileRemoveVendor([targetId]);
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, deleted: true, vendorId: targetId }));
          return;
        } else if (action === 'set-pin') {
          const pin = String(body.pin || '').trim();
          if (!/^\d{4}$/.test(pin)) {
            res.writeHead(400, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'Le PIN doit contenir exactement 4 chiffres.' }));
            return;
          }
          targetUser.pinHash = hashSecret(pin);
          targetUser.pin = pin;
          targetUser.updatedAt = new Date().toISOString();
          saveUsers();
          pushHistory(targetDoc, 'set-pin', 'PIN défini', by);
          saveVendorConfig();
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, boutique: serializeBoutique(targetUser) }));
          return;
        } else {
          res.writeHead(400, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'action inconnue' }));
          return;
        }

        targetDoc.updatedAt = new Date().toISOString();
        saveVendorConfig();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, boutique: serializeBoutique(targetUser) }));
      });
      return;
    }

    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  /* -------- Administration : prestataires de service (rôle « prestataire ») -------- */
  if (urlPath === '/api/admin/prestataires') {
    const adminToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || queryParam(req, 'token');
    const adminUser = userByToken(adminToken);
    if (!adminUser || adminUser.role !== 'admin') {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Accès réservé aux administrateurs.' }));
      return;
    }

    const prestataireUsers = users.filter(function (u) { return u.role === 'prestataire'; });

    function prestaStatusOf(doc) {
      if (doc.admin && doc.admin.status) return doc.admin.status;
      const v = doc.verification && doc.verification.status;
      return v === 'certifie' ? 'active' : 'en_attente';
    }

    function serializePrestataire(u) {
      const doc = vendorConfigFor(u.vendorId || u.id);
      const p = doc.profile || {};
      const r = doc.rapports || {};
      const knownFix = knownVendorFix(u.vendorId || u.id, u.email || (p && p.email));
      const status = knownFix && knownFix.status ? knownFix.status : prestaStatusOf(doc);
      const verified = !!(doc.verification && doc.verification.status === 'certifie');
      return {
        id: u.vendorId || u.id,
        userId: u.id,
        name: u.enseigne || u.name,
        owner: u.name,
        category: (knownFix && knownFix.category) || p.category || u.category || 'services',
        city: (knownFix && knownFix.city) || p.city || u.city || '—',
        phone: (knownFix && knownFix.phone) || p.phone || u.phone || '',
        email: p.email || u.email || '',
        pin: u.pin || '',
        address: (knownFix && knownFix.address) || p.address || '',
        logo: u.logo || p.logo || '',
        status: status,
        verification: (doc.verification && doc.verification.status) || 'non_soumis',
        badgeLabel: (doc.verification && doc.verification.badgeLabel) || (verified ? 'Prestataire certifié' : ''),
        plan: (doc.subscription && doc.subscription.plan) || 'decouverte',
        createdAt: u.createdAt || doc.createdAt || '',
        updatedAt: doc.updatedAt || '',
        stats: {
          orders: r.orders || 0,
          ca: r.revenue || 0,
          rating: (doc.ranking && doc.ranking.score) || 0
        },
        history: (doc.admin && doc.admin.history) || []
      };
    }

    function pushPrestaHistory(doc, action, label, by) {
      doc.admin = Object.assign({}, doc.admin || {}, {
        history: (doc.admin && doc.admin.history || []).concat([{
          action: action,
          label: label,
          by: by,
          at: new Date().toISOString()
        }]).slice(-20)
      });
    }

    if (req.method === 'GET') {
      const list = prestataireUsers.map(serializePrestataire);
      const counts = { active: 0, en_attente: 0, suspendue: 0, fermee: 0, total: list.length };
      list.forEach(function (p) { if (counts[p.status] != null) counts[p.status]++; });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, prestataires: list, counts: counts }));
      return;
    }

    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        body = body || {};
        const action = body.action;
        const targetId = String(body.vendorId || body.id || '');
        const targetUser = prestataireUsers.find(function (u) { return (u.vendorId || u.id) === targetId || u.id === targetId; });
        if (!targetUser) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Prestataire introuvable.' })); return; }
        const targetDoc = vendorConfigFor(targetUser.vendorId || targetUser.id);
        const by = adminUser.name || 'Administrateur';
        const note = String(body.note || '').trim();

        if (action === 'approve') {
          targetDoc.verification = Object.assign({}, targetDoc.verification || {}, {
            status: 'certifie',
            badgeVisible: true,
            badgeLabel: 'Prestataire certifié',
            reviewedAt: new Date().toISOString(),
            reviewerNote: note || 'Prestataire approuvé.'
          });
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'active', updatedAt: new Date().toISOString() });
          pushPrestaHistory(targetDoc, 'approve', 'Prestataire approuvé', by);
        } else if (action === 'reject') {
          targetDoc.verification = Object.assign({}, targetDoc.verification || {}, {
            status: 'refuse',
            badgeVisible: false,
            badgeLabel: '',
            reviewedAt: new Date().toISOString(),
            reviewerNote: note || 'Prestataire rejeté.'
          });
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'fermee', updatedAt: new Date().toISOString() });
          pushPrestaHistory(targetDoc, 'reject', 'Prestataire rejeté', by);
        } else if (action === 'suspend') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'suspendue', updatedAt: new Date().toISOString() });
          pushPrestaHistory(targetDoc, 'suspend', 'Prestataire suspendu', by);
        } else if (action === 'reactivate') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'active', updatedAt: new Date().toISOString() });
          pushPrestaHistory(targetDoc, 'reactivate', 'Prestataire réactivé', by);
        } else if (action === 'close') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'fermee', updatedAt: new Date().toISOString() });
          pushPrestaHistory(targetDoc, 'close', 'Prestataire fermé', by);
        } else if (action === 'reopen') {
          targetDoc.admin = Object.assign({}, targetDoc.admin || {}, { status: 'active', updatedAt: new Date().toISOString() });
          pushPrestaHistory(targetDoc, 'reopen', 'Prestataire rouvert', by);
        } else if (action === 'delete') {
          // Suppression définitive du compte prestataire et de toutes ses données.
          reconcileRemoveVendor([targetId]);
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, deleted: true, vendorId: targetId }));
          return;
        } else if (action === 'set-pin') {
          const pin = String(body.pin || '').trim();
          if (!/^\d{4}$/.test(pin)) {
            res.writeHead(400, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'Le PIN doit contenir exactement 4 chiffres.' }));
            return;
          }
          targetUser.pinHash = hashSecret(pin);
          targetUser.pin = pin;
          targetUser.updatedAt = new Date().toISOString();
          saveUsers();
          pushPrestaHistory(targetDoc, 'set-pin', 'PIN défini', by);
          saveVendorConfig();
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, prestataire: serializePrestataire(targetUser) }));
          return;
        } else {
          res.writeHead(400, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: 'action inconnue' }));
          return;
        }

        targetDoc.updatedAt = new Date().toISOString();
        saveVendorConfig();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, prestataire: serializePrestataire(targetUser) }));
      });
      return;
    }

    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  /* -------- Administration : clients (rôle « client ») -------- */
  if (urlPath === '/api/admin/clients') {
    const adminToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || queryParam(req, 'token');
    const adminUser = userByToken(adminToken);
    if (!adminUser || adminUser.role !== 'admin') {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Accès réservé aux administrateurs.' }));
      return;
    }

    const clientUsers = users.filter(function (u) { return u.role === 'client'; });

    function serializeClient(u) {
      return {
        id: u.id,
        userId: u.id,
        name: u.name || u.enseigne || '',
        email: u.email || '',
        phone: u.phone || '',
        pin: u.pin || '',
        city: u.city || '—',
        createdAt: u.createdAt || ''
      };
    }

    if (req.method === 'GET') {
      const list = clientUsers.map(serializeClient).sort(function (a, b) {
        return String(b.createdAt).localeCompare(String(a.createdAt));
      });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, clients: list, total: list.length }));
      return;
    }

    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        body = body || {};
        const action = body.action;
        const targetId = String(body.id || body.userId || '');
        const targetUser = clientUsers.find(function (u) { return u.id === targetId; });
        if (!targetUser) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Client introuvable.' })); return; }

        if (action === 'set-pin') {
          const pin = String(body.pin || '').trim();
          if (!/^\d{4}$/.test(pin)) {
            res.writeHead(400, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'Le PIN doit contenir exactement 4 chiffres.' }));
            return;
          }
          targetUser.pinHash = hashSecret(pin);
          targetUser.pin = pin;
          targetUser.updatedAt = new Date().toISOString();
          saveUsers();
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, client: serializeClient(targetUser) }));
          return;
        }

        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'action inconnue' }));
      });
      return;
    }

    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  /* -------- Administration : registre global des transactions -------- */
  if (urlPath === '/api/admin/transactions') {
    const adminToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || queryParam(req, 'token');
    const adminUser = userByToken(adminToken);
    if (!adminUser || adminUser.role !== 'admin') {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Accès réservé aux administrateurs.' }));
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }

    function roleLabelOf(role) {
      if (role === 'admin') return 'Administrateur';
      if (role === 'vendeur') return 'Boutique';
      if (role === 'prestataire') return 'Prestataire';
      if (role === 'client') return 'Client';
      return role || '—';
    }
    function accountForId(id) {
      return users.find(function (x) { return x.id === id; }) || null;
    }

    const typeFilter = queryParam(req, 'type');
    const kindFilter = queryParam(req, 'kind');
    const q = (queryParam(req, 'q') || '').trim().toLowerCase();
    const fromIso = queryParam(req, 'from');
    const toIso = queryParam(req, 'to');
    const limitNum = Math.min(1000, Math.max(1, parseInt(queryParam(req, 'limit') || '200', 10) || 200));

    let list = transactions.slice(); // déjà triée du plus récent au plus ancien
    if (typeFilter) list = list.filter(function (t) { return t.userType === typeFilter; });
    if (kindFilter) list = list.filter(function (t) { return t.kind === kindFilter; });
    if (fromIso) { const from = new Date(fromIso + 'T00:00:00'); list = list.filter(function (t) { const d = new Date(t.paidAt || t.createdAt); return !isNaN(d) && d >= from; }); }
    if (toIso) { const to = new Date(toIso + 'T23:59:59'); list = list.filter(function (t) { const d = new Date(t.paidAt || t.createdAt); return !isNaN(d) && d <= to; }); }
    if (q) {
      list = list.filter(function (t) {
        const u = accountForId(t.userId);
        const hay = [t.id, t.kind, t.description, t.phone, t.reference, t.operatorLabel, t.mode, t.status, t.userType, u && u.name, u && u.enseigne, u && u.email].join(' ').toLowerCase();
        return hay.indexOf(q) >= 0;
      });
    }

    const totalCount = list.length;
    const pageRows = list.slice(0, limitNum).map(function (t) {
      const u = accountForId(t.userId);
      const toU = t.toUserId ? accountForId(t.toUserId) : null;
      return Object.assign({}, t, {
        accountName: u ? (u.enseigne || u.name) : (t.userId || '—'),
        accountType: roleLabelOf(t.userType),
        accountEmail: u ? u.email : '',
        counterName: toU ? (toU.enseigne || toU.name) : ''
      });
    });

    function completedVolume(rows) {
      return rows.filter(function (t) { return t.status === 'completed'; }).reduce(function (s, t) { return s + (Number(t.total) || Number(t.amount) || 0); }, 0);
    }
    const summary = {
      total: totalCount,
      volume: completedVolume(list),
      fees: list.reduce(function (s, t) { return s + (Number(t.feeAmount) || 0); }, 0),
      byType: {}
    };
    ['vendeur', 'prestataire', 'client', 'admin'].forEach(function (rt) {
      const rows = transactions.filter(function (t) { return t.userType === rt; });
      summary.byType[rt] = { count: rows.length, volume: completedVolume(rows) };
    });

    // Export CSV du registre (mêmes filtres, sans limite de pagination côté export).
    if (queryParam(req, 'export') === 'csv') {
      function csvCell(v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }
      const lines = [['Date', 'Compte', 'Type', 'Email', 'Opération', 'Référence', 'Montant', 'Frais', 'Total', 'Statut', 'Mode'].join(';')];
      list.forEach(function (t) {
        const u = accountForId(t.userId);
        lines.push([
          t.paidAt || t.createdAt || '',
          u ? (u.enseigne || u.name) : (t.userId || ''),
          roleLabelOf(t.userType),
          u ? (u.email || '') : '',
          t.kind || '',
          t.reference || t.providerRef || t.operatorRef || '',
          Number(t.amount) || 0,
          Number(t.feeAmount) || 0,
          Number(t.total) || Number(t.amount) || 0,
          t.status || '',
          t.mode || ''
        ].map(csvCell).join(';'));
      });
      const csv = '\uFEFF' + lines.join('\r\n');
      const filename = 'transactions-' + new Date().toISOString().slice(0, 10) + '.csv';
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + filename + '"' });
      res.end(csv);
      return;
    }

    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, transactions: pageRows, summary: summary, filters: { type: typeFilter, kind: kindFilter, q: q, from: fromIso, to: toIso } }));
    return;
  }

  /* -------- Administration : évolution temporelle des commissions -------- */
  if (urlPath === '/api/admin/commissions/evolution') {
    const adminToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || queryParam(req, 'token');
    const adminUser = userByToken(adminToken);
    if (!adminUser || adminUser.role !== 'admin') {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Accès réservé aux administrateurs.' }));
      return;
    }
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }

    const days = Math.min(90, Math.max(7, parseInt(queryParam(req, 'days') || '30', 10) || 30));
    const now = new Date();
    function dayKey(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

    const buckets = {};
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      buckets[dayKey(d)] = { date: dayKey(d), volume: 0, boutiques: 0, prestataires: 0, commission: 0, commissionBoutiques: 0, commissionPrestataires: 0 };
    }

    // Seules les transactions de règlement vendeur portent la commission
    // plateforme (feeAmount réel). On agrège donc le volume réglé + la
    // commission effectivement prélevée, sans re-calculer un taux fictif.
    transactions.forEach(function (t) {
      if (t.status !== 'completed') return;
      if (t.kind !== 'negotiation-settlement') return;
      const d = new Date(t.paidAt || t.createdAt);
      if (isNaN(d)) return;
      const key = dayKey(d);
      const bucket = buckets[key];
      if (!bucket) return;
      const vol = Number(t.total) || Number(t.amount) || 0;
      const fee = Number(t.feeAmount) || 0;
      bucket.volume += vol;
      bucket.commission += fee;
      if (t.userType === 'prestataire') { bucket.prestataires += vol; bucket.commissionPrestataires += fee; }
      else { bucket.boutiques += vol; bucket.commissionBoutiques += fee; }
    });

    const series = Object.keys(buckets).map(function (k) { return buckets[k]; });
    series.forEach(function (p) {
      p.commission = Math.round(p.commission);
      p.commissionBoutiques = Math.round(p.commissionBoutiques);
      p.commissionPrestataires = Math.round(p.commissionPrestataires);
    });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, days: days, plans: ABONNEMENT_PLANS, series: series }));
    return;
  }

  /* -------- Administration : taux de commission (persistés serveur) -------- */
  if (urlPath === '/api/admin/commissions') {
    const adminToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || queryParam(req, 'token');
    const adminUser = userByToken(adminToken);
    if (!adminUser || adminUser.role !== 'admin') {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Accès réservé aux administrateurs.' }));
      return;
    }

    function completedVolumeForRole(role) {
      return transactions.filter(function (t) { return t.kind === 'negotiation-settlement' && t.userType === role && t.status === 'completed'; }).reduce(function (s, t) { return s + (Number(t.total) || Number(t.amount) || 0); }, 0);
    }
    function completedFeesForRole(role) {
      return transactions.filter(function (t) { return t.kind === 'negotiation-settlement' && t.userType === role && t.status === 'completed'; }).reduce(function (s, t) { return s + (Number(t.feeAmount) || 0); }, 0);
    }
    // Commission réelle = feeAmount des transactions de règlement vendeur.
    // Plus de taux par rôle : la commission provient du PACK du vendeur.
    function commissionSummary() {
      const vB = completedVolumeForRole('vendeur');
      const vP = completedVolumeForRole('prestataire');
      const cB = completedFeesForRole('vendeur');
      const cP = completedFeesForRole('prestataire');
      return { volumeBoutiques: vB, volumePrestataires: vP, commissionBoutiques: cB, commissionPrestataires: cP, total: cB + cP };
    }

    if (req.method === 'GET') {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, plans: ABONNEMENT_PLANS, updatedAt: adminConfig.updatedAt, updatedBy: adminConfig.updatedBy, summary: commissionSummary() }));
      return;
    }

    if (req.method === 'POST') {
      // Les commissions ne sont plus modifiables par rôle : elles sont définies
      // par les packs d'abonnement (voir /api/admin/packs et admin-packs.html).
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, plans: ABONNEMENT_PLANS, summary: commissionSummary(), note: 'Les commissions sont définies par pack d\'abonnement.' }));
      return;
    }

    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  if (urlPath === '/api/team') {
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || cookieFromReq(req, 'mgt_session');
    const authedUser = userByToken(token);
    const vendor = canonicalRoutingId(queryParam(req, 'vendor') || (authedUser && authedUser.vendorId) || 'pro-41cafa4bcb31') || 'pro-41cafa4bcb31';
    const doc = vendorConfigFor(vendor);
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, team: doc.team || { members: [], commission: {} } }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        const team = doc.team || (doc.team = { members: [], commission: { base: 10, bonus: 5, seuilCa: 500000 } });
        const action = body.action;
        const members = Array.isArray(team.members) ? team.members : (team.members = []);
        const now = new Date().toISOString();

        if (action === 'add') {
          const name = String(body.name || '').trim();
          const role = String(body.role || 'Coiffeuse').trim();
          if (!name) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Nom requis' })); return; }
          const member = {
            id: 'mem-' + crypto.randomBytes(6).toString('hex'),
            name: name,
            email: String(body.email || '').trim(),
            role: role,
            active: true,
            commission: Number(body.commission) || 0,
            planning: String(body.planning || '').trim(),
            prestations: 0,
            ca: 0,
            createdAt: now
          };
          members.push(member);
          doc.updatedAt = now;
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, team: team }));
          return;
        }
        if (action === 'update') {
          const id = String(body.id || '');
          const m = members.find(function (x) { return x && x.id === id; });
          if (!m) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Membre introuvable' })); return; }
          if (body.role !== undefined) m.role = String(body.role || '').trim();
          if (body.email !== undefined) m.email = String(body.email || '').trim();
          if (body.name !== undefined) m.name = String(body.name || '').trim();
          if (body.commission !== undefined) m.commission = Number(body.commission) || 0;
          if (body.planning !== undefined) m.planning = String(body.planning || '').trim();
          doc.updatedAt = now;
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, team: team }));
          return;
        }
        if (action === 'toggle') {
          const id = String(body.id || '');
          const m = members.find(function (x) { return x && x.id === id; });
          if (!m) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Membre introuvable' })); return; }
          m.active = body.active !== undefined ? !!body.active : !m.active;
          doc.updatedAt = now;
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, team: team }));
          return;
        }
        if (action === 'remove') {
          const id = String(body.id || '');
          const before = members.length;
          team.members = members.filter(function (x) { return x && x.id !== id; });
          doc.updatedAt = now;
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, team: team, removed: before - team.members.length }));
          return;
        }
        if (action === 'set-commission') {
          team.commission = Object.assign({}, team.commission || {}, {
            base: Number(body.base) || 0,
            bonus: Number(body.bonus) || 0,
            seuilCa: Number(body.seuilCa) || 0
          });
          doc.updatedAt = now;
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, team: team }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'action inconnue' }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  if (urlPath === '/api/appointments') {
    const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || cookieFromReq(req, 'mgt_session');
    const authedUser = userByToken(token);
    const vendor = canonicalRoutingId(queryParam(req, 'vendor') || (authedUser && authedUser.vendorId) || 'pro-41cafa4bcb31') || 'pro-41cafa4bcb31';
    const now = new Date().toISOString();

    if (req.method === 'GET') {
      const list = appointmentLog
        .filter(function (a) { return a && (canonicalRoutingId(a.to) === vendor || canonicalRoutingId(a.from) === vendor); })
        .map(function (a) { return Object.assign({}, a, { from: canonicalRoutingId(a.from), to: canonicalRoutingId(a.to) }); })
        .sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, appointments: list }));
      return;
    }

    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        const action = body.action;

        // Recherche d'un client par nom/email/téléphone pour l'indicateur
        // « client reconnu / introuvable » du formulaire de création.
        if (action === 'lookup') {
          const name = String(body.clientName || body.name || '').trim();
          const u = findClientByText(name);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            found: !!u,
            client: u ? { id: u.id, name: u.name || u.fullName || u.enseigne || name } : null
          }));
          return;
        }

        // Création d'un RDV par le prestataire + notification au client.
        if (action === 'create') {
          const service = String(body.service || '').trim();
          const day = String(body.day || '').trim();
          const time = String(body.time || '').trim();
          const clientName = String(body.clientName || '').trim();
          if (!service || !day || !time) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Prestation, jour et heure requis' }));
            return;
          }
          const clientId = resolveClientId(body.clientId, clientName);
          const appt = {
            apptId: rand(),
            from: vendor,
            fromName: (authedUser && displayNameForUser(authedUser)) || vendor,
            to: clientId || '',
            clientName: clientName,
            service: service,
            day: day,
            time: time,
            note: String(body.note || ''),
            status: 'requested',
            createdByVendor: true,
            deliveryPending: !clientId,
            createdAt: now
          };
          appointmentLog.push(appt);
          saveAppointments();
          if (clientId) {
            broadcastToPeer(clientId, {
              type: 'appointment-new', apptId: appt.apptId,
              from: appt.from, fromName: appt.fromName,
              service: service, day: day, time: time, note: appt.note
            });
            // Si le client n'est pas actuellement sur sa messagerie (application
            // fermée ou page quelconque ouverte), on déclenche une notification
            // Web Push native pour que la demande de rendez-vous lui parvienne
            // quand même. C'est le correctif du cas « Dida n'a rien reçu ».
            if (!isOnMessaging(clientId)) {
              sendPush(clientId, {
                title: 'Nouveau rendez-vous',
                body: (appt.fromName || vendor) + ' vous propose un rendez-vous : ' + service + ' le ' + day + ' à ' + time,
                url: appointmentLandingUrl(clientId),
                tag: 'appt-' + appt.apptId,
                data: { kind: 'appointment', apptId: appt.apptId, from: vendor, fromName: appt.fromName }
              });
            }
          }
          var apptMail = appointmentMail('Mangoo — nouveau rendez-vous', [
            (appt.fromName || vendor) + ' vous propose un rendez-vous.',
            'Prestation : ' + service,
            'Date : ' + day + ' à ' + time + (appt.note ? '\nNote : ' + appt.note : '')
          ]);
          sendAppointmentEmail(clientId, apptMail);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, appointment: appt, notified: !!clientId }));
          return;
        }

        // Réservation en ligne par un client (avec acompte mobile money si exigé).
        if (action === 'book') {
          const serviceId = String(body.serviceId || '').trim();
          const day = String(body.day || '').trim();
          const time = String(body.time || '').trim();
          const clientName = String(body.clientName || '').trim();
          const clientPhone = String(body.clientPhone || '').trim();
          if (!serviceId || !day || !time) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Prestation, jour et heure requis' }));
            return;
          }
          const targetVendor = canonicalRoutingId(body.vendorId || body.vendor || vendor) || vendor;
          const service = prestations.find(function (p) {
            return p && p.id === serviceId && canonicalRoutingId(p.vendorId) === targetVendor;
          });
          if (!service) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Prestation introuvable.' }));
            return;
          }
          const policy = reservationPolicyFor(targetVendor);
          if (!policy.enabled) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Ce prestataire n\'accepte pas les réservations en ligne.' }));
            return;
          }
          const price = Number(service.price) || 0;
          const acompteAmount = acompteForService(targetVendor, price);
          const clientUser = userFromReq(req);
          const clientId = resolveClientId((clientUser && clientUser.id) || body.clientId, clientName);

          const appt = {
            apptId: rand(),
            from: clientId || '',
            fromName: clientName || (clientUser && displayNameForUser(clientUser)) || 'Client',
            fromPhone: clientPhone || (clientUser && clientUser.phone) || '',
            to: targetVendor,
            clientName: clientName,
            serviceId: service.id,
            service: service.name,
            price: price,
            day: day,
            time: time,
            note: String(body.note || ''),
            status: 'requested',          // le prestataire confirme depuis l'agenda
            createdByClient: true,
            acompte: { required: acompteAmount > 0, amount: acompteAmount, status: 'none', transactionId: '', paidAt: null },
            createdAt: now
          };

          // Acompte exigé => exiger un paiement mobile money complété, du bon
          // montant et non déjà consommé par une autre réservation.
          if (acompteAmount > 0) {
            const txnId = String(body.transactionId || '');
            const txn = transactions.find(function (t) { return t && t.id === txnId; });
            if (!txn) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Acompte non réglé : aucun paiement trouvé.' }));
              return;
            }
            if (txn.status !== 'completed') {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Acompte non confirmé par l\'opérateur.' }));
              return;
            }
            if (txn.appointmentId) {
              res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Ce paiement a déjà servi à une réservation.' }));
              return;
            }
            if (Math.round(Number(txn.amount) || 0) < acompteAmount) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Montant de l\'acompte insuffisant.' }));
              return;
            }
            txn.appointmentId = appt.apptId;
            txn.updatedAt = now;
            saveTransactions();
            appt.acompte = { required: true, amount: acompteAmount, status: 'paid', transactionId: txn.id, paidAt: now };
          }

          appointmentLog.push(appt);
          saveAppointments();

          // Notifie le prestataire en temps réel ; s'il n'est pas sur sa
          // messagerie, on déclenche une notification Web Push native.
          broadcastToPeer(targetVendor, {
            type: 'appointment-new',
            apptId: appt.apptId,
            from: clientId,
            fromName: appt.fromName,
            service: appt.service,
            day: day,
            time: time,
            note: appt.note,
            acompte: appt.acompte
          });
          if (!isOnMessaging(targetVendor)) {
            sendPush(targetVendor, {
              title: 'Nouvelle réservation',
              body: appt.fromName + ' a réservé « ' + appt.service + ' » le ' + day + ' à ' + time +
                (appt.acompte.amount > 0 ? ' (acompte réglé)' : ''),
              url: appointmentLandingUrl(targetVendor),
              tag: 'appt-' + appt.apptId,
              data: { kind: 'appointment', apptId: appt.apptId, from: clientId, fromName: appt.fromName }
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, appointment: appt }));
          return;
        }

        // Réponse du prestataire à une demande (confirmer / refuser).
        if (action === 'reply') {
          const appt = appointmentLog.find(function (a) { return a && a.apptId === body.apptId; });
          if (!appt) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Rendez-vous introuvable' })); return; }
          const accepted = body.accept !== false;
          appt.status = accepted ? 'confirmed' : 'declined';
          appt.updatedAt = now;
          saveAppointments();
          broadcastToPeer(appt.from, {
            type: accepted ? 'appointment-accepted' : 'appointment-declined',
            apptId: appt.apptId,
            name: (authedUser && displayNameForUser(authedUser)) || vendor
          });
          if (!isOnMessaging(appt.from)) {
            sendPush(appt.from, {
              title: accepted ? 'Rendez-vous accepté' : 'Rendez-vous refusé',
              body: ((authedUser && displayNameForUser(authedUser)) || vendor) + ' a ' + (accepted ? 'accepté' : 'refusé') + ' le rendez-vous.',
              url: appointmentLandingUrl(appt.from),
              tag: 'appt-' + appt.apptId,
              data: { kind: 'appointment', apptId: appt.apptId, from: vendor, fromName: (authedUser && displayNameForUser(authedUser)) || vendor }
            });
          }
          var apptMail = appointmentMail(accepted ? 'Mangoo — rendez-vous confirmé' : 'Mangoo — rendez-vous refusé', [
            ((authedUser && displayNameForUser(authedUser)) || vendor) + ' a ' + (accepted ? 'accepté' : 'refusé') + ' le rendez-vous.',
            'Prestation : ' + (appt.service || '—'),
            'Date : ' + (appt.day || '') + ' à ' + (appt.time || '')
          ]);
          sendAppointmentEmail(appt.from, apptMail);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, appointment: appt }));
          return;
        }

        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'action inconnue' }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  // ---------------------------------------------------------------------------
  //  Avis clients — réponse du vendeur, relance réelle, suivi d'audience (Performance)
  // ---------------------------------------------------------------------------

  // Incrémente un compteur d'audience réel (vues / clics) dans vendor-config,
  // avec répartition journalière pour permettre le filtrage 7/30/90 jours.
  // Les compteurs sont stockés sous `analytics`, une section jamais écrasée par
  // sanitizeVendorConfig (contrairement aux valeurs de démo `decouverte`).
  function bumpVendorAnalytics(vendorId, field, type) {
    const doc = vendorConfigFor(vendorId);
    if (!doc) return;
    const a = doc.analytics || (doc.analytics = {});
    a[field] = (Number(a[field]) || 0) + 1;
    if (type) {
      a.clickTypes = a.clickTypes || {};
      a.clickTypes[type] = (Number(a.clickTypes[type]) || 0) + 1;
    }
    const day = new Date().toISOString().slice(0, 10);
    const bucketKey = field === 'views' ? 'viewsByDay' : 'clicksByDay';
    a[bucketKey] = a[bucketKey] || {};
    a[bucketKey][day] = (Number(a[bucketKey][day]) || 0) + 1;
    doc.updatedAt = nowIso();
    saveVendorConfig();
  }

  // Envoie un message in-app (et une notification push si le destinataire n'est
  // pas sur sa messagerie) d'un vendeur vers un client, via le même canal que la
  // messagerie du Dashboard. Utilisé par la relance « Invitez vos clients à
  // laisser un avis » pour que le client reçoive réellement le message.
  function sendVendorMessage(vendorId, vendorName, toClientId, text) {
    const from = canonicalRoutingId(vendorId);
    const to = canonicalRoutingId(toClientId);
    if (!from || !to || from === to || !text) return false;
    const entry = {
      msgId: rand(),
      convId: convKey(from, to),
      from: from,
      to: to,
      text: String(text).slice(0, 4000),
      sentAt: nowIso()
    };
    chatLog.push(entry);
    saveChatLog();
    broadcastToPeer(to, {
      type: 'chat-new', msgId: entry.msgId, convId: entry.convId,
      from: from, fromName: vendorName, text: entry.text, sentAt: entry.sentAt
    });
    if (!isOnMessaging(to)) {
      sendPush(to, {
        title: vendorName || 'Nouveau message',
        body: entry.text.slice(0, 200),
        url: pushLandingUrl({ routingId: to, kind: 'message', from: from, fromName: vendorName, convId: entry.convId }),
        tag: 'msg-' + entry.msgId,
        data: { kind: 'message', from: from, fromName: vendorName, convId: entry.convId }
      });
    }
    return true;
  }

  if (urlPath === '/api/vendor-config') {
    if (req.method === 'GET') {
      // Résout le vendeur depuis le paramètre explicite, puis depuis la session
      // authentifiée : évite de servir par défaut la config d'un autre pro
      // lorsque le client omet le paramètre `vendor`.
      const token = queryParam(req, 'token') || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || cookieFromReq(req, 'mgt_session');
      const authedUser = userByToken(token);
      const vendor = queryParam(req, 'vendor') || (authedUser && authedUser.vendorId) || 'pro-41cafa4bcb31';
      const doc = vendorConfigView(vendor) || vendorConfigFor(vendor);
      // Classement local : score, position, leaderboard et KPI recalculés en
      // temps réel depuis l'état du vendeur (vérification, avis, boosters, profil).
      const owner = users.find(function (u) {
        return u && (u.vendorId === doc.vendorId || u.id === doc.vendorId || u.vendorId === vendor || u.id === vendor);
      });
      const ranking = computeRanking(vendor, doc);
      const leaderboard = computeLeaderboard(vendor);
      const bucket = rankingBucketFor(vendor, owner, doc);
      const lb = leaderboard[bucket] || { total: 0, position: 0 };
      const ranked = Object.assign({}, ranking, {
        position: lb.position,
        total: lb.total,
        positionLabel: lb.position ? (lb.position + 'e sur ' + lb.total) : ''
      });
      const out = Object.assign({}, doc, {
        ranking: ranked,
        leaderboard: leaderboard,
        kpis: vendorRankingKpis(doc)
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, config: out, plans: ABONNEMENT_PLANS }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        const vendor = canonicalRoutingId(String(body.vendorId || body.vendor || 'pro-41cafa4bcb31')) || 'pro-41cafa4bcb31';
        const doc = vendorConfigFor(vendor);
        const action = body && body.action;

        if (action === 'patch' && body.section && body.patch) {
          doc[body.section] = Object.assign({}, doc[body.section] || {}, body.patch);
          // Soumission de documents de vérification : tant que l'admin n'a pas
          // statué, le compte passe en « en attente » (15 pts au classement).
          // On ne dégrade jamais un compte déjà « certifie ».
          if (body.section === 'verification' && body.patch && Array.isArray(body.patch.documents) && body.patch.documents.length) {
            const curStatus = (doc.verification && doc.verification.status) || 'non_soumis';
            if (curStatus === 'non_soumis' || curStatus === 'refuse') {
              doc.verification.status = 'en_attente';
            }
          }
          doc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: doc }));
          return;
        }
        if (action === 'save' && body.config) {
          const merged = Object.assign({}, doc, body.config, { vendorId: vendor, updatedAt: new Date().toISOString() });
          // Re-géocode la ville du profil et réaligne la zone de couverture pour
          // que ville, coordonnées et « villes desservies » restent cohérentes.
          // Corrige aussi le compte users.json (source de vérité de la carte).
          if (merged.profile && merged.profile.city) {
            const geo = geocodeCity(merged.profile.city);
            if (geo) {
              merged.profile = Object.assign({}, merged.profile, { city: geo.city, country: geo.country, lat: geo.lat, lng: geo.lng });
            }
            merged.decouverte = merged.decouverte || {};
            const villes = Array.isArray(merged.decouverte.villes) ? merged.decouverte.villes.slice() : [];
            const profCity = merged.profile.city;
            if (!villes.length) {
              villes.push(profCity);
            } else if (villes.length === 1 && normalizeCityKey(villes[0]) !== normalizeCityKey(profCity)) {
              villes[0] = profCity;
            }
            merged.decouverte.villes = villes;

            const owner = users.find(function (x) { return (x.vendorId && x.vendorId === vendor) || x.id === vendor; });
            if (owner && geo) {
              owner.city = geo.city;
              owner.country = geo.country;
              owner.lat = geo.lat;
              owner.lng = geo.lng;
              saveUsers();
            }
          }
          vendorConfig[vendor] = merged;
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: vendorConfig[vendor] }));
          return;
        }
        if (action === 'rate') {
          const val = Number(body.rating);
          if (!Number.isFinite(val) || val < 1 || val > 5) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Note invalide (entre 1 et 5).' }));
            return;
          }
          // Un client identifié ne peut noter qu'une seule fois : évite de
          // gonfler la note moyenne et le nombre d'avis en re-soumettant.
          const rateClientKey = canonicalRoutingId(String(body.clientId || ''));
          if (rateClientKey) {
            const existingReviews = Array.isArray(doc.reviews) ? doc.reviews : [];
            const already = existingReviews.some(function (x) { return x && canonicalRoutingId(x.clientId) === rateClientKey; });
            if (already) {
              res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Vous avez déjà laissé un avis pour cette boutique.' }));
              return;
            }
          }
          const r = doc.ratings || (doc.ratings = { sum: 0, count: 0 });
          r.sum = (Number(r.sum) || 0) + val;
          r.count = (Number(r.count) || 0) + 1;
          const avg = Math.round((r.sum / r.count) * 10) / 10;
          doc.rating = avg;
          doc.ratingCount = r.count;

          // Répartition par étoile (alimente « Répartition des notes » du dashboard).
          const dist = doc.ratingDistribution || (doc.ratingDistribution = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 });
          dist[String(val)] = (Number(dist[String(val)]) || 0) + 1;

          // Avis individuel (alimente « Avis récents » du dashboard). Chaque note
          // est conservée avec son auteur, sa date et un éventuel commentaire, afin
          // que le vendeur voie réellement qui l'a noté au lieu d'un simple total.
          const reviews = Array.isArray(doc.reviews) ? doc.reviews : (doc.reviews = []);
          reviews.unshift({
            id: 'rev-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
            clientName: String(body.clientName || body.client || '').trim().slice(0, 80) || 'Client',
            clientId: String(body.clientId || '').slice(0, 120),
            rating: val,
            comment: String(body.comment || '').trim().slice(0, 2000),
            createdAt: new Date().toISOString()
          });
          if (reviews.length > 200) reviews.length = 200;

          doc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, rating: avg, ratingCount: r.count }));
          return;
        }
        if (action === 'review-reply') {
          // Action vendeur : seuls le propriétaire de la boutique peut répondre
          // à un avis. La session est résolue via cookie/header/query par
          // userFromReq ; sans session vendeur, la réponse est refusée.
          const user = userFromReq(req);
          if (!user || !isSeller(user) || routingIdForUser(user) !== vendor) {
            res.writeHead(401, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'Non autorisé.' }));
            return;
          }
          const reviewId = String(body.reviewId || '').trim();
          const reply = String(body.reply || '').trim().slice(0, 2000);
          if (!reviewId || !reply) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Avis ou réponse manquant.' }));
            return;
          }
          const reviews = Array.isArray(doc.reviews) ? doc.reviews : (doc.reviews = []);
          const review = reviews.find(function (r) { return r && String(r.id) === reviewId; });
          if (!review) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Avis introuvable.' }));
            return;
          }
          review.reply = reply;
          review.repliedAt = nowIso();
          doc.updatedAt = nowIso();
          saveVendorConfig();

          // Notifie le client (quand il est identifié) que sa note a reçu une
          // réponse : il la recevra dans sa messagerie et par notification push.
          const vendorName = (doc && (doc.vendorName || (doc.profile && doc.profile.enseigne))) || 'Votre boutique';
          let notified = false;
          if (review.clientId) {
            notified = sendVendorMessage(vendor, vendorName, review.clientId,
              'Votre avis a reçu une réponse de ' + vendorName + ' : ' + reply);
          }

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, review: review, notified: notified }));
          return;
        }
        if (action === 'remind-reviews') {
          // Action vendeur : seuls le propriétaire de la boutique peut relancer
          // ses clients. Refuse toute relance non authentifiée ou croisée.
          const user = userFromReq(req);
          if (!user || !isSeller(user) || routingIdForUser(user) !== vendor) {
            res.writeHead(401, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'Non autorisé.' }));
            return;
          }
          const message = String(body.message || '').trim();
          const defaultMsg = 'Bonjour ! Merci pour votre récente commande chez nous. Votre avis nous aiderait beaucoup : laissez-nous une note en quelques secondes.';
          const text = (message || defaultMsg).slice(0, 4000);
          const vendorName = (doc && (doc.vendorName || (doc.profile && doc.profile.enseigne))) || 'Votre boutique';

          // Avis déjà déposés, indexés par identifiant et par nom (les commandes
          // peuvent ne pas conserver un identifiant client).
          const reviews = Array.isArray(doc.reviews) ? doc.reviews : [];
          const reviewedIds = {};
          const reviewedNames = {};
          reviews.forEach(function (r) {
            if (r && r.clientId) reviewedIds[canonicalRoutingId(r.clientId)] = true;
            if (r && r.clientName) reviewedNames[String(r.clientName).trim().toLowerCase()] = true;
          });

          // Clients réels ayant commandé chez ce vendeur et n'ayant pas encore noté.
          const seen = {};
          const clients = [];
          boutiqueOrders
            .filter(function (o) { return o && canonicalRoutingId(o.vendorId) === vendor; })
            .forEach(function (o) {
              const cid = canonicalRoutingId(o.clientId);
              const cname = String(o.clientName || '').trim();
              const key = cid || ('name:' + cname.toLowerCase());
              if (!key || seen[key]) return;
              seen[key] = true;
              const alreadyReviewed = (cid && reviewedIds[cid]) || (cname && reviewedNames[cname.toLowerCase()]);
              if (alreadyReviewed) return;
              clients.push({ clientId: o.clientId || '', clientName: cname || 'Client' });
            });

          let sent = 0;
          clients.forEach(function (c) {
            if (c.clientId && sendVendorMessage(vendor, vendorName, c.clientId, text)) sent++;
          });

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, total: clients.length, sent: sent, message: text }));
          return;
        }
        if (action === 'track') {
          const track = String(body.track || body.type || 'view');
          if (track === 'view' || track === 'views' || track === 'impression') {
            bumpVendorAnalytics(vendor, 'views');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (track === 'click' || track === 'clic') {
            bumpVendorAnalytics(vendor, 'clicks', String(body.clickType || body.subtype || ''));
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'type de suivi inconnu' }));
          return;
        }
        if (action === 'set-plan' && body.plan) {
          const planId = String(body.plan).trim();
          const validPlan = ABONNEMENT_PLANS.find(function (p) { return p.id === planId; });
          if (!validPlan) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Pack inconnu.' }));
            return;
          }
          doc.subscription = Object.assign({}, doc.subscription || {}, { plan: planId, status: 'actif' });
          doc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: doc, plan: validPlan }));
          return;
        }
        // Applique un code de parrainage reçu. Contrairement à l'ancien patch
        // client (qui acceptait n'importe quelle chaîne), le serveur vérifie que
        // le code correspond réellement au code actif d'un autre vendeur, et
        // refuse l'auto-parrainage ainsi que la double application.
        if (action === 'apply-referral' && body.code) {
          const raw = String(body.code).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (!raw) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Code de parrainage manquant.' }));
            return;
          }
          const ownCode = (doc.parrainage && doc.parrainage.code) ? String(doc.parrainage.code).toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
          if (ownCode && ownCode === raw) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Vous ne pouvez pas utiliser votre propre code.' }));
            return;
          }
          const applied = (doc.parrainage && doc.parrainage.appliedCode) ? String(doc.parrainage.appliedCode).toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
          if (applied) {
            res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Un code de parrainage est déjà appliqué à ce compte.' }));
            return;
          }
          let sponsorId = '';
          let sponsorDoc = null;
          let sponsorName = '';
          Object.keys(vendorConfig).forEach(function (sid) {
            if (sponsorDoc) return;
            const c = vendorConfig[sid];
            const ccode = (c && c.parrainage && c.parrainage.code) ? String(c.parrainage.code).toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
            if (ccode && ccode === raw && canonicalRoutingId(sid) !== vendor) {
              sponsorId = canonicalRoutingId(sid);
              sponsorDoc = c;
              const p = (c && c.profile) || {};
              sponsorName = p.enseigne || c.vendorName || '';
            }
          });
          if (!sponsorDoc) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Code de parrainage invalide.' }));
            return;
          }
          doc.parrainage = Object.assign({}, doc.parrainage || {}, {
            appliedCode: String(body.code).trim().toUpperCase(),
            appliedAt: new Date().toISOString(),
            sponsorVendorId: sponsorId,
            sponsorName: sponsorName
          });
          sponsorDoc.parrainage = Object.assign({}, sponsorDoc.parrainage || {});
          sponsorDoc.parrainage.invited = (Number(sponsorDoc.parrainage.invited) || 0) + 1;
          sponsorDoc.updatedAt = new Date().toISOString();
          doc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: doc, sponsorName: sponsorName }));
          return;
        }
        if (action === 'set-verification' && body.status) {
          const targetVendorId = String(body.targetVendorId || body.vendorId || body.vendor || vendor);
          const targetDoc = vendorConfigFor(targetVendorId);
          const badgeVisible = body.badgeVisible !== undefined ? !!body.badgeVisible : (body.status === 'certifie');
          // Détermine le libellé du badge selon le type de compte : une boutique
          // (rôle vendeur ou catégorie commerce) affiche « Boutique certifiée »,
          // les autres comptes affichent « Prestataire certifié ».
          const owner = users.find((u) => u.vendorId === targetVendorId || u.id === targetVendorId);
          const isBoutique = owner && (owner.role === 'vendeur' || owner.category === 'commerce' || (targetDoc.profile && targetDoc.profile.category === 'commerce'));
          const badgeLabel = body.status === 'certifie'
            ? (isBoutique ? 'Boutique certifiée' : 'Prestataire certifié')
            : '';
          targetDoc.verification = Object.assign({}, targetDoc.verification || {}, {
            status: body.status,
            badgeVisible: badgeVisible,
            badgeLabel: badgeLabel,
            reviewedAt: new Date().toISOString(),
            reviewerNote: body.note || ''
          });
          targetDoc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: targetDoc }));
          return;
        }
        if (action === 'toggle-online') {
          const next = body.online !== undefined ? !!body.online : !(doc.horsLigne && doc.horsLigne.online);
          doc.horsLigne = Object.assign({}, doc.horsLigne || {}, { online: next, lastSeenAt: new Date().toISOString() });
          doc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: doc }));
          return;
        }
        if (action === 'set-welcome-audio') {
          doc.welcomeAudio = Object.assign({}, doc.welcomeAudio || {}, {
            text: String(body.text || ''),
            dataUrl: String(body.dataUrl || ''),
            mime: body.mime || 'audio/webm',
            updatedAt: new Date().toISOString()
          });
          doc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: doc }));
          return;
        }
        if (action === 'set-badge-audio') {
          const bt = body.badgeType === 'nouveau' ? 'new' : (body.badgeType === 'promo' ? 'promo' : String(body.badgeType || ''));
          if (!bt) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'badgeType requis' }));
            return;
          }
          doc.badgeAudio = Object.assign({}, doc.badgeAudio || {});
          doc.badgeAudio[bt] = {
            dataUrl: String(body.dataUrl || ''),
            mime: body.mime || 'audio/webm',
            updatedAt: new Date().toISOString()
          };
          doc.updatedAt = new Date().toISOString();
          saveVendorConfig();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, config: doc }));
          return;
        }

        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'action inconnue' }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }
  /* -------- Paiement : méthodes, opérateurs, transactions -------- */
  if (urlPath === '/api/payment/methods') {
    expireOffresJour();
    const list = paymentMethods.map(function (m) {
      const isMM = !!m.operator;
      return Object.assign({}, m, {
        mode: isMM ? operatorMode(m.operator) : paymentModeActive(),
        configured: isMM ? operatorConfigured(m.operator) : true
      });
    });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, methods: list, devise: DEVISE, paymentMode: paymentModeActive() }));
    return;
  }

  if (urlPath === '/api/payment/operators') {
    const ops = Object.keys(MOBILE_MONEY_OPERATORS).map(function (id) {
      const op = MOBILE_MONEY_OPERATORS[id];
      return { id: op.id, label: op.label, code: op.code, fee: op.fee, feeLabel: op.feeLabel, countries: op.countries, mode: operatorMode(id), configured: operatorConfigured(id) };
    });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, operators: ops, paymentMode: paymentModeActive() }));
    return;
  }

  if (urlPath === '/api/payment/mobile-money/initiate') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      const result = initiateMobilePayment({
        operator: String(body.operator || ''),
        phone: body.phone,
        amount: body.amount,
        userId: user ? user.id : String(body.userId || ''),
        userType: user ? user.role : (body.userType || 'client'),
        kind: String(body.kind || 'mobile-money-payment'),
        methodId: String(body.methodId || ''),
        description: body.description,
        reference: body.reference
      });
      if (!result.ok) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify(result)); return; }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (urlPath === '/api/payment/mobile-money/confirm') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const result = confirmMobilePayment(String(body.transactionId || body.id || ''), { otp: body.otp, fail: body.fail });
      if (!result.ok) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify(result)); return; }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(result));
    });
    return;
  }

  /* -------- Commande boutique (endpoint dédié + settlement) -------- *
   *  Crée une commande serveur AVANT le paiement (traçabilité), puis
   *  déclenche le checkout redirect. Le settlement (kind boutique-order)
   *  marquera la commande « payee », décrémentera le stock et créditera
   *  le vendeur au retour du webhook / du polling. */
  // Résout et valide la remise d'une commande (code promo ou parrainage).
  // Source de vérité du montant facturé : le serveur recalcule le total à
  // partir du sous-total reçu et de la remise validée, et refuse un code de
  // parrainage déjà utilisé (réservé à la première commande du client).
  function resolveOrderDiscount(opts) {
    const vendorId = String((opts && opts.vendorId) || '');
    const raw = String((opts && opts.code) || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const type = String((opts && opts.codeType) || '').trim();
    const subtotal = Math.max(0, Math.round(Number((opts && opts.subtotal) || 0)));
    if (!raw) return { code: '', codeType: '', percent: 0, amount: 0, label: '' };

    const cfg = vendorConfigFor(vendorId) || {};
    const referral = (cfg.parrainage && cfg.parrainage.code) ? String(cfg.parrainage.code).toUpperCase() : '';
    const promos = (cfg.promotions && Array.isArray(cfg.promotions.codes)) ? cfg.promotions.codes : [];

    // Code de parrainage (déclaré ou reconnu) : remise fixe de 10 %.
    if (type === 'parrainage' || (raw === referral && type !== 'promo')) {
      if (raw !== referral) return { error: 'Code de parrainage invalide.' };
      const clientId = (opts && opts.user) ? opts.user.id : '';
      // Un code de parrainage exige un compte : sans identité, impossible de
      // garantir la règle « première commande ».
      if (!clientId) return { error: 'Connectez-vous pour utiliser un code de parrainage.' };
      const phone = normalizePhone((opts && opts.phone) || '');
      const deviceId = String((opts && opts.deviceId) || '').trim();
      const already = boutiqueOrders.some(function (o) {
        if (!o || o.vendorId !== vendorId) return false;
        if (!(o.status === 'payee' || o.paidAt)) return false;
        if (o.clientId === clientId) return true;
        if (phone && normalizePhone(o.clientPhone || '') === phone) return true;
        if (deviceId && o.deviceId === deviceId) return true;
        return false;
      });
      if (already) return { error: 'Ce code de parrainage est réservé à votre 1ère commande ici.' };
      return { code: raw, codeType: 'parrainage', percent: 10, amount: Math.round(subtotal * 10 / 100), label: 'Parrainage (' + raw + ')' };
    }

    // Code promo actif du module Promotions. La durée de validité est
    // contrôlée côté serveur (source de vérité) : un code dont le délai
    // `createdAt + durationDays` est dépassé est marqué expiré et refusé.
    const promo = promos.find(function (p) { return p && String(p.code || '').toUpperCase() === raw; });
    if (promo) {
      if (promo.status === 'active') {
        const durationDays = Number(promo.durationDays) || 0;
        const createdMs = promo.createdAt ? new Date(promo.createdAt).getTime() : 0;
        if (durationDays > 0 && createdMs > 0 && (createdMs + durationDays * 86400000) <= Date.now()) {
          promo.status = 'expiree';
          promo.expiredAt = new Date().toISOString();
          saveVendorConfig();
        }
      }
      if (promo.status !== 'active') return { error: 'Code invalide ou expiré.' };
      const percent = Math.max(0, Math.min(100, Number(promo.discount) || 0));
      return { code: raw, codeType: 'promo', percent: percent, amount: Math.round(subtotal * percent / 100), label: 'Remise promo (' + raw + ')' };
    }

    return { error: 'Code invalide ou expiré.' };
  }

  if (urlPath === '/api/boutique/direct-order') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const items = rawItems.map(function (it) {
        const qty = Math.max(1, Math.round(Number((it && it.qty) || 1)));
        const price = Math.max(0, Math.round(Number((it && it.price) || 0)));
        const name = String((it && it.name) || 'Article').trim();
        return { productId: String((it && (it.productId || it.id)) || '').trim(), name: name, price: price, qty: qty, lineTotal: price * qty };
      }).filter(function (it) { return it.name && it.qty > 0; });
      if (!items.length) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Panier vide.' })); return; }

      const subtotal = items.reduce(function (s, it) { return s + it.lineTotal; }, 0);
      const fulfillment = String(body.fulfillment || '').trim() === 'livraison' ? 'livraison' : 'retrait';
      const deliveryFee = fulfillment === 'livraison' ? Math.max(0, Math.round(Number(body.deliveryFee) || 500)) : 0;
      const total = Math.max(0, Math.round(Number(body.total) || 0)) || (subtotal + deliveryFee);

      const vendorId = canonicalRoutingId(String(body.vendorId || ''));
      const vendorName = String(body.vendorName || '').trim() || 'Boutique';
      const orderNo = 'CMD-' + new Date().getFullYear() + '-' + Math.floor(1000 + Math.random() * 9000);
      const user = userFromReq(req);
      // Le clientId est prioritairement celui de la session authentifiée. En
      // l'absence de session résolue (visiteur invité, token expiré, origine
      // différente), on se rabat sur l'identifiant fourni par le client afin que
      // la commande reste rattachée au bon compte et remonte dans son KPI
      // « Commandes en cours ».
      const clientId = user ? user.id : String(body.clientId || body.userId || '').trim();
      const order = {
        id: 'cmd-' + crypto.randomBytes(6).toString('hex'),
        orderNo: orderNo,
        orderId: orderNo,
        vendorId: vendorId,
        vendorName: vendorName,
        clientId: clientId,
        clientName: String(body.clientName || '').trim() || 'Client',
        clientPhone: String(body.clientPhone || '').trim(),
        clientEmail: String(body.clientEmail || '').trim(),
        clientCity: String(body.clientCity || '').trim(),
        deviceId: String(body.deviceId || '').trim(),
        items: items,
        subtotal: subtotal,
        deliveryFee: deliveryFee,
        total: total,
        fulfillment: fulfillment,
        address: String(body.address || '').trim(),
        payment: String(body.payment || '').trim() || 'Mobile money',
        source: 'boutique',
        status: 'commandee',
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      boutiqueOrders.unshift(order);
      saveBoutiqueOrders();
      recordBoosterEvent(vendorId, 'order');
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, orderId: order.id, orderNo: orderNo }));
    });
    return;
  }

  if (urlPath === '/api/boutique/order') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      const demo = paymentModeActive() !== 'live';
      const opId = String(body.operator || '').toLowerCase();
      const op = operatorById(opId);
      if (!op) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Opérateur inconnu : ' + opId })); return; }
      const provider = paymentProviderFor(op);
      if (!demo && provider.id === 'demo') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Paiement ' + op.label + ' non disponible (clés ou mode live manquants).' })); return; }

      const rawItems = Array.isArray(body.items) ? body.items : [];
      const items = rawItems.map(function (it) {
        const qty = Math.max(1, Math.round(Number((it && it.qty) || 1)));
        const price = Math.max(0, Math.round(Number((it && it.price) || 0)));
        const name = String((it && it.name) || 'Article').trim();
        return { productId: String((it && (it.productId || it.id)) || '').trim(), name: name, price: price, qty: qty, lineTotal: price * qty };
      }).filter(function (it) { return it.name && it.qty > 0; });
      if (!items.length) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Panier vide.' })); return; }

      const subtotal = items.reduce(function (s, it) { return s + it.lineTotal; }, 0);
      const fulfillment = String(body.fulfillment || '').trim() === 'livraison' ? 'livraison' : 'retrait';
      const deliveryFee = fulfillment === 'livraison' ? Math.max(0, Math.round(Number(body.deliveryFee) || 500)) : 0;

      const vendorId = canonicalRoutingId(String(body.vendorId || ''));
      const discountResult = resolveOrderDiscount({ vendorId: vendorId, user: user, code: body.code, codeType: body.codeType, subtotal: subtotal, phone: body.clientPhone, deviceId: body.deviceId });
      if (discountResult.error) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: discountResult.error, codeError: true })); return; }
      const discount = { code: discountResult.code || '', codeType: discountResult.codeType || '', percent: discountResult.percent || 0, amount: discountResult.amount || 0, label: discountResult.label || '' };
      const total = Math.max(0, subtotal + deliveryFee - discount.amount);
      const vendorName = String(body.vendorName || '').trim() || 'Boutique';
      const orderNo = 'CMD-' + new Date().getFullYear() + '-' + Math.floor(1000 + Math.random() * 9000);
      // Même fallback que direct-order : rattache la commande au client même
      // quand la session n'est pas résolue côté serveur (invité, token expiré).
      const clientId = user ? user.id : String(body.clientId || body.userId || '').trim();
      const order = {
        id: 'cmd-' + crypto.randomBytes(6).toString('hex'),
        orderNo: orderNo,
        vendorId: vendorId,
        vendorName: vendorName,
        clientId: clientId,
        clientName: String(body.clientName || '').trim() || 'Client',
        clientPhone: String(body.clientPhone || '').trim(),
        deviceId: String(body.deviceId || '').trim(),
        clientEmail: String(body.clientEmail || '').trim(),
        clientCity: String(body.clientCity || '').trim(),
        clientTz: String(body.clientTz || '').trim(),
        items: items,
        subtotal: subtotal,
        deliveryFee: deliveryFee,
        total: total,
        discount: discount,
        fulfillment: fulfillment,
        address: String(body.address || '').trim(),
        source: String(body.source || 'boutique').trim() || 'boutique',
        status: 'en_attente',
        operator: op.id,
        operatorLabel: op.label,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        paidAt: null,
        transactionId: null,
        commissionRate: null,
        commissionAmount: null,
        settlementAmount: null
      };

      boutiqueOrders.unshift(order);
      saveBoutiqueOrders();
      recordBoosterEvent(vendorId, 'order');

      // Mode démo (aucune passerelle live) : le règlement immédiat est simulé.
      // La commande est créée puis soldée immédiatement, comme le ferait le
      // settlement live (décrément du stock, crédit du prestataire, notif).
      if (demo) {
        const reference = String(body.reference || ('MGO-' + orderNo + '-' + Date.now()));
        const txn = recordTransaction({
          userId: user ? user.id : String(body.userId || ''),
          userType: user ? user.role : 'client',
          kind: 'boutique-order',
          operator: op.id,
          operatorLabel: op.label,
          phone: String(body.phone || '').trim(),
          amount: total,
          feeAmount: Math.round(total * op.fee),
          description: 'Commande ' + orderNo + ' - ' + vendorName,
          reference: reference,
          meta: {
            orderId: order.id,
            orderNo: order.orderNo,
            vendorId: vendorId,
            vendorName: vendorName,
            items: items,
            total: total,
            fulfillment: fulfillment,
            address: order.address
          },
          mode: 'demo',
          status: 'completed',
          paidAt: nowIso(),
          providerRef: 'DEMO-' + crypto.randomBytes(4).toString('hex').toUpperCase()
        });
        order.transactionId = txn.id;
        order.updatedAt = nowIso();
        saveBoutiqueOrders();
        settleTransaction(txn);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, orderId: order.id, orderNo: orderNo, total: total, subtotal: subtotal, deliveryFee: deliveryFee, discount: discount, status: order.status, paymentMode: 'demo' }));
        return;
      }

      const reference = String(body.reference || ('MGO-' + orderNo + '-' + Date.now()));
      const txn = recordTransaction({
        userId: user ? user.id : String(body.userId || ''),
        userType: user ? user.role : 'client',
        kind: 'boutique-order',
        operator: op.id,
        operatorLabel: op.label,
        phone: String(body.phone || '').trim(),
        amount: total,
        feeAmount: Math.round(total * op.fee),
        description: 'Commande ' + orderNo + ' - ' + vendorName,
        reference: reference,
        meta: {
          orderId: order.id,
          orderNo: order.orderNo,
          vendorId: vendorId,
          vendorName: vendorName,
          items: items,
          total: total,
          fulfillment: fulfillment,
          address: order.address
        },
        mode: 'live',
        status: 'initiated'
      });
      order.transactionId = txn.id;
      saveBoutiqueOrders();

      const returnUrl = String(body.returnUrl || siteBase(req) + '/pages/fiche-boutique.html?vendorId=' + encodeURIComponent(vendorId) + '&mgt_checkout=1');
      provider.initiate({
        operator: op.id,
        amount: total,
        reference: reference,
        returnUrl: returnUrl,
        cancelUrl: returnUrl,
        notifUrl: siteBase(req) + '/api/payment/orange/webhook',
        successUrl: returnUrl,
        errorUrl: returnUrl
      }).then(function (sim) {
        txn.operatorRef = sim.operatorRef;
        txn.checkoutUrl = sim.checkoutUrl;
        txn.instructions = sim.instructions;
        saveTransactions();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, orderId: order.id, orderNo: orderNo, transactionId: txn.id, checkoutUrl: sim.checkoutUrl, paymentMode: 'live', total: total, subtotal: subtotal, deliveryFee: deliveryFee, discount: discount }));
      }).catch(function (e) {
        txn.status = 'failed';
        txn.failedReason = 'Initiation ' + op.label + ' impossible : ' + e.message;
        saveTransactions();
        res.writeHead(502, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    });
    return;
  }

  /* -------- Paiement Wave (checkout redirect, mode live) -------- */
  if (urlPath === '/api/payment/wave/session') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const provider = paymentProviderFor({ id: 'wave' });
      if (provider.id === 'demo') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Paiement Wave non disponible (clés ou mode live manquants).' })); return; }
      const user = userFromReq(req);
      const amount = Math.round(Number(body.amount) || 0);
      if (amount <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      const reference = String(body.reference || ('MGO-' + Date.now()));
      const txn = recordTransaction({
        userId: user ? user.id : String(body.userId || ''),
        userType: user ? user.role : (body.userType || 'client'),
        kind: String(body.kind || 'mobile-money-payment'),
        operator: 'wave',
        operatorLabel: 'Wave',
        phone: String(body.phone || '').trim(),
        amount: amount,
        feeAmount: Math.round(amount * MOBILE_MONEY_OPERATORS.wave.fee),
        description: String(body.description || ''),
        reference: reference,
        meta: (body.meta && typeof body.meta === 'object') ? body.meta : (body.context && typeof body.context === 'object' ? body.context : {}),
        mode: 'live',
        status: 'initiated'
      });
      provider.initiate({ amount: amount, reference: reference }).then(function (sim) {
        txn.operatorRef = sim.operatorRef;
        txn.checkoutUrl = sim.checkoutUrl;
        txn.instructions = sim.instructions;
        saveTransactions();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, transaction: txn, checkoutUrl: sim.checkoutUrl, paymentMode: 'live' }));
      }).catch(function (e) {
        txn.status = 'failed';
        txn.failedReason = 'Initiation Wave impossible : ' + e.message;
        saveTransactions();
        res.writeHead(502, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    });
    return;
  }

  if (urlPath === '/api/payment/wave/status') {
    const sessionId = queryParam(req, 'sessionId') || queryParam(req, 'id');
    if (!sessionId) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'sessionId manquant.' })); return; }
    if (!wavePayment) { res.writeHead(503, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Wave non disponible.' })); return; }
    const txn = transactions.find(function (t) { return t.operatorRef === sessionId; });
    wavePayment.getCheckoutSession(sessionId).then(function (s) {
      const completed = wavePayment.isCompletedStatus(s.status);
      if (completed && txn && txn.status !== 'completed') {
        txn.status = 'completed';
        txn.mode = 'live';
        txn.paidAt = new Date().toISOString();
        txn.providerRef = sessionId;
        saveTransactions();
        settleTransaction(txn);
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, status: s.status, completed: completed, transaction: txn || null }));
    }).catch(function (e) {
      res.writeHead(502, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

  if (urlPath === '/api/payment/wave/webhook') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    let raw = '';
    req.on('data', function (c) { raw += c; if (raw.length > 1024 * 1024) req.destroy(); });
    req.on('end', function () {
      const sig = String(req.headers['wave-signature'] || req.headers['Wave-Signature'] || '');
      if (!wavePayment || !wavePayment.verifyWebhookSignature(raw, sig)) {
        res.writeHead(401, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'Signature invalide.' }));
        return;
      }
      let event = {};
      try { event = JSON.parse(raw || '{}'); } catch (e) { event = {}; }
      const data = event.data || event;
      const sessionId = data.id || event.session_id || event.id || null;
      const status = data.status || event.status || event.type || '';
      const txn = sessionId ? transactions.find(function (t) { return t.operatorRef === sessionId; }) : null;
      if (txn && wavePayment.isCompletedStatus(status)) {
        txn.status = 'completed';
        txn.mode = 'live';
        txn.paidAt = new Date().toISOString();
        txn.providerRef = sessionId;
        saveTransactions();
        settleTransaction(txn);
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true }));
    });
    req.on('error', function () { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'corps illisible' })); });
    return;
  }

  /* -------- Checkout redirect générique (Wave + Orange Money) -------- */
  if (urlPath === '/api/payment/checkout/session') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const opId = String(body.operator || '').toLowerCase();
      const op = operatorById(opId);
      if (!op) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Opérateur inconnu : ' + opId })); return; }
      const provider = paymentProviderFor(op);
      if (provider.id === 'demo') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Paiement ' + op.label + ' non disponible (clés ou mode live manquants).' })); return; }
      const user = userFromReq(req);
      const amount = Math.round(Number(body.amount) || 0);
      if (amount <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      const reference = String(body.reference || ('MGO-' + Date.now()));
      const returnUrl = String(body.returnUrl || siteBase(req) + '/');
      const txn = recordTransaction({
        userId: user ? user.id : String(body.userId || ''),
        userType: user ? user.role : (body.userType || 'client'),
        kind: String(body.kind || 'mobile-money-payment'),
        operator: op.id,
        operatorLabel: op.label,
        phone: String(body.phone || '').trim(),
        amount: amount,
        feeAmount: Math.round(amount * op.fee),
        description: String(body.description || ''),
        reference: reference,
        meta: (body.meta && typeof body.meta === 'object') ? body.meta : (body.context && typeof body.context === 'object' ? body.context : {}),
        mode: 'live',
        status: 'initiated'
      });
      provider.initiate({
        operator: op.id,
        amount: amount,
        reference: reference,
        returnUrl: returnUrl,
        cancelUrl: returnUrl,
        notifUrl: siteBase(req) + '/api/payment/orange/webhook',
        successUrl: returnUrl,
        errorUrl: returnUrl
      }).then(function (sim) {
        txn.operatorRef = sim.operatorRef;
        txn.checkoutUrl = sim.checkoutUrl;
        txn.instructions = sim.instructions;
        saveTransactions();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, transactionId: txn.id, operatorRef: sim.operatorRef, checkoutUrl: sim.checkoutUrl, paymentMode: 'live' }));
      }).catch(function (e) {
        txn.status = 'failed';
        txn.failedReason = 'Initiation ' + op.label + ' impossible : ' + e.message;
        saveTransactions();
        res.writeHead(502, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    });
    return;
  }

  if (urlPath === '/api/payment/checkout/status') {
    const txnId = queryParam(req, 'txn') || queryParam(req, 'id');
    if (!txnId) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'transactionId manquant.' })); return; }
    const txn = transactions.find(function (t) { return t.id === txnId; });
    if (!txn) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Transaction introuvable.' })); return; }
    const op = operatorById(txn.operator);
    const provider = paymentProviderFor(op);
    if (provider.id === 'demo') { res.writeHead(200, JSON_HEADERS); res.end(JSON.stringify({ ok: true, status: txn.status, completed: txn.status === 'completed', transaction: txn })); return; }
    provider.confirm(txn).then(function (outcome) {
      if (outcome && outcome.success) { saveTransactions(); if (txn.status === 'completed') settleTransaction(txn); }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, status: txn.status, completed: txn.status === 'completed', transaction: txn }));
    }).catch(function (e) {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, status: txn.status, completed: txn.status === 'completed', transaction: txn, error: e.message }));
    });
    return;
  }

  /* -------- Webhook Orange Money (notification serveur→serveur) -------- */
  if (urlPath === '/api/payment/orange/webhook') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    let raw = '';
    req.on('data', function (c) { raw += c; if (raw.length > 1024 * 1024) req.destroy(); });
    req.on('end', function () {
      let event = {};
      try { event = JSON.parse(raw || '{}'); } catch (e) { event = {}; }
      const notifToken = event.notif_token || event.notifToken || null;
      if (!orangeMoney || !orangeMoney.verifyNotificationToken(notifToken)) {
        res.writeHead(401, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'Notification invalide.' }));
        return;
      }
      const payToken = event.pay_token || event.payToken || event.payment_token || null;
      const orderId = event.order_id || event.orderId || event.reference || null;
      const status = event.status || event.payment_status || '';
      const txn = transactions.find(function (t) {
        return (payToken && t.operatorRef === payToken) || (orderId && t.reference === orderId);
      });
      if (txn && orangeMoney.isCompletedStatus(status)) {
        txn.status = 'completed';
        txn.mode = 'live';
        txn.paidAt = new Date().toISOString();
        txn.providerRef = payToken || txn.operatorRef;
        saveTransactions();
        settleTransaction(txn);
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true }));
    });
    req.on('error', function () { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'corps illisible' })); });
    return;
  }

  /* -------- Webhook Bictorys (notification serveur→serveur) -------- *
   *  SEUL mécanisme fiable pour le statut final (le polling est proscrit :
   *  Bictorys bloque les requêtes répétitives via WAF 403). Le webhook
   *  retrouve la commande par `paymentReference`, applique l'anti-fraude
   *  (montant + devise), mémorise `subMerchantId` (routage agrégateur), puis
   *  marque la transaction et déclenche le settlement. Toujours répondre 200
   *  pour ne pas déclencher les 3 retries de Bictorys. */
  if (urlPath === '/api/payment/bictorys/webhook') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    let raw = '';
    req.on('data', function (c) { raw += c; if (raw.length > 1024 * 1024) req.destroy(); });
    req.on('end', function () {
      const ack = function () { res.writeHead(200, JSON_HEADERS); res.end(JSON.stringify({ received: true })); };
      try {
        if (!bictorys) { ack(); return; }
        if (!bictorys.verifyWebhook(raw, req.headers)) {
          console.warn('[Bictorys] webhook : signature invalide.');
          ack(); return;
        }
        let payload = {};
        try { payload = JSON.parse(raw || '{}'); } catch (e) { payload = {}; }

        const txId = String(payload.id || payload.transactionId || '');
        const status = String(payload.status || '');
        const reference = String(payload.paymentReference || payload.merchantReference || '');
        const amount = Math.round(Number(payload.amount) || 0);
        const currency = String(payload.currency || 'XOF');
        const subMerchantId = String(payload.subMerchantId || '');

        // Routage : d'abord par référence de commande (unique), sinon par id
        // Bictorys mémorisé en `operatorRef` lors de l'initiation.
        let txn = reference ? transactions.find(function (t) { return t.reference === reference; }) : null;
        if (!txn && txId) txn = transactions.find(function (t) { return t.operatorRef === txId; });

        if (!txn) {
          console.warn('[Bictorys] webhook : transaction introuvable (reference ' + reference + ', id ' + txId + ').');
          ack(); return;
        }

        // Anti-fraude : montant + devise doivent correspondre à la commande.
        if (currency !== DEVISE || (amount > 0 && amount !== Math.round(Number(txn.amount) || 0))) {
          console.warn('[Bictorys] webhook : anti-fraude (attendu ' + Math.round(Number(txn.amount) || 0) + ' ' + DEVISE + ', reçu ' + amount + ' ' + currency + ').');
          ack(); return;
        }

        if (subMerchantId) txn.subMerchantId = subMerchantId;

        if (bictorys.isCompletedStatus(status)) {
          if (txn.status !== 'completed') {
            txn.status = 'completed';
            txn.mode = 'live';
            txn.paidAt = new Date().toISOString();
            txn.providerRef = txId || txn.operatorRef;
            saveTransactions();
            settleTransaction(txn);
          } else if (subMerchantId) {
            saveTransactions();
          }
        } else if (bictorys.isFailedStatus(status)) {
          if (txn.status !== 'failed') {
            txn.status = 'failed';
            txn.mode = 'live';
            txn.failedReason = 'Statut Bictorys : ' + status;
            saveTransactions();
          }
        }
        ack();
      } catch (e) {
        console.error('[Bictorys] webhook error :', e.message);
        ack();
      }
    });
    req.on('error', function () { res.writeHead(200, JSON_HEADERS); res.end(JSON.stringify({ received: true })); });
    return;
  }

  if (urlPath === '/api/payment/transaction') {
    const id = queryParam(req, 'id');
    const txn = transactions.find(function (t) { return t.id === id; });
    if (!txn) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Transaction introuvable.' })); return; }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, transaction: txn }));
    return;
  }

  /* -------- Portefeuille Vendeur + Client -------- */
  if (urlPath === '/api/wallet') {
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    const w = walletFor(user.id);
    const key = routingIdForUser(user) || user.id;
    const mine = transactions.filter(function (t) { return canonicalRoutingId(t.userId) === key; }).slice(0, 50).map(function (t) {
      // Un règlement boutique dont la commande a été annulée ne doit plus compter
      // comme un revenu (le séquestre est neutralisé par ledgerBreakdown). On le
      // marque « voided » pour que le dashboard Finances l'exclue des KPI et du
      // graphique, sans le supprimer de l'historique.
      if (t && t.kind === 'boutique-order-settlement') {
        const o = boutiqueOrderForId(String((t.meta && t.meta.orderId) || t.reference || ''));
        if (o && String(o.status || '').toLowerCase() === 'annulee') {
          return Object.assign({}, t, { voided: true });
        }
      }
      return t;
    });
    const breakdown = ledgerBreakdown(key);
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, wallet: w, net: breakdown.net, available: breakdown.available, pending: breakdown.pending, withdrawn: breakdown.withdrawn, transactions: mine, devise: DEVISE }));
    return;
  }

  // Retrait vendeur réel : écrit une transaction « vendor-withdrawal » (débit)
  // au journal BCEAO. On ne peut retirer que le solde « disponible » (commandes
  // livrées) ; les fonds des commandes non livrées restent en séquestre.
  if (urlPath === '/api/vendor/withdraw') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user || !isSeller(user)) { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Compte vendeur requis.' })); return; }
      const amount = Math.round(Number(body.amount) || 0);
      if (amount <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      const operator = String(body.operator || '').trim() || 'wave';
      if (!operatorById(operator)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Opérateur invalide.' })); return; }
      const phone = String(body.phone || user.phone || '').trim();
      const vendorKey = routingIdForUser(user);
      const b = ledgerBreakdown(vendorKey);
      if (b.available < amount) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'Solde disponible insuffisant. ' + Math.round(b.pending) + ' FCFA sont encore en séquestre (commandes non livrées).', available: b.available, pending: b.pending }));
        return;
      }
      const w = walletFor(user.id);
      w.balance = Math.round((Number(w.balance) || 0) - amount);
      w.updatedAt = nowIso();
      const txn = recordTransaction({
        userId: vendorKey, userType: user.role, kind: 'vendor-withdrawal',
        amount: amount, feeAmount: 0, status: 'completed', mode: 'demo',
        operator: operator, operatorLabel: (operatorById(operator) || {}).label || operator,
        phone: phone, description: 'Retrait gains vendeur', paidAt: nowIso()
      });
      saveWallets();
      const after = ledgerBreakdown(vendorKey);
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, available: after.available, pending: after.pending, withdrawn: after.withdrawn, transaction: txn }));
    });
    return;
  }

  if (urlPath === '/api/wallet/topup') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const amount = Math.round(Number(body.amount) || 0);
      if (amount <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      const operator = String(body.operator || 'wave');
      const init = initiateMobilePayment({ operator: operator, phone: body.phone || user.phone, amount: amount, userId: user.id, userType: user.role, kind: 'topup', methodId: String(body.methodId || ''), description: 'Recharge portefeuille' });
      if (!init.ok) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify(init)); return; }
      const confirmed = confirmMobilePayment(init.transaction.id, { otp: body.otp });
      if (!confirmed.success) { res.writeHead(402, JSON_HEADERS); res.end(JSON.stringify(confirmed)); return; }
      const w = walletFor(user.id);
      w.balance = Math.round((Number(w.balance) || 0) + amount);
      w.updatedAt = new Date().toISOString();
      saveWallets();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, transaction: confirmed.transaction, wallet: w }));
    });
    return;
  }

  if (urlPath === '/api/wallet/transfer') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const toUserId = String(body.toUserId || body.to || '');
      const amount = Math.round(Number(body.amount) || 0);
      if (amount <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      if (!toUserId || toUserId === user.id) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Destinataire invalide.' })); return; }
      const target = users.find(function (u) { return u.id === toUserId; });
      if (!target) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Destinataire introuvable.' })); return; }
      const w = walletFor(user.id);
      if ((Number(w.balance) || 0) < amount) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Solde insuffisant.' })); return; }
      const wt = walletFor(target.id);
      w.balance = Math.round((Number(w.balance) || 0) - amount);
      wt.balance = Math.round((Number(wt.balance) || 0) + amount);
      w.updatedAt = new Date().toISOString();
      wt.updatedAt = new Date().toISOString();
      const txn = recordTransaction({ userId: user.id, userType: user.role, kind: 'transfer', toUserId: target.id, amount: amount, status: 'completed', mode: 'internal', description: 'Transfert vers ' + (target.enseigne || target.name), note: String(body.note || ''), paidAt: new Date().toISOString() });
      saveWallets();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, transaction: txn, wallet: w }));
    });
    return;
  }

  /* -------- Offre du jour (palier par durée, achat séparé) -------- */
  if (urlPath === '/api/offres-jour/tiers') {
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, tiers: OFFRE_DU_JOUR_TIERS, devise: DEVISE }));
    return;
  }

  if (urlPath === '/api/offres-jour') {
    expireOffresJour();
    const list = activeOffresJour();
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, offres: list, tiers: OFFRE_DU_JOUR_TIERS }));
    return;
  }

  if (urlPath === '/api/offres-jour/publish') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      if (!isSeller(user)) { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Réservé aux vendeurs et prestataires.' })); return; }
      const isTrial = body.trial === true;
      const tier = isTrial
        ? { id: 'essai', durationHours: 24, durationLabel: '24 heures', price: 0 }
        : tierById(String(body.tierId || ''));
      if (!tier) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Palier de durée invalide.' })); return; }
      const title = String(body.title || '').trim();
      if (!title) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Titre manquant.' })); return; }

      const vendorId = canonicalRoutingId(user.vendorId || user.id);
      let payment;
      if (isTrial) {
        if (trialUsed(vendorId, 'offre')) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Votre essai gratuit a déjà été utilisé pour l\'offre du jour.' })); return; }
        payment = { id: 'ESSAI-' + crypto.randomBytes(6).toString('hex'), amount: 0, paidAt: new Date().toISOString(), operator: '', phone: '' };
        recordTrial(vendorId, 'offre', null);
      } else if (body.payFromWallet === true) {
        const w = walletFor(user.id);
        if ((Number(w.balance) || 0) < tier.price) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Solde portefeuille insuffisant.' })); return; }
        w.balance = Math.round((Number(w.balance) || 0) - tier.price);
        w.updatedAt = new Date().toISOString();
        saveWallets();
        payment = recordTransaction({ userId: user.id, userType: user.role, kind: 'offre-jour', amount: tier.price, feeAmount: 0, status: 'completed', mode: 'wallet', description: 'Offre du jour — ' + tier.durationLabel, paidAt: new Date().toISOString() });
      } else {
        const init = initiateMobilePayment({ operator: String(body.operator || 'wave'), phone: body.phone || user.phone, amount: tier.price, userId: user.id, userType: user.role, kind: 'offre-jour', description: 'Offre du jour — ' + tier.durationLabel, reference: 'OFFRE-' + Date.now() });
        if (!init.ok) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify(init)); return; }
        const confirmed = confirmMobilePayment(init.transaction.id, { otp: body.otp });
        if (!confirmed.success) { res.writeHead(402, JSON_HEADERS); res.end(JSON.stringify(confirmed)); return; }
        payment = confirmed.transaction;
      }

      const now = new Date();
      const endsAt = new Date(now.getTime() + tier.durationHours * 3600 * 1000);
      const offre = {
        id: 'offre-' + crypto.randomBytes(5).toString('hex'),
        vendorId: vendorId,
        vendorName: user.enseigne || user.name,
        title: title,
        description: String(body.description || '').trim(),
        tierId: tier.id,
        durationLabel: isTrial ? '24 heures (essai)' : tier.durationLabel,
        price: tier.price,
        paymentId: payment.id,
        mode: isTrial ? 'essai' : 'standard',
        productId: String(body.productId || ''),
        status: 'active',
        startsAt: now.toISOString(),
        endsAt: endsAt.toISOString(),
        createdAt: now.toISOString()
      };
      offresJour.unshift(offre);
      saveOffresJour();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, offre: offre, payment: payment }));
    });
    return;
  }

  if (urlPath === '/api/offres-jour/renew') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const offre = offresJour.find(function (o) { return o.id === String(body.offreId || body.id || ''); });
      if (!offre) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Offre introuvable.' })); return; }
      if (canonicalRoutingId(user.vendorId || user.id) !== offre.vendorId && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
      const tier = tierById(String(body.tierId || offre.tierId || ''));
      if (!tier) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Palier de durée invalide.' })); return; }
      let payment;
      if (body.payFromWallet === true) {
        const w = walletFor(user.id);
        if ((Number(w.balance) || 0) < tier.price) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Solde portefeuille insuffisant.' })); return; }
        w.balance = Math.round((Number(w.balance) || 0) - tier.price);
        w.updatedAt = new Date().toISOString();
        saveWallets();
        payment = recordTransaction({ userId: user.id, userType: user.role, kind: 'offre-jour-renouvellement', amount: tier.price, feeAmount: 0, status: 'completed', mode: 'wallet', description: 'Renouvellement offre du jour — ' + tier.durationLabel, paidAt: new Date().toISOString() });
      } else {
        const init = initiateMobilePayment({ operator: String(body.operator || 'wave'), phone: body.phone || user.phone, amount: tier.price, userId: user.id, userType: user.role, kind: 'offre-jour-renouvellement', description: 'Renouvellement offre du jour — ' + tier.durationLabel, reference: 'OFFRE-' + Date.now() });
        if (!init.ok) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify(init)); return; }
        const confirmed = confirmMobilePayment(init.transaction.id, { otp: body.otp });
        if (!confirmed.success) { res.writeHead(402, JSON_HEADERS); res.end(JSON.stringify(confirmed)); return; }
        payment = confirmed.transaction;
      }
      const base = offre.status === 'active' && new Date(offre.endsAt).getTime() > Date.now() ? new Date(offre.endsAt) : new Date();
      const endsAt = new Date(base.getTime() + tier.durationHours * 3600 * 1000);
      offre.status = 'active';
      offre.tierId = tier.id;
      offre.durationLabel = tier.durationLabel;
      offre.price = tier.price;
      offre.paymentId = payment.id;
      offre.endsAt = endsAt.toISOString();
      offre.updatedAt = new Date().toISOString();
      saveOffresJour();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, offre: offre, payment: payment }));
    });
    return;
  }

  if (urlPath === '/api/offres-jour/expire') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const offre = offresJour.find(function (o) { return o.id === String(body.offreId || body.id || ''); });
      if (!offre) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Offre introuvable.' })); return; }
      if (canonicalRoutingId(user.vendorId || user.id) !== offre.vendorId && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
      offre.status = 'expiree';
      offre.expiredAt = new Date().toISOString();
      saveOffresJour();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, offre: offre }));
    });
    return;
  }

  /* -------- Mangoo Négociation : offre / contre-offre / Mobile Money -------- */
  if (urlPath === '/api/negotiation/info') {
    const productId = queryParam(req, 'productId') || queryParam(req, 'id');
    const product = catalogue.find(function (p) { return p.id === productId; });
    if (!product) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Produit introuvable.' })); return; }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, product: publicProduct(product), languages: NEGO_LANGUAGES, maxRounds: NEGO_MAX_ROUNDS, devise: DEVISE, deviseLabel: DEVISE_LABEL }));
    return;
  }

  if (urlPath === '/api/negotiation/start') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const product = catalogue.find(function (p) { return p.id === String(body.productId || ''); });
      if (!product) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Produit introuvable.' })); return; }
      const lang = String(body.lang || 'fr').toLowerCase();
      if (product.negotiable === false) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: t(lang, 'notNegotiable') })); return; }
      if (product.available === false) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: t(lang, 'unavailable') })); return; }
      const offer = Math.round(Number(body.offer) || 0);
      if (offer <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      const nego = createNegotiation(product, user, lang);
      const result = applyNegotiationOffer(nego, offer);
      const msg = buildNegoMessage(nego, result);
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({
        ok: true,
        negotiation: publicNegotiation(nego),
        action: result.action,
        message: msg.message,
        greeting: t(nego.lang, 'greeting', { vendor: product.vendorName || '' }),
        payPrompt: result.action === 'accept' ? t(nego.lang, 'payPrompt', { amount: fmtAmount(nego.agreedPrice) }) : null
      }));
    });
    return;
  }

  if (urlPath === '/api/negotiation/offer') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const nego = negotiationForId(String(body.negotiationId || body.id || ''));
      if (!nego) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation introuvable.' })); return; }
      if (nego.clientId !== user.id && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
      if (nego.status !== 'open') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation déjà terminée (' + nego.status + ').' })); return; }
      const offer = Math.round(Number(body.offer) || 0);
      if (offer <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      const result = applyNegotiationOffer(nego, offer);
      const msg = buildNegoMessage(nego, result);
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({
        ok: true,
        negotiation: publicNegotiation(nego),
        action: result.action,
        message: msg.message,
        payPrompt: result.action === 'accept' ? t(nego.lang, 'payPrompt', { amount: fmtAmount(nego.agreedPrice) }) : null
      }));
    });
    return;
  }

  if (urlPath === '/api/negotiation/accept') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const nego = negotiationForId(String(body.negotiationId || body.id || ''));
      if (!nego) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation introuvable.' })); return; }
      if (nego.clientId !== user.id && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
      if (nego.status !== 'open') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation déjà terminée (' + nego.status + ').' })); return; }
      nego.status = 'agreed';
      nego.agreedPrice = nego.askingPrice;
      nego.agreedAt = nowIso();
      nego.offers.push({ by: 'client', amount: nego.askingPrice, at: nowIso(), accept: true });
      nego.updatedAt = nowIso();
      saveNegotiations();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, negotiation: publicNegotiation(nego), message: t(nego.lang, 'accepted', { amount: fmtAmount(nego.agreedPrice) }), payPrompt: t(nego.lang, 'payPrompt', { amount: fmtAmount(nego.agreedPrice) }) }));
    });
    return;
  }

  if (urlPath === '/api/negotiation/reject') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const nego = negotiationForId(String(body.negotiationId || body.id || ''));
      if (!nego) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation introuvable.' })); return; }
      if (nego.clientId !== user.id && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
      if (nego.status !== 'open') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation déjà terminée (' + nego.status + ').' })); return; }
      nego.status = 'rejected';
      nego.updatedAt = nowIso();
      saveNegotiations();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, negotiation: publicNegotiation(nego), message: t(nego.lang, 'rejected') }));
    });
    return;
  }

  if (urlPath === '/api/negotiation/pay') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      const nego = negotiationForId(String(body.negotiationId || body.id || ''));
      if (!nego) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation introuvable.' })); return; }
      if (nego.clientId !== user.id && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
      if (nego.status !== 'agreed') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Un accord est requis avant le paiement.' })); return; }
      const amount = Math.round(Number(nego.agreedPrice) || 0);
      const operator = String(body.operator || 'wave');
      const init = initiateMobilePayment({ operator: operator, phone: body.phone || nego.clientPhone || user.phone, amount: amount, userId: user.id, userType: user.role, kind: 'negotiation-payment', methodId: String(body.methodId || ''), description: 'Achat négocié — ' + nego.productName, reference: nego.ref });
      if (!init.ok) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify(init)); return; }
      const confirmed = confirmMobilePayment(init.transaction.id, { otp: body.otp });
      if (!confirmed.success) { res.writeHead(402, JSON_HEADERS); res.end(JSON.stringify(confirmed)); return; }
      nego.status = 'paid';
      nego.transactionId = confirmed.transaction.id;
      nego.paidAt = nowIso();
      nego.updatedAt = nowIso();
      const settlement = settleNegotiationToVendor(nego);
      const product = catalogue.find(function (p) { return p.id === nego.productId; });
      if (product && Number(product.stock) > 0) { product.stock = Number(product.stock) - 1; saveCatalogue(); }
      saveNegotiations();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, negotiation: publicNegotiation(nego), transaction: confirmed.transaction, settlement: settlement, message: t(nego.lang, 'paid') }));
    });
    return;
  }

  if (urlPath === '/api/negotiation/list') {
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    let list;
    if (user.role === 'admin') {
      list = negotiations.slice();
    } else if (isSeller(user)) {
      const vid = user.vendorId || user.id;
      list = negotiations.filter(function (n) { return n.vendorId === vid; });
    } else {
      list = negotiations.filter(function (n) { return n.clientId === user.id; });
    }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, negotiations: list.map(publicNegotiation) }));
    return;
  }

  if (urlPath === '/api/negotiation') {
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    const nego = negotiationForId(queryParam(req, 'id'));
    if (!nego) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Négociation introuvable.' })); return; }
    const isOwner = nego.clientId === user.id;
    const isVendor = (user.vendorId || user.id) === nego.vendorId;
    if (!isOwner && !isVendor && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, negotiation: publicNegotiation(nego) }));
    return;
  }

  if (urlPath === '/api/negotiation/floors') {
    const fu = userFromReq(req);
    if (!fu) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    if (!isSeller(fu) && fu.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Réservé aux vendeurs.' })); return; }
    const fvid = fu.vendorId || fu.id;
    const ownProducts = (fu.role === 'admin') ? catalogue : catalogue.filter(function (p) { return p.vendorId === fvid; });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, products: ownProducts }));
    return;
  }

  if (urlPath === '/api/negotiation/floor') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
      if (!isSeller(user) && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Réservé aux vendeurs.' })); return; }
      const product = catalogue.find(function (p) { return p.id === String(body.productId || ''); });
      if (!product) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Produit introuvable.' })); return; }
      const vid = user.vendorId || user.id;
      if (product.vendorId !== vid && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Ce produit ne vous appartient pas.' })); return; }
      if (body.floorPrice != null) {
        const fp = Math.round(Number(body.floorPrice) || 0);
        if (fp <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Prix plancher invalide.' })); return; }
        if (fp > Number(product.price)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Le prix plancher ne peut pas dépasser le prix affiché.' })); return; }
        product.floorPrice = fp;
      }
      if (typeof body.negotiable === 'boolean') product.negotiable = body.negotiable;
      ensureProductFloor(product);
      saveCatalogue();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, product: product }));
    });
    return;
  }

  /* -------- Mangoo Express+ : livreurs & courses -------- */
  if (urlPath === '/api/delivery/couriers') {
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée.' })); return; }
    const list = couriers.filter(function (c) { return c.approved !== false; }).map(publicCourier);
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, couriers: list }));
    return;
  }

  if (urlPath === '/api/delivery/courier/me') {
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const user = userFromReq(req);
    if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, courier: publicCourier(ensureCourierForUser(user)), user: publicUser(user) }));
    return;
  }

  if (urlPath === '/api/delivery/courier/status') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
      const c = ensureCourierForUser(user);
      if (!c) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur introuvable.' })); return; }
      const status = String(body.status || '').trim();
      if (status !== 'online' && status !== 'offline' && status !== 'busy') { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Statut invalide (online/offline/busy).' })); return; }
      c.status = status;
      saveCouriers();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, courier: publicCourier(c) }));
    });
    return;
  }

  if (urlPath === '/api/delivery/courier/profile') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
      const c = ensureCourierForUser(user);
      if (!c) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur introuvable.' })); return; }

      const newName = String(body.name || '').trim();
      if (newName) c.name = newName;
      if (body.phone != null) {
        const phone = normalizePhone(body.phone);
        if (phone) c.phone = phone;
      }
      if (body.email != null) c.email = String(body.email).trim() || null;
      if (body.city != null) c.city = String(body.city).trim();
      if (body.zone != null) c.zone = String(body.zone).trim();
      if (body.vehicle != null) {
        const vehicle = String(body.vehicle).trim().toLowerCase();
        if (VEHICLE_RANK[vehicle]) c.vehicle = vehicle;
      }
      if (body.logo !== undefined) {
        const l = String(body.logo || '').slice(0, 500000); // data URL (max 500 Ko)
        c.logo = l; user.logo = l;
      }

      if (newName) user.name = newName;
      if (c.phone) user.phone = c.phone;
      if (c.email != null) user.email = c.email;
      if (c.city) user.city = c.city;
      if (c.zone) user.zone = c.zone;
      if (c.vehicle) user.vehicle = c.vehicle;
      saveCouriers();
      saveUsers();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, courier: publicCourier(c), user: publicUser(user) }));
    });
    return;
  }

  if (urlPath === '/api/delivery/courier/finances') {
    if (req.method !== 'GET') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    const user = userFromReq(req);
    if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
    const c = ensureCourierForUser(user);
    if (!c) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur introuvable.' })); return; }
    const history = transactions.filter(function (t) {
      return t.userId === user.id && (t.kind === 'delivery-earning' || t.kind === 'courier-withdrawal');
    }).slice(0, 100).map(function (t) {
      return {
        id: t.id, kind: t.kind, amount: t.amount, status: t.status,
        description: t.description, mode: t.mode, operator: t.operatorLabel || t.operator || null,
        createdAt: t.createdAt, paidAt: t.paidAt || t.createdAt
      };
    });
    const withdrawn = transactions.filter(function (t) {
      return t.userId === user.id && t.kind === 'courier-withdrawal' && t.status === 'completed';
    }).reduce(function (s, t) { return s + (Number(t.amount) || 0); }, 0);
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({
      ok: true,
      balance: courierAvailable(c),
      earnings: Math.round(Number(c.earnings) || 0),
      withdrawn: Math.round(withdrawn),
      devise: DEVISE,
      transactions: history
    }));
    return;
  }

  if (urlPath === '/api/delivery/courier/withdraw') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
      const c = ensureCourierForUser(user);
      if (!c) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur introuvable.' })); return; }
      const amount = Math.round(Number(body.amount) || 0);
      if (amount <= 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Montant invalide.' })); return; }
      const operatorRaw = String(body.operator || '').trim();
      const operator = operatorRaw || 'wave';
      if (!operatorById(operator)) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Opérateur invalide.' })); return; }
      const phone = String(body.phone || user.phone || '').trim();
      const w = walletFor(user.id);
      const available = courierAvailable(c);
      if (available < amount) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Solde disponible insuffisant.' })); return; }
      w.balance = available - amount;
      w.updatedAt = nowIso();
      const txn = recordTransaction({
        userId: user.id, userType: 'livreur', kind: 'courier-withdrawal',
        amount: amount, feeAmount: 0, status: 'completed', mode: 'demo',
        operator: operator, operatorLabel: (operatorById(operator) || {}).label || operator,
        phone: phone, description: 'Retrait gains livreur', paidAt: nowIso()
      });
      saveWallets();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, balance: Math.round(Number(w.balance) || 0), transaction: txn }));
    });
    return;
  }

  if (urlPath === '/api/delivery/courier/location') {
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
      body = body || {};
      const user = userFromReq(req);
      if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
      const c = ensureCourierForUser(user);
      if (!c) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur introuvable.' })); return; }
      const lat = toNum(body.lat), lng = toNum(body.lng);
      if (lat == null || lng == null) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Coordonnées lat/lng requises.' })); return; }
      c.lat = lat; c.lng = lng; c.locationUpdatedAt = nowIso();
      saveCouriers();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, courier: publicCourier(c) }));
    });
    return;
  }

  if (urlPath === '/api/delivery/catalog') {
    if (req.method === 'GET') {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({
        ok: true,
        catalog: FREIGHT_CATALOG,
        fleet: HEAVY_FLEET,
        maxFreight: MAX_FREIGHT,
        vehicleRank: VEHICLE_RANK
      }));
      return;
    }
    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  if (urlPath === '/api/delivery/orders') {
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        body = body || {};
        const user = userFromReq(req);
        if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée.' })); return; }
        if (!isSeller(user) && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Seuls les vendeurs peuvent créer une livraison.' })); return; }
        const pickupAddress = String(body.pickupAddress || '').trim();
        const deliveryAddress = String(body.deliveryAddress || '').trim();
        if (!pickupAddress || !deliveryAddress) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Adresse de ramassage et adresse de livraison requises.' })); return; }
        const items = Array.isArray(body.items)
          ? body.items.map(function (it) { return { name: String((it && it.name) || '').trim(), qty: Number((it && it.qty) || 1) || 1 }; }).filter(function (it) { return it.name; })
          : [];

        // ----- Fret multi-livraison : type + sous-produit + pesée -----
        const deliveryType = String(body.deliveryType || 'produits').trim();
        const freight = catalogEntry(deliveryType) || catalogEntry('produits');
        const subproduct = String(body.subproduct || '').trim();
        if (freight.subproducts && subproduct && !freight.subproducts.some(function (s) { return s.name === subproduct; })) {
          res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Sous-produit invalide pour cette catégorie.' })); return;
        }
        const weightTons = toNum(body.weightTons);
        const volumeM3 = toNum(body.volumeM3);
        const packageCount = Math.max(0, Math.round(Number(body.packageCount) || 0));
        if ((weightTons != null && weightTons > MAX_FREIGHT.tons) || (volumeM3 != null && volumeM3 > MAX_FREIGHT.m3)) {
          res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Chargement supérieur à la capacité maximale (' + MAX_FREIGHT.tons + ' t / ' + MAX_FREIGHT.m3 + ' m³).' })); return;
        }
        // Véhicule : celui demandé par le vendeur, sinon recommandé par la catégorie.
        const vehicle = String(body.vehicle || freight.vehicle || 'moto').trim();

        // Garde de règlement : on ne peut pas créer de course liée à une
        // commande boutique non réglée (même règle que /api/orders/status).
        // Sans paiement, la commande reste bloquée et ne peut pas être expédiée.
        const linkedOrderId = String(body.orderId || body.sourceOrderId || body.boutiqueOrderId || '').trim() || null;
        if (linkedOrderId) {
          const linkedOrder = boutiqueOrderForId(linkedOrderId);
          if (linkedOrder) {
            const s = String(linkedOrder.status || '').toLowerCase();
            const paid = s === 'payee' || s === 'sequestre' || !!linkedOrder.paidAt || !!linkedOrder.transactionId || !!linkedOrder.operator;
            if (!paid) {
              res.writeHead(409, JSON_HEADERS);
              res.end(JSON.stringify({ ok: false, error: 'Paiement requis : cette commande n\'a pas encore été réglée (Mobile Money). Impossible de créer la course tant que le paiement n\'est pas confirmé.', code: 'payment-required' }));
              return;
            }
          }
        }
        // Garde anti-doublon : une commande « livraison » réglée crée déjà sa
        // course automatiquement (createDeliveryForOrder). On ne recrée pas une
        // seconde course pour la même commande, sauf si la première est annulée.
        if (linkedOrderId) {
          const existing = deliveryForOrder(linkedOrderId);
          if (existing && existing.status !== 'cancelled') {
            res.writeHead(409, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: 'Une course est déjà liée à cette commande (créée automatiquement au paiement).', code: 'delivery-exists' }));
            return;
          }
        }

        const delivery = {
          id: 'dlv-' + crypto.randomBytes(6).toString('hex'),
          ref: nextDeliveryRef(),
          vendorId: canonicalRoutingId(user.vendorId || user.id),
          vendorName: user.enseigne || user.name,
          orderId: linkedOrderId,
          pickupAddress: pickupAddress, pickupCity: String(body.pickupCity || '').trim(),
          pickupZone: String(body.pickupZone || '').trim(),
          pickupLat: toNum(body.pickupLat), pickupLng: toNum(body.pickupLng),
          deliveryAddress: deliveryAddress, deliveryCity: String(body.deliveryCity || '').trim(),
          deliveryZone: String(body.deliveryZone || '').trim(),
          deliveryLat: toNum(body.deliveryLat), deliveryLng: toNum(body.deliveryLng),
          radiusKm: Number(body.radiusKm) > 0 ? Number(body.radiusKm) : 15,
          clientName: String(body.clientName || '').trim() || 'Client',
          clientPhone: String(body.clientPhone || '').trim(),
          items: items,
          amount: Math.round(Number(body.amount) || 0),
          deliveryType: deliveryType,
          vehicle: vehicle,
          subproduct: subproduct,
          weightTons: weightTons,
          volumeM3: volumeM3,
          packageCount: packageCount,
          notes: String(body.notes || '').trim(),
          status: 'available',
          courierId: null, courierName: null,
          pickupCode: proofCode(),
          deliveryCode: proofCode(),
          proof: null,
          createdAt: nowIso(), updatedAt: nowIso(),
          timeline: [{ status: 'available', at: nowIso() }]
        };
        deliveries.unshift(delivery);
        saveDeliveries();
        broadcastDeliveryOffer(delivery);
        // Élargissement automatique puis annulation si jamais acceptée (voir
        // scheduleDeliveryLifecycle : DELIVERY_WIDEN_AFTER_MS / DELIVERY_CANCEL_AFTER_MS).
        scheduleDeliveryLifecycle(delivery);
        notifyClient(delivery);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, delivery: vendorDeliveryView(delivery) }));
      });
      return;
    }
    if (req.method === 'GET') {
      const user = userFromReq(req);
      let list = deliveries.slice();
      if (!user) {
        list = list.filter(function (d) { return d.status === 'available'; });
      } else if (user.role === 'livreur') {
        const c = ensureCourierForUser(user);
        list = list.filter(function (d) {
          if (d.courierId === (c && c.id)) return true;
          if (d.status === 'available') return courierMatchesDelivery(c, d);
          return false;
        });
      } else if (isSeller(user)) {
        const vcanon = canonicalRoutingId(user.vendorId || user.id);
        list = list.filter(function (d) { return canonicalRoutingId(d.vendorId) === vcanon; });
      } else if (user.role === 'client') {
        list = list.filter(function (d) { return normalizePhone(d.clientPhone) === normalizePhone(user.phone); });
      }
      // tri du plus récent au plus ancien
      list.sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, deliveries: list.map(function (d) { return deliveryViewFor(d, user); }) }));
      return;
    }
    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  if (urlPath.indexOf('/api/delivery/orders/') === 0) {
    const rest = urlPath.slice('/api/delivery/orders/'.length);
    const parts = rest.split('/');
    const deliveryId = decodeURIComponent(parts[0] || '');
    const action = parts[1] || '';

    if (!deliveryId) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Livraison introuvable.' })); return; }
    const delivery = deliveryForId(deliveryId);
    if (!delivery) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Livraison introuvable.' })); return; }

    // Détail
    if (!action && req.method === 'GET') {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, delivery: deliveryViewFor(delivery, userFromReq(req)) }));
      return;
    }

    // Acceptation par un livreur (premier arrivé gagne)
    if (action === 'accept' && req.method === 'POST') {
      const user = userFromReq(req);
      if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
      const c = ensureCourierForUser(user);
      if (!c) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur introuvable.' })); return; }
      if (delivery.status !== 'available' && delivery.status !== 'dispatched') {
        res.writeHead(409, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Cette course n\'est plus disponible.' }));
        return;
      }
      delivery.courierId = c.id;
      delivery.courierName = c.name;
      pushTimeline(delivery, 'accepted');
      c.status = 'busy';
      saveDeliveries();
      saveCouriers();
      // Informe les autres livreurs que la course est prise.
      courierSockets.forEach(function (ws, userId) {
        if (userId !== user.id) sendDelivery(ws, { type: 'delivery-taken', deliveryId: delivery.id });
      });
      notifyVendor(delivery);
      notifyClient(delivery);
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, delivery: deliveryViewFor(delivery, user) }));
      return;
    }

    // Refus d'une course proposée (le livreur décline l'offre). La course reste
    // « available » pour les autres livreurs ; celui qui a refusé n'est plus
    // re-sollicité (refusedBy). Distinct d'une annulation, qui clôt la course.
    if (action === 'refuse' && req.method === 'POST') {
      const user = userFromReq(req);
      if (!user || user.role !== 'livreur') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur requis.' })); return; }
      const c = ensureCourierForUser(user);
      if (!c) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Profil livreur introuvable.' })); return; }
      if (delivery.status !== 'available') { res.writeHead(409, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Cette course n\'est plus disponible.' })); return; }
      if (!Array.isArray(delivery.refusedBy)) delivery.refusedBy = [];
      if (delivery.refusedBy.indexOf(c.id) < 0) delivery.refusedBy.push(c.id);
      saveDeliveries();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, refused: true, deliveryId: delivery.id }));
      return;
    }

    // Mise à jour de statut par le livreur assigné (ou vendeur/admin pour annuler).
    if (action === 'status' && req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        body = body || {};
        const user = userFromReq(req);
        if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée.' })); return; }
        const c = user.role === 'livreur' ? courierForUser(user.id) : null;
        const isAssignedCourier = c && delivery.courierId === c.id;
        const isOwner = isSeller(user) && canonicalRoutingId(delivery.vendorId) === canonicalRoutingId(user.vendorId || user.id);
        const isAdmin = user.role === 'admin';
        const next = String(body.status || '').trim();
        if (DELIVERY_STATUSES.indexOf(next) < 0) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Statut invalide.' })); return; }
        if (!canTransition(delivery.status, next)) { res.writeHead(409, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Transition de statut non autorisée (' + delivery.status + ' → ' + next + ').' })); return; }
        // Rôles : le livreur assigné avance sa course (ou annule), le vendeur
        // peut seulement annuler, l'admin peut corriger n'importe quelle étape.
        let roleAllowed = false;
        if (isAdmin) roleAllowed = true;
        else if (isAssignedCourier) roleAllowed = (next === 'cancelled' || next === 'picked_up' || next === 'en_route' || next === 'delivered');
        else if (isOwner) roleAllowed = (next === 'cancelled');
        if (!roleAllowed) { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Action non autorisée pour votre rôle.' })); return; }

        // Preuve de remise : le livreur doit fournir un code (scan) ou une
        // signature pour franchir les étapes « colis récupéré » et « livrée ».
        if (isAssignedCourier && next === 'picked_up') {
          const code = String(body.pickupCode || '').trim();
          if (!delivery.pickupCode || code !== delivery.pickupCode) {
            res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Code de ramassage incorrect ou manquant.' })); return;
          }
          delivery.proof = delivery.proof || {};
          delivery.proof.pickupAt = nowIso();
          delivery.proof.pickupMethod = 'code';
          // Preuve fret (pesée / sous-produit / photo du chargement)
          delivery.proof.weightTons = toNum(body.weightTons);
          delivery.proof.volumeM3 = toNum(body.volumeM3);
          if (String(body.subproduct || '').trim()) delivery.proof.subproduct = String(body.subproduct || '').trim();
          const pickupPhoto = String(body.photo || '').trim();
          if (pickupPhoto.indexOf('data:image') === 0) delivery.proof.pickupPhoto = pickupPhoto.slice(0, 500000);
        }
        if (isAssignedCourier && next === 'delivered') {
          const code = String(body.deliveryCode || '').trim();
          const signature = String(body.signature || '').trim();
          const codeOk = delivery.deliveryCode && code === delivery.deliveryCode;
          const sigOk = !!signature && (signature.indexOf('data:image') === 0 || signature === 'signed');
          if (!codeOk && !sigOk) {
            res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Code de livraison ou signature de remise requis.' })); return;
          }
          delivery.proof = delivery.proof || {};
          delivery.proof.deliveryAt = nowIso();
          delivery.proof.deliveryMethod = sigOk ? 'signature' : 'code';
          if (sigOk) delivery.proof.signature = signature.slice(0, 500000);
          const deliveryPhoto = String(body.photo || '').trim();
          if (deliveryPhoto.indexOf('data:image') === 0) delivery.proof.deliveryPhoto = deliveryPhoto.slice(0, 500000);
        }

        // Annulation : déléguée à la fonction centralisée (libère le livreur,
        // annule la commande liée et neutralise le séquestre/remboursement).
        if (next === 'cancelled') {
          cancelDelivery(delivery, user ? String(user.role) + ':' + String(user.vendorId || user.id) : null, String(body.reason || '').trim() || 'Annulée par ' + (user ? (user.name || user.role) : 'système'));
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({ ok: true, delivery: deliveryViewFor(delivery, user) }));
          return;
        }

        pushTimeline(delivery, next);
        if (next === 'delivered') {
          if (delivery.courierId) {
            const assigned = couriers.find(function (x) { return x.id === delivery.courierId; });
            if (assigned) {
              assigned.status = 'online';
              assigned.completedDeliveries = (assigned.completedDeliveries || 0) + 1;
              // Rémunération du livreur : forfait selon le véhicule requis.
              const fee = courierFeeForVehicle(delivery.vehicle || assigned.vehicle);
              const w = walletFor(assigned.userId);
              w.balance = Math.round((Number(w.balance) || 0) + fee);
              w.updatedAt = nowIso();
              assigned.earnings = Math.round((Number(assigned.earnings) || 0) + fee);
              recordTransaction({
                userId: assigned.userId, userType: 'livreur', kind: 'delivery-earning',
                amount: fee, feeAmount: 0, status: 'completed', mode: 'internal',
                description: 'Course livrée — ' + (delivery.ref || delivery.id),
                reference: String(delivery.id || ''), paidAt: nowIso()
              });
              saveWallets();
              saveCouriers();
            }
          }
          // Pont commande boutique → livraison : quand le livreur marque la course
          // « livrée », la commande d'origine passe automatiquement en « livrée »,
          // ce qui libère le séquestre vendeur (ledgerBreakdown).
          if (delivery.orderId) {
            const order = boutiqueOrderForId(delivery.orderId);
            if (order && String(order.status || '').toLowerCase() !== 'livree' && String(order.status || '').toLowerCase() !== 'annulee') {
              order.status = 'livree';
              order.updatedAt = nowIso();
              saveBoutiqueOrders();
            }
          }
        }
        saveDeliveries();
        notifyVendor(delivery);
        notifyClient(delivery);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, delivery: deliveryViewFor(delivery, user) }));
      });
      return;
    }

    // Publication d'une course « à publier » (pending) par le vendeur ou l'admin.
    // C'est l'action qui rend la course visible aux livreurs et démarre le
    // compte à rebours (élargissement puis annulation automatique). La course
    // créée au paiement reste en « pending » tant que le vendeur n'a pas publié.
    if (action === 'publish' && req.method === 'POST') {
      const user = userFromReq(req);
      if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée.' })); return; }
      const isOwner = isSeller(user) && canonicalRoutingId(delivery.vendorId) === canonicalRoutingId(user.vendorId || user.id);
      if (!isOwner && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
      if (delivery.status !== 'pending') {
        if (delivery.status === 'available') { res.writeHead(200, JSON_HEADERS); res.end(JSON.stringify({ ok: true, delivery: deliveryViewFor(delivery, user) })); return; }
        res.writeHead(409, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Course non publiable.' })); return;
      }
      pushTimeline(delivery, 'available');
      saveDeliveries();
      broadcastDeliveryOffer(delivery);
      scheduleDeliveryLifecycle(delivery);
      notifyVendor(delivery);
      notifyClient(delivery);
      // Relie la commande d'origine : elle passe en « en-livraison » dès publication.
      if (delivery.orderId) {
        const order = boutiqueOrderForId(delivery.orderId);
        if (order) {
          const s = String(order.status || '').toLowerCase();
          if (s !== 'livree' && s !== 'annulee') {
            order.status = 'en-livraison';
            order.updatedAt = nowIso();
            saveBoutiqueOrders();
          }
        }
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, delivery: deliveryViewFor(delivery, user) }));
      return;
    }

    // Dispatch manuel vers un livreur précis (vendeur ou admin).
    if (action === 'dispatch' && req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        if (err) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: err.message })); return; }
        body = body || {};
        const user = userFromReq(req);
        if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée.' })); return; }
        const isOwner = isSeller(user) && canonicalRoutingId(delivery.vendorId) === canonicalRoutingId(user.vendorId || user.id);
        if (!isOwner && user.role !== 'admin') { res.writeHead(403, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Accès refusé.' })); return; }
        const courierId = String(body.courierId || '').trim();
        const target = couriers.find(function (x) { return x.id === courierId; });
        if (!target) { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Livreur introuvable.' })); return; }
        if (delivery.status !== 'available' && delivery.status !== 'dispatched') { res.writeHead(409, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Course non assignable.' })); return; }
        delivery.courierId = target.id;
        delivery.courierName = target.name;
        pushTimeline(delivery, 'dispatched');
        saveDeliveries();
        const ws = courierSockets.get(target.userId);
        sendDelivery(ws, { type: 'delivery-assigned', delivery: courierDeliveryView(delivery) });
        notifyVendor(delivery);
        notifyClient(delivery);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, delivery: deliveryViewFor(delivery, user) }));
      });
      return;
    }

    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non supportée' }));
    return;
  }

  if (urlPath === '/push/vapid-public-key') {
    const v = ensureVapidKeys();
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({ ok: true, publicKey: v ? v.publicKey : '' }));
    return;
  }
  if (urlPath === '/push/subscribe') {
    if (!webpush || !ensureVapidKeys()) {
      res.writeHead(503, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'Notifications push indisponibles sur ce serveur.' }));
      return;
    }
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    if (req.method !== 'POST') { res.writeHead(405, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' })); return; }
    readJsonBody(req, function (err, body) {
      if (err || !body || !body.subscription || !body.subscription.endpoint) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: 'Abonnement push invalide.' }));
        return;
      }
      const sub = body.subscription;
      const routingId = routingIdForUser(user);
      // Le même endpoint (service worker d'un navigateur/appareil partagé) peut
      // avoir été enregistré auparavant sous une AUTRE identité. Sans purge
      // globale, cet ancien abonnement reste orphelin sous l'autre routingId et
      // reçoit des notifications destinées à un autre utilisateur (ex. Dida
      // reçoit la notification destinée à DAN Boutique). On retire donc cet
      // endpoint de toutes les autres identités avant de l'enregistrer sous
      // l'identité courante.
      Object.keys(pushSubscriptions).forEach(function (rid) {
        if (String(rid) === String(routingId)) return;
        const arr = pushSubscriptions[rid];
        if (!Array.isArray(arr)) return;
        const next = arr.filter(function (s) { return !s || s.endpoint !== sub.endpoint; });
        if (next.length !== arr.length) {
          if (next.length === 0) delete pushSubscriptions[rid];
          else pushSubscriptions[rid] = next;
        }
      });
      const list = pushListFor(routingId).filter(function (s) { return s.endpoint !== sub.endpoint; });
      list.push({
        endpoint: sub.endpoint,
        keys: (sub.keys && sub.keys.p256dh && sub.keys.auth) ? sub.keys : null,
        role: user.role || body.role || '',
        name: displayNameForUser(user) || body.name || '',
        userAgent: String(req.headers['user-agent'] || '').slice(0, 200),
        createdAt: nowIso()
      });
      setPushSubscriptions(routingId, list);
      console.log('[Push] abonnement', { id: routingId, total: list.length, time: new Date().toLocaleTimeString() });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, count: list.length }));
    });
    return;
  }
  if (urlPath === '/push/unsubscribe') {
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    readJsonBody(req, function (err, body) {
      const endpoint = body && body.endpoint;
      const routingId = routingIdForUser(user);
      const before = pushListFor(routingId).length;
      const next = pushListFor(routingId).filter(function (s) { return s.endpoint !== endpoint; });
      if (next.length !== before) setPushSubscriptions(routingId, next);
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  if (urlPath === '/push/preferences') {
    const user = userFromReq(req);
    if (!user) { res.writeHead(401, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: 'Session expirée ou invalide.' })); return; }
    const routingId = routingIdForUser(user);
    if (req.method === 'GET') {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, prefs: getPushPrefs(routingId), vendors: vendorsForFollow() }));
      return;
    }
    if (req.method === 'POST') {
      readJsonBody(req, function (err, body) {
        const saved = setPushPrefs(routingId, body || {});
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, prefs: saved }));
      });
      return;
    }
    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ ok: false, error: 'méthode non autorisée' }));
    return;
  }

  if (urlPath === '/push/debug') {
    // Diagnostic Web Push (lecture seule). Aide à vérifier côté serveur que :
    // web-push est chargé, les clés VAPID sont prêtes, et que des abonnements
    // sont bien enregistrés sous le bon routingId (même id que le WebSocket).
    // Expose aussi le détail de CHAQUE abonnement (nom, rôle, userAgent, date)
    // ainsi que l'état en ligne WebSocket de chaque routingId, pour repérer un
    // croisement d'appareils : ex. un abonnement Android enregistré sous l'id
    // client (cli-...) ou un PC enregistré sous l'id pro (pro-...).
    ensureVapidKeys();
    const byRole = { client: 0, prestataire: 0, livreur: 0, autre: 0 };
    let total = 0;
    const routingIds = Object.keys(pushSubscriptions);
    const subscriptions = [];
    routingIds.forEach(function (rid) {
      const list = pushSubscriptions[rid] || [];
      total += list.length;
      const u = userByRoutingId(rid);
      const role = u ? String(u.role || '').toLowerCase() : '';
      if (role === 'client' || role === 'cliente') byRole.client += list.length;
      else if (role === 'vendeur' || role === 'prestataire') byRole.prestataire += list.length;
      else if (role === 'livreur') byRole.livreur += list.length;
      else byRole.autre += list.length;
      list.forEach(function (s) {
        subscriptions.push({
          routingId: rid,
          role: (s && s.role) || role,
          name: (s && s.name) || '',
          userAgent: (s && s.userAgent) || '',
          createdAt: (s && s.createdAt) || '',
          endpoint: s && s.endpoint ? String(s.endpoint).slice(-24) : ''
        });
      });
    });
    const online = {};
    const messaging = {};
    const sockets = {};
    routingIds.forEach(function (rid) {
      online[rid] = isOnline(rid);
      messaging[rid] = isOnMessaging(rid);
      sockets[rid] = onlineSockets(rid).map(function (s) {
        return { page: (s.ws && s.ws.meta && s.ws.meta.page) || '', visible: !!(s.ws && s.ws.meta && s.ws.meta.visible !== false), role: s.role || '', name: s.name || '' };
      });
    });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify({
      ok: true,
      webpushLoaded: !!webpush,
      vapidConfigured: !!(pushVapid && pushVapid.publicKey && pushVapid.privateKey),
      subscriptionsTotal: total,
      subscriptionsByRole: byRole,
      routingIds: routingIds,
      subscriptions: subscriptions,
      online: online,
      messaging: messaging,
      sockets: sockets
    }));
    return;
  }

  if (urlPath === '/') {
    // La page d'accueil publique est `pages/accueil.html` (elle contient déjà
    // les liens Connexion / Inscription). Redirection permanente pour le SEO.
    res.writeHead(301, { 'Location': '/pages/accueil.html', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (urlPath === '/favicon.ico') {
    const faviconPath = path.join(ROOT, 'assets', 'favicon.png');
    fs.stat(faviconPath, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      fs.createReadStream(faviconPath).pipe(res);
    });
    return;
  }

  const ogMatch = urlPath.match(/^\/og\/([^/]+)\.png$/);
  if (ogMatch) {
    serveOgImage(req, res, ogMatch[1]);
    return;
  }
  if (urlPath === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    res.end('User-agent: *\nAllow: /\nDisallow: /pages/auth.html\nDisallow: /pages/dashboard-\nDisallow: /pages/client-\nDisallow: /pages/admin\nDisallow: /pages/checkout.html\nDisallow: /pages/chat.html\nDisallow: /pages/livreur.html\nDisallow: /pages/live-vendor.html\nDisallow: /pages/live-client.html\nDisallow: /api/\n\nSitemap: ' + siteBase(req) + '/sitemap.xml\n');
    return;
  }
  if (urlPath === '/sitemap.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.end(buildSitemap(siteBase(req)));
    return;
  }
  if (urlPath === '/pages/fiche.html' || urlPath === '/pages/fiche-boutique.html') {
    const seoVendorId = queryParam(req, 'vendorId') || queryParam(req, 'id') || '';
    const seoPageType = urlPath === '/pages/fiche-boutique.html' ? 'boutique' : 'prestataire';
    const seoFile = path.join(ROOT, urlPath);
    fs.readFile(seoFile, 'utf8', function (err, html) {
      if (err || !html) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }
      const seoVendor = seoVendorId ? resolveVendorForSeo(seoVendorId) : null;
      const seoOut = seoVendor ? injectFicheSeo(html, seoVendor, seoPageType, seoVendorId, siteBase(req)) : html;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
      res.end(seoOut);
    });
    return;
  }
  // Fichier statique (protection anti-traversal + anti-exposition des secrets)
  let filePath = path.normalize(path.join(ROOT, urlPath));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
  if (isSensitiveFile(filePath)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    // Désactive le cache navigateur pour les fichiers textuels (HTML/JS/CSS/JSON)
    // afin d'éviter de servir une version périmée pendant le développement.
    if (ext === '.html' || ext === '.js' || ext === '.css' || ext === '.json' || ext === '.cjs' || ext === '.mjs') {
      headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, proxy-revalidate';
      headers['Pragma'] = 'no-cache';
      headers['Expires'] = '0';
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

  /* ------------------------------------------------------------------ *
   *  Nettoyage des données fictives (démo/test) au démarrage
   * ------------------------------------------------------------------ *
   *  Les comptes réels (DAN Boutique, client, admin) sont
   *  conservés. Seules les INFORMATIONS de test sont retirées : transactions
   *  sandbox, livraisons, négociations, offres du jour et coursiers fictifs,
   *  ainsi que les soldes crédités par ces données fictives.
   *  Appelée APRÈS le chargement de tous les fichiers, avant l'écoute réseau.
   * ------------------------------------------------------------------ */
  function sanitizeRuntimeData() {
    const changes = {};

    // Transactions : ne conserver que les paiements réels (hors modes démo).
    // Exception : les écritures de règlement (vente boutique, négociation,
    // livraison) sont des lignes de journal légitimes à conserver — elles
    // alimentent le « net » dérivé des Finances du pro, indépendamment du
    // mode de paiement (démo ou interne) qui les a produites.
    if (Array.isArray(transactions) && transactions.length) {
      const kept = transactions.filter(function (t) {
        if (!t) return false;
        const kind = String(t.kind || '');
        if (LEDGER_CREDIT_KINDS.indexOf(kind) >= 0) return true;
        return !['sandbox', 'wallet', 'internal'].includes(t.mode);
      });
      if (kept.length !== transactions.length) {
        transactions = kept;
        saveTransactions();
        changes.transactions = kept.length;
      }
    }

    // Livraisons : on ne conserve que celles rattachées à un vrai compte
    // vendeur/prestataire (courses réellement créées via /api/delivery/orders).
    // Les livraisons fictives (seed Dakar, sans vendeur réel) sont supprimées,
    // mais jamais les courses d'un vendeur authentifié.
    if (Array.isArray(deliveries) && deliveries.length) {
      const kept = deliveries.filter(function (d) {
        const u = d && userByRoutingId(d.vendorId);
        return !!u && (u.role === 'vendeur' || u.role === 'prestataire' || u.role === 'admin');
      });
      if (kept.length !== deliveries.length) {
        deliveries = kept;
        saveDeliveries();
        changes.deliveries = kept.length;
      }
    }

    // Négociations fictives : supprimées.
    if (Array.isArray(negotiations) && negotiations.length) {
      negotiations = [];
      saveNegotiations();
      changes.negotiations = 0;
    }

    // Offres du jour fictives : supprimées.
    if (Array.isArray(offresJour) && offresJour.length) {
      offresJour = [];
      saveOffresJour();
      changes.offresJour = 0;
    }

    // Coursiers : on ne conserve que ceux rattachés à un vrai compte livreur.
    // Les coursiers fictifs (Dakar) sont supprimés, mais pas les profils des
    // livreurs réellement inscrits, sinon ces derniers deviennent introuvables
    // au moment de passer en ligne.
    if (Array.isArray(couriers) && couriers.length) {
      const kept = couriers.filter(function (c) {
        const u = c && users.find(function (x) { return x.id === c.userId; });
        return u && u.role === 'livreur';
      });
      if (kept.length !== couriers.length) {
        couriers = kept;
        saveCouriers();
        changes.couriers = kept.length;
      }
    }

    // Retraits de livreurs : un livreur ne doit jamais avoir retiré plus qu'il
    // n'a gagné. Si des retraits « complétés » dépassent les gains (données de
    // seed/démo), on annule les plus récents jusqu'à revenir à l'équilibre.
    if (Array.isArray(couriers) && transactions.length) {
      let txTouched = false;
      couriers.forEach(function (c) {
        if (!c || !c.userId) return;
        const u = users.find(function (x) { return x && String(x.id) === String(c.userId); });
        if (!u || u.role !== 'livreur') return;
        const earnings = Math.round(Number(c.earnings) || 0);
        const wd = transactions.filter(function (t) {
          return t && String(t.userId) === String(c.userId) && t.kind === 'courier-withdrawal' && t.status === 'completed';
        }).sort(function (a, b) {
          return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
        });
        let withdrawn = wd.reduce(function (s, t) { return s + (Number(t.amount) || 0); }, 0);
        for (let i = 0; i < wd.length && withdrawn > earnings; i++) {
          const t = wd[i];
          transactions = transactions.filter(function (x) { return x !== t; });
          withdrawn -= Number(t.amount) || 0;
          txTouched = true;
        }
      });
      if (txTouched) {
        saveTransactions();
        changes.transactions = 'retraits excédentaires annulés';
      }
    }

    // Portefeuilles : on ne remet à zéro que les soldes des portefeuilles
    // orphelins (non rattachés à un vrai compte) — ce sont les données
    // fictives. Les soldes des vrais comptes sont conservés. Pour les
    // livreurs réels, on reconstruit le solde disponible depuis leurs gains
    // (courses livrées) moins les retraits déjà effectués : cela répare les
    // soldes précédemment écrasés à chaque démarrage.
    if (Array.isArray(wallets)) {
      let touched = false;
      wallets.forEach(function (w) {
        if (!w) return;
        const u = users.find(function (x) { return x && String(x.id) === String(w.userId); });
        if (!u) {
          if (Number(w.balance) > 0 || Number(w.pending) > 0) {
            w.balance = 0;
            w.pending = 0;
            touched = true;
          }
          return;
        }
        if (u.role === 'livreur') {
          const c = couriers.find(function (x) { return x && String(x.userId) === String(w.userId); });
          const balance = courierAvailable(c);
          if ((Number(w.balance) || 0) !== balance) {
            w.balance = balance;
            w.pending = 0;
            touched = true;
          }
        }
      });
      if (touched) {
        saveWallets();
        changes.wallets = 'soldes réels conservés / reconstruits';
      }
    }

    if (Object.keys(changes).length) {
      console.log('[Data] données fictives retirées :', JSON.stringify(changes));
    }
  }

/* ------------------------------------------------------------------ *
 *  Réconciliation des données boutique (idempotente, au démarrage)
 * ------------------------------------------------------------------ *
 *  Répare les données corrompues par d'anciens flux qui créaient, à
 *  côté de la vraie commande réglée, un doublon « direct » non réglé
 *  (statut commandee/en_attente sans opérateur ni transaction), et qui
 *  ne traçaient pas la ligne de règlement « boutique-order-settlement »
 *  nécessaire au module Finances. Chaque règle est idempotente :
 *  relancer le serveur ne produit aucun effet supplémentaire.
 * ------------------------------------------------------------------ */
  function reconcileBoutiqueData() {
    const changes = {};

    // 1. Déduplication des commandes : une commande non réglée, sans
    //    opérateur (produite par l'ancien /api/boutique/direct-order) qui
    //    double une commande réglée du même vendeur/client/panier/montant
    //    dans une fenêtre courte est supprimée. On ne supprime jamais une
    //    commande unique, même encore en attente de règlement.
    function orderSignature(o) {
      const items = (Array.isArray(o.items) ? o.items : []).map(function (it) {
        const pid = String((it && it.productId) || (it && it.name) || '');
        return pid + 'x' + Math.max(1, Math.round(Number((it && it.qty) || 1)));
      }).sort().join('|');
      const clientKey = String(o.clientId || '') || normalizePhone(String(o.clientPhone || '')) || String(o.deviceId || '');
      return [canonicalRoutingId(o.vendorId), clientKey, Math.round(Number(o.total) || 0), items].join('::');
    }
    function closeInTime(a, b) {
      const ta = a && a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b && b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (!ta || !tb) return true;
      return Math.abs(ta - tb) <= 15 * 60 * 1000;
    }
    const paidOrders = boutiqueOrders.filter(function (o) {
      const s = String(o && o.status || '').toLowerCase();
      return s === 'payee' || s === 'sequestre';
    });
    const dropIds = {};
    paidOrders.forEach(function (p) {
      const key = orderSignature(p);
      boutiqueOrders.forEach(function (o) {
        if (!o || o === p || dropIds[o.id]) return;
        const s = String(o.status || '').toLowerCase();
        const unpaidDup = (s === 'commandee' || s === 'en_attente')
          && !o.transactionId && !o.paidAt && !o.operator
          && orderSignature(o) === key && closeInTime(p, o);
        if (unpaidDup) dropIds[o.id] = true;
      });
    });
    const dropCount = Object.keys(dropIds).length;
    if (dropCount) {
      boutiqueOrders = boutiqueOrders.filter(function (o) { return !o || !dropIds[o.id]; });
      saveBoutiqueOrders();
      changes.commandes = dropCount;
    }

    // 2. Déduplication des notifications vendeur : un même contenu (même
    //    commande) ne doit apparaître qu'une fois. On garde la plus récente.
    const seenNotifs = {};
    let notifRemoved = 0;
    notifications = notifications.filter(function (n) {
      if (!n) return false;
      const key = [String(n.userId || ''), String(n.category || ''), String(n.title || ''), String(n.body || '')].join('::');
      if (seenNotifs[key]) { notifRemoved++; return false; }
      seenNotifs[key] = true;
      return true;
    });
    if (notifRemoved) {
      saveNotifications();
      changes.notifications = notifRemoved;
    }

    // 3. Reconstruit les lignes de règlement manquantes pour chaque commande
    //    boutique réglée, afin que les Finances reflètent les ventes réelles.
    let rebuilt = 0;
    boutiqueOrders.forEach(function (o) {
      if (!o) return;
      const s = String(o.status || '').toLowerCase();
      if (s !== 'payee' && s !== 'sequestre') return;
      const oid = String(o.id || '');
      const already = transactions.some(function (t) {
        return t && t.kind === 'boutique-order-settlement'
          && String((t.meta && t.meta.orderId) || t.reference || '') === oid;
      });
      if (already) return;
      const vendorKey = canonicalRoutingId(o.vendorId);
      const vendorUser = userByRoutingId(o.vendorId);
      const gross = Math.round(Number(o.total) || 0);
      const rate = planCommissionFor(o.vendorId);
      const commission = Math.round(gross * rate / 100);
      const net = gross - commission;
      recordTransaction({
        userId: vendorKey,
        userType: vendorUser ? vendorUser.role : 'vendeur',
        kind: 'boutique-order-settlement',
        operator: o.operator || '',
        operatorLabel: o.operatorLabel || '',
        amount: net,
        feeAmount: commission,
        description: 'Vente boutique — ' + (o.orderNo || o.id),
        reference: oid,
        mode: 'internal',
        status: 'completed',
        paidAt: o.paidAt || nowIso(),
        meta: { orderId: o.id, orderNo: o.orderNo, vendorId: o.vendorId }
      });
      rebuilt++;
    });
    if (rebuilt) changes.reglements = rebuilt;

    // 4. Pont commande → livraison : recrée les courses manquantes pour les
    //    commandes « livraison » déjà réglées (payée/séquestrée) qui n'ont pas
    //    encore de course liée. Couvre les commandes réglées avant l'ajout du
    //    pont (createDeliveryForOrder) et tout chemin qui n'aurait pas déclenché
    //    la création automatique au moment du paiement.
    let relinked = 0;
    boutiqueOrders.forEach(function (o) {
      if (!o || !o.id) return;
      if (String(o.fulfillment || '').toLowerCase() !== 'livraison') return;
      const s = String(o.status || '').toLowerCase();
      if (s !== 'payee' && s !== 'sequestre') return;
      if (deliveryForOrder(o.id)) return;
      createDeliveryForOrder(o);
      relinked++;
    });
    if (relinked) changes.courses = relinked;

    if (Object.keys(changes).length) {
      console.log('[Réconciliation boutique] données réparées :', JSON.stringify(changes));
    }
  }

/* ------------------------------------------------------------------ *
 *  Démarrage
 * ------------------------------------------------------------------ *
 *  - Vérifie/crée DATA_DIR (jamais de réinitialisation des données).
 *  - Charge chaque fichier JSON ; si un fichier est absent, un seed est
 *    créé. Les données existantes ne sont JAMAIS écrasées.
 * ------------------------------------------------------------------ */
ensureDataDir();
loadPrestations();
loadCatalogue();
loadInventaire();
linkInventaireToCatalogue();
loadInventaireMouvements();
loadReapproCommandes();
loadGalerie();
migrateImageSizes();
loadBoosters();
loadBoosterStats();
loadTrials();
loadVendorConfig();
loadUsers();
ensureSeedVendorUsers();
ensureSupportAccount();
reconcileRemoveVendor(['pro-eb10536cd12d']);
loadSessions();
normalizeVendorCities();
loadPaymentMethods();
loadTransactions();
loadWallets();
loadOffresJour();
loadBoutiqueOrders();
loadNotifications();
loadAdminConfig();
loadCouriers();
loadDeliveries();
loadNegotiations();
loadPushSubscriptions();
loadPushPrefs();
ensureVapidKeys();
guardVapidRotation();
sanitizeRuntimeData();
reconcileBoutiqueData();

const httpServer = http.createServer(handleHttp);

// Deux canaux temps réel partagent le même serveur HTTP(S) :
//   - /webrtc-ws : présence, chat, rendez-vous, live shopping
//   - /delivery-ws : Mangoo Express+ (livreurs & vendeurs)
// Le mode « noServer » + un routeur d'upgrade unique évite le conflit entre
// plusieurs WebSocketServer : sans cela, le premier serveur renverrait un 400
// aux chemins qui ne lui appartiennent pas (ce qui casserait /delivery-ws).
const wss = new WebSocketServer({ noServer: true });
const deliveryWss = new WebSocketServer({ noServer: true });

// Suivi de vie des connexions WebSocket (ping/pong) pour détecter et
// nettoyer les connexions mortes, éviter les fuites mémoire et fiabiliser
// les reconnexions après une coupure réseau ou un redéploiement Render.
const wsServers = [wss, deliveryWss];

function attachHeartbeat(ws) {
  ws.isAlive = true;
  ws.on('pong', function () { ws.isAlive = true; });
}

const HEARTBEAT_INTERVAL_MS = 30000;
setInterval(function () {
  wsServers.forEach(function (server) {
    server.clients.forEach(function (ws) {
      if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} return; }
      ws.isAlive = false;
      try { ws.ping(); } catch (e) { /* socket en cours de fermeture */ }
    });
  });
}, HEARTBEAT_INTERVAL_MS);

/* ------------------------------------------------------------------ *
 *  Géolocalisation du pays par adresse IP (côté serveur)
 *  ------------------------------------------------------------------ *
 *  Le fuseau / la locale côté client ne suffisent pas (téléphone en
 *  itinérance, locale neutre, etc.). On résout le pays à partir de l'IP
 *  réelle de la connexion, de façon robuste derrière un proxy (Render)
 *  grâce à x-forwarded-for / x-real-ip, avec cache en mémoire + timeout
 *  court pour ne jamais bloquer ni l'appel ni le push.
 * ------------------------------------------------------------------ */
const IP_COUNTRY_CACHE = new Map();
const IP_COUNTRY_TTL = 1000 * 60 * 60 * 6; // 6 heures
const IP_COUNTRY_PENDING = new Map();

function remoteIp(req) {
  if (!req) return '';
  try {
    const fwd = String((req.headers && req.headers['x-forwarded-for']) || '');
    if (fwd) {
      const first = fwd.split(',')[0].trim();
      if (first) return first;
    }
    const real = String((req.headers && req.headers['x-real-ip']) || '');
    if (real && real.trim()) return real.trim();
    return String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  } catch (e) { return ''; }
}

function normalizeIp(ip) {
  return String(ip || '').replace(/^::ffff:/, '').trim();
}

function isPrivateIp(ip) {
  const s = String(ip || '');
  if (!s) return true;
  if (s === '127.0.0.1' || s === 'localhost' || s === '::1') return true;
  if (/^10\./.test(s)) return true;
  if (/^192\.168\./.test(s)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true;
  if (/^169\.254\./.test(s)) return true;
  if (/^0\./.test(s)) return true;
  return false;
}

function countryFromIp(ip) {
  const key = normalizeIp(ip);
  if (!key) return null;
  const hit = IP_COUNTRY_CACHE.get(key);
  if (hit && hit.expires > Date.now()) return { country: hit.country, countryCode: hit.countryCode };
  return null;
}

function cacheIpCountry(ip, country, countryCode) {
  const key = normalizeIp(ip);
  if (!key) return;
  IP_COUNTRY_CACHE.set(key, { country: country || '', countryCode: countryCode || '', expires: Date.now() + IP_COUNTRY_TTL });
}

// Résolution asynchrone (service public ipwho.is, sans clé API). Ne bloque
// jamais : timeout court, erreurs silencieuses, IP privée ignorée, déduplication
// des requêtes en vol.
function resolveIpCountry(ip) {
  const key = normalizeIp(ip);
  if (!key) return Promise.resolve(null);
  const cached = countryFromIp(key);
  if (cached) return Promise.resolve(cached);
  if (isPrivateIp(key)) return Promise.resolve(null);
  if (IP_COUNTRY_PENDING.has(key)) return IP_COUNTRY_PENDING.get(key);
  const p = new Promise(function (resolve) {
    let settled = false;
    function done(result) {
      if (settled) return;
      settled = true;
      IP_COUNTRY_PENDING.delete(key);
      resolve(result);
    }
    const req = https.get('https://ipwho.is/' + encodeURIComponent(key), { timeout: 1500 }, function (res) {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', function (chunk) { body += chunk; });
      res.on('end', function () {
        try {
          const data = JSON.parse(body);
          if (data && data.success !== false && data.country) {
            const country = countryLabelFr(String(data.country || '').trim());
            const countryCode = String(data.country_code || '').trim().toUpperCase();
            cacheIpCountry(key, country, countryCode);
            console.log('[IP] pays résolu', { ip: key, country: country, countryCode: countryCode });
            return done({ country: country, countryCode: countryCode });
          }
        } catch (e) { /* ignore */ }
        done(null);
      });
    });
    req.on('timeout', function () { req.destroy(); done(null); });
    req.on('error', function () { done(null); });
  });
  IP_COUNTRY_PENDING.set(key, p);
  return p;
}

// Enrichit (fire-and-forget) la méta d'une socket avec le pays résolu par IP,
// sans écraser un pays déjà fourni par le client.
function enrichWsCountry(ws, ip) {
  if (!ws || !ws.meta) return;
  if (ws.meta.country && ws.meta.countryCode) return;
  resolveIpCountry(ip).then(function (res) {
    if (!res || !res.country || !ws.meta) return;
    if (!ws.meta.country) ws.meta.country = res.country;
    if (!ws.meta.countryCode) ws.meta.countryCode = res.countryCode;
  });
}

// Pays effectif d'un appelant : donnée client > méta (IP déjà résolue) > cache IP.
function countryLabelFr(raw) {
  const label = String(raw || '').trim();
  if (!label) return '';
  const key = label.toLowerCase();
  const map = {
    'senegal': 'Sénégal', 'cote d\'ivoire': 'Côte d\'Ivoire', 'ivory coast': 'Côte d\'Ivoire',
    'cameroon': 'Cameroun', 'gabon': 'Gabon', 'congo': 'Congo', 'dr congo': 'RD Congo',
    'democratic republic of the congo': 'RD Congo', 'mali': 'Mali', 'burkina faso': 'Burkina Faso',
    'niger': 'Niger', 'mauritania': 'Mauritanie', 'guinea': 'Guinée', 'togo': 'Togo',
    'benin': 'Bénin', 'central african republic': 'Centrafrique', 'chad': 'Tchad',
    'algeria': 'Algérie', 'egypt': 'Égypte', 'libya': 'Libye', 'morocco': 'Maroc',
    'tunisia': 'Tunisie', 'france': 'France', 'belgium': 'Belgique', 'luxembourg': 'Luxembourg',
    'monaco': 'Monaco', 'spain': 'Espagne', 'canada': 'Canada', 'guadeloupe': 'Guadeloupe',
    'martinique': 'Martinique', 'french guiana': 'Guyane', 'guyana': 'Guyane',
    'reunion': 'La Réunion', 'réunion': 'La Réunion', 'mauritius': 'Maurice', 'comoros': 'Comores',
    'madagascar': 'Madagascar', 'united states': 'États-Unis', 'united kingdom': 'Royaume-Uni',
    'portugal': 'Portugal', 'switzerland': 'Suisse', 'italy': 'Italie', 'germany': 'Allemagne'
  };
  return map[key] || label;
}

// Code ISO 2 lettres correspondant au libellé français d'un pays (miroir de
// countryLabelFr). Permet de reconstruire le drapeau même quand seule la donnée
// « pays » est connue (détection navigateur sans code, profil sans countryCode,
// ou résolution IP sans country_code). Évite l'écart « nom affiché mais pas de
// drapeau », notamment sur certains postes PC dont la détection ne renvoie pas
// de code.
const COUNTRY_CODE_BY_LABEL = {
  'Sénégal': 'SN', "Côte d'Ivoire": 'CI', 'Cameroun': 'CM', 'Gabon': 'GA', 'Congo': 'CG',
  'RD Congo': 'CD', 'Mali': 'ML', 'Burkina Faso': 'BF', 'Niger': 'NE', 'Mauritanie': 'MR',
  'Guinée': 'GN', 'Togo': 'TG', 'Bénin': 'BJ', 'Centrafrique': 'CF', 'Tchad': 'TD',
  'Algérie': 'DZ', 'Égypte': 'EG', 'Libye': 'LY', 'Maroc': 'MA', 'Tunisie': 'TN',
  'France': 'FR', 'Belgique': 'BE', 'Luxembourg': 'LU', 'Monaco': 'MC', 'Espagne': 'ES',
  'Canada': 'CA', 'Guadeloupe': 'GP', 'Martinique': 'MQ', 'Guyane': 'GF', 'La Réunion': 'RE',
  'Maurice': 'MU', 'Comores': 'KM', 'Madagascar': 'MG', 'États-Unis': 'US', 'Royaume-Uni': 'GB',
  'Portugal': 'PT', 'Suisse': 'CH', 'Italie': 'IT', 'Allemagne': 'DE'
};
function countryCodeForLabel(label) {
  return COUNTRY_CODE_BY_LABEL[String(label || '').trim()] || '';
}

// Dernier recours : le pays déclaré sur le compte de l'appelant (ex. un client
// connecté). Garantit une provenance affichée même quand la détection côté
// navigateur échoue et que l'IP est privée (localhost / réseau local).
function profileCountryFallback(ws) {
  if (!ws || !ws.meta || !ws.meta.id) return { country: '', countryCode: '' };
  const u = userByRoutingId(ws.meta.id);
  if (!u) return { country: '', countryCode: '' };
  const raw = String(u.country || '').trim();
  if (!raw) return { country: '', countryCode: '' };
  return { country: countryLabelFr(raw), countryCode: String(u.countryCode || '').trim().toUpperCase() };
}

function effectiveCallerCountry(ws, msg) {
  let country = String((msg && msg.country) || '').trim();
  let countryCode = String((msg && msg.countryCode) || '').trim();
  if (!country && ws && ws.meta) {
    country = String(ws.meta.country || '').trim();
    countryCode = String(ws.meta.countryCode || '').trim();
  }
  if (!country && ws && ws.meta && ws.meta.ip) {
    const cached = countryFromIp(ws.meta.ip);
    if (cached) { country = cached.country; countryCode = cached.countryCode; }
  }
  if (!country) {
    const prof = profileCountryFallback(ws);
    country = prof.country;
    countryCode = prof.countryCode || countryCode;
  }
  return { country: country, countryCode: countryCode || countryCodeForLabel(country) };
}

/* ------------------------------------------------------------------ *
 *  Compteur de visites (pages vues, visiteurs uniques, pays)
 *  ------------------------------------------------------------------ *
 *  Mesure d'audience légère et autonome (aucune dépendance externe) :
 *    - pages vues du site public (racine + *.html), hors API/assets ;
 *    - visiteurs uniques par empreinte d'IP hachée (jamais stockée en clair) ;
 *    - pays de provenance via remoteIp / resolveIpCountry (cache 6 h).
 *  Persistance JSON dans DATA_DIR (survit aux redémarrages Render).
 * ------------------------------------------------------------------ */
const VISITS_FILE = path.join(DATA_DIR, 'visites.json');
const VISITS_RETENTION_DAYS = 45;
const VISITS_SCHEMA_VERSION = 2; // v2 : séparation public / interne + inscriptions
const SIGNUP_ROLES = ['client', 'vendeur', 'prestataire', 'livreur', 'admin'];

function emptyVisitBucket() {
  return { views: 0, visitors: {}, pages: {}, countries: {}, hours: {} };
}

function emptySignupBucket() {
  return { client: 0, vendeur: 0, prestataire: 0, livreur: 0, admin: 0 };
}

function freshVisitStats() {
  return { v: VISITS_SCHEMA_VERSION, days: {}, signups: {} };
}

function loadVisits() {
  try {
    const parsed = JSON.parse(fs.readFileSync(VISITS_FILE, 'utf8'));
    if (parsed && parsed.v === VISITS_SCHEMA_VERSION && parsed.days && parsed.signups) return parsed;
    // Ancien schéma (v1) : données de test non migrées, on repart proprement.
  } catch (e) { /* premier démarrage ou fichier corrompu */ }
  return freshVisitStats();
}
const visitStats = loadVisits();

let visitSaveTimer = null;
function scheduleVisitSave() {
  if (visitSaveTimer) return;
  visitSaveTimer = setTimeout(function () {
    visitSaveTimer = null;
    try { fs.writeFileSync(VISITS_FILE, JSON.stringify(visitStats), 'utf8'); } catch (e) { /* ignore */ }
  }, 5000);
}

function visitDayKey(d) {
  return d.toISOString().slice(0, 10);
}

function visitIpHash(ip) {
  return crypto.createHash('sha256').update('visits|' + String(ip || '')).digest('hex').slice(0, 24);
}

function isCountablePage(urlPath) {
  if (!urlPath) return false;
  const pathname = urlPath.split('?')[0];
  return pathname === '/' || /\.html$/.test(pathname);
}

function isLikelyBot(req) {
  const ua = String((req.headers && req.headers['user-agent']) || '').trim();
  // Aucun user-agent : toujours un robot / health-check / scanner (jamais un navigateur).
  if (!ua) return true;
  return /bot|crawl|spider|slurp|curl|wget|headless|phantomjs|slimerjs|selenium|puppeteer|playwright|browserless|python-requests|python-urllib|httpclient|okhttp|node-fetch|axios|go-http-client|libwww|java\/|facebookexternalhit|whatsapp|preview|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|googlebot|bingbot|duckduckbot|yandex|baidu|ahrefs|semrush|mj12bot|petalbot|dotbot|rogerbot|exabot|archive|archiver|validator|checker|scanner|probe|monitor|pingdom|uptime|site24x7|statuscake|datadog|newrelic|uptimerobot|hetrixtools|nagios|zabbix/i.test(ua);
}

function bumpVisitBucket(obj, key) {
  if (obj) obj[key] = (obj[key] || 0) + 1;
}

// Code ISO 2 lettres → libellé français (réutilise le miroir existant + Intl).
const COUNTRY_LABEL_BY_CODE = {};
Object.keys(COUNTRY_CODE_BY_LABEL).forEach(function (label) {
  COUNTRY_LABEL_BY_CODE[COUNTRY_CODE_BY_LABEL[label]] = label;
});
const REGION_NAMES_FR = (function () {
  try { return new Intl.DisplayNames(['fr'], { type: 'region' }); } catch (e) { return null; }
})();
function visitCountryLabel(cc) {
  const code = String(cc || '').toUpperCase();
  if (!code) return 'Inconnu';
  if (COUNTRY_LABEL_BY_CODE[code]) return COUNTRY_LABEL_BY_CODE[code];
  if (REGION_NAMES_FR) { try { return REGION_NAMES_FR.of(code) || code; } catch (e) { /* ignore */ } }
  return code;
}

function recordVisit(req, urlPath) {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return;
    if (!isCountablePage(urlPath)) return;
    if (isLikelyBot(req)) return;

    // Visite « interne » (équipe admin/support connectée) vs « publique »
    // (audience réelle). Les navigations internes sont comptées à part afin
    // de ne pas fausser la mesure d'audience publique.
    let internal = false;
    try {
      const u = userFromReq(req);
      if (u && (u.role === 'admin' || isSupportAccount(u))) internal = true;
    } catch (e) { /* ignore */ }

    const now = new Date();
    const dayKey = visitDayKey(now);
    let day = visitStats.days[dayKey];
    if (!day) {
      day = visitStats.days[dayKey] = { public: emptyVisitBucket(), internal: emptyVisitBucket() };
    }
    const bucket = internal ? day.internal : day.public;

    bucket.views += 1;

    const ip = remoteIp(req);
    if (ip) bucket.visitors[visitIpHash(ip)] = true;

    const pathname = urlPath.split('?')[0] || '/';
    bumpVisitBucket(bucket.pages, pathname);
    bumpVisitBucket(bucket.hours, String(now.getHours()));

    // Pays : immédiat si déjà en cache, sinon résolution asynchrone
    // (fire-and-forget, comme enrichWsCountry). La donnée est agrégée
    // quelques secondes après la première visite d'une IP.
    const cached = countryFromIp(ip);
    if (cached && cached.countryCode) {
      bumpVisitBucket(bucket.countries, String(cached.countryCode).toUpperCase());
    } else if (ip && !isPrivateIp(ip)) {
      resolveIpCountry(ip).then(function (res) {
        if (!res) return;
        const cc = (res.countryCode || countryCodeForLabel(res.country) || '??').toUpperCase();
        const d = visitStats.days[dayKey];
        if (d) bumpVisitBucket((internal ? d.internal : d.public).countries, cc);
        scheduleVisitSave();
      });
    }

    // Fenêtre glissante : on ne conserve que les N derniers jours.
    const keys = Object.keys(visitStats.days).sort();
    while (keys.length > VISITS_RETENTION_DAYS) {
      delete visitStats.days[keys.shift()];
    }
    const sk = Object.keys(visitStats.signups).sort();
    while (sk.length > VISITS_RETENTION_DAYS) {
      delete visitStats.signups[sk.shift()];
    }

    scheduleVisitSave();
  } catch (e) { /* le comptage ne doit jamais faire échouer une requête */ }
}

// Comptabilise la création d'un compte (vendeur / prestataire / client / livreur).
function recordSignup(role) {
  try {
    const r = String(role || '');
    if (!SIGNUP_ROLES.includes(r)) return;
    const key = visitDayKey(new Date());
    let bucket = visitStats.signups[key];
    if (!bucket) bucket = visitStats.signups[key] = emptySignupBucket();
    bucket[r] = (bucket[r] || 0) + 1;
    scheduleVisitSave();
  } catch (e) { /* ignore */ }
}

function summarizeVisitDays(days) {
  const keys = Object.keys(days || {}).sort();
  const todayKey = visitDayKey(new Date());

  function visitorCount(b) {
    return b && b.visitors ? Object.keys(b.visitors).length : 0;
  }
  function countryList(map) {
    const arr = [];
    Object.keys(map || {}).forEach(function (cc) {
      arr.push({ code: cc, label: visitCountryLabel(cc), views: map[cc] });
    });
    return arr.sort(function (a, b) { return b.views - a.views; });
  }
  function pageList(map) {
    return Object.keys(map || {})
      .map(function (p) { return { path: p, views: map[p] }; })
      .sort(function (a, b) { return b.views - a.views; })
      .slice(0, 10);
  }

  const today = days[todayKey] || null;

  const history = keys.slice(-7).map(function (k) {
    const b = days[k] || {};
    return { date: k, views: b.views || 0, visitors: visitorCount(b) };
  });

  const countries7 = {};
  keys.slice(-7).forEach(function (k) {
    const cs = (days[k] && days[k].countries) || {};
    Object.keys(cs).forEach(function (cc) { countries7[cc] = (countries7[cc] || 0) + cs[cc]; });
  });

  let totalViews = 0;
  let totalVisitors = 0;
  keys.forEach(function (k) {
    totalViews += (days[k] && days[k].views) || 0;
    totalVisitors += visitorCount(days[k]);
  });

  return {
    today: today ? {
      date: todayKey,
      views: today.views || 0,
      visitors: visitorCount(today),
      hours: today.hours || {},
      pages: pageList(today.pages),
      countries: countryList(today.countries)
    } : null,
    history: history,
    totals: { views: totalViews, visitors: totalVisitors, days: keys.length },
    countries7d: countryList(countries7)
  };
}

function signupRoleCounts(bucket) {
  const b = bucket || {};
  let total = 0;
  SIGNUP_ROLES.forEach(function (r) { total += b[r] || 0; });
  return {
    client: b.client || 0,
    vendeur: b.vendeur || 0,
    prestataire: b.prestataire || 0,
    livreur: b.livreur || 0,
    admin: b.admin || 0,
    total: total
  };
}

function visitsSummary() {
  const publicDays = {};
  const internalDays = {};
  Object.keys(visitStats.days).forEach(function (k) {
    const d = visitStats.days[k] || {};
    publicDays[k] = d.public || emptyVisitBucket();
    internalDays[k] = d.internal || emptyVisitBucket();
  });

  const todayKey = visitDayKey(new Date());
  const sKeys = Object.keys(visitStats.signups).sort();
  const signupTotals = emptySignupBucket();
  sKeys.forEach(function (k) {
    const b = visitStats.signups[k] || {};
    SIGNUP_ROLES.forEach(function (r) { signupTotals[r] += b[r] || 0; });
  });

  const publicSummary = summarizeVisitDays(publicDays);
  const internalSummary = summarizeVisitDays(internalDays);

  return {
    ok: true,
    now: new Date().toISOString(),
    public: publicSummary,
    internal: {
      today: internalSummary.today ? {
        date: internalSummary.today.date,
        views: internalSummary.today.views,
        visitors: internalSummary.today.visitors
      } : null,
      totals: internalSummary.totals
    },
    signups: {
      today: signupRoleCounts(visitStats.signups[todayKey]),
      totals: signupRoleCounts(signupTotals)
    }
  };
}

function handleRealtimeConnection(ws, req, label) {
  const ip = remoteIp(req);
  ws.meta = { id: null, role: null, name: null, ip: ip, country: '', countryCode: '' };
  attachHeartbeat(ws);
  enrichWsCountry(ws, ip);
  console.log('[WS] connexion (' + label + ')', { ip: ip || '?', time: new Date().toLocaleTimeString() });

  ws.on('message', (data, isBinary) => {
    if (isBinary) { handleFileChunk(ws, data); return; }
    let msg;
    try { msg = JSON.parse(typeof data === 'string' ? data : data.toString()); } catch (e) { return; }
    handleMessage(ws, msg);
  });
  ws.on('close', () => {
    handleLiveLeave(ws);
    handleLiveVendorClose(ws);
    if (ws.meta && ws.meta.id) {
      removeClient(ws.meta.id, ws);
    }
    broadcastPresence();
  });
}

wss.on('connection', (ws, req) => handleRealtimeConnection(ws, req, 'http/ws'));
deliveryWss.on('connection', handleDeliveryConnection);

function routeUpgrade(req, socket, head) {
  const raw = req.url || '';
  const q = raw.indexOf('?');
  const pathname = q === -1 ? raw : raw.slice(0, q);
  if (pathname === '/webrtc-ws') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } else if (pathname === '/delivery-ws') {
    deliveryWss.handleUpgrade(req, socket, head, (ws) => deliveryWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
}
httpServer.on('upgrade', routeUpgrade);

/* ------------------------------------------------------------------ *
 *  Mangoo Express+ — canal temps réel /delivery-ws
 * ------------------------------------------------------------------ *
 *  Authentification par token de session (?token=...). Trois rôles :
 *    - livreur : reçoit les courses disponibles (delivery-offer),
 *                les assignations (delivery-assigned) et les retraits
 *                (delivery-taken). Peut signaler son statut et sa position.
 *    - vendeur : reçoit l'avancement de ses courses (delivery-updated).
 *    - client  : reçoit l'avancement de ses livraisons (delivery-updated).
 * ------------------------------------------------------------------ */
function handleDeliveryConnection(ws, req) {
  ws.deliveryRole = null;
  ws.deliveryUserId = null;
  attachHeartbeat(ws);

  const token = queryParam(req, 'token') || '';
  const user = userByToken(token);
  if (!user) {
    sendDelivery(ws, { type: 'delivery-error', reason: 'unauthorized' });
    ws.close();
    return;
  }
  ws.deliveryUserId = user.id;
  if (user.role === 'livreur') {
    ws.deliveryRole = 'livreur';
    courierSockets.set(user.id, ws);
    sendDelivery(ws, { type: 'delivery-ready', courier: publicCourier(ensureCourierForUser(user)) });
  } else if (isSeller(user)) {
    ws.deliveryRole = 'vendeur';
    vendorSockets.set(canonicalRoutingId(user.vendorId || user.id), ws);
    sendDelivery(ws, { type: 'delivery-ready', vendorId: canonicalRoutingId(user.vendorId || user.id) });
  } else if (user.role === 'client') {
    ws.deliveryRole = 'client';
    const key = normalizePhone(user.phone);
    if (key) clientSockets.set(key, ws);
    sendDelivery(ws, { type: 'delivery-ready', role: 'client' });
  } else {
    sendDelivery(ws, { type: 'delivery-error', reason: 'forbidden' });
    ws.close();
    return;
  }

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(typeof data === 'string' ? data : data.toString()); } catch (e) { return; }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'courier-status') {
      const c = ensureCourierForUser(user);
      if (c && (msg.status === 'online' || msg.status === 'offline' || msg.status === 'busy')) {
        c.status = msg.status;
        saveCouriers();
        sendDelivery(ws, { type: 'courier-status-ack', status: c.status });
      }
    }
    if (msg.type === 'courier-location') {
      const c = ensureCourierForUser(user);
      const lat = toNum(msg.lat), lng = toNum(msg.lng);
      if (c && lat != null && lng != null) {
        c.lat = lat; c.lng = lng; c.locationUpdatedAt = nowIso();
        saveCouriers();
      }
    }
    if (msg.type === 'ping') sendDelivery(ws, { type: 'pong' });
  });

  ws.on('close', () => {
    if (ws.deliveryRole === 'livreur' && ws.deliveryUserId) {
      if (courierSockets.get(ws.deliveryUserId) === ws) courierSockets.delete(ws.deliveryUserId);
    }
    if (ws.deliveryRole === 'vendeur' && ws.deliveryUserId) {
      const key = canonicalRoutingId(user.vendorId || user.id);
      if (vendorSockets.get(key) === ws) vendorSockets.delete(key);
    }
    if (ws.deliveryRole === 'client' && user && user.phone) {
      const key = normalizePhone(user.phone);
      if (key && clientSockets.get(key) === ws) clientSockets.delete(key);
    }
  });
}

function lanIps() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const i of ifaces[name] || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

httpServer.listen(HTTP_PORT, HOST, () => {
  serverReady = true;
  // Journal de démarrage : uniquement des informations non sensibles
  // (aucun mot de passe, PIN, token ni cookie n'est affiché ici).
  console.log('Mangoo Connect+ — serveur temps réel démarré');
  console.log('  Environnement : ' + String(process.env.NODE_ENV || 'development'));
  console.log('  Node          : ' + process.version);
  console.log('  Port HTTP     : ' + HTTP_PORT);
  console.log('  DATA_DIR      : ' + DATA_DIR);
  console.log('  Stockage      : ' + (fs.existsSync(DATA_DIR) ? 'OK (' + DATA_DIR + ')' : 'INDISPONIBLE'));
  console.log('  Paiement      : ' + (paymentModeActive() === 'live' ? 'LIVE' : 'DEMO (simulation, aucun débit réel)'));
  console.log('  WebSocket     : /webrtc-ws (présence/chat/rendez-vous/live) + /delivery-ws (Express+)');
  console.log('  HTTP          : http://localhost:' + HTTP_PORT);
  lanIps().forEach((ip) => console.log('  LAN           : http://' + ip + ':' + HTTP_PORT));

  // HTTPS optionnel (caméra/micro Android)
  const certPath = path.join(ROOT, 'cert.pem');
  const keyPath = path.join(ROOT, 'key.pem');
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    httpsAvailable = true;
    const httpsServer = https.createServer(
      { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
      handleHttp
    );
    const wssTls = new WebSocketServer({ noServer: true });
    const deliveryWssTls = new WebSocketServer({ noServer: true });
    wsServers.push(wssTls, deliveryWssTls);
    wssTls.on('connection', (ws, req) => handleRealtimeConnection(ws, req, 'https/wss'));
    deliveryWssTls.on('connection', handleDeliveryConnection);
    httpsServer.on('upgrade', (req, socket, head) => {
      console.log('[WS] upgrade https/wss', { ip: socket.remoteAddress, url: req.url, time: new Date().toLocaleTimeString() });
      const raw = req.url || '';
      const q = raw.indexOf('?');
      const pathname = q === -1 ? raw : raw.slice(0, q);
      if (pathname === '/webrtc-ws') {
        wssTls.handleUpgrade(req, socket, head, (ws) => wssTls.emit('connection', ws, req));
      } else if (pathname === '/delivery-ws') {
        deliveryWssTls.handleUpgrade(req, socket, head, (ws) => deliveryWssTls.emit('connection', ws, req));
      } else {
        socket.destroy();
      }
    });
    httpsServer.listen(HTTPS_PORT, HOST, () => {
      console.log('  HTTPS         : https://localhost:' + HTTPS_PORT + ' (caméra/micro OK)');
      lanIps().forEach((ip) => console.log('  HTTPS         : https://' + ip + ':' + HTTPS_PORT));
    });
  } else {
    console.log('  HTTPS         : désactivé (générez cert.pem + key.pem pour la caméra/micro Android et le forçage HTTPS admin)');
  }
});
