/* Escenario: oficina / atención. Unidades ≈ metros. Piso en y=0, pared del fondo en z=-3.2.
 *
 * Lugares (spots):
 *   whiteboard_left / whiteboard_right → mitades del tablero blanco (superficies: "así no / así sí")
 *   screen                             → pantalla grande en la pared (superficie; acción screen escribe abajo)
 *   desk                               → sobre el escritorio (objetos)
 *   chair                              → detrás del escritorio (empleado)
 *   door                               → junto a la puerta (quien llega)
 *   cabinet / side_table               → mueble bajo (izq.) y mesa auxiliar (bajo el tablero): objetos
 *   left / center / right              → piso
 * Tomas: wide, focus (pantalla), left / right (mitades del tablero), two_shot, close, over_shoulder.
 * Variedad por semilla: color de pared, piso, decoración.
 */
(function () {
  'use strict';
  var S3D = window.S3D;
  var M = S3D.math;

  var WALL_Z = -3.2;
  var WB = { cx: -1.75, cy: 2.0, w: 3.5, h: 1.7 };
  var SCREEN = { cx: 2.25, cy: 2.2, w: 1.9, h: 1.1 };
  var PX = 220;

  function pick(rand, list) { return list[Math.floor(rand() * list.length)]; }

  S3D.stages.office = function (ctx) {
    var THREE = ctx.THREE, kit = ctx.kit, scene = ctx.scene, rand = ctx.rand;

    ctx.renderer.toneMappingExposure = 1.1;
    ctx.lights.hemi.intensity = 1.3;
    ctx.lights.sun.color.set('#F4F7FF');
    ctx.lights.sun.position.set(3, 9, 7);
    

    // ---- cuarto ----
    var floorC = pick(rand, ['#9AA5B1', '#B9A486', '#7C8A98', '#A2B59E']);
    scene.add(kit.box(18, 0.1, 14, floorC, [0, -0.1, 0], { roughness: 1 }));
    for (var i = -6; i <= 6; i++) scene.add(kit.box(18, 0.004, 0.02, '#7D8794', [0, 0, i * 1.0]));   // juntas de baldosa
    // Colores bien distintos entre sí (≥ 25 de diferencia en algún canal): la variedad se nota
    var wallC = pick(rand, ['#B9D0EE', '#F0D29C', '#AEDDBD', '#E9AFCB']);
    scene.add(kit.box(18, 5.6, 0.2, wallC, [0, 0, WALL_Z - 0.1]));
    scene.background = new THREE.Color(wallC);
    scene.add(kit.box(18, 0.14, 0.04, '#64748B', [0, 0, WALL_Z + 0.02]));                  // zócalo
    // Pared de marca: un tinte suave del color primario (si fuera el color pleno, la camisa del
    // presentador, que es de ese color, se perdería contra la pared)
    var tint = '#' + new THREE.Color(wallC).lerp(new THREE.Color(ctx.brand.primaryColor), 0.22).getHexString();
    var accent = kit.box(3.0, 5.6, 0.04, tint, [SCREEN.cx, 0, WALL_Z + 0.01]);
    scene.add(accent);                                                                       // pared de marca

    // ---- tablero blanco ----
    var wbBottom = WB.cy - WB.h / 2;
    scene.add(kit.box(WB.w + 0.12, WB.h + 0.12, 0.05, '#94A3B8', [WB.cx, wbBottom - 0.06, WALL_Z + 0.03]));
    scene.add(kit.box(WB.w, WB.h, 0.03, '#FBFCFD', [WB.cx, wbBottom, WALL_Z + 0.07], { roughness: 0.4 }));
    scene.add(kit.box(0.03, WB.h - 0.2, 0.01, '#CBD5E1', [WB.cx, wbBottom + 0.1, WALL_Z + 0.09]));      // división
    scene.add(kit.box(WB.w * 0.6, 0.04, 0.1, '#94A3B8', [WB.cx, wbBottom - 0.06, WALL_Z + 0.12]));
    ['#DC2626', '#2563EB', '#16A34A'].forEach(function (c, k) {
      scene.add(kit.box(0.12, 0.025, 0.025, c, [WB.cx - 0.3 + k * 0.18, wbBottom - 0.02, WALL_Z + 0.13]));
    });

    // ---- pantalla de pared ----
    var scrBottom = SCREEN.cy - SCREEN.h / 2;
    scene.add(kit.box(SCREEN.w + 0.1, SCREEN.h + 0.1, 0.06, '#111827', [SCREEN.cx, scrBottom - 0.05, WALL_Z + 0.06]));
    var glass = kit.box(SCREEN.w, SCREEN.h, 0.01, '#1E293B', [SCREEN.cx, scrBottom, WALL_Z + 0.1]);
    glass.material = kit.mat('#1E293B', { emissive: '#0F172A', emissiveIntensity: 0.6, roughness: 0.3 });
    scene.add(glass);

    // ---- escritorio (mostrador de atención) ----
    var desk = { x: 2.1, z: -1.75 };
    scene.add(kit.box(1.9, 0.07, 0.85, '#E7E5E4', [desk.x, 0.76, desk.z]));
    var deskC = pick(rand, ['#475569', '#7C5236', '#1E3A5F', '#4D7C0F', '#9F1239']);
    scene.add(kit.box(1.9, 0.76, 0.06, deskC, [desk.x, 0, desk.z + 0.4]));             // frente
    scene.add(kit.box(0.06, 0.76, 0.8, deskC, [desk.x - 0.92, 0, desk.z]));
    scene.add(kit.box(0.06, 0.76, 0.8, deskC, [desk.x + 0.92, 0, desk.z]));
    // silla
    scene.add(kit.cyl(0.04, 0.04, 0.42, '#1F2937', [desk.x - 0.1, 0, desk.z - 0.75], 8));
    scene.add(kit.box(0.5, 0.08, 0.48, '#334155', [desk.x - 0.1, 0.42, desk.z - 0.75]));
    scene.add(kit.box(0.5, 0.55, 0.07, '#334155', [desk.x - 0.1, 0.5, desk.z - 1.0]));

    // ---- puerta ----
    var doorX = 4.6;
    scene.add(kit.box(1.1, 2.2, 0.06, '#8B5E3C', [doorX, 0, WALL_Z + 0.03]));
    scene.add(kit.box(1.24, 2.3, 0.04, '#E5E7EB', [doorX, 0, WALL_Z + 0.005]));
    scene.add(kit.box(0.08, 0.04, 0.06, '#D4D4D8', [doorX - 0.4, 1.0, WALL_Z + 0.08]));

    // ---- mueble bajo (izquierda) y mesa auxiliar (bajo el tablero): lugares para objetos ----
    var cab = { x: -4.0, z: -2.6 };
    scene.add(kit.box(1.1, 0.92, 0.5, '#CBD5E1', [cab.x, 0, cab.z]));
    scene.add(kit.box(1.14, 0.04, 0.54, '#94A3B8', [cab.x, 0.92, cab.z]));
    scene.add(kit.box(0.02, 0.8, 0.01, '#94A3B8', [cab.x, 0.06, cab.z + 0.255]));
    var side = { x: -0.7, z: -2.6 };
    scene.add(kit.box(0.9, 0.05, 0.5, '#E7E5E4', [side.x, 0.72, side.z]));
    [[-0.4, -0.2], [0.4, -0.2], [-0.4, 0.2], [0.4, 0.2]].forEach(function (o) {
      scene.add(kit.box(0.04, 0.72, 0.04, '#64748B', [side.x + o[0], 0, side.z + o[1]]));
    });

    // ---- decoración por semilla ----
    function plantAt(x, z) {
      var p = S3D.props.make(ctx, 'plant');
      p.scale.setScalar(2.6);
      p.position.set(x, 0, z);
      scene.add(p);
    }
    function coolerAt(x) {
      scene.add(kit.box(0.42, 1.0, 0.4, '#E5E7EB', [x, 0, WALL_Z + 0.3]));
      scene.add(kit.cyl(0.16, 0.16, 0.42, '#93C5FD', [x, 1.0, WALL_Z + 0.3], 14));
    }
    function frameAt(x) {
      var c = pick(rand, ['#FDE68A', '#BFDBFE', '#FBCFE8', '#BBF7D0']);
      scene.add(kit.box(0.8, 0.6, 0.03, '#1F2937', [x, 2.3, WALL_Z + 0.02]));
      scene.add(kit.box(0.7, 0.5, 0.01, c, [x, 2.35, WALL_Z + 0.04]));
    }
    var leftDecor = pick(rand, ['plant', 'cooler', 'frame']);
    if (leftDecor === 'plant') plantAt(-5.3, -2.5);
    else if (leftDecor === 'cooler') coolerAt(-5.3);
    else frameAt(-4.0);
    if (rand() < 0.6) plantAt(pick(rand, [3.6, 0.35]), -2.75);
    // lámparas de techo (solo se ven en tomas abiertas)
    [-1.8, 2.2].forEach(function (x) {
      var lamp = kit.box(1.2, 0.05, 0.3, '#F8FAFC', [x, 4.2, -1.2]);
      lamp.castShadow = false;
      scene.add(lamp);
    });

    // ---- lugares ----
    var half = (WB.w - 0.3) / 2;
    function wbSurf(cx) {
      return { kind: 'surface', pos: [cx, WB.cy, WALL_Z + 0.1], right: [1, 0, 0], up: [0, 1, 0], size: [half - 0.12, WB.h - 0.24] };
    }
    var spots = {
      whiteboard_left: wbSurf(WB.cx - half / 2 - 0.03),
      whiteboard_right: wbSurf(WB.cx + half / 2 + 0.03),
      screen: { kind: 'surface', pos: [SCREEN.cx, SCREEN.cy + 0.08, WALL_Z + 0.12], right: [1, 0, 0], up: [0, 1, 0], size: [SCREEN.w - 0.14, SCREEN.h - 0.3] },
      desk: { kind: 'floor', pos: [desk.x + 0.45, 0.795, desk.z + 0.05], yaw: -0.3, anchorY: 0.75, propScale: 1 },
      chair: { kind: 'floor', pos: [desk.x - 0.1, 0, desk.z - 0.55], yaw: -0.15, anchorY: 1.25, propScale: 2.2 },
      door: { kind: 'floor', pos: [doorX - 0.3, 0, -2.4], yaw: -0.9, anchorY: 1.25, propScale: 2.2 },
      left: { kind: 'floor', pos: [-2.7, 0, -1.2], yaw: 0.45, anchorY: 1.25, propScale: 2.2 },
      center: { kind: 'floor', pos: [0.55, 0, -0.75], yaw: 0.75, anchorY: 1.25, propScale: 2.2 },
      right: { kind: 'floor', pos: [3.3, 0, -0.6], yaw: -0.45, anchorY: 1.25, propScale: 2.2 },
      cabinet: { kind: 'floor', pos: [cab.x, 0.94, cab.z], yaw: 0.4, anchorY: 0.7, propScale: 1.4 },
      side_table: { kind: 'floor', pos: [side.x, 0.745, side.z], yaw: 0.2, anchorY: 0.7, propScale: 1.4 },
    };

    var shots = {
      wide: { pos: [0.4, 2.15, 3.7], look: [0.4, 1.55, -2.0], fov: 46 },
      focus: { pos: [2.25, 2.05, 0.4], look: [2.25, 2.1, -3.2], fov: 40 },
      left: { pos: [-2.55, 1.95, 0.4], look: [-2.55, 1.95, -3.2], fov: 38 },
      right: { pos: [-0.95, 1.95, 0.4], look: [-0.95, 1.95, -3.2], fov: 38 },
      two_shot: { pos: [0.2, 1.75, 1.9], look: [1.4, 1.25, -1.9], fov: 44 },
      close: { pos: [1.2, 1.6, 0.2], look: [2.0, 1.45, -2.3], fov: 34 },
      over_shoulder: { pos: [-0.5, 1.85, 1.2], look: [2.0, 1.35, -2.3], fov: 42 },
    };

    // ---- texto de la pantalla (franja inferior) ----
    var scrEl = document.createElement('div');
    scrEl.className = 'ov-item ov-screen';
    scrEl.style.width = Math.round((SCREEN.w - 0.14) * PX) + 'px';
    scrEl.style.height = Math.round(0.26 * PX) + 'px';
    var scrTxt = document.createElement('div');
    scrTxt.className = 'ov-screen-text';
    scrEl.appendChild(scrTxt);
    document.getElementById('ov').appendChild(scrEl);
    var scrSpot = { kind: 'surface', pos: [SCREEN.cx, scrBottom + 0.17, WALL_Z + 0.12], right: [1, 0, 0], up: [0, 1, 0], size: [SCREEN.w - 0.14, 0.26] };

    function seek(t, acts) {
      var text = '';
      var shown = 0;
      acts.forEach(function (ta) {
        var ac = ta.action;
        if (ac.do !== 'stage' || ac.name !== 'screen' || t < ta.start) return;
        text = ac.args.text;
        shown = Math.ceil(text.length * M.track(t, ta.start, ta.end));
      });
      scrTxt.textContent = text.slice(0, shown) + (text && shown < text.length ? '▍' : '');
      scrEl.style.visibility = text ? 'visible' : 'hidden';
      scrEl.style.opacity = '1';
    }

    return {
      spots: spots,
      shots: shots,
      makeProp: function (name, spot) {
        var p = S3D.props.make(ctx, name);
        if (p) p.scale.setScalar(spot.propScale || 1);
        return p;
      },
      extraSurfaces: [{ el: scrEl, spot: scrSpot }],
      seek: seek,
    };
  };
})();
