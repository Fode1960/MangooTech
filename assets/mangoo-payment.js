/**
 * MangooPayment — Interface de paiement mobile money (Mangoo Pay+)
 * ------------------------------------------------------------
 * Module réutilisable branché sur le backend `server.cjs` :
 *   GET  /api/payment/operators   (liste des opérateurs + frais + disponibilité)
 *   GET  /api/payment/methods     (méthodes + devise)
 *   POST /api/payment/mobile-money/initiate
 *   POST /api/payment/mobile-money/confirm
 *
 * Flux : choix de l'opérateur, puis numéro (et OTP pour les opérateurs
 * historiques). En mode démo (aucune clé marchande), le paiement est simulé :
 * aucun débit réel n'est effectué. En mode live, les opérateurs réellement
 * configurés proposent une redirection vers leur page de paiement.
 *
 * Expose :
 *   MangooPayment.getOperators()            -> Promise<operateurs>
 *   MangooPayment.getMethods()              -> Promise<méthodes>
 *   MangooPayment.collect({ amount, title, subtitle, kind }) -> Promise<{operator, phone, otp}>
 *   MangooPayment.token()                   -> jeton de session courant
 *   MangooPayment.authHeaders()             -> en-têtes d'authentification
 *   MangooPayment.feeFor(operator, amount)  -> montant des frais
 */
(function (global) {
  'use strict';

  var BASE = '/api/payment';

  var OPERATOR_COLORS = {
    orange: { bg: '255 243 224', fg: '209 78 0', dot: '#f97316' },
    wave: { bg: '239 246 255', fg: '29 78 216', dot: '#3b82f6' },
    mtn: { bg: '254 252 232', fg: '161 98 7', dot: '#eab308' },
    moov: { bg: '238 242 255', fg: '67 56 202', dot: '#6366f1' },
    free: { bg: '240 253 250', fg: '13 148 136', dot: '#14b8a6' }
  };

  function token() {
    try { return localStorage.getItem('mgt_token') || ''; } catch (e) { return ''; }
  }

  function authHeaders(extra) {
    var h = Object.assign({ 'Content-Type': 'application/json' }, extra || {});
    var t = token();
    if (t) h['Authorization'] = 'Bearer ' + t;
    return h;
  }

  function getJSON(url, opts) {
    return fetch(url, Object.assign({ cache: 'no-store' }, opts || {}))
      .then(function (r) { return r.json(); })
      .catch(function () { return { ok: false, error: 'Réseau indisponible.' }; });
  }

  function getOperators() {
    return getJSON(BASE + '/operators', { headers: authHeaders() }).then(function (d) {
      return (d && d.ok && Array.isArray(d.operators)) ? d.operators : [];
    });
  }

  function getMethods() {
    return getJSON(BASE + '/methods', { headers: authHeaders() }).then(function (d) {
      return (d && d.ok && Array.isArray(d.methods)) ? d.methods : [];
    });
  }

  function feeFor(operator, amount) {
    var fee = operator && (typeof operator.fee === 'number' ? operator.fee : 0);
    return Math.round((Number(amount) || 0) * fee);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmt(n) {
    return Number(n || 0).toLocaleString('fr-FR').replace(/[\u202f\u00a0]/g, ' ');
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'style' && typeof attrs[k] === 'object') {
          Object.keys(attrs[k]).forEach(function (p) { node.style[p] = attrs[k][p]; });
        } else if (k === 'dataset') {
          Object.keys(attrs[k]).forEach(function (p) { node.setAttribute('data-' + p, attrs[k][p]); });
        } else {
          node.setAttribute(k, attrs[k]);
        }
      });
    }
    if (children != null) {
      if (typeof children === 'string') node.innerHTML = children;
      else if (Array.isArray(children)) children.forEach(function (c) { if (c) node.appendChild(c); });
      else node.appendChild(children);
    }
    return node;
  }

  function baseStyle() {
    return {
      position: 'fixed', inset: '0', background: 'rgba(15,23,42,.55)',
      // Au-dessus des modales de la fiche (artisan/booking en z-index 9990)
      // pour que le tunnel de paiement s'ouvre toujours au premier plan.
      zIndex: '10000', display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: '20px', fontFamily: 'var(--mgt-font-sans)'
    };
  }

  function cardStyle() {
    return {
      background: 'rgb(var(--mgt-card))', border: '1px solid rgb(var(--mgt-border))',
      borderRadius: '16px', width: '100%', maxWidth: '440px', maxHeight: '92vh',
      overflowY: 'auto', boxShadow: 'var(--mgt-shadow-lg)', padding: '22px'
    };
  }

  function labelStyle() {
    return { display: 'block', fontSize: '12px', fontWeight: '600', color: 'rgb(var(--mgt-muted-foreground))', marginBottom: '6px' };
  }

  function inputStyle() {
    return {
      width: '100%', height: '46px', padding: '0 14px', border: '1px solid rgb(var(--mgt-input))',
      borderRadius: '10px', background: 'rgb(var(--mgt-background))', color: 'rgb(var(--mgt-foreground))',
      fontSize: '15px', outline: 'none', boxSizing: 'border-box'
    };
  }

  function primaryBtn(text) {
    return el('button', { type: 'button', style: {
      flex: '1', height: '46px', border: 'none', borderRadius: '10px',
      background: 'rgb(var(--mgt-primary))', color: '#fff', fontSize: '14px', fontWeight: '600',
      cursor: 'pointer'
    } }, text);
  }

  function secondaryBtn(text) {
    return el('button', { type: 'button', style: {
      flex: '1', height: '46px', border: '1px solid rgb(var(--mgt-border))', borderRadius: '10px',
      background: 'transparent', color: 'rgb(var(--mgt-foreground))', fontSize: '14px', fontWeight: '600',
      cursor: 'pointer'
    } }, text);
  }

  function operatorCard(op, selected) {
    var c = OPERATOR_COLORS[op.id] || { bg: '248 250 252', fg: '100 116 139', dot: '#94a3b8' };
    var isSelected = selected === op.id;
    var card = el('div', {
      role: 'button', tabindex: '0', dataset: { op: op.id },
      style: {
        display: 'flex', alignItems: 'center', gap: '12px', padding: '12px', borderRadius: '10px',
        border: isSelected ? '2px solid rgb(var(--mgt-primary))' : '1px solid rgb(var(--mgt-border))',
        cursor: 'pointer', transition: 'all .15s ease',
        background: isSelected ? 'rgb(var(--mgt-primary-50))' : 'rgb(var(--mgt-background))'
      }
    });

    var dot = el('span', { style: { width: '38px', height: '38px', borderRadius: '10px', flexShrink: '0', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgb(' + c.bg + ')', color: 'rgb(' + c.fg + ')', fontWeight: '700', fontSize: '13px' } }, op.code || 'MM');

    var info = el('div', { style: { flex: '1', minWidth: '0' } });
    info.appendChild(el('p', { style: { margin: '0', fontSize: '14px', fontWeight: '600', color: 'rgb(var(--mgt-foreground))' } }, esc(op.label || op.id)));
    var feeText = op.feeLabel ? (op.feeLabel + ' de frais') : 'frais variables';
    info.appendChild(el('p', { style: { margin: '2px 0 0', fontSize: '12px', color: 'rgb(var(--mgt-muted-foreground))' } }, feeText));

    card.appendChild(dot);
    card.appendChild(info);

    var modeBadge = op.mode === 'live'
      ? el('span', { style: { padding: '2px 8px', borderRadius: '9999px', fontSize: '10px', fontWeight: '700', background: 'rgb(var(--mgt-success)/0.18)', color: 'rgb(var(--mgt-primary-700))' } }, 'LIVE')
      : el('span', { style: { padding: '2px 8px', borderRadius: '9999px', fontSize: '10px', fontWeight: '700', background: 'rgb(var(--mgt-warning)/0.18)', color: 'rgb(var(--mgt-accent-700))' } }, 'TEST');
    card.appendChild(modeBadge);

    var radio = el('span', { style: {
      width: '18px', height: '18px', borderRadius: '50%', flexShrink: '0', border: isSelected ? '5px solid rgb(var(--mgt-primary))' : '2px solid rgb(var(--mgt-border))', boxSizing: 'border-box'
    } });
    card.appendChild(radio);
    return card;
  }

  /**
   * Ouvre la modale 3 étapes et résout { operator, phone, otp } une fois
   * l'OTP saisi. L'appelant garde la main sur l'endpoint final (topup, publish…).
   */
  function collect(opts) {
    opts = opts || {};
    var amount = Math.round(Number(opts.amount) || 0);
    var title = opts.title || 'Paiement';
    var subtitle = opts.subtitle || '';

    return new Promise(function (resolve, reject) {
      getOperators().then(function (operators) {
        // En mode démo (aucune clé marchande), tous les opérateurs sont
        // proposés et le paiement est simulé. En live, seuls les opérateurs
        // réellement configurés le sont ; sans passerelle, on retombe sur la
        // liste de démonstration pour ne jamais bloquer le tunnel.
        var mobileOperators = operators.filter(function (o) { return o; });
        if (!mobileOperators.length) mobileOperators = seedFallbackOperators();

        var state = { operator: mobileOperators[0] && mobileOperators[0].id, phone: '', otp: '' };
        var overlay = el('div', { style: baseStyle() });
        var card = el('div', { style: cardStyle() });

        // ---- Header ----
        var header = el('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '14px' } });
        var titleBlock = el('div', { style: { flex: '1', minWidth: '0' } });
        titleBlock.appendChild(el('h3', { style: { margin: '0', fontSize: '16px', fontWeight: '600', color: 'rgb(var(--mgt-foreground))' } }, esc(title)));
        if (subtitle) titleBlock.appendChild(el('p', { style: { margin: '2px 0 0', fontSize: '12px', color: 'rgb(var(--mgt-muted-foreground))' } }, esc(subtitle)));
        if (amount > 0) titleBlock.appendChild(el('p', { style: { margin: '6px 0 0', fontSize: '20px', fontWeight: '700', color: 'rgb(var(--mgt-primary))' } }, fmt(amount) + ' FCFA'));
        var closeBtn = el('button', { type: 'button', style: { background: 'none', border: 'none', color: 'rgb(var(--mgt-muted-foreground))', fontSize: '22px', cursor: 'pointer', lineHeight: '1' } }, '&times;');
        header.appendChild(titleBlock);
        header.appendChild(closeBtn);
        card.appendChild(header);

        // ---- Step indicator ----
        var steps = ['Opérateur', 'Numéro', 'Validation'];
        var stepBar = el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '18px' } });
        card.appendChild(stepBar);

        function renderSteps(current) {
          stepBar.innerHTML = '';
          steps.forEach(function (s, i) {
            var idx = i + 1;
            var dot = el('span', { style: {
              width: '24px', height: '24px', borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              fontSize: '11px', fontWeight: '700', flexShrink: '0',
              background: idx < current ? 'rgb(var(--mgt-primary))' : (idx === current ? 'rgb(var(--mgt-primary))' : 'rgb(var(--mgt-border))'),
              color: idx <= current ? '#fff' : 'rgb(var(--mgt-muted-foreground))'
            } }, idx < current ? '✓' : String(idx));
            var label = el('span', { style: { fontSize: '11px', fontWeight: idx === current ? '600' : '400', color: idx === current ? 'rgb(var(--mgt-foreground))' : 'rgb(var(--mgt-muted-foreground))', whiteSpace: 'nowrap' } }, s);
            var seg = el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } });
            seg.appendChild(dot);
            seg.appendChild(label);
            stepBar.appendChild(seg);
            if (i < steps.length - 1) {
              var line = el('span', { style: { flex: '1', height: '2px', background: idx < current ? 'rgb(var(--mgt-primary))' : 'rgb(var(--mgt-border))', borderRadius: '1px' } });
              stepBar.appendChild(line);
            }
          });
        }

        // ---- Body container ----
        var body = el('div', { style: { minHeight: '200px' } });
        card.appendChild(body);

        // ---- Footer ----
        var footer = el('div', { style: { display: 'flex', gap: '10px', marginTop: '18px' } });
        card.appendChild(footer);

        var errEl = el('p', { style: { fontSize: '12px', color: 'rgb(var(--mgt-error))', minHeight: '16px', margin: '0 0 8px' } });

        function close() {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          document.removeEventListener('keydown', onKey);
          if (typeof opts.onCancel === 'function') opts.onCancel();
        }
        function onKey(e) { if (e.key === 'Escape') close(); }
        document.addEventListener('keydown', onKey);
        closeBtn.onclick = close;
        overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });

        function clearFooter() { footer.innerHTML = ''; }
        function clearBody() { body.innerHTML = ''; }

        function selectedOperator() {
          for (var i = 0; i < mobileOperators.length; i++) if (mobileOperators[i].id === state.operator) return mobileOperators[i];
          return mobileOperators[0];
        }

        // Un opérateur en mode « live » (Wave, Orange Money) se règle par une
        // redirection vers sa page hébergée, et non par la modale OTP.
        function isRedirectOperator(op) {
          return !!op && op.mode === 'live';
        }

        function beginRedirect(op) {
          var returnUrl = location.href.split('#')[0];
          returnUrl += (returnUrl.indexOf('?') >= 0 ? '&' : '?') + 'mgt_checkout=1';
          close();
          var isOrder = !!(opts.order && typeof opts.order === 'object');
          // Règlement d'une commande déjà enregistrée (« à régler » à la remise) :
          // le serveur ne crée aucune commande, il solde celle qui existe.
          // Mobile Money uniquement, jamais d'espèces.
          var payOrder = (opts.payOrder && typeof opts.payOrder === 'object') ? opts.payOrder : null;
          var endpoint = payOrder ? '/api/boutique/order/pay' : (isOrder ? '/api/boutique/order' : (BASE + '/checkout/session'));
          var payload = payOrder
            ? {
                orderId: String(payOrder.orderId || ''),
                orderNo: String(payOrder.orderNo || ''),
                operator: op.id,
                phone: String(payOrder.phone || state.phone || ''),
                returnUrl: returnUrl
              }
            : isOrder
            ? Object.assign({}, opts.order, { operator: op.id, amount: amount, returnUrl: returnUrl })
            : {
                operator: op.id,
                amount: amount,
                kind: opts.kind || 'mobile-money-payment',
                reference: opts.reference || '',
                description: opts.subtitle || '',
                meta: opts.meta || {},
                returnUrl: returnUrl
              };
          fetch(endpoint, {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify(payload)
          }).then(function (r) { return r.json(); })
            .then(function (d) {
              if (d && d.ok && d.checkoutUrl) {
                try {
                  sessionStorage.setItem('mgt_pending_txn', d.transactionId);
                  if (payOrder) {
                    sessionStorage.setItem('mgt_pending_order', JSON.stringify({
                      orderNo: d.orderNo || String(payOrder.orderNo || ''),
                      orderId: String(payOrder.orderId || ''),
                      transactionId: d.transactionId || '',
                      total: Number(d.total || amount || 0),
                      payOnly: true,
                      operatorLabel: String(op && op.label || 'Mobile money')
                    }));
                  } else if (isOrder) {
                    var soItems = (opts.order.items || []).map(function (it) {
                      return { productId: String(it && it.productId || ''), name: String(it && it.name || 'Article'), price: Number(it && it.price || 0), qty: Number(it && it.qty || 1) };
                    });
                    var soSubtotal = soItems.reduce(function (s, it) { return s + it.price * it.qty; }, 0);
                    sessionStorage.setItem('mgt_pending_order', JSON.stringify({
                      orderNo: d.orderNo || '',
                      orderId: d.orderId || '',
                      transactionId: d.transactionId || '',
                      items: soItems,
                      subtotal: soSubtotal,
                      deliveryFee: Number(opts.order.deliveryFee || 0),
                      total: Number(amount || 0),
                      fulfillment: String(opts.order.fulfillment || 'retrait'),
                      paymentTiming: String(opts.order.paymentTiming || 'maintenant'),
                      vendorId: String(opts.order.vendorId || ''),
                      vendorName: String(opts.order.vendorName || ''),
                      address: String(opts.order.address || ''),
                      operatorLabel: String(op && op.label || 'Mobile money')
                    }));
                  }
                } catch (e) {}
                window.location.href = d.checkoutUrl;
              } else {
                reject(new Error((d && d.error) || 'Paiement indisponible.'));
              }
            }).catch(function (e) {
            reject(e);
          });
        }

        // Règlement démo (aucune redirection) d'une commande immédiate : poste
        // l'ordre au serveur, qui le crée et le solde en mode démo, puis résout
        // avec le détail de commande pour que l'appelant puisse confirmer.
        function settleOrderDemo(op) {
          var payload = Object.assign({}, opts.order, { operator: op.id, phone: state.phone });
          fetch('/api/boutique/order', {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify(payload)
          }).then(function (r) { return r.json(); })
            .then(function (d) {
              if (!d || !d.ok) { reject(new Error((d && d.error) || 'Paiement indisponible.')); return; }
              resolve({
                operator: op.id,
                operatorLabel: op.label || 'Mobile money',
                phone: state.phone,
                orderId: d.orderId || '',
                orderNo: d.orderNo || '',
                total: (typeof d.total === 'number' ? d.total : amount),
                subtotal: (typeof d.subtotal === 'number' ? d.subtotal : 0),
                deliveryFee: (typeof d.deliveryFee === 'number' ? d.deliveryFee : 0),
                status: d.status || 'payee',
                paymentTiming: d.paymentTiming || opts.order.paymentTiming || 'maintenant',
                items: opts.order.items || [],
                fulfillment: opts.order.fulfillment || 'retrait',
                address: opts.order.address || ''
              });
            }).catch(function (e) { reject(e); });
        }

        function feeSummary() {
          var op = selectedOperator();
          var fee = feeFor(op, amount);
          var line = el('div', { style: { display: 'flex', justifyContent: 'space-between', padding: '8px 0', fontSize: '13px' } });
          line.appendChild(el('span', { style: { color: 'rgb(var(--mgt-muted-foreground))' } }, 'Frais ' + (op && op.label ? op.label : '')));
          line.appendChild(el('span', { style: { color: 'rgb(var(--mgt-foreground))', fontWeight: '600' } }, fmt(fee) + ' FCFA'));
          var total = amount + fee;
          var totalLine = el('div', { style: { display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid rgb(var(--mgt-border))', fontSize: '14px' } });
          totalLine.appendChild(el('span', { style: { fontWeight: '600', color: 'rgb(var(--mgt-foreground))' } }, 'Total'));
          totalLine.appendChild(el('span', { style: { fontWeight: '700', color: 'rgb(var(--mgt-primary))' } }, fmt(total) + ' FCFA'));
          return el('div', { style: { marginTop: '12px' } }, [line, totalLine]);
        }

        // ---- Step 1 : opérateur ----
        function renderStep1() {
          clearBody();
          renderSteps(1);
          body.appendChild(el('p', { style: { margin: '0 0 12px', fontSize: '13px', color: 'rgb(var(--mgt-muted-foreground))' } }, 'Choisissez votre opérateur mobile money :'));
          var grid = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
          mobileOperators.forEach(function (op) {
            var c = operatorCard(op, state.operator);
            c.addEventListener('click', function () {
              state.operator = op.id;
              renderStep1();
            });
            grid.appendChild(c);
          });
          body.appendChild(grid);

          if (mobileOperators.some(function (o) { return o && o.mode !== 'live'; })) {
            body.appendChild(el('p', { style: { margin: '12px 0 0', fontSize: '11px', color: 'rgb(var(--mgt-accent-700))', background: 'rgb(var(--mgt-warning)/0.12)', padding: '8px 10px', borderRadius: '8px' } }, 'Mode démonstration : aucune clé API fournie, le paiement est simulé.'));
          }

          clearFooter();
          var back = secondaryBtn('Annuler');
          back.onclick = close;
          var next = primaryBtn('Continuer');
          next.onclick = function () {
            var op = selectedOperator();
            if (isRedirectOperator(op)) { beginRedirect(op); return; }
            renderStep2();
          };
          footer.appendChild(back);
          footer.appendChild(next);
        }

        // ---- Step 2 : numéro ----
        function renderStep2() {
          clearBody();
          renderSteps(2);
          var op = selectedOperator();
          var lbl = el('label', { style: labelStyle() }, 'Numéro ' + (op ? op.label : 'mobile money'));
          var phoneInput = el('input', { type: 'tel', inputmode: 'tel', placeholder: '+221 77 000 00 00', style: inputStyle() });
          if (state.phone) phoneInput.value = state.phone;
          phoneInput.style.marginBottom = '8px';
          body.appendChild(lbl);
          body.appendChild(phoneInput);
          body.appendChild(errEl);
          if (amount > 0) body.appendChild(feeSummary());

          clearFooter();
          var back = secondaryBtn('Retour');
          back.onclick = renderStep1;
          var next = primaryBtn('Continuer');
          next.onclick = function () {
            var p = phoneInput.value.trim().replace(/[^\d+]/g, '');
            if (!p || p.length < 8) { errEl.textContent = 'Veuillez saisir un numéro valide.'; phoneInput.focus(); return; }
            errEl.textContent = '';
            state.phone = p;
            renderStep3();
          };
          footer.appendChild(back);
          footer.appendChild(next);
          setTimeout(function () { phoneInput.focus(); }, 50);
        }

        // ---- Step 3 : OTP ----
        function renderStep3() {
          clearBody();
          renderSteps(3);
          var op = selectedOperator();
          body.appendChild(el('p', { style: { margin: '0 0 12px', fontSize: '13px', color: 'rgb(var(--mgt-muted-foreground))' } }, 'Un code de confirmation a été envoyé au ' + esc(state.phone) + '. Saisissez-le pour valider le débit.'));

          var otpLbl = el('label', { style: labelStyle() }, 'Code OTP');
          var otpInput = el('input', { type: 'text', inputmode: 'numeric', maxlength: '6', placeholder: '••••••', autocomplete: 'one-time-code', style: inputStyle() });
          otpInput.style.textAlign = 'center';
          otpInput.style.letterSpacing = '8px';
          otpInput.style.fontSize = '18px';
          body.appendChild(otpLbl);
          body.appendChild(otpInput);
          body.appendChild(errEl);

          var hint = (op && op.mode !== 'live')
            ? 'Mode test : saisissez un code quelconque (sauf 0000 qui simule un refus).'
            : 'Validez la demande sur votre téléphone (USSD / push).';
          body.appendChild(el('p', { style: { margin: '4px 0 0', fontSize: '11px', color: 'rgb(var(--mgt-muted-foreground))' } }, hint));

          clearFooter();
          var back = secondaryBtn('Retour');
          back.onclick = renderStep2;
          var confirm = primaryBtn('Confirmer');
          confirm.onclick = function () {
            var code = otpInput.value.replace(/\s+/g, '');
            if (!code || code.length < 4) { errEl.textContent = 'Saisissez le code reçu.'; otpInput.focus(); return; }
            errEl.textContent = '';
            state.otp = code;
            var op = selectedOperator();
            close();
            // Commande immédiate en mode démo : on crée/sole la commande côté
            // serveur (pas de redirection), puis on résout avec son détail.
            if (opts.order && typeof opts.order === 'object' && !isRedirectOperator(op)) {
              settleOrderDemo(op);
              return;
            }
            resolve({ operator: state.operator, phone: state.phone, otp: state.otp });
          };
          otpInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') confirm.click(); });
          footer.appendChild(back);
          footer.appendChild(confirm);
          setTimeout(function () { otpInput.focus(); }, 50);
        }

        overlay.appendChild(card);
        document.body.appendChild(overlay);
        renderStep1();
      });
    });
  }

  function toast(msg) {
    try {
      var t = document.createElement('div');
      t.textContent = msg;
      t.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:rgb(15,23,42);color:#fff;padding:12px 18px;border-radius:10px;font-size:14px;font-weight:600;z-index:99999;box-shadow:0 8px 30px rgba(0,0,0,.25);font-family:var(--mgt-font-sans);';
      document.body.appendChild(t);
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 4000);
    } catch (e) {}
  }

  // Injecte l'animation de rotation du spinner une seule fois.
  function ensureSpinnerKeyframes() {
    try {
      if (document.getElementById('mgt-spin-keyframes')) return;
      var s = document.createElement('style');
      s.id = 'mgt-spin-keyframes';
      s.textContent = '@keyframes mgt-spin { to { transform: rotate(360deg); } }';
      document.head.appendChild(s);
    } catch (e) {}
  }

  // Récap visuel « en attente de confirmation » affiché pendant le polling du
  // retour live (remplace le simple toast). Se ferme à la confirmation, reste
  // affiché (avec note mise à jour) en cas de timeout, et reste fermable.
  function showPendingRecap(orderInfo) {
    try {
      ensureSpinnerKeyframes();
      var overlay = el('div', { style: baseStyle() });
      overlay.style.zIndex = '9600';
      var card = el('div', { style: cardStyle() });
      card.style.maxWidth = '400px';

      var spinner = el('div', { style: {
        width: '44px', height: '44px', margin: '0 auto 16px', borderRadius: '50%',
        border: '4px solid rgb(var(--mgt-muted))', borderTopColor: 'rgb(var(--mgt-primary))',
        animation: 'mgt-spin 0.8s linear infinite'
      } });
      card.appendChild(spinner);

      var title = el('h3', { style: { margin: '0 0 6px', fontSize: '16px', fontWeight: '700', textAlign: 'center', color: 'rgb(var(--mgt-foreground))' } }, 'Vérification du paiement…');
      card.appendChild(title);

      var note = el('p', { style: { margin: '0 0 16px', fontSize: '13px', textAlign: 'center', color: 'rgb(var(--mgt-muted-foreground))' } }, 'Nous confirmons votre paiement auprès de l\'opérateur.');
      card.appendChild(note);

      var hasDetail = orderInfo && (orderInfo.orderNo || typeof orderInfo.total === 'number' || orderInfo.operatorLabel);
      if (hasDetail) {
        var box = el('div', { style: { background: 'rgb(var(--mgt-muted))', borderRadius: '10px', padding: '12px 14px', marginBottom: '16px' } });
        function row(label, value, strong) {
          var r = el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '4px 0' } });
          r.appendChild(el('span', { style: { fontSize: '12px', color: 'rgb(var(--mgt-muted-foreground))' } }, label));
          r.appendChild(el('span', { style: { fontSize: '13px', fontWeight: strong ? '700' : '600', color: strong ? 'rgb(var(--mgt-primary))' : 'rgb(var(--mgt-foreground))', textAlign: 'right' } }, value));
          return r;
        }
        if (orderInfo.orderNo) box.appendChild(row('Commande', String(orderInfo.orderNo), false));
        if (typeof orderInfo.total === 'number') box.appendChild(row('Montant', fmt(orderInfo.total) + ' FCFA', true));
        if (orderInfo.operatorLabel) box.appendChild(row('Opérateur', String(orderInfo.operatorLabel), false));
        card.appendChild(box);
      }

      var closeBtn = el('button', { type: 'button', style: {
        width: '100%', height: '44px', border: '1px solid rgb(var(--mgt-border))', borderRadius: '10px',
        background: 'transparent', color: 'rgb(var(--mgt-muted-foreground))', fontSize: '14px', fontWeight: '600', cursor: 'pointer'
      } }, 'Fermer');
      card.appendChild(closeBtn);

      overlay.appendChild(card);
      document.body.appendChild(overlay);

      var closed = false;
      function close() {
        if (closed) return;
        closed = true;
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      }
      closeBtn.onclick = close;

      return { close: close, note: note, title: title };
    } catch (e) { return null; }
  }

  // Après redirection, interroge le statut, affiche le récap d'attente, puis
  // confirme (ou bascule en note d'attente) selon le résultat du polling.
  function pollCheckout(txnId) {
    var orderInfo = null;
    try { orderInfo = JSON.parse(sessionStorage.getItem('mgt_pending_order') || 'null'); } catch (e) {}
    var recap = showPendingRecap(orderInfo);
    var attempts = 0;
    var MAX = 6;

    function step() {
      fetch(BASE + '/checkout/status?txn=' + encodeURIComponent(txnId), { headers: authHeaders(), cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.completed) {
            if (recap && recap.close) recap.close();
            if (orderInfo && orderInfo.orderNo) {
              try { sessionStorage.setItem('mgt_pending_confirmed', '1'); } catch (e) {}
              try { document.dispatchEvent(new CustomEvent('mgt:checkout:success', { detail: orderInfo })); } catch (e) {}
            } else {
              toast('Paiement confirmé. Merci !');
            }
            return;
          }
          attempts++;
          if (attempts < MAX) {
            setTimeout(step, 2000);
          } else {
            if (recap) {
              if (recap.title) recap.title.textContent = 'Paiement en attente de confirmation';
              if (recap.note) recap.note.textContent = 'Votre paiement est encore en cours de validation. Vous serez notifié dès qu\'il sera confirmé.';
            }
            toast('Paiement en attente de confirmation.');
          }
        })
        .catch(function () {
          if (recap && recap.note) recap.note.textContent = 'Impossible de vérifier le paiement pour le moment. Réessayez plus tard.';
          toast('Impossible de vérifier le paiement.');
        });
    }
    step();
  }

  function handleCheckoutReturn() {
    try {
      if (location.search.indexOf('mgt_checkout') < 0) return;
      var txnId = sessionStorage.getItem('mgt_pending_txn');
      if (!txnId) return;
      sessionStorage.removeItem('mgt_pending_txn');
      pollCheckout(txnId);
    } catch (e) {}
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', handleCheckoutReturn);
    else handleCheckoutReturn();
  }

  // Liste de secours utilisée uniquement si /api/payment/operators ne renvoie
  // aucun opérateur (par ex. backend indisponible) : elle maintient le tunnel
  // de démonstration ouvert, sans jamais débiter de somme réelle.
  function seedFallbackOperators() {
    return [
      { id: 'orange', label: 'Orange Money', code: 'OM', fee: 0.01, feeLabel: '1 %', mode: 'sandbox' },
      { id: 'wave', label: 'Wave', code: 'WAVE', fee: 0.01, feeLabel: '1 %', mode: 'sandbox' },
      { id: 'mtn', label: 'MTN Mobile Money', code: 'MOMO', fee: 0.015, feeLabel: '1,5 %', mode: 'sandbox' },
      { id: 'moov', label: 'Moov Money', code: 'MOOV', fee: 0.015, feeLabel: '1,5 %', mode: 'sandbox' },
      { id: 'free', label: 'Free Mobile Sénégal', code: 'FREE', fee: 0.01, feeLabel: '1 %', mode: 'sandbox' }
    ];
  }

  global.MangooPayment = {
    getOperators: getOperators,
    getMethods: getMethods,
    collect: collect,
    token: token,
    authHeaders: authHeaders,
    feeFor: feeFor,
    fmt: fmt
  };
})(typeof window !== 'undefined' ? window : this);
