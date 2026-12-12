/* ==========================================================================
 * Mangoo Connect+ — Service Worker (notifications Web Push)
 * --------------------------------------------------------------------------
 * Reçoit les notifications envoyées par le serveur (appels, messages,
 * Live Shopping) même lorsque le Dashboard est FERMÉ, pourvu que le
 * navigateur soit actif (arrière-plan autorisé).
 *
 * Cycle de vie :
 *   - install  : prend immédiatement le contrôle (skipWaiting)
 *   - activate : contrôle les pages déjà ouvertes (clients.claim)
 *   - push     : affiche une notification système
 *   - notificationclick : ouvre (ou ramène au premier plan) la page cible
 * ========================================================================== */
'use strict';

self.addEventListener('install', function (event) {
  self.skipWaiting();
  // Pré-cache tolérant du parcours client (consultation hors-ligne).
  event.waitUntil(precacheClientPages());
});

// Identifiant de version : à chaque déploiement, on le change pour forcer la
// purge des anciens caches (dont « mgt-push-state » qui mémorisait un landing de
// notification). Cela garantit qu'aucun vieux routage — ex. renvoyer un
// professionnel vers la page client chat.html — n'est rejoué après coup.
var SW_VERSION = 'mgt-sw-2026-12-13b';

// Cache persistant du mode faible connexion : les pages et assets pré-cachés depuis
// « dashboard-hors-ligne.html » y sont conservés pour être servis en repli
// lorsque le réseau est indisponible (couverture instable).
var OFFLINE_CACHE = 'mgt-offline-v1';

// ---- Pré-cache du parcours client (consultation hors-ligne) -------------
// Les pages de lecture du client (accueil, espace, boutiques/carte, commandes,
// favoris, profil, messagerie) et leurs assets communs sont pré-cachés dès
// l'installation du Service Worker. Ainsi, même sans avoir visité chaque page
// en ligne, le client peut continuer à consulter l'appli en zone à couverture
// instable. Pré-cache tolérant : une ressource indisponible (ex. CDN hors
// ligne) n'empêche pas l'installation du SW.
var CLIENT_PRECACHE = [
  '/pages/accueil.html',
  '/pages/client-dashboard.html',
  '/pages/client-orders.html',
  '/pages/client-favorites.html',
  '/pages/client-profile.html',
  '/pages/chat.html',
  '/pages/carte.html',
  '/pages/fiche-boutique.html',
  '/pages/fiche.html',
  '/assets/mangoo-client-shell.js',
  '/assets/mangoo-client-data.js',
  '/assets/mangoo-connect-plus.js',
  '/assets/mangoo-support-widget.js',
  '/assets/mangoo-autocorrect.js',
  '/assets/mangoo-nav-session.js',
  '/assets/mangoo-welcome-audio.js',
  '/assets/mangoo-push.js',
  '/assets/mangoo-payment.js',
  '/assets/mangoo-catalogue.js',
  '/assets/mangoo-public-nav.js',
  '/assets/mangoo-negotiation.js',
  '/assets/mangoo-demo-sandbox.js',
  '/assets/mangoo-vendor.js',
  '/assets/favicon.png',
  '/api/carte',
  '/api/cities',
  'https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.3.1/dist/index.global.js',
  'https://unpkg.com/lucide@1.8.0/dist/umd/lucide.min.js',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'
];

// ---- Pré-cache de l'espace professionnel (vendeur / prestataire) ---------
// Comme côté client, les modules de gestion sont pré-cachés pour rester
// consultables en zone à couverture instable (affichage du dernier état connu).
var VENDOR_PRECACHE = [
  '/pages/dashboard-overview.html',
  '/pages/dashboard-performance.html',
  '/pages/dashboard-reviews.html',
  '/pages/dashboard-agenda.html',
  '/pages/dashboard-finances.html',
  '/pages/dashboard-notifications.html',
  '/pages/dashboard-orders.html',
  '/pages/dashboard-clients.html',
  '/pages/dashboard-team.html',
  '/pages/dashboard-messages.html',
  '/pages/dashboard-live.html',
  '/pages/dashboard-services.html',
  '/pages/dashboard-catalogue.html',
  '/pages/dashboard-inventaire.html',
  '/pages/dashboard-delivery.html',
  '/pages/dashboard-gallery.html',
  '/pages/dashboard-boosters.html',
  '/pages/dashboard-promotions.html',
  '/pages/dashboard-fidelite.html',
  '/pages/dashboard-parrainage.html',
  '/pages/dashboard-classement.html',
  '/pages/dashboard-verification.html',
  '/pages/dashboard-recommandation.html',
  '/pages/dashboard-hors-ligne.html',
  '/pages/dashboard-rapports.html',
  '/pages/dashboard-support.html',
  '/pages/dashboard-offres.html',
  '/pages/dashboard-abonnement.html',
  '/pages/dashboard-settings.html',
  '/pages/dashboard-support-messages.html',
  '/pages/dashboard-support-console.html',
  '/pages/annuaire-prestataires.html',
  '/pages/lives-en-direct.html',
  '/assets/mangoo-dashboard-shell.js',
  '/assets/mangoo-vendor-config.js',
  '/assets/mangoo-inventory.js',
  '/assets/mangoo-gallery.js',
  '/assets/mangoo-boosters.js',
  '/assets/mangoo-prestations.js',
];

function precacheClientPages() {
  return caches.open(OFFLINE_CACHE).then(function (cache) {
    var ALL = CLIENT_PRECACHE.concat(VENDOR_PRECACHE);
    return Promise.all(ALL.map(function (url) {
      return fetch(url, { cache: 'no-store' }).then(function (resp) {
        if (resp && resp.ok) { return cache.put(url, resp); }
        return null;
      }).catch(function () { return null; });
    }));
  });
}

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      // Seul le cache hors-ligne est persistant : il doit survivre aux mises à
      // jour du SW pour que fiche/carte/favoris restent consultables sans réseau.
      // Tous les autres caches (dont mgt-push-state, usage one-shot) sont purgés.
      return Promise.all(keys.map(function (key) {
        if (key === OFFLINE_CACHE) { return; }
        return caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    }).then(function () {
      // Recharge les fenêtres bloquées sur l'ancienne page client chat.html
      // (résidu d'un vieux routage) : la page fraîche contient le garde-fou qui
      // renvoie un professionnel vers sa propre messagerie.
      return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clients) {
        clients.forEach(function (client) {
          try {
            if (client.url && client.url.indexOf('/pages/chat.html') >= 0) {
              client.navigate(client.url);
            }
          } catch (e) { /* ignore */ }
        });
      });
    })
  );
});

// Permet aux pages de forcer l'activation immédiate d'un worker en attente
// (utilisé par l'auto-mise à jour de mangoo-push.js). Sans cela, un worker
// « waiting » pourrait rester inactif jusqu'à la fermeture de tous les onglets.
self.addEventListener('message', function (event) {
  var data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'CLEAR_NOTIFICATIONS') {
    // Demande émise par mangoo-push.js (ex. après une redirection landing) :
    // on ferme TOUTES les notifications système encore affichées et on efface le
    // badge du logo afin qu'une seconde notification ne reste ni à l'écran ni sur
    // l'icône une fois la première consultée.
    event.waitUntil(clearAppBadge().then(function () { return closeAllNotifications(); }));
  }
});

// Ferme toutes les notifications actives, quel que soit leur `tag`. C'est le
// comportement attendu : consulter une notification doit purger l'écran (évite
// qu'une 2ᵉ notification reste perçue comme nouvelle).
function closeAllNotifications() {
  if (!self.registration || !self.registration.getNotifications) {
    return Promise.resolve();
  }
  return self.registration.getNotifications().then(function (list) {
    (list || []).forEach(function (n) { try { n.close(); } catch (e) {} });
  }).catch(function () { /* ignore */ });
}

// Gestionnaire fetch minimal — requis par Chrome pour rendre l'app installable
// (déclenchement de `beforeinstallprompt`) et pour fournir un repli hors-ligne
// basique. Stratégie « réseau d'abord » : les réponses pertinentes sont
// mémoïsées dans le cache hors-ligne et servies en repli si le réseau tombe.
function isOfflineCacheable(url) {
  if (!url) return false;
  var parsed;
  try { parsed = new URL(url); } catch (e) { return false; }
  if (parsed.origin === self.location.origin) {
    if (parsed.pathname.indexOf('/api/') === 0) return false;
    return true;
  }
  return url.indexOf('cdn.jsdelivr.net/npm/@tailwindcss/browser') >= 0
    || url.indexOf('unpkg.com/lucide') >= 0
    || url.indexOf('unpkg.com/leaflet') >= 0;
}

var OFFLINE_HTML = [
  '<!DOCTYPE html>',
  '<html lang="fr">',
  '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Hors ligne</title>',
  '<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;text-align:center;}h1{font-size:20px;margin:0 0 8px;color:#1a5c2a;}p{font-size:14px;color:#64748b;margin:0 auto 20px;line-height:1.5;max-width:340px;}button{background:#e8610c;color:#fff;border:none;border-radius:8px;padding:12px 22px;font-size:14px;font-weight:600;cursor:pointer;}</style></head>',
  '<body><div style="padding:32px 24px"><h1>Vous êtes hors ligne</h1><p>Impossible de charger cette page sans connexion. Reconnectez-vous puis réessayez.</p><button onclick="location.reload()">Réessayer</button></div></body>',
  '</html>'
].join('\n');
self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request, { cache: 'no-store' }).then(function (response) {
      if (response && response.ok && isOfflineCacheable(event.request.url)) {
        try {
          var copy = response.clone();
          caches.open(OFFLINE_CACHE).then(function (cache) {
            cache.put(event.request, copy);
          }).catch(function () { /* ignore */ });
        } catch (e) { /* ignore */ }
      }
      return response;
    }).catch(function () {
      // ignoreSearch : la navigation réelle peut porter une query string
      // (ex. fiche-boutique.html?vendorId=123) alors que le pré-cache stocke la
      // page sans query. On matche donc par chemin, pas par URL exacte.
      return caches.match(event.request, { ignoreSearch: true }).then(function (cached) {
        if (cached) return cached;
        // Navigation : sert une page « hors ligne » lisible (HTTP 200) plutôt
        // qu'un 503 text/plain, que Chrome afficherait comme « Ce site est
        // inaccessible ». Pour les sous-ressources (JS/CSS/img), on renvoie un
        // 503 vide classique, qui n'est pas affiché par le navigateur.
        if (event.request.mode === 'navigate') {
          return new Response(OFFLINE_HTML, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        }
        return new Response('', {
          status: 503,
          statusText: 'Offline',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      });
    })
  );
});

// Normalise une URL cible : les chemins relatifs sont résolus sur l'origine.
function resolveUrl(url) {
  if (!url) return '/';
  try {
    return new URL(url, self.location.origin).href;
  } catch (e) {
    return '/';
  }
}

// Mémorise la dernière cible de notification (message / appel) dans le cache afin
// que la page d'accueil — ouverte via le logo de la PWA sans clic sur la
// notification — puisse rediriger le professionnel connecté vers la bonne
// conversation / l'overlay d'appel. Le cache est le seul espace partagé entre le
// service worker et les pages (localStorage n'est pas accessible au SW).
var LAST_LANDING_CACHE = 'mgt-push-state';
var LAST_LANDING_KEY = '/__mgt_last_landing__';
function persistLastLanding(url) {
  try {
    return caches.open(LAST_LANDING_CACHE).then(function (cache) {
      // Stocke l'URL avec un horodatage pour pouvoir ignorer un landing périmé
      // (et ne plus rejouer indéfiniment une vieille notification).
      var payload = JSON.stringify({ url: String(url || '/'), ts: Date.now() });
      return cache.put(LAST_LANDING_KEY, new Response(payload));
    });
  } catch (e) { return Promise.resolve(); }
}
function clearLastLanding() {
  try {
    return caches.open(LAST_LANDING_CACHE).then(function (cache) {
      return cache.delete(LAST_LANDING_KEY);
    });
  } catch (e) { return Promise.resolve(); }
}

// Badge sur l'icône de la PWA (App Badging API) : le logo affiche un point de
// notification tant qu'un événement (appel/message) n'a pas été consulté. C'est
// ce qui rend la notification visible « sur le logo », même quand la notification
// système a été fermée ou que le Dashboard est fermé.
function setAppBadge() {
  try {
    if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
      self.navigator.setAppBadge(1).catch(function () { /* ignore */ });
    }
  } catch (e) { /* ignore */ }
}
function clearAppBadge() {
  try {
    if (self.navigator && typeof self.navigator.clearAppBadge === 'function') {
      return self.navigator.clearAppBadge().catch(function () { /* ignore */ });
    }
  } catch (e) { /* ignore */ }
  return Promise.resolve();
}

self.addEventListener('push', function (event) {
  var payload = {};
  try {
    if (event.data) payload = event.data.json();
  } catch (e) {
    try {
      payload = { title: 'MangooTech', body: event.data ? event.data.text() : '' };
    } catch (e2) {
      payload = { title: 'MangooTech', body: '' };
    }
  }

  var title = payload.title || 'MangooTech';
  var targetUrl = resolveUrl(payload.url || '/');
  var options = {
    body: payload.body || '',
    icon: payload.icon || '/assets/favicon.png',
    badge: payload.badge || '/assets/favicon.png',
    tag: payload.tag || ('mangoo-' + Date.now()),
    data: {
      url: targetUrl,
      extra: payload.data || {}
    },
    vibrate: [200, 100, 200],
    // Notifications non silencieuses : on garde silent à false (défaut) pour
    // laisser le navigateur jouer le son système. Le silence effectif reste
    // régi par l'OS/le navigateur (Focus Assist, son des notifications, mode
    // « notifications silencieuses » du site dans Chrome).
    silent: false
  };

  if (payload.requireInteraction) options.requireInteraction = true;
  if (Array.isArray(payload.actions) && payload.actions.length) options.actions = payload.actions;

  event.waitUntil(
    self.registration.showNotification(title, options).then(function () {
      setAppBadge();
      return persistLastLanding(targetUrl);
    })
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var target = '/';
  try {
    var d = event.notification.data || {};
    target = d.url || '/';
  } catch (e) {
    target = '/';
  }
  target = resolveUrl(target);

  // On ouvre (ou ramène au premier plan) la page cible AVANT tout nettoyage
  // (badge / fermeture des autres notifications). Certains navigateurs mobiles
  // refusent `clients.openWindow()`/`navigate()` quand trop de travail asynchrone
  // précède le clic : la navigation doit rester proche de l'activation utilisateur.
  var opened = self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
    function pathOf(u) {
      try { return new URL(u, self.location.origin).pathname; }
      catch (e) { return String(u || '').split('?')[0]; }
    }
    var targetPath = pathOf(target);
    for (var i = 0; i < clientList.length; i++) {
      var client = clientList[i];
      var cur = client.url || '';
      // Réutilise une fenêtre déjà ouverte sur la MÊME page (chemin identique),
      // ex. la console support ou la messagerie. On la NAVIGUE vers l'URL cible
      // (avec ses paramètres ?kind=call&from=… / ?kind=message&…) pour que la
      // page applique l'atterrissage — bouton « Rappeler », conversation ouverte,
      // etc. — au lieu de rester sur l'ancienne URL sans ces paramètres.
      if (pathOf(cur) === targetPath) {
        if (cur !== target && typeof client.navigate === 'function') {
          return client.navigate(target).then(function () { return client.focus(); });
        }
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  });

  event.waitUntil(
    opened.then(function () {
      // Navigation réussie : le landing mémorisé n'a plus lieu d'être rejoué.
      return clearLastLanding();
    }).catch(function () {
      // Ouverture impossible : on CONSERVE le landing mémorisé pour que
      // l'ouverture via le logo de la PWA redirige quand même vers la cible.
    }).then(function () {
      // Déduplication : au premier clic on ferme TOUTES les notifications actives
      // (message, appel, live…) — pas seulement celles du même `tag` — afin qu'une
      // seconde notification ne reste pas à l'écran et ne soit plus perçue comme
      // nouvelle après consultation de la première.
      return clearAppBadge().then(function () { return closeAllNotifications(); });
    })
  );
});

// Si l'utilisateur fait glisser / ferme la notification sans cliquer dessus, on
// purge quand même le badge du logo et les notifications restantes afin qu'aucun
// point résiduel ne persiste sur l'icône de la PWA.
self.addEventListener('notificationclose', function (event) {
  event.waitUntil(clearAppBadge().then(function () { return closeAllNotifications(); }));
});
