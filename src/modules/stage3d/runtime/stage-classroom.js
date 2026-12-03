/* Escenario: aula con pizarra. Unidades ≈ metros. Piso en y=0, pared del fondo en z=-3.2.
 *
 * Lugares (spots):
 *   board_left / board / board_right  → tercios de la pizarra (superficies: tarjetas pegadas)
 *   desk                               → sobre el escritorio (objetos)
 *   left / center / right              → piso (actores, objetos, tarjetas de pie)
 * Franja superior de la pizarra: escritura con tiza (acciones write / erase).
 * Tomas: wide, focus, over_shoulder, left, right, two_shot, close.
 * Variedad por semilla: color de pared, decoración de cada lado, planta, tono del piso.
 */
(function () {
  'use strict';
  var S3D = window.S3D;
  var M = S3D.math;

  var WALL_Z = -3.2;
  var BOARD = { cx: 0, cy: 2.05, w: 5.0, h: 2.3, face: -3.03 };
  var CHALK_H = 0.42;

  function pick(rand, list) { return list[Math.floor(rand() * list.length)]; }

  // ---------- objetos (props): base en y=0 local, ~0,3–0,45 m ----------
  function makeProp(ctx, name) {
    var THREE = ctx.THREE, kit = ctx.kit;
    var g = new THREE.Group();
    var add = function (m) { g.add(m); return m; };
    switch (name) {
      case 'book':
        add(kit.box(0.34, 0.06, 0.24, '#C2410C', [0, 0, 0]));
        add(kit.box(0.32, 0.05, 0.23, '#1D4ED8', [0.01, 0.06, 0]));
        add(kit.box(0.3, 0.05, 0.22, '#15803D', [-0.01, 0.11, 0.01]));
        break;
      case 'globe': {
        add(kit.cyl(0.09, 0.11, 0.04, '#6B4F3A', [0, 0, 0]));
        add(kit.box(0.025, 0.12, 0.025, '#6B4F3A', [0, 0.04, 0]));
        var s = new THREE.Mesh(new THREE.IcosahedronGeometry(0.15, 1), kit.mat('#3B82F6'));
        s.position.y = 0.3;
        s.castShadow = true;
        add(s);
        var land = new THREE.Mesh(new THREE.IcosahedronGeometry(0.152, 1), kit.mat('#22C55E', { transparent: true, opacity: 0.9 }));
        land.position.y = 0.3;
        land.scale.set(0.7, 1, 0.75);
        land.rotation.set(0.4, 0.9, 0.2);
        add(land);
        break;
      }
      case 'plant':
        add(kit.cyl(0.11, 0.08, 0.18, '#B45309', [0, 0, 0]));
        [[0, 0.3, 0, 0.16], [0.08, 0.26, 0.05, 0.12], [-0.08, 0.27, -0.03, 0.13], [0.02, 0.4, -0.02, 0.1]].forEach(function (l) {
          add(kit.box(l[3], l[3], l[3], '#16A34A', [l[0], l[1] - l[3] / 2, l[2]]));
        });
        break;
      case 'laptop': {
        add(kit.box(0.4, 0.025, 0.28, '#9CA3AF', [0, 0, 0]));
        var scr = kit.box(0.4, 0.26, 0.02, '#374151', null);
        scr.position.set(0, 0.15, -0.13);
        scr.rotation.x = -0.25;
        add(scr);
        var glow = kit.box(0.36, 0.22, 0.005, '#93C5FD', null);
        glow.material = kit.mat('#93C5FD', { emissive: '#3B82F6', emissiveIntensity: 0.4 });
        glow.position.set(0, 0.15, -0.118);
        glow.rotation.x = -0.25;
        add(glow);
        break;
      }
      case 'clock':
        add(kit.box(0.12, 0.03, 0.12, '#374151', [0, 0, 0]));
        var face = kit.cyl(0.16, 0.16, 0.06, '#F9FAFB', null, 24);
        face.rotation.x = Math.PI / 2;
        face.position.set(0, 0.2, 0);
        add(face);
        var hand1 = kit.box(0.015, 0.1, 0.01, '#111827', null);
        hand1.position.set(0, 0.24, 0.035);
        add(hand1);
        var hand2 = kit.box(0.07, 0.015, 0.01, '#111827', null);
        hand2.position.set(0.03, 0.2, 0.035);
        add(hand2);
        break;
      case 'trophy':
        add(kit.box(0.18, 0.06, 0.18, '#78350F', [0, 0, 0]));
        add(kit.cyl(0.03, 0.04, 0.1, '#EAB308', [0, 0.06, 0]));
        add(kit.cyl(0.12, 0.06, 0.16, '#FACC15', [0, 0.16, 0]));
        break;
      default:
        return null;
    }
    return g;
  }

  S3D.stages.classroom = function (ctx) {
    var THREE = ctx.THREE, kit = ctx.kit, scene = ctx.scene, rand = ctx.rand;

    ctx.renderer.toneMappingExposure = 1.12;
    ctx.lights.hemi.intensity = 1.25;
    ctx.lights.sun.color.set('#FFF4E5');
    ctx.lights.sun.position.set(-4, 8, 7);
    scene.background = new THREE.Color('#F3EEE6');

    // ---- cuarto ----
    var floorC = pick(rand, ['#C99B6D', '#B98B5E', '#D2A97F']);
    scene.add(kit.box(18, 0.1, 14, floorC, [0, -0.1, 0]));
    for (var i = -8; i <= 8; i++) scene.add(kit.box(0.02, 0.005, 14, '#A97C52', [i * 0.55, 0, 0])); // tablas
    var wallC = pick(rand, ['#F4ECDD', '#E3EEF1', '#F3E3DC', '#E5F0E1', '#EEE7F4']);
    scene.add(kit.box(18, 5.6, 0.2, wallC, [0, 0, WALL_Z - 0.1]));
    scene.add(kit.box(18, 0.32, 0.06, '#9A6B4A', [0, 0, WALL_Z + 0.03]));               // zócalo
    scene.add(kit.box(18, 0.06, 0.05, '#FFFFFF', [0, 4.0, WALL_Z + 0.02]));             // moldura

    // ---- pizarra ----
    var bottom = BOARD.cy - BOARD.h / 2;
    scene.add(kit.box(BOARD.w + 0.26, BOARD.h + 0.26, 0.08, '#8A5A3B', [BOARD.cx, bottom - 0.13, WALL_Z + 0.04]));
    scene.add(kit.box(BOARD.w, BOARD.h, 0.04, '#2D5A47', [BOARD.cx, bottom, WALL_Z + 0.1], { roughness: 0.95 }));
    scene.add(kit.box(BOARD.w * 0.92, 0.05, 0.14, '#8A5A3B', [BOARD.cx, bottom - 0.1, WALL_Z + 0.16]));  // bandeja
    scene.add(kit.box(0.09, 0.03, 0.03, '#F8FAFC', [BOARD.cx + 1.4, bottom - 0.05, WALL_Z + 0.16]));     // tiza
    scene.add(kit.box(0.2, 0.07, 0.07, '#EAB308', [BOARD.cx - 1.6, bottom - 0.05, WALL_Z + 0.16]));      // borrador

    // ---- escritorio del profesor (atrás a la izquierda) ----
    var desk = { x: -3.9, z: -2.35 };
    scene.add(kit.box(1.6, 0.07, 0.8, '#9C6B47', [desk.x, 0.74, desk.z]));
    scene.add(kit.box(1.5, 0.6, 0.04, '#7C5236', [desk.x, 0.14, desk.z - 0.36]));
    [[-0.72, -0.34], [0.72, -0.34], [-0.72, 0.34], [0.72, 0.34]].forEach(function (o) {
      scene.add(kit.box(0.07, 0.74, 0.07, '#6E4A31', [desk.x + o[0], 0, desk.z + o[1]]));
    });

    // ---- decoración por semilla (no son piezas: nunca tapan lugares) ----
    function windowAt(x) {
      scene.add(kit.box(1.5, 1.6, 0.08, '#FFFFFF', [x, 1.35, WALL_Z + 0.02]));
      var glass = kit.box(1.32, 1.42, 0.02, '#BFE3F7', [x, 1.44, WALL_Z + 0.07]);
      glass.material = kit.mat('#BFE3F7', { emissive: '#BFE3F7', emissiveIntensity: 0.55 });
      scene.add(glass);
      scene.add(kit.box(0.05, 1.42, 0.03, '#FFFFFF', [x, 1.44, WALL_Z + 0.09]));
      scene.add(kit.box(1.32, 0.05, 0.03, '#FFFFFF', [x, 2.12, WALL_Z + 0.09]));
    }
    function shelfAt(x) {
      scene.add(kit.box(1.2, 1.9, 0.36, '#8B5E3C', [x, 0, WALL_Z + 0.2]));
      [0.45, 1.05, 1.62].forEach(function (y) {
        scene.add(kit.box(1.08, 0.04, 0.3, '#A9744F', [x, y, WALL_Z + 0.24]));
        for (var k = 0; k < 7; k++) {
          var c = pick(rand, ['#DC2626', '#2563EB', '#16A34A', '#CA8A04', '#7C3AED', '#0891B2']);
          var hb = 0.32 + rand() * 0.12;
          scene.add(kit.box(0.1, hb, 0.22, c, [x - 0.42 + k * 0.14, y + 0.04, WALL_Z + 0.25]));
        }
      });
    }
    function posterAt(x) {
      var c = pick(rand, ['#FDE68A', '#BFDBFE', '#FBCFE8', '#BBF7D0']);
      scene.add(kit.box(0.9, 1.2, 0.02, c, [x, 1.5, WALL_Z + 0.02]));
      scene.add(kit.box(0.6, 0.08, 0.01, '#475569', [x, 2.35, WALL_Z + 0.04]));
      scene.add(kit.box(0.45, 0.45, 0.01, ctx.brand.secondaryColor, [x, 1.75, WALL_Z + 0.04]));
      scene.add(kit.box(0.6, 0.05, 0.01, '#94A3B8', [x, 1.62, WALL_Z + 0.04]));
    }
    function wallClockAt(x) {
      var face = kit.cyl(0.26, 0.26, 0.05, '#FFFFFF', null, 28);
      face.rotation.x = Math.PI / 2;
      face.position.set(x, 3.3, WALL_Z + 0.04);
      scene.add(face);
      var h = kit.box(0.03, 0.16, 0.02, '#111827', null);
      h.position.set(x, 3.36, WALL_Z + 0.08);
      scene.add(h);
      var m = kit.box(0.2, 0.025, 0.02, '#111827', null);
      m.position.set(x + 0.08, 3.3, WALL_Z + 0.08);
      scene.add(m);
    }
    var leftDecor = pick(rand, [windowAt, posterAt, shelfAt]);
    var rightDecor = pick(rand, [windowAt, shelfAt, posterAt]);
    leftDecor(-5.6);
    rightDecor(4.4);
    if (rand() < 0.7) wallClockAt(pick(rand, [-2.95, 3.1]));
    if (rand() < 0.75) {
      var plant = makeProp(ctx, 'plant');
      plant.scale.setScalar(2.4);
      plant.position.set(pick(rand, [5.8, -6.0]), 0, -2.6);
      scene.add(plant);
    }

    // ---- lugares ----
    var inner = BOARD.w - 0.3;
    var third = inner / 3;
    var cardH = BOARD.h - CHALK_H - 0.3;
    var cardCy = bottom + 0.15 + cardH / 2;
    function surf(cx) {
      return { kind: 'surface', pos: [cx, cardCy, BOARD.face], right: [1, 0, 0], up: [0, 1, 0], size: [third - 0.14, cardH] };
    }
    var spots = {
      board_left: surf(BOARD.cx - third),
      board: surf(BOARD.cx),
      board_right: surf(BOARD.cx + third),
      desk: { kind: 'floor', pos: [desk.x + 0.25, 0.775, desk.z + 0.1], yaw: 0.3, anchorY: 0.75, propScale: 1 },
      left: { kind: 'floor', pos: [-2.6, 0, -1.35], yaw: 0.45, anchorY: 1.25, propScale: 2.2 },
      center: { kind: 'floor', pos: [0, 0, -0.3], yaw: 0, anchorY: 1.25, propScale: 2.2 },
      right: { kind: 'floor', pos: [2.6, 0, -1.35], yaw: -0.45, anchorY: 1.25, propScale: 2.2 },
    };

    var shots = {
      wide: { pos: [0.2, 2.1, 3.6], look: [0.2, 1.6, -2.0], fov: 46 },
      focus: { pos: [0, 2.0, 1.3], look: [0, 1.95, -3.2], fov: 46 },
      over_shoulder: { pos: [3.9, 1.95, 0.7], look: [-0.6, 1.8, -3.0], fov: 44 },
      left: { pos: [-1.6, 2.0, 0.8], look: [-1.6, 1.9, -3.2], fov: 44 },
      right: { pos: [1.6, 2.0, 0.8], look: [1.6, 1.9, -3.2], fov: 44 },
      two_shot: { pos: [0, 1.75, 2.6], look: [0, 1.3, -1.4], fov: 46 },
      close: { pos: [1.35, 1.6, 0.7], look: [2.6, 1.4, -1.35], fov: 36 },
    };

    // ---- tiza (franja superior de la pizarra) ----
    var chalkEl = document.createElement('div');
    chalkEl.className = 'ov-item ov-chalk';
    chalkEl.style.width = Math.round((BOARD.w - 0.3) * 220) + 'px';
    chalkEl.style.height = Math.round(CHALK_H * 220) + 'px';
    var chalkTxt = document.createElement('div');
    chalkTxt.className = 'ov-chalk-text';
    chalkEl.appendChild(chalkTxt);
    document.getElementById('ov').appendChild(chalkEl);
    var chalkSpot = { kind: 'surface', pos: [BOARD.cx, bottom + BOARD.h - CHALK_H / 2 - 0.06, BOARD.face], right: [1, 0, 0], up: [0, 1, 0], size: [BOARD.w - 0.3, CHALK_H] };

    function seek(t, acts) {
      var text = '';
      var shown = 0;
      var alpha = 0;
      acts.forEach(function (ta) {
        var ac = ta.action;
        if (ac.do !== 'stage' || t < ta.start) return;
        if (ac.name === 'write') {
          text = ac.args.text;
          shown = Math.ceil(text.length * M.track(t, ta.start, ta.end));
          alpha = 1;
        } else if (ac.name === 'erase') {
          alpha = 1 - M.track(t, ta.start, ta.end);
          if (alpha <= 0) text = '';
        }
      });
      chalkTxt.textContent = text.slice(0, shown);
      chalkEl.style.opacity = alpha.toFixed(4);
      chalkEl.style.visibility = text && alpha > 0 ? 'visible' : 'hidden';
    }

    return {
      spots: spots,
      shots: shots,
      makeProp: function (name, spot) {
        var p = makeProp(ctx, name);
        if (p) p.scale.setScalar(spot.propScale || 1);
        return p;
      },
      extraSurfaces: [{ el: chalkEl, spot: chalkSpot }],
      seek: seek,
    };
  };
})();
