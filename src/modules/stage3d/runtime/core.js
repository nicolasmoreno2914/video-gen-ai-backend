/* Runtime 3D de Videogen (tipo de video stage3d). Corre dentro de Chrome, en una página autónoma.
 *
 * Reglas:
 *  - Determinista: el estado de cualquier instante es una función pura de t (seek(t) lo recalcula
 *    todo desde cero). Nada de Math.random, Date.now, performance.now ni requestAnimationFrame.
 *  - Lo único aleatorio sale de S3D.prng(semilla): la misma escena siempre se ve igual.
 *  - La escena expone window.__anim = { seek(t), motionWindows(), ready } como el resto de slides.
 *
 * Módulos (mismo espacio global S3D): core.js (este), actors.js, stage-*.js, overlay.js.
 */
(function () {
  'use strict';
  var S3D = (window.S3D = window.S3D || {});
  S3D.stages = S3D.stages || {};

  var W = 1920;
  var H = 1080;
  S3D.W = W;
  S3D.H = H;
  /** Franja inferior reservada para los subtítulos que pone el renderer. */
  S3D.SUB_BAND = 150;
  /** Duración de la transición entre dos tomas de cámara (s). */
  S3D.SHOT_BLEND = 1.8;

  // ---------- matemática ----------
  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); };
  var lerp = function (a, b, t) { return a + (b - a) * t; };
  var ease = {
    linear: function (t) { return t; },
    inOut: function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; },
    out: function (t) { return 1 - Math.pow(1 - t, 3); },
    back: function (t) { var c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); },
  };
  /** Progreso 0..1 de t dentro de [t0, t1]. */
  function track(t, t0, t1) {
    if (t1 <= t0) return t >= t0 ? 1 : 0;
    return clamp((t - t0) / (t1 - t0), 0, 1);
  }
  /** Sube en `inS`, se sostiene y baja en `outS` dentro de [t0, t1]. */
  function bell(t, t0, t1, inS, outS) {
    if (t <= t0 || t >= t1) return 0;
    return Math.min(ease.inOut(track(t, t0, t0 + inS)), ease.inOut(1 - track(t, t1 - outS, t1)));
  }
  function hashStr(s) {
    var h = 1779033703 ^ s.length;
    for (var i = 0; i < s.length; i++) {
      h = Math.imul(h ^ s.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return h >>> 0;
  }
  /** mulberry32 con semilla de texto. */
  function prng(seed) {
    var a = typeof seed === 'number' ? seed >>> 0 : hashStr(String(seed));
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  S3D.math = { clamp: clamp, lerp: lerp, ease: ease, track: track, bell: bell, prng: prng, hashStr: hashStr };

  // ---------- ayudas de construcción ----------
  function makeKit(THREE) {
    var mats = {};
    function mat(color, opts) {
      var key = String(color) + JSON.stringify(opts || {});
      if (!mats[key]) {
        mats[key] = new THREE.MeshStandardMaterial(Object.assign({ color: color, roughness: 0.85, metalness: 0.0, flatShading: true }, opts || {}));
      }
      return mats[key];
    }
    /** Caja con sombras; pos = centro de la base (y = suelo de la caja). */
    function box(w, h, d, color, pos, opts) {
      var m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color, opts));
      m.castShadow = true;
      m.receiveShadow = true;
      if (pos) m.position.set(pos[0], pos[1] + h / 2, pos[2]);
      return m;
    }
    function cyl(rTop, rBot, h, color, pos, seg) {
      var m = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, h, seg || 12), mat(color));
      m.castShadow = true;
      m.receiveShadow = true;
      if (pos) m.position.set(pos[0], pos[1] + h / 2, pos[2]);
      return m;
    }
    return { mat: mat, box: box, cyl: cyl };
  }

  // ---------- cámara ----------
  function shotPose(shots, name) {
    var s = shots[name] || shots.wide;
    return { pos: s.pos, look: s.look, fov: s.fov || 40 };
  }
  function cameraAt(t, cfg, stage) {
    var list = cfg.timeline.shots;
    var i = 0;
    while (i + 1 < list.length && list[i + 1].start <= t) i++;
    var cur = shotPose(stage.shots, list[i].name);
    var pose = cur;
    if (i > 0) {
      var prev = shotPose(stage.shots, list[i - 1].name);
      var p = ease.inOut(track(t, list[i].start, list[i].start + S3D.SHOT_BLEND));
      pose = {
        pos: [0, 1, 2].map(function (k) { return lerp(prev.pos[k], cur.pos[k], p); }),
        look: [0, 1, 2].map(function (k) { return lerp(prev.look[k], cur.look[k], p); }),
        fov: lerp(prev.fov, cur.fov, p),
      };
    }
    // Cámara viva: acercamiento lento (2 % de la distancia en toda la escena) + respiración suave
    var push = 0.02 * track(t, 0, cfg.timeline.duration);
    var ph = cfg.phase;
    var pos = [0, 1, 2].map(function (k) { return lerp(pose.pos[k], pose.look[k], push); });
    pos[0] += 0.05 * Math.sin((2 * Math.PI * t) / 9.3 + ph);
    pos[1] += 0.03 * Math.sin((2 * Math.PI * t) / 11.1 + ph * 1.7);
    return { pos: pos, look: pose.look, fov: pose.fov };
  }

  // ---------- estado de piezas ----------
  /** Visibilidad 0..1 de una pieza en t (show/hide ya validados como coherentes). */
  function visibilityAt(t, piece, acts) {
    var v = piece.visible ? 1 : 0;
    for (var i = 0; i < acts.length; i++) {
      var a = acts[i];
      if ((a.action.do !== 'show' && a.action.do !== 'hide') || a.action.target !== piece.id || t < a.start) continue;
      var p = ease.out(track(t, a.start, a.end));
      v = a.action.do === 'show' ? p : 1 - p;
    }
    return v;
  }
  S3D.visibilityAt = visibilityAt;

  // ---------- arranque ----------
  S3D.boot = function (cfg) {
    var THREE = window.THREE;
    var canvas = document.getElementById('gl');
    var renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, preserveDrawingBuffer: true });
    renderer.localClippingEnabled = true; // corte de los objetos de biblioteca
    renderer.setPixelRatio(1);
    renderer.setSize(W, H, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    var scene = new THREE.Scene();
    var camera = new THREE.PerspectiveCamera(40, W / H, 0.1, 100);
    var rand = prng(cfg.spec.seed);
    cfg.phase = rand() * Math.PI * 2;

    var hemi = new THREE.HemisphereLight(0xffffff, 0xd8cbb8, 0.9);
    scene.add(hemi);
    var sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(5, 9, 6);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.left = -9;
    sun.shadow.camera.right = 9;
    sun.shadow.camera.top = 9;
    sun.shadow.camera.bottom = -9;
    sun.shadow.bias = -0.0005;
    scene.add(sun);

    var ctx = {
      THREE: THREE, scene: scene, camera: camera, renderer: renderer, rand: rand, cfg: cfg,
      brand: cfg.brand, kit: makeKit(THREE), lights: { hemi: hemi, sun: sun },
    };
    var builder = S3D.stages[cfg.spec.stage];
    if (!builder) throw new Error('escenario sin runtime: ' + cfg.spec.stage);
    var stage = builder(ctx);
    ctx.stage = stage;

    // Actores y objetos (3D); tarjetas, etiquetas y números van al overlay (HTML)
    var actors = {};
    var props = {};
    var actorIndex = 0;
    cfg.spec.pieces.forEach(function (p) {
      var spot = stage.spots[p.spot];
      if (p.kind === 'actor' && S3D.actors) {
        var a = S3D.actors.create(ctx, { id: p.id, index: actorIndex++, tone: p.tone });
        a.home = spot;
        scene.add(a.root);
        actors[p.id] = a;
      } else if (p.kind === 'prop' && (stage.makeProp || String(p.prop).indexOf('m:') === 0)) {
        var key = String(p.prop).indexOf('m:') === 0 ? p.prop.slice(2) : null;
        var obj = key
          ? ((cfg.models && cfg.models[key] && S3D.models) ? S3D.models.build(ctx, cfg.models[key], Object.assign({ world: cfg.spec.stage === 'world', size: p.size, accent: cfg.brand && cfg.brand.secondaryColor, scale: spot.modelScale }, stage.modelOpts || {})) : null)
          : stage.makeProp(p.prop, spot);
        if (obj && key) obj.userData.model = true;
        if (obj) {
          obj.position.set(spot.pos[0], spot.pos[1], spot.pos[2]);
          if (spot.yaw) obj.rotation.y = spot.yaw;
          obj.userData.baseScale = obj.scale.x;
          obj.userData.pieceId = p.id;
          scene.add(obj);
          props[p.id] = obj;
        }
      }
    });
    ctx.actorsById = actors;
    var overlay = S3D.overlay ? S3D.overlay.create(ctx) : null;
    var acts = cfg.timeline.actions;

    // seek(t, { draw: false }): actualiza cámara, piezas y capa HTML sin dibujar WebGL. Lo usa la
    // revisión de distribución en el servidor (sin GPU, dibujar por CPU tarda >1 s por cuadro).
    function seek(t, opts) {
      if (!isFinite(t)) t = cfg.timeline.duration;
      t = clamp(t, 0, cfg.timeline.duration);
      var cam = cameraAt(t, cfg, stage);
      camera.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);
      camera.fov = cam.fov;
      camera.updateProjectionMatrix();
      camera.lookAt(cam.look[0], cam.look[1], cam.look[2]);
      camera.updateMatrixWorld();

      // Actores primero: los objetos que se ponen vuelan hacia un punto de su cuerpo
      Object.keys(actors).forEach(function (id) { actors[id].seek(t, ctx, acts); });
      cfg.spec.pieces.forEach(function (p) {
        var obj = props[p.id];
        if (!obj) return;
        var wear = null;
        acts.forEach(function (a) { if (a.action.do === 'wear' && a.action.target === p.id && t >= a.start) wear = a; });
        if (wear) {
          // Vuela en arco desde su lugar hasta el cuerpo del actor y desaparece al llegar (queda puesto)
          var q = ease.inOut(track(t, wear.start, wear.end));
          var home = stage.spots[p.spot].pos;
          var to = actors[wear.action.actor] ? actors[wear.action.actor].attachPoint(p.prop) : home;
          obj.visible = q < 1;
          obj.position.set(lerp(home[0], to[0], q), lerp(home[1], to[1], q) + 0.6 * Math.sin(Math.PI * q), lerp(home[2], to[2], q));
          obj.rotation.y = (stage.spots[p.spot].yaw || 0) + q * Math.PI * 2;
          obj.scale.setScalar(obj.userData.baseScale * lerp(1, 0.75, q));
          return;
        }
        obj.position.set(stage.spots[p.spot].pos[0], stage.spots[p.spot].pos[1], stage.spots[p.spot].pos[2]);
        obj.rotation.y = stage.spots[p.spot].yaw || 0;
        // Objeto de la biblioteca: gira despacio para mostrarse en 3D (función pura de t)
        if (obj.userData.model && obj.userData.modelBody) obj.userData.modelBody.rotation.y = 0.55 * Math.sin(t * 0.45);
        var v = visibilityAt(t, p, acts);
        var pulse = 0;
        acts.forEach(function (a) {
          if (a.action.do === 'highlight' && a.action.target === p.id) pulse = Math.max(pulse, Math.sin(Math.PI * track(t, a.start, a.end)));
        });
        obj.visible = v > 0.001;
        obj.scale.setScalar(obj.userData.baseScale * ease.back(v) * (1 + 0.08 * pulse));
        if (obj.userData.model && S3D.models) S3D.models.seek(ctx, obj, p.id, t, acts, { visible: v, name: p.text });
      });
      // Flujos de partículas entre piezas (sangre, agua, petróleo…)
      if (S3D.models) {
        S3D.models.streams(ctx, t, acts, function (id) {
          var pc = cfg.spec.pieces.filter(function (q) { return q.id === id; })[0];
          if (!pc) return null;
          var o = props[id] || (actors[id] && actors[id].root);
          var v3 = new THREE.Vector3();
          if (o) {
            var bb = new THREE.Box3().setFromObject(o);
            return bb.isEmpty() ? o.position.clone() : bb.getCenter(v3);
          }
          var sp = stage.spots[pc.spot];
          return sp ? v3.set(sp.pos[0], sp.pos[1] + 0.5, sp.pos[2]) : null;
        });
      }
      if (stage.seek) stage.seek(t, acts);
      scene.updateMatrixWorld();
      if (!opts || opts.draw !== false) renderer.render(scene, camera);
      if (overlay) overlay.seek(t, acts);
    }

    var ready = overlay && overlay.ready ? overlay.ready : Promise.resolve();
    window.__anim = {
      seek: seek,
      motionWindows: function () { return [[0, cfg.timeline.duration, 30]]; },
      ready: ready,
      /** Para la revisión de distribución: proyecta un punto 3D a px de pantalla. */
      project: function (x, y, z) {
        var v = new THREE.Vector3(x, y, z).project(camera);
        return { x: (v.x + 1) * 0.5 * W, y: (1 - v.y) * 0.5 * H, z: v.z };
      },
      ctx: ctx,
    };
    seek(0);
  };
})();
