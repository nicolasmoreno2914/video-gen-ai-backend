/* Escenario: aula con pizarra. Unidades: metros aprox. Piso en y=0, pared del fondo en z=-3.
 * Lugares (spots):
 *   board_left / board / board_right  → tercios de la pizarra (superficies: ahí se pegan tarjetas)
 *   desk                               → sobre el escritorio (objetos)
 *   left / center / right              → piso (actores, objetos, tarjetas flotantes)
 * Tomas: wide, focus, over_shoulder, left, right, two_shot, close.
 */
(function () {
  'use strict';
  var S3D = window.S3D;

  var BOARD = { cx: 0, cy: 2.15, z: -2.9, w: 5.4, h: 2.3 };

  S3D.stages.classroom = function (ctx) {
    var kit = ctx.kit;
    var scene = ctx.scene;
    var rand = ctx.rand;

    scene.background = new ctx.THREE.Color('#EDE6DA');

    // Piso, pared del fondo y zócalo
    scene.add(kit.box(16, 0.1, 12, '#C99B6D', [0, -0.1, 0]));
    // Variedad por semilla: tono de pared
    var walls = ['#EFE7D8', '#E4ECEF', '#F1E4E0', '#E6EFE2'];
    scene.add(kit.box(16, 5.2, 0.2, walls[Math.floor(rand() * walls.length)], [0, 0, -3.1]));
    scene.add(kit.box(16, 0.35, 0.24, '#B9896A', [0, 0, -3.0]));

    // Pizarra: marco de madera + superficie verde
    scene.add(kit.box(BOARD.w + 0.3, BOARD.h + 0.3, 0.1, '#8A5A3B', [BOARD.cx, BOARD.cy - BOARD.h / 2 - 0.15, -3.0]));
    scene.add(kit.box(BOARD.w, BOARD.h, 0.06, '#2F5D4A', [BOARD.cx, BOARD.cy - BOARD.h / 2, -2.93]));
    scene.add(kit.box(BOARD.w * 0.9, 0.06, 0.16, '#8A5A3B', [BOARD.cx, BOARD.cy - BOARD.h / 2 - 0.08, -2.86]));

    // Escritorio
    var desk = { x: -2.6, z: 0.4 };
    scene.add(kit.box(1.8, 0.08, 0.9, '#9C6B47', [desk.x, 0.74, desk.z]));
    [[-0.8, -0.38], [0.8, -0.38], [-0.8, 0.38], [0.8, 0.38]].forEach(function (o) {
      scene.add(kit.box(0.08, 0.74, 0.08, '#6E4A31', [desk.x + o[0], 0, desk.z + o[1]]));
    });

    var third = BOARD.w / 3;
    var surf = function (cx) {
      return { kind: 'surface', pos: [cx, BOARD.cy, -2.88], right: [1, 0, 0], up: [0, 1, 0], size: [third - 0.2, BOARD.h - 0.3] };
    };
    var spots = {
      board_left: surf(BOARD.cx - third),
      board: surf(BOARD.cx),
      board_right: surf(BOARD.cx + third),
      desk: { kind: 'floor', pos: [desk.x, 0.78, desk.z], anchorY: 0.6 },
      left: { kind: 'floor', pos: [-3.6, 0, -0.6], yaw: 0.35 },
      center: { kind: 'floor', pos: [0, 0, 0.6], yaw: 0 },
      right: { kind: 'floor', pos: [3.6, 0, -0.6], yaw: -0.35 },
    };

    var shots = {
      wide: { pos: [0, 2.7, 8.2], look: [0, 1.75, -1.2], fov: 42 },
      focus: { pos: [0, 2.25, 3.4], look: [0, 2.1, -3], fov: 44 },
      over_shoulder: { pos: [3.9, 2.1, 2.3], look: [-0.2, 2.0, -3], fov: 42 },
      left: { pos: [-1.8, 2.3, 3.2], look: [-1.8, 2.05, -3], fov: 40 },
      right: { pos: [1.8, 2.3, 3.2], look: [1.8, 2.05, -3], fov: 40 },
      two_shot: { pos: [0, 1.9, 5.2], look: [0, 1.3, -0.6], fov: 40 },
      close: { pos: [2.1, 1.8, 2.8], look: [3.4, 1.45, -0.6], fov: 38 },
    };

    return { spots: spots, shots: shots, makeProp: null, seek: null };
  };
})();
