/* =========================================================================
 * Mangoo Tech — Avis & notes clients (boutiques + prestataires)
 * -------------------------------------------------------------------------
 * Module auto-porteur chargé par fiche.html (prestataire) et
 * fiche-boutique.html (boutique). Il affiche les avis réels publiés via
 * l'API /api/reviews et permet à un client connecté de noter (1 à 5 étoiles)
 * et de laisser un commentaire.
 *
 * Usage :
 *   MangooReviews.mount({
 *     vendorId: 'pro-...',
 *     containerId: 'reviews-section',      // élément recevant l'interface
 *     headerRatingId: 'vendor-rating',     // note dans l'en-tête (optionnel)
 *     headerReviewsId: 'vendor-reviews',   // « (N avis) » (optionnel)
 *     tabCountId: 'vendor-reviews-count'   // badge de compteur (optionnel)
 *   });
 * ========================================================================= */
(function (global) {
  'use strict';
  if (global.MangooReviews) return;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function token() {
    try { return localStorage.getItem('mgt_token') || ''; } catch (e) { return ''; }
  }
  function currentUser() {
    try {
      var u = JSON.parse(localStorage.getItem('mgt_user') || 'null');
      return u && typeof u === 'object' ? u : null;
    } catch (e) { return null; }
  }
  function authHeaders() {
    var h = { 'Content-Type': 'application/json' };
    var t = token();
    if (t) h['Authorization'] = 'Bearer ' + t;
    return h;
  }
  function starsHtml(n) {
    var out = '';
    for (var i = 1; i <= 5; i++) {
      out += '<span style="color:' + (i <= n ? 'rgb(var(--mgt-accent))' : 'rgb(var(--mgt-border))') + ';font-size:18px;line-height:1;">&#9733;</span>';
    }
    return out;
  }
  function timeAgo(iso) {
    if (!iso) return '';
    var t = Date.parse(iso);
    if (isNaN(t)) return '';
    var diff = Date.now() - t;
    if (diff < 60000) return 'À l\'instant';
    var mins = Math.floor(diff / 60000);
    if (mins < 60) return 'Il y a ' + mins + ' min';
    var h = Math.floor(mins / 60);
    if (h < 24) return 'Il y a ' + h + ' h';
    var d = Math.floor(h / 24);
    if (d < 30) return 'Il y a ' + d + ' jour' + (d > 1 ? 's' : '');
    var months = Math.floor(d / 30);
    if (months < 12) return 'Il y a ' + months + ' mois';
    var y = Math.floor(months / 12);
    return 'Il y a ' + y + ' an' + (y > 1 ? 's' : '');
  }

  function toast(msg) {
    var t = document.getElementById('mgt-reviews-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'mgt-reviews-toast';
      t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translate(-50%,16px);background:rgb(var(--mgt-foreground));color:rgb(var(--mgt-background));padding:12px 18px;border-radius:12px;font-size:14px;font-weight:600;font-family:var(--mgt-font-sans);z-index:9999;opacity:0;transition:all .25s ease;pointer-events:none;max-width:90vw;';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    requestAnimationFrame(function () { t.style.opacity = '1'; t.style.transform = 'translate(-50%,0)'; });
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.style.opacity = '0'; t.style.transform = 'translate(-50%,16px)'; }, 3400);
  }

  function mount(opts) {
    opts = opts || {};
    var vendorId = opts.vendorId;
    var container = document.getElementById(opts.containerId);
    if (!container || !vendorId) return;

    var headerRatingEl = document.getElementById(opts.headerRatingId);
    var headerReviewsEl = document.getElementById(opts.headerReviewsId);
    var tabCountEl = document.getElementById(opts.tabCountId);

    function setHeader(avg, count) {
      if (headerRatingEl && avg != null) headerRatingEl.textContent = String(avg);
      if (headerReviewsEl) headerReviewsEl.textContent = '(' + count + ' avis)';
      if (tabCountEl) tabCountEl.textContent = String(count);
    }

    function renderShell() {
      var user = currentUser();
      var formHtml;
      if (!token() || !user) {
        formHtml =
          '<div style="padding:16px;border:1px solid rgb(var(--mgt-border));border-radius:12px;background:rgb(var(--mgt-muted));display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">' +
            '<p style="margin:0;font-size:14px;color:rgb(var(--mgt-muted-foreground));">Connectez-vous pour noter ce professionnel et laisser un avis.</p>' +
            '<a href="/pages/auth.html" style="display:inline-flex;align-items:center;gap:6px;padding:10px 16px;border-radius:10px;font-size:14px;font-weight:600;text-decoration:none;background:rgb(var(--mgt-primary));color:rgb(var(--mgt-primary-foreground));">Se connecter</a>' +
          '</div>';
      } else {
        var displayName = user.fullName || user.name || user.enseigne || 'Client';
        formHtml =
          '<div id="mgt-review-form" style="padding:16px;border:1px solid rgb(var(--mgt-border));border-radius:12px;background:rgb(var(--mgt-card));box-shadow:var(--mgt-shadow-sm);">' +
            '<p style="margin:0 0 10px;font-size:13px;color:rgb(var(--mgt-muted-foreground));">Vous publiez en tant que <strong style="color:rgb(var(--mgt-foreground));">' + esc(displayName) + '</strong>.</p>' +
            '<div id="mgt-review-stars" style="display:flex;gap:4px;margin-bottom:10px;font-size:28px;cursor:pointer;user-select:none;">' +
              starsPickerHtml(0) +
            '</div>' +
            '<textarea id="mgt-review-comment" rows="3" placeholder="Partagez votre expérience…" style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid rgb(var(--mgt-input));border-radius:10px;font-size:14px;font-family:var(--mgt-font-sans);color:rgb(var(--mgt-foreground));background:rgb(var(--mgt-background));resize:vertical;"></textarea>' +
            '<div style="display:flex;justify-content:flex-end;margin-top:10px;">' +
              '<button id="mgt-review-submit" type="button" style="display:inline-flex;align-items:center;gap:6px;padding:10px 16px;border:none;border-radius:10px;font-size:14px;font-weight:600;cursor:pointer;background:rgb(var(--mgt-accent));color:rgb(var(--mgt-accent-foreground));">Publier mon avis</button>' +
            '</div>' +
          '</div>';
      }

      container.innerHTML =
        '<h2 style="font-size:20px;font-weight:700;color:rgb(var(--mgt-foreground));margin:0 0 16px;">Avis clients</h2>' +
        '<div style="display:flex;flex-direction:column;gap:16px;">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:16px;border:1px solid rgb(var(--mgt-border));border-radius:12px;background:rgb(var(--mgt-card));box-shadow:var(--mgt-shadow-sm);">' +
            '<div style="display:flex;align-items:center;gap:14px;">' +
              '<span id="mgt-review-score" style="font-size:36px;font-weight:800;line-height:1;color:rgb(var(--mgt-foreground));">—</span>' +
              '<div>' +
                '<div id="mgt-review-stars-summary" style="display:flex;gap:2px;">' + starsHtml(0) + '</div>' +
                '<div id="mgt-review-count-label" style="font-size:13px;color:rgb(var(--mgt-muted-foreground));margin-top:4px;">0 avis</div>' +
              '</div>' +
            '</div>' +
          '</div>' +
          formHtml +
          '<div id="mgt-review-list" style="display:flex;flex-direction:column;gap:12px;"></div>' +
        '</div>';

      wireForm();
    }

    function starsPickerHtml(selected) {
      var out = '';
      for (var i = 1; i <= 5; i++) {
        out += '<span data-star="' + i + '" style="color:' + (i <= selected ? 'rgb(var(--mgt-accent))' : 'rgb(var(--mgt-border))') + ';transition:color .12s ease;">&#9733;</span>';
      }
      return out;
    }

    function wireForm() {
      var starsEl = document.getElementById('mgt-review-stars');
      var commentEl = document.getElementById('mgt-review-comment');
      var submitBtn = document.getElementById('mgt-review-submit');
      if (!starsEl || !commentEl || !submitBtn) return;

      var selected = 0;
      function paint() {
        var nodes = starsEl.querySelectorAll('[data-star]');
        for (var i = 0; i < nodes.length; i++) {
          var v = Number(nodes[i].getAttribute('data-star'));
          nodes[i].style.color = (v <= selected) ? 'rgb(var(--mgt-accent))' : 'rgb(var(--mgt-border))';
        }
      }
      starsEl.addEventListener('click', function (e) {
        var t = e.target && e.target.getAttribute ? e.target : null;
        if (!t || !t.getAttribute('data-star')) return;
        selected = Number(t.getAttribute('data-star'));
        paint();
      });

      submitBtn.addEventListener('click', function () {
        var comment = commentEl.value.trim();
        if (selected < 1) { toast('Choisissez une note de 1 à 5 étoiles.'); return; }
        if (comment.length < 2) { toast('Rédigez un commentaire (2 caractères minimum).'); return; }
        submitBtn.disabled = true;
        submitBtn.style.opacity = '0.6';
        fetch('/api/reviews', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ vendorId: vendorId, rating: selected, comment: comment })
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d && d.ok) {
              selected = 0;
              commentEl.value = '';
              paint();
              setHeader(d.average, d.count);
              updateSummary(d.average, d.count);
              loadList();
              toast('Merci ! Votre avis a été publié.');
            } else {
              toast((d && d.error) ? d.error : 'Impossible de publier l\'avis.');
            }
          })
          .catch(function () { toast('Réseau indisponible. Réessayez.'); })
          .then(function () { submitBtn.disabled = false; submitBtn.style.opacity = ''; });
      });
    }

    function updateSummary(avg, count) {
      var scoreEl = document.getElementById('mgt-review-score');
      var starsSummary = document.getElementById('mgt-review-stars-summary');
      var countLabel = document.getElementById('mgt-review-count-label');
      if (scoreEl) scoreEl.textContent = avg != null ? String(avg) : '—';
      if (starsSummary) starsSummary.innerHTML = starsHtml(avg != null ? Math.round(avg) : 0);
      if (countLabel) countLabel.textContent = count + ' avis';
    }

    function renderList(list) {
      var listEl = document.getElementById('mgt-review-list');
      if (!listEl) return;
      listEl.innerHTML = '';
      if (!list || !list.length) {
        listEl.innerHTML =
          '<div style="padding:28px 16px;text-align:center;border:1px dashed rgb(var(--mgt-border));border-radius:12px;color:rgb(var(--mgt-muted-foreground));">' +
            '<p style="margin:0;font-size:14px;">Aucun avis publié pour le moment. Soyez le premier à donner votre avis.</p>' +
          '</div>';
        return;
      }
      list.forEach(function (r) {
        var replyHtml = r.reply
          ? '<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:rgb(var(--mgt-primary-50));border:1px solid rgb(var(--mgt-primary-100));">' +
              '<div style="font-size:12px;font-weight:700;color:rgb(var(--mgt-primary-700));margin-bottom:2px;">Réponse du professionnel</div>' +
              '<div style="font-size:14px;color:rgb(var(--mgt-foreground));">' + esc(r.reply) + '</div>' +
            '</div>'
          : '';
        listEl.innerHTML +=
          '<div style="padding:14px;border:1px solid rgb(var(--mgt-border));border-radius:12px;background:rgb(var(--mgt-card));">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
              '<div style="display:flex;align-items:center;gap:8px;">' +
                '<span style="font-size:14px;font-weight:700;color:rgb(var(--mgt-foreground));">' + esc(r.authorName) + '</span>' +
                '<span style="font-size:15px;">' + starsHtml(r.rating) + '</span>' +
              '</div>' +
              '<span style="font-size:12px;color:rgb(var(--mgt-muted-foreground));">' + esc(timeAgo(r.createdAt)) + '</span>' +
            '</div>' +
            '<p style="margin:10px 0 0;font-size:14px;color:rgb(var(--mgt-foreground));">' + esc(r.comment) + '</p>' +
            replyHtml +
          '</div>';
      });
    }

    function loadList() {
      fetch('/api/reviews?vendor=' + encodeURIComponent(vendorId), { headers: { 'Accept': 'application/json' }, cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d || d.ok === false) return;
          setHeader(d.average, d.count || 0);
          updateSummary(d.average, d.count || 0);
          renderList(d.reviews || []);
        })
        .catch(function () {});
    }

    renderShell();
    loadList();
  }

  global.MangooReviews = { mount: mount };
})(window);
