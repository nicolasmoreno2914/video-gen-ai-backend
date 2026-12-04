/* Escenario: estudio de exhibición. Un objeto real de la biblioteca (corazón, tensiómetro, motor…) grande al
 * centro sobre una base giratoria, fondo limpio de estudio y dos paneles flotantes para las tarjetas.
 * Unidades ≈ metros. Piso en y=0; el objeto central en el origen.
 *
 * Lugares (spots):
 *   center                    → el objeto protagonista (grande)
 *   left / right              → un segundo objeto (más chico) o el presentador
 *   panel_left / panel_right  → paneles flotantes (superficies: tarjetas pegadas)
 * Tomas: wide, focus (el objeto de cerca), close (ángulo bajo, muy cerca), left, right, over_shoulder.
 * Variedad por semilla: color del estudio y del aro de luz.
 */
(function () {
  'use strict';
  var S3D = window.S3D;

  function pick(rand, list) { return list[Math.floor(rand() * list.length)]; }

  var PANEL = { x: 2.6, y: 1.45, z: -0.7, yaw: 0.38, w: 1.3, h: 1.35 };
  var TURNTABLE_H = 0.12;

  S3D.stages.studio = function (ctx) {
    var THREE = ctx.THREE, kit = ctx.kit, scene = ctx.scene, rand = ctx.rand;

    // Paletas de estudio: fondo, piso, base y aro (el aro toma el color de la marca)
    var pal = pick(rand, [
      { bg: '#1E293B', floor: '#273449', base: '#334155', exposure: 1.2 },
      { bg: '#0F3B46', floor: '#164E5B', base: '#1F5F6E', exposure: 1.2 },
      { bg: '#E7ECF3', floor: '#D9E0EA', base: '#F8FAFC', exposure: 1.05 },
      { bg: '#2A2344', floor: '#352D55', base: '#433A66', exposure: 1.2 },
    ]);
    ctx.renderer.toneMappingExposure = pal.exposure;
    ctx.lights.hemi.intensity = 1.45;
    ctx.lights.sun.color.set('#FFFFFF');
    ctx.lights.sun.position.set(3, 7, 6);
    scene.background = new THREE.Color(pal.bg);

    // Fondo infinito: piso amplio + pared curva (sin esquinas visibles)
    scene.add(kit.box(30, 0.1, 30, pal.floor, [0, -0.1, 0]));
    var curve = new THREE.Mesh(
      new THREE.CylinderGeometry(9, 9, 12, 48, 1, true, Math.PI * 0.62, Math.PI * 0.76),
      kit.mat(pal.bg, { roughness: 1 }),
    );
    curve.material.side = THREE.BackSide;
    curve.position.set(0, 5.9, 2);
    scene.add(curve);

    // Luz de contorno detrás del objeto: lo separa del fondo
    var rim = new THREE.PointLight('#FFFFFF', 18, 9, 2);
    rim.position.set(-1.5, 3.2, -2.5);
    scene.add(rim);

    // Base giratoria con aro de luz
    var accent = (ctx.brand && ctx.brand.secondaryColor) || '#38BDF8';
    scene.add(kit.cyl(1.0, 1.08, TURNTABLE_H, pal.base, [0, 0, 0], 40));
    var ring = kit.cyl(1.09, 1.09, 0.025, accent, [0, TURNTABLE_H * 0.45, 0], 40);
    ring.material = kit.mat(accent, { emissive: accent, emissiveIntensity: 0.9 });
    scene.add(ring);

    // Paneles flotantes (vidrio esmerilado con borde de color)
    function panel(side) {
      var yaw = side * -PANEL.yaw;
      var g = new THREE.Group();
      // Solo el marco (vacío no parece una tarjeta en blanco): esquinas de luz del color de la marca
      var W2 = (PANEL.w + 0.1) / 2, H2 = (PANEL.h + 0.1) / 2, L = 0.32, T = 0.035;
      [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(function (c) {
        var hb = kit.box(L, T, T, accent, [c[0] * (W2 - L / 2), c[1] * H2 - T / 2, 0]);
        var vb = kit.box(T, L, T, accent, [c[0] * W2, c[1] * (H2 - L / 2) - L / 2, 0]);
        hb.material = vb.material = kit.mat(accent, { emissive: accent, emissiveIntensity: 0.8 });
        g.add(hb);
        g.add(vb);
      });
      g.position.set(side * PANEL.x, PANEL.y, PANEL.z);
      g.rotation.y = yaw;
      scene.add(g);
      var right = [Math.cos(yaw), 0, -Math.sin(yaw)];
      var normal = [Math.sin(yaw), 0, Math.cos(yaw)];
      return {
        kind: 'surface',
        pos: [side * PANEL.x + normal[0] * 0.03, PANEL.y, PANEL.z + normal[2] * 0.03],
        right: right, up: [0, 1, 0], size: [PANEL.w, PANEL.h],
      };
    }

    var spots = {
      center: { kind: 'floor', pos: [0, TURNTABLE_H, 0], yaw: 0, anchorY: 1.3, propScale: 2.4, modelScale: 1 },
      left: { kind: 'floor', pos: [-1.75, 0, 0.55], yaw: 0.5, anchorY: 1.1, propScale: 2.0, modelScale: 0.75 },
      right: { kind: 'floor', pos: [1.75, 0, 0.55], yaw: -0.5, anchorY: 1.1, propScale: 2.0, modelScale: 0.75 },
      panel_left: panel(-1),
      panel_right: panel(1),
    };

    var shots = {
      wide: { pos: [0, 1.85, 4.7], look: [0, 0.95, -0.4], fov: 42 },
      focus: { pos: [0, 1.25, 2.1], look: [0, 0.78, 0], fov: 40 },
      close: { pos: [0.25, 0.9, 1.5], look: [0, 0.75, 0], fov: 34 },
      left: { pos: [-1.3, 1.6, 2.9], look: [-1.7, 1.15, -0.6], fov: 42 },
      right: { pos: [1.3, 1.6, 2.9], look: [1.7, 1.15, -0.6], fov: 42 },
      over_shoulder: { pos: [2.7, 1.7, 2.6], look: [-0.5, 0.95, -0.3], fov: 42 },
      two_shot: { pos: [0, 1.6, 3.8], look: [0, 1.0, -0.2], fov: 44 },
    };

    return {
      spots: spots,
      shots: shots,
      // El estudio exhibe objetos de la biblioteca: sin pedestal (ya hay base) y más grandes que en el aula
      modelOpts: { pedestal: false, heights: { small: 0.75, medium: 1.15, large: 1.35, huge: 1.5 } },
      seek: function () {},
    };
  };
})();
