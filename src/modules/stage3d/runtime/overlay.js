/* Capa HTML encima del 3D: tarjetas, etiquetas, números, sellos y marcas.
 *
 * - Pieza en un lugar de tipo "surface" (pizarra, pantalla): el HTML se pega a ese rectángulo 3D
 *   con una homografía (matrix3d). Se mueve con la cámara como si estuviera dibujado ahí, pero el
 *   texto lo rasteriza el navegador: siempre nítido.
 * - Pieza en un lugar del piso / flotante: tarjeta en pantalla sobre el punto proyectado, con
 *   línea guía hasta él.
 * - Sellos: en pantalla, arriba al centro. Marcas ✓/✗: esquina de la pieza.
 */
(function () {
  'use strict';
  var S3D = window.S3D;
  var M = S3D.math;
  /** px CSS por unidad 3D al construir el HTML de una superficie (antes de proyectar). */
  var PX = 220;
  var SAFE = 0.05;

  // Guiones suaves (U+00AD) entre sílabas de las palabras largas en español: el navegador parte la
  // palabra por ahí, con guion, solo si no cabe en la línea ("retroali-mentación", nunca "retroalime-ntación").
  // Reglas de silabeo: V-CV; VC-CV, salvo grupos que no se separan (pr, bl, ch, ll, rr…); VCC-CV.
  var VOW = 'aeiouáéíóúüAEIOUÁÉÍÓÚÜ';
  var STRONG = 'aeoáéíóúAEOÁÉÍÓÚ';
  var KEEP = /^(?:[bcdfgkpt][rl]|ch|ll|rr|qu)$/i;
  function syllableBreaks(w) {
    var isV = function (c) { return VOW.indexOf(c) >= 0; };
    var cuts = [];
    var i = 0;
    while (i < w.length && !isV(w[i])) i++;
    while (i < w.length) {
      // núcleo vocálico; dos vocales fuertes seguidas (hiato: "ro-a", "le-o") van en sílabas distintas
      while (i < w.length && isV(w[i])) {
        if (i + 1 < w.length && STRONG.indexOf(w[i]) >= 0 && STRONG.indexOf(w[i + 1]) >= 0 && i > 0 && w.length - i > 2) cuts.push(i + 1);
        i++;
      }
      var j = i;
      while (j < w.length && !isV(w[j])) j++;          // consonantes hasta la próxima vocal
      if (j >= w.length) break;                        // consonantes finales: misma sílaba
      var n = j - i;
      var cut = n <= 1 ? i : n === 2 ? (KEEP.test(w.substr(i, 2)) ? i : i + 1) : (KEEP.test(w.substr(j - 2, 2)) ? j - 2 : j - 1);
      if (cut > 1 && w.length - cut > 1) cuts.push(cut); // sin dejar una letra sola
      i = j;
    }
    return cuts;
  }
  function hyphenate(text) {
    return String(text).replace(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]{10,}/g, function (w) {
      var out = '', prev = 0;
      syllableBreaks(w).forEach(function (c) { out += w.slice(prev, c) + '\u00AD'; prev = c; });
      return out + w.slice(prev);
    });
  }
  S3D.hyphenate = hyphenate;

  // Homografía: rectángulo (0,0)-(w,h) → 4 puntos de pantalla (sup-izq, sup-der, inf-der, inf-izq)
  function solve(A, b) {
    var n = b.length;
    for (var i = 0; i < n; i++) {
      var piv = i;
      for (var r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
      var tmp = A[i]; A[i] = A[piv]; A[piv] = tmp;
      var tb = b[i]; b[i] = b[piv]; b[piv] = tb;
      for (var r2 = i + 1; r2 < n; r2++) {
        var f = A[r2][i] / A[i][i];
        for (var c = i; c < n; c++) A[r2][c] -= f * A[i][c];
        b[r2] -= f * b[i];
      }
    }
    var x = new Array(n);
    for (var k = n - 1; k >= 0; k--) {
      var s = b[k];
      for (var c2 = k + 1; c2 < n; c2++) s -= A[k][c2] * x[c2];
      x[k] = s / A[k][k];
    }
    return x;
  }
  function homography(w, h, dst) {
    var src = [[0, 0], [w, 0], [w, h], [0, h]];
    var A = [];
    var b = [];
    for (var i = 0; i < 4; i++) {
      var x = src[i][0], y = src[i][1], u = dst[i][0], v = dst[i][1];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    var m = solve(A, b);
    return 'matrix3d(' + [m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, 1].join(',') + ')';
  }
  S3D.homography = homography;

  var TONE = { correct: '#16A34A', incorrect: '#DC2626', neutral: null };

  function fmt(n, decimals) {
    return Number(n).toLocaleString('es-CO', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  }

  S3D.overlay = {
    create: function (ctx) {
      var cfg = ctx.cfg;
      var stage = ctx.stage;
      var root = document.getElementById('ov');
      var lines = document.getElementById('lines');
      var stampBox = document.getElementById('stamps');
      var brand = cfg.brand;
      var items = {};
      var imgs = [];

      function el(tag, cls, parent) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        (parent || root).appendChild(e);
        return e;
      }

      cfg.spec.pieces.forEach(function (p) {
        if (p.kind !== 'card' && p.kind !== 'label' && p.kind !== 'number') return;
        var spot = stage.spots[p.spot];
        var surface = spot.kind === 'surface';
        var e = el('div', 'ov-item ov-' + p.kind + (surface ? ' ov-surface' : ' ov-float'));
        e.dataset.piece = p.id;
        if (TONE[p.tone]) e.style.setProperty('--tone', TONE[p.tone]);
        if (surface) {
          e.style.width = Math.round(spot.size[0] * PX) + 'px';
          e.style.height = Math.round(spot.size[1] * PX) + 'px';
        }
        var inner = el('div', 'ov-inner', e);
        if (p.kind === 'card' && p.image && cfg.images[p.image]) {
          var im = el('img', 'ov-img', inner);
          im.src = cfg.images[p.image];
          imgs.push(im);
        }
        var txt = null;
        if (p.kind === 'number') {
          txt = el('div', 'ov-num', inner);
          txt.textContent = fmt(p.value || 0, 0);
          if (p.text) el('div', 'ov-caption', inner).textContent = p.text;
        } else if (p.text) {
          txt = el('div', 'ov-text', inner);
          txt.textContent = hyphenate(p.text);
        }
        var line = null;
        if (!surface) {
          line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          line.setAttribute('class', 'ov-line');
          lines.appendChild(line);
        }
        var badge = el('div', 'ov-badge', e);
        items[p.id] = { piece: p, spot: spot, el: e, inner: inner, txt: txt, line: line, badge: badge, surface: surface };
      });

      // Sellos (uno por acción stamp; solo se ve el más reciente)
      var stamps = cfg.timeline.actions.filter(function (a) { return a.action.do === 'stamp'; }).map(function (a) {
        var e = el('div', 'ov-stamp', stampBox);
        e.textContent = a.action.text;
        var c = TONE[a.action.tone];
        if (c) e.style.setProperty('--tone', c);
        return { a: a, el: e };
      });

      var extras = stage.extraSurfaces || [];

      // Ajuste de texto: se achica hasta que quepa (una sola vez, con las fuentes ya cargadas)
      function fit() {
        Object.keys(items).forEach(function (id) {
          var it = items[id];
          if (!it.txt || !it.surface) return;
          var size = parseFloat(getComputedStyle(it.txt).fontSize);
          var img = it.inner.querySelector('.ov-img');
          var pct = 46;
          var over = function () {
            return it.inner.scrollHeight > it.inner.clientHeight + 1 || it.inner.scrollWidth > it.inner.clientWidth + 1 ||
              it.txt.scrollWidth > it.txt.clientWidth + 1;
          };
          // Primero la letra (hasta 30 px), luego la ilustración se achica, luego la letra hasta 18 px y, si aún
          // no cabe, la ilustración se quita: el texto es lo que importa
          for (var guard = 0; guard < 60 && over(); guard++) {
            if (size > 30) size -= 2;
            else if (img && img.parentNode && pct > 22) { pct -= 6; img.style.height = pct + '%'; continue; }
            else if (size > 18) size -= 2;
            else if (img && img.parentNode) { img.remove(); continue; }
            else break;
            it.txt.style.fontSize = size + 'px';
          }
        });
      }
      var ready = Promise.race([document.fonts.ready, new Promise(function (r) { setTimeout(r, 5000); })])
        .then(function () { return Promise.all(imgs.map(function (i) { return i.decode().catch(function () { i.remove(); }); })); })
        .then(fit);

      function project(x, y, z) {
        return window.__anim.project(x, y, z);
      }
      function surfaceCorners(spot) {
        var c = spot.pos, r = spot.right, u = spot.up, hw = spot.size[0] / 2, hh = spot.size[1] / 2;
        var pts = [[-hw, hh], [hw, hh], [hw, -hh], [-hw, -hh]].map(function (k) {
          return project(c[0] + r[0] * k[0] + u[0] * k[1], c[1] + r[1] * k[0] + u[1] * k[1], c[2] + r[2] * k[0] + u[2] * k[1]);
        });
        return pts;
      }
      function anchorOf(spot) {
        var y = spot.pos[1] + (spot.anchorY != null ? spot.anchorY : 1.2);
        return project(spot.pos[0], y, spot.pos[2]);
      }

      function seek(t, acts) {
        var W = S3D.W, H = S3D.H;
        Object.keys(items).forEach(function (id) {
          var it = items[id];
          var v = S3D.visibilityAt(t, it.piece, acts);
          var hl = 0;
          var mark = null;
          var value = it.piece.value || 0;
          acts.forEach(function (a) {
            var ac = a.action;
            if (ac.target !== id || t < a.start) return;
            if (ac.do === 'highlight') hl = Math.max(hl, Math.sin(Math.PI * M.track(t, a.start, a.end)));
            if (ac.do === 'mark') mark = { as: ac.as, p: M.ease.back(M.track(t, a.start, a.end)) };
            if (ac.do === 'count') value = M.lerp(value, ac.to, M.ease.out(M.track(t, a.start, a.end)));
          });
          if (it.piece.kind === 'number') it.txt.textContent = fmt(Math.round(value), 0);
          it.el.style.opacity = v.toFixed(4);
          it.el.style.visibility = v > 0.001 ? 'visible' : 'hidden';
          it.el.style.setProperty('--hl', hl.toFixed(4));
          it.badge.className = 'ov-badge' + (mark ? ' ov-badge-' + mark.as : '');
          it.badge.textContent = mark ? (mark.as === 'correct' ? '✓' : '✗') : '';
          it.badge.style.transform = 'scale(' + (mark ? mark.p : 0).toFixed(4) + ')';

          if (it.surface) {
            var pts = surfaceCorners(it.spot);
            var behind = pts.some(function (p) { return p.z > 1 || p.z < -1; });
            if (behind) { it.el.style.visibility = 'hidden'; return; }
            var w = it.el.offsetWidth, h = it.el.offsetHeight;
            it.el.style.transform = homography(w, h, pts.map(function (p) { return [p.x, p.y]; }));
            // Aparece "creciendo" desde el centro de la tarjeta
            it.inner.style.transform = 'scale(' + (0.85 + 0.15 * M.ease.back(v)).toFixed(4) + ')';
          } else {
            // De pie en su lugar: centrada sobre el punto proyectado (a la altura anchorY del lugar)
            var a = anchorOf(it.spot);
            var bw = it.el.offsetWidth, bh = it.el.offsetHeight;
            var x = M.clamp(a.x - bw / 2, W * SAFE, W * (1 - SAFE) - bw);
            var y = M.clamp(a.y - bh / 2, H * SAFE, H - S3D.SUB_BAND - bh - 10);
            var s = 0.85 + 0.15 * M.ease.back(v);
            it.el.style.transform = 'translate(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px) scale(' + s.toFixed(4) + ')';
            it.line.setAttribute('x1', (x + bw / 2).toFixed(2));
            it.line.setAttribute('y1', (y + bh).toFixed(2));
            it.line.setAttribute('x2', a.x.toFixed(2));
            it.line.setAttribute('y2', (a.y - 8).toFixed(2));
            it.line.style.opacity = (v * (it.spot.leader ? 1 : 0)).toFixed(4);
          }
        });

        // Superficies propias del escenario (p. ej. la tiza de la pizarra): el escenario fija su
        // contenido y visibilidad; aquí solo se pegan a su rectángulo 3D
        extras.forEach(function (x) {
          var pts = surfaceCorners(x.spot);
          if (pts.some(function (p) { return p.z > 1 || p.z < -1; })) { x.el.style.visibility = 'hidden'; return; }
          x.el.style.transform = homography(x.el.offsetWidth, x.el.offsetHeight, pts.map(function (p) { return [p.x, p.y]; }));
        });

        stamps.forEach(function (s, i) {
          var a = s.a;
          var next = stamps[i + 1];
          var until = Math.min(a.start + 2.6, next ? next.a.start : Infinity);
          var vin = M.ease.back(M.track(t, a.start, a.start + 0.5));
          var vout = 1 - M.track(t, until - 0.35, until);
          var v = t < a.start ? 0 : Math.max(0, Math.min(1, vin) * vout);
          s.el.style.opacity = Math.min(1, v * 1.4).toFixed(4);
          s.el.style.visibility = v > 0.001 ? 'visible' : 'hidden';
          s.el.style.transform = 'scale(' + (0.6 + 0.4 * vin).toFixed(4) + ') rotate(-4deg)';
        });
      }

      document.documentElement.style.setProperty('--primary', brand.primaryColor);
      document.documentElement.style.setProperty('--secondary', brand.secondaryColor);
      return { seek: seek, ready: ready, items: items };
    },
  };
})();
