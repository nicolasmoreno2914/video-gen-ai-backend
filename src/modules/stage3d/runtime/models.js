/* Objetos de la biblioteca (fase 1, docs/video3d/BIBLIOTECA.md): mallas de Objaverse o BodyParts3D ya
 * convertidas al estilo del motor (colores planos, pocos polígonos, base en y=0, mayor medida = 1).
 * S3D.models.build(ctx, mesh, opts) → THREE.Group. Formato de la malla (JSON):
 *   { groups: [{ c: '#rrggbb', p: base64 Float32 (x,y,z…), i: base64 Uint32 (triángulos) }], size: [x,y,z] }
 * Fuera del mundo, el objeto va sobre un pedestal (se exhibe); en el mundo, sobre el suelo a escala real.
 */
(function () {
  'use strict';
  var S3D = window.S3D;

  function decode(b64, Type) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Type(bytes.buffer);
  }

  /** Altura de exhibición (m): en el mundo depende del tamaño pedido; en interiores, a la altura de la mirada. */
  var HEIGHT = { small: 0.5, medium: 1.1, large: 2.4, huge: 4.5 };
  /** En interiores el objeto va sobre un pedestal frente a la pizarra: más chico para no taparla. */
  var HEIGHT_INDOOR = { small: 0.35, medium: 0.55, large: 0.8, huge: 1.0 };

  function build(ctx, mesh, opts) {
    var THREE = ctx.THREE, kit = ctx.kit;
    opts = opts || {};
    var g = new THREE.Group();
    var body = new THREE.Group();
    (mesh.groups || []).forEach(function (grp) {
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(decode(grp.p, Float32Array), 3));
      geo.setIndex(new THREE.BufferAttribute(decode(grp.i, Uint32Array), 1));
      geo.computeVertexNormals();
      // Material propio por parte: resaltar, atenuar y cortar cambian cada parte por separado
      var m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: grp.c, roughness: 0.85, flatShading: true, side: THREE.DoubleSide }));
      m.castShadow = true;
      m.receiveShadow = true;
      geo.computeBoundingBox();
      m.userData.part = grp.n || null;
      m.userData.center = geo.boundingBox.getCenter(new THREE.Vector3());
      m.userData.baseColor = grp.c;
      body.add(m);
    });
    var size = mesh.size || [1, 1, 1];
    var tall = Math.max(size[1], 0.05);
    var table = opts.heights || (opts.world ? HEIGHT : HEIGHT_INDOOR);
    var h = (table[opts.size] || table.medium) * (opts.scale || 1);
    // La mayor medida del modelo es 1: se escala para que su alto sea h (sin pasar de 1,6 h de ancho)
    var s = Math.min(h / tall, (1.6 * h) / Math.max(size[0], size[2], 0.05));
    body.scale.setScalar(s);
    if (opts.world || opts.pedestal === false) {
      g.add(body);
    } else {
      // Pedestal de exhibición: el objeto queda a la altura del pecho, visible sobre muebles
      var ped = kit.cyl(0.34, 0.4, 0.75, '#E2E8F0', [0, 0, 0], 20);
      g.add(ped);
      g.add(kit.cyl(0.38, 0.38, 0.04, opts.accent || '#94A3B8', [0, 0.75, 0], 20));
      body.position.y = 0.79;
      g.add(body);
    }
    g.userData.modelBody = body;
    return g;
  }

  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); };
  function track(t, t0, t1) { return t1 <= t0 ? (t >= t0 ? 1 : 0) : clamp((t - t0) / (t1 - t0), 0, 1); }
  function inOut(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }

  /** Etiqueta flotante de una parte (HTML sobre el 3D, como las demás etiquetas: la revisa la distribución). */
  function tag(id) {
    var ov = document.getElementById('ov');
    var e = document.getElementById('tag-' + id);
    if (!e && ov) {
      e = document.createElement('div');
      e.id = 'tag-' + id;
      e.className = 'ov-item ov-float ov-part';
      e.dataset.piece = id + ' (parte)';
      e.innerHTML = '<div class="ov-inner"><div class="ov-text"></div></div>';
      ov.appendChild(e);
    }
    return e;
  }

  /**
   * Estado de un objeto de biblioteca en t (función pura de t): parte resaltada (las demás se atenúan) con su
   * nombre, partes separadas (explode) y corte (cut) para ver por dentro.
   */
  /** Nombre del objeto bajo su base (el estudiante sabe qué está viendo), oculto mientras se resalta una parte. */
  function nameTag(ctx, obj, pieceId, info, hide) {
    var ov = document.getElementById('ov');
    var e = document.getElementById('name-' + pieceId);
    if (!info || !info.name || !ov) return;
    if (!e) {
      e = document.createElement('div');
      e.id = 'name-' + pieceId;
      e.className = 'ov-item ov-float ov-part';
      e.dataset.piece = pieceId + ' (nombre)';
      e.innerHTML = '<div class="ov-inner"><div class="ov-text"></div></div>';
      e.querySelector('.ov-text').textContent = info.name;
      ov.appendChild(e);
    }
    var q = hide ? 0 : Math.min(1, Math.max(0, (info.visible - 0.6) / 0.4));
    if (q <= 0.05) { e.style.visibility = 'hidden'; return; }
    var box = new ctx.THREE.Box3().setFromObject(obj.userData.modelBody);
    var c = box.getCenter(new ctx.THREE.Vector3());
    var p = window.__anim.project(c.x, box.min.y, box.max.z);
    var W = window.innerWidth, H = window.innerHeight, bw = e.offsetWidth, bh = e.offsetHeight;
    var x = Math.min(Math.max(p.x - bw / 2, W * 0.06), W * 0.94 - bw);
    var y = Math.min(Math.max(p.y + 12, H * 0.06), H - (S3D.SUB_BAND || 0) - bh - 14);
    e.style.visibility = 'visible';
    e.style.opacity = String(q);
    e.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
  }

  function seek(ctx, obj, pieceId, t, acts, info) {
    var THREE = ctx.THREE;
    var body = obj.userData.modelBody;
    if (!body) return;
    var focus = null, explode = 0, cut = 0;
    acts.forEach(function (a) {
      if (a.action.target !== pieceId || t < a.start) return;
      if (a.action.do === 'focus_part') focus = a;
      if (a.action.do === 'explode') explode = inOut(track(t, a.start, a.end));
      if (a.action.do === 'cut') cut = inOut(track(t, a.start, a.end));
    });
    var fq = focus ? inOut(track(t, focus.start, focus.end)) : 0;
    nameTag(ctx, obj, pieceId, info, fq > 0.05 || !obj.visible);
    var center = new THREE.Vector3();
    var n = 0;
    body.children.forEach(function (m) { if (m.userData.center) { center.add(m.userData.center); n++; } });
    if (n) center.multiplyScalar(1 / n);
    var plane = obj.userData.cutPlane || (obj.userData.cutPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0));
    body.children.forEach(function (m) {
      if (!m.material || !m.userData.center) return;
      // La parte pedida puede ser un grupo: "left ventricle" resalta todas las piezas cuyo nombre lo contiene
      var on = focus && !!m.userData.part && m.userData.part.indexOf(focus.action.part) >= 0;
      // Atenuar lo que no es la parte resaltada; la parte brilla un poco
      var dim = focus && !on ? 1 - 0.75 * fq : 1;
      m.material.transparent = dim < 0.999;
      m.material.opacity = dim;
      m.material.depthWrite = dim > 0.5;
      m.material.emissive = m.material.emissive || new THREE.Color(0);
      m.material.emissive.set(on ? m.userData.baseColor : '#000000');
      m.material.emissiveIntensity = on ? 0.35 * fq : 0;
      // Separar: cada parte se aleja del centro
      var off = m.userData.center.clone().sub(center).multiplyScalar(0.9 * explode);
      m.position.copy(off);
      // Corte: un plano barre el objeto de adelante hacia el centro
      m.material.clippingPlanes = cut > 0 ? [plane] : null;
    });
    if (cut > 0) {
      var wb = new THREE.Box3().setFromObject(body);
      var front = wb.max.z, mid = (wb.min.z + wb.max.z) / 2;
      plane.constant = front + (mid - front) * cut;
    }
    var e = focus && focus.action.text ? tag(pieceId) : document.getElementById('tag-' + pieceId);
    if (e) {
      var part = focus && body.children.filter(function (m) { return m.userData.part && m.userData.part.indexOf(focus.action.part) >= 0; })[0];
      if (!part || !focus.action.text || fq <= 0.05) { e.style.visibility = 'hidden'; return; }
      e.querySelector('.ov-text').textContent = focus.action.text;
      var wp = part.localToWorld(part.userData.center.clone());
      var p = window.__anim.project(wp.x, wp.y, wp.z);
      e.style.visibility = 'visible';
      e.style.opacity = String(fq);
      // Junto a la parte, pero siempre dentro del margen seguro y por encima de los subtítulos
      var W = window.innerWidth, H = window.innerHeight, bw = e.offsetWidth, bh = e.offsetHeight;
      var x = Math.min(Math.max(p.x + 40, W * 0.06), W * 0.94 - bw);
      var y = Math.min(Math.max(p.y - 70, H * 0.06), H - (S3D.SUB_BAND || 0) - bh - 14);
      e.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
    }
  }

  var STREAM = { blood: '#DC2626', water: '#0EA5E9', oil: '#1F2937', air: '#E0F2FE', energy: '#FACC15', data: '#22C55E' };

  /** Flujo de partículas entre dos puntos (arco), mientras dura la acción. */
  function streams(ctx, t, acts, anchor) {
    var THREE = ctx.THREE;
    var pool = ctx.streamPool || (ctx.streamPool = []);
    var used = 0;
    acts.forEach(function (a) {
      if (a.action.do !== 'stream' || t < a.start || t > a.end + 0.6) return;
      var from = anchor(a.action.from), to = anchor(a.action.to);
      if (!from || !to) return;
      var mid = from.clone().add(to).multiplyScalar(0.5);
      mid.y += 0.25 + from.distanceTo(to) * 0.25;
      var curve = new THREE.QuadraticBezierCurve3(from, mid, to);
      var fade = Math.min(track(t, a.start, a.start + 0.4), 1 - track(t, a.end, a.end + 0.6));
      for (var k = 0; k < 16; k++) {
        var s = pool[used] || (pool[used] = (function () {
          var m = new THREE.Mesh(new THREE.SphereGeometry(0.045, 8, 6), new THREE.MeshStandardMaterial({ roughness: 0.4 }));
          ctx.scene.add(m);
          return m;
        })());
        used++;
        var u = ((t - a.start) * 0.45 + k / 16) % 1;
        s.position.copy(curve.getPoint(u));
        s.material.color.set(STREAM[a.action.what] || STREAM.blood);
        s.scale.setScalar(Math.max(0.001, fade) * (0.8 + 0.4 * Math.sin(k * 1.7)));
        s.visible = fade > 0.01;
      }
    });
    for (var i = used; i < pool.length; i++) pool[i].visible = false;
  }

  S3D.models = { build: build, seek: seek, streams: streams };
})();
