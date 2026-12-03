/* Presentador voxel (cajas) con animaciones deterministas.
 *
 * API usada por core.js:
 *   var a = S3D.actors.create(ctx, { id, index, tone });  a.root → se agrega a la escena
 *   a.home = spot (lo asigna core.js);  a.seek(t, ctx, acts) → fija la pose del instante t
 *
 * La pose de cada instante se calcula desde cero: reposo (respira, se balancea, parpadea) y encima,
 * con su peso, caminar → gesto → señalar. Las capas se mezclan con rampas de 0,25 s: nunca hay saltos.
 * Frente del actor = +z local. Unidades ≈ metros (alto total ≈ 1,7).
 */
(function () {
  'use strict';
  var S3D = window.S3D;
  var M = S3D.math;
  var TAU = Math.PI * 2;

  var SKINS = ['#F2C9A5', '#E0AC86', '#C68863', '#9C6644', '#6E4630'];
  var HAIRS = ['#2B1D16', '#4A3123', '#7A4B2A', '#151515', '#A8743E'];
  var PANTS = ['#2E3440', '#3B4252', '#334155'];
  var SECOND_SHIRTS = ['#E8A33D', '#2F9E8F', '#C2547A', '#6B7FD7'];

  var POINT_HOLD = 2.8;   // s que dura un "señalar" (sube, sostiene, baja)
  var BLEND = 0.25;       // s de rampa de cada capa
  var STRIDE = 0.62;      // m por medio ciclo de paso

  function create(ctx, opts) {
    var THREE = ctx.THREE;
    var kit = ctx.kit;
    var rand = M.prng(ctx.cfg.spec.seed + '|' + opts.id);
    var skin = SKINS[Math.floor(rand() * SKINS.length)];
    var hairC = HAIRS[Math.floor(rand() * HAIRS.length)];
    var shirt = opts.index === 0 ? ctx.brand.primaryColor : SECOND_SHIRTS[(opts.index - 1 + Math.floor(rand() * 4)) % 4];
    var pants = PANTS[Math.floor(rand() * PANTS.length)];
    var longHair = rand() < 0.45;

    function part(w, h, d, color, x, y, z) {
      var m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), kit.mat(color));
      m.castShadow = true;
      m.receiveShadow = true;
      m.position.set(x || 0, y || 0, z || 0);
      return m;
    }
    function pivot(parent, x, y, z) {
      var g = new THREE.Group();
      g.position.set(x, y, z);
      parent.add(g);
      return g;
    }

    var root = new THREE.Group();
    var body = pivot(root, 0, 0, 0);          // sube en el salto
    var hips = pivot(body, 0, 0.92, 0);       // cadera: todo cuelga de aquí
    var torso = pivot(hips, 0, 0, 0);
    torso.add(part(0.46, 0.58, 0.26, shirt, 0, 0.29, 0));
    torso.add(part(0.48, 0.1, 0.28, pants, 0, 0.0, 0)); // cinturón
    var neck = pivot(torso, 0, 0.6, 0);
    neck.add(part(0.12, 0.08, 0.12, skin, 0, 0.03, 0));
    var head = pivot(neck, 0, 0.07, 0);
    head.add(part(0.36, 0.36, 0.34, skin, 0, 0.18, 0));
    head.add(part(0.38, 0.1, 0.36, hairC, 0, 0.37, -0.005));              // pelo arriba
    head.add(part(0.38, 0.22, 0.08, hairC, 0, 0.27, -0.155));              // pelo atrás
    if (longHair) head.add(part(0.38, 0.34, 0.1, hairC, 0, 0.1, -0.17));
    var eyes = [-0.075, 0.075].map(function (x) {
      var e = part(0.055, 0.065, 0.02, '#1E1E24', x, 0.2, 0.172);
      head.add(e);
      return e;
    });
    head.add(part(0.06, 0.018, 0.02, '#3A1F1A', 0.075, 0.26, 0.172));    // cejas
    head.add(part(0.06, 0.018, 0.02, '#3A1F1A', -0.075, 0.26, 0.172));
    var mouth = part(0.09, 0.022, 0.02, '#8C3B32', 0, 0.1, 0.172);
    head.add(mouth);

    function arm(side) {
      var sh = pivot(torso, side * 0.3, 0.54, 0);
      sh.add(part(0.13, 0.32, 0.14, shirt, 0, -0.15, 0));
      var el = pivot(sh, 0, -0.31, 0);
      el.add(part(0.12, 0.27, 0.12, skin, 0, -0.13, 0));
      var hand = part(0.13, 0.12, 0.13, skin, 0, -0.31, 0);
      el.add(hand);
      return { sh: sh, el: el };
    }
    function leg(side) {
      var hp = pivot(hips, side * 0.12, -0.02, 0);
      hp.add(part(0.18, 0.46, 0.2, pants, 0, -0.23, 0));
      var kn = pivot(hp, 0, -0.45, 0);
      kn.add(part(0.17, 0.42, 0.19, pants, 0, -0.2, 0));
      kn.add(part(0.18, 0.08, 0.28, '#24262B', 0, -0.43, 0.04));
      return { hp: hp, kn: kn };
    }
    var R = arm(-1);   // brazo derecho del actor (a la izquierda de la cámara)
    var L = arm(1);
    var LR = leg(-1);
    var LL = leg(1);

    // Equipo que se puede poner (acción wear): oculto hasta que llega
    var gear = { helmet: new THREE.Group(), vest: new THREE.Group() };
    var dome = new THREE.Mesh(new THREE.SphereGeometry(0.262, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2), kit.mat('#FACC15'));
    dome.position.y = 0.3;
    dome.scale.set(1, 0.82, 1.02);
    dome.castShadow = true;
    gear.helmet.add(dome);
    gear.helmet.add(part(0.58, 0.035, 0.56, '#EAB308', 0, 0.3, 0.04));      // ala
    head.add(gear.helmet);
    gear.vest.add(part(0.5, 0.52, 0.3, '#F97316', 0, 0.3, 0));
    gear.vest.add(part(0.51, 0.05, 0.31, '#E5E7EB', 0, 0.2, 0));
    gear.vest.add(part(0.51, 0.05, 0.31, '#E5E7EB', 0, 0.36, 0));
    gear.vest.add(part(0.05, 0.53, 0.31, '#9CA3AF', 0, 0.3, 0));
    torso.add(gear.vest);
    [R, L].forEach(function (s) {
      var g = part(0.15, 0.15, 0.15, '#2563EB', 0, -0.31, 0);
      var cuff = part(0.15, 0.06, 0.15, '#1E40AF', 0, -0.22, 0);
      s.el.add(g);
      s.el.add(cuff);
      s.gloveMeshes = [g, cuff];
    });
    Object.keys(gear).forEach(function (k) { gear[k].visible = false; });
    function setGloves(on) { [R, L].forEach(function (s) { s.gloveMeshes.forEach(function (m) { m.visible = on; }); }); }
    setGloves(false);

    // Parpadeos: horario fijo por semilla
    var blinks = [];
    for (var bt = 0.8 + rand() * 2; bt < 600; bt += 3 + rand() * 2) blinks.push(bt);
    var phase = rand() * TAU;

    // Narra (mueve la boca con la voz) solo si es el único actor y la escena no es una situación con personajes
    var soloActor = ctx.cfg.spec.pieces.filter(function (p) { return p.kind === 'actor'; }).length === 1 && ctx.cfg.spec.pattern !== 'situation';
    var a = { root: root, home: null, id: opts.id, joints: { R: R, L: L, head: head, body: body } };
    var propOf = {};
    ctx.cfg.spec.pieces.forEach(function (p) { if (p.kind === 'prop') propOf[p.id] = p.prop; });

    /** Punto del cuerpo (mundo) donde va cada equipo: hacia ahí vuela el objeto. */
    a.attachPoint = function (name) {
      root.updateMatrixWorld(true);
      var v = new THREE.Vector3();
      if (name === 'helmet') head.localToWorld(v.set(0, 0.42, 0));
      else if (name === 'vest') torso.localToWorld(v.set(0, 0.3, 0.05));
      else R.el.localToWorld(v.set(0, -0.31, 0));
      return v.toArray();
    };

    // ---- estado en t ----
    function spotPos(name) {
      var s = ctx.stage.spots[name];
      return s ? s.pos : null;
    }
    function targetPos(target) {
      var piece = null;
      ctx.cfg.spec.pieces.forEach(function (p) { if (p.id === target) piece = p; });
      var spot = ctx.stage.spots[piece ? piece.spot : target];
      if (!spot) return null;
      if (piece && piece.kind === 'actor' && ctx.actorsById && ctx.actorsById[piece.id]) {
        var o = ctx.actorsById[piece.id].root.position;
        return [o.x, 1.2, o.z];
      }
      var y = spot.kind === 'surface' ? spot.pos[1] : spot.pos[1] + 0.9;
      return [spot.pos[0], y, spot.pos[2]];
    }

    /** Posición y orientación en t según sus caminatas. */
    function placeAt(t, acts) {
      var home = a.home;
      var x = home.pos[0], z = home.pos[2];
      var yaw = home.yaw || 0;
      var restYaw = yaw;
      var walking = null;
      acts.forEach(function (ta) {
        var ac = ta.action;
        if (ac.do !== 'walk' || ac.actor !== a.id || t < ta.start) return;
        var to = spotPos(ac.to);
        var spot = ctx.stage.spots[ac.to];
        var dx = to[0] - x, dz = to[2] - z;
        var dist = Math.hypot(dx, dz);
        var p = M.track(t, ta.start, ta.end);
        var e = M.ease.inOut(p);
        var dir = dist > 1e-3 ? Math.atan2(dx, dz) : restYaw;
        if (p < 1) {
          walking = { dist: dist * e, total: dist, p: p, dir: dir, fromYaw: restYaw };
          x += dx * e;
          z += dz * e;
          yaw = dir;
        } else {
          x = to[0];
          z = to[2];
          restYaw = spot.yaw || 0;
          // Al llegar gira de vuelta hacia el frente en 0,45 s
          var q = M.ease.inOut(M.track(t, ta.end, ta.end + 0.45));
          yaw = M.lerp(dir, restYaw, q);
        }
      });
      if (walking) {
        // Gira hacia la dirección de marcha al arrancar
        var turn = M.ease.inOut(M.clamp(walking.p / 0.2, 0, 1));
        yaw = M.lerp(walking.fromYaw, walking.dir, turn);
      }
      return { x: x, z: z, yaw: yaw, walking: walking };
    }

    function reset() {
      [hips, torso, neck, head, R.sh, R.el, L.sh, L.el, LR.hp, LR.kn, LL.hp, LL.kn].forEach(function (g) {
        g.rotation.set(0, 0, 0);
        g.quaternion.identity();
      });
      body.position.y = 0;
      torso.scale.set(1, 1, 1);
      eyes.forEach(function (e) { e.scale.y = 1; });
      mouth.scale.set(1, 1, 1);
    }

    var tmpQ = new THREE.Quaternion();
    var tmpV = new THREE.Vector3();
    var down = new THREE.Vector3(0, -1, 0);

    a.seek = function (t, c, acts) {
      reset();
      var pl = placeAt(t, acts);
      root.position.set(pl.x, 0, pl.z);
      root.rotation.y = pl.yaw;

      // Reposo: respira, se balancea, brazos un poco abiertos
      var br = Math.sin(TAU * t / 3.6 + phase);
      torso.scale.y = 1 + 0.012 * br;
      hips.rotation.z = 0.025 * Math.sin(TAU * t / 5.3 + phase);
      head.rotation.y = 0.08 * Math.sin(TAU * t / 6.7 + phase * 1.3);
      head.rotation.x = 0.03 * Math.sin(TAU * t / 4.1 + phase);
      R.sh.rotation.z = -0.09 - 0.02 * br;
      L.sh.rotation.z = 0.09 + 0.02 * br;
      R.el.rotation.x = -0.15;
      L.el.rotation.x = -0.15;

      // Habla: el presentador principal mueve la boca y, si está libre, las manos mientras suena la voz
      // (solo si es el único actor: con dos o más son personajes de una situación, no narradores)
      if (opts.index === 0 && soloActor) {
        var sp = 0;
        (c.cfg.timeline.speech || []).forEach(function (r) { sp = Math.max(sp, M.bell(t, r[0] - 0.1, r[1] + 0.15, 0.2, 0.3)); });
        if (sp > 0) {
          mouth.scale.y = 1 + 1.6 * Math.abs(Math.sin(TAU * 2.9 * t + phase)) * Math.abs(Math.sin(TAU * 0.7 * t)) * sp;
          var free = sp * (pl.walking ? 0 : 0.6);
          R.sh.rotation.x += -0.35 * free;
          R.el.rotation.x += (-0.55 + 0.18 * Math.sin(TAU * 1.3 * t + phase)) * free;
          L.sh.rotation.x += -0.2 * free;
          L.el.rotation.x += (-0.45 - 0.14 * Math.sin(TAU * 0.9 * t + 1 + phase)) * free;
          head.rotation.x += 0.03 * Math.sin(TAU * 1.9 * t) * sp;
        }
      }

      // Equipo puesto (cuando termina de volar hasta el actor); al recibirlo, un pequeño asentimiento
      var wearing = { helmet: false, vest: false, gloves: false };
      acts.forEach(function (ta) {
        var ac = ta.action;
        if (ac.do !== 'wear' || ac.actor !== a.id || t < ta.end) return;
        wearing[propOf[ac.target]] = true;
        head.rotation.x += 0.12 * M.bell(t, ta.end, ta.end + 0.6, 0.2, 0.3);
      });
      gear.helmet.visible = wearing.helmet;
      gear.vest.visible = wearing.vest;
      setGloves(wearing.gloves);

      // Parpadeo (0,14 s)
      blinks.forEach(function (b) { if (t >= b && t < b + 0.14) eyes.forEach(function (e) { e.scale.y = 0.15; }); });

      // Caminar: ciclo de piernas según la distancia recorrida (no patina)
      if (pl.walking) {
        var w = M.bell(pl.walking.p, 0, 1, 0.12, 0.12);
        var ph = (pl.walking.dist / STRIDE) * Math.PI;
        var s = Math.sin(ph);
        LR.hp.rotation.x = 0.55 * s * w;
        LL.hp.rotation.x = -0.55 * s * w;
        LR.kn.rotation.x = Math.max(0, -s) * 0.7 * w;
        LL.kn.rotation.x = Math.max(0, s) * 0.7 * w;
        R.sh.rotation.x = -0.45 * s * w;
        L.sh.rotation.x = 0.45 * s * w;
        body.position.y = 0.035 * Math.abs(Math.cos(ph)) * w;
      }

      // Gestos (uno a la vez: el más reciente activo)
      acts.forEach(function (ta) {
        var ac = ta.action;
        if (ac.do !== 'gesture' || ac.actor !== a.id) return;
        var w = M.bell(t, ta.start, ta.end, BLEND, BLEND);
        if (w <= 0) return;
        var p = M.track(t, ta.start, ta.end);
        switch (ac.anim) {
          case 'talk':
            R.sh.rotation.x = M.lerp(R.sh.rotation.x, -0.55, w);
            R.el.rotation.x = M.lerp(R.el.rotation.x, -0.9 + 0.25 * Math.sin(TAU * 2.2 * (t - ta.start)), w);
            L.sh.rotation.x = M.lerp(L.sh.rotation.x, -0.3, w);
            L.el.rotation.x = M.lerp(L.el.rotation.x, -0.7 - 0.2 * Math.sin(TAU * 1.7 * (t - ta.start) + 1), w);
            head.rotation.x += 0.05 * Math.sin(TAU * 2.6 * (t - ta.start)) * w;
            mouth.scale.y = 1 + 1.8 * Math.abs(Math.sin(TAU * 3.1 * (t - ta.start))) * w;
            break;
          case 'nod':
            head.rotation.x += 0.22 * Math.max(0, Math.sin(TAU * 2 * p)) * w;
            break;
          case 'shake':
            head.rotation.y += 0.35 * Math.sin(TAU * 2 * p) * w;
            R.sh.rotation.x = M.lerp(R.sh.rotation.x, -0.5, w);
            R.el.rotation.x = M.lerp(R.el.rotation.x, -1.2, w);
            R.el.rotation.y = 0.5 * Math.sin(TAU * 2 * p) * w;
            break;
          case 'celebrate':
            R.sh.rotation.z = M.lerp(R.sh.rotation.z, -2.7, w);
            L.sh.rotation.z = M.lerp(L.sh.rotation.z, 2.7, w);
            R.el.rotation.z = -0.25 * w;
            L.el.rotation.z = 0.25 * w;
            mouth.scale.set(1 + 0.4 * w, 1 + 2.2 * w, 1);
            var jp = M.track(p, 0.25, 0.65);
            body.position.y += 0.16 * Math.sin(Math.PI * jp) * w;
            LR.kn.rotation.x += 0.4 * Math.sin(Math.PI * jp) * w;
            LL.kn.rotation.x += 0.4 * Math.sin(Math.PI * jp) * w;
            break;
          case 'think':
            R.sh.rotation.x = M.lerp(R.sh.rotation.x, -1.05, w);
            R.sh.rotation.z = M.lerp(R.sh.rotation.z, 0.35, w);
            R.el.rotation.x = M.lerp(R.el.rotation.x, -2.1, w);
            L.sh.rotation.x = M.lerp(L.sh.rotation.x, -0.45, w);
            L.el.rotation.x = M.lerp(L.el.rotation.x, -1.35, w);
            L.sh.rotation.z = M.lerp(L.sh.rotation.z, -0.2, w);
            head.rotation.z += 0.12 * w;
            head.rotation.x += 0.08 * w;
            break;
        }
      });

      // Señalar: gira el torso hacia el objetivo y extiende el brazo más cercano
      acts.forEach(function (ta) {
        var ac = ta.action;
        if (ac.do !== 'point' || ac.actor !== a.id) return;
        // Se sostiene hasta POINT_HOLD o hasta que el actor haga otra cosa (caminar, otro gesto)
        var until = ta.start + POINT_HOLD;
        acts.forEach(function (o) {
          var oc = o.action;
          if (o !== ta && oc.actor === a.id && (oc.do === 'walk' || oc.do === 'gesture' || oc.do === 'point') && o.start > ta.start + 0.3) {
            until = Math.min(until, o.start + 0.3);
          }
        });
        var w = M.bell(t, ta.start, Math.max(until, ta.start + 0.8), 0.35, 0.4);
        if (w <= 0) return;
        var tp = targetPos(ac.target);
        if (!tp) return;
        root.updateMatrixWorld(true);
        tmpV.set(tp[0], tp[1], tp[2]);
        root.worldToLocal(tmpV);
        var side = tmpV.x >= 0 ? L : R;  // +x local = izquierda del actor
        var turn = M.clamp(Math.atan2(tmpV.x, Math.max(0.2, tmpV.z)), -0.7, 0.7) * 0.5;
        torso.rotation.y += turn * w;
        head.rotation.y = M.lerp(head.rotation.y, turn * 1.6, w);
        torso.updateMatrixWorld(true);
        tmpV.set(tp[0], tp[1], tp[2]);
        side.sh.parent.worldToLocal(tmpV);
        tmpV.sub(side.sh.position).normalize();
        tmpQ.setFromUnitVectors(down, tmpV);
        side.sh.quaternion.slerp(tmpQ, w);
        side.el.rotation.set(M.lerp(side.el.rotation.x, 0, w), 0, 0);
      });
    };
    return a;
  }

  S3D.actors = { create: create };
})();
