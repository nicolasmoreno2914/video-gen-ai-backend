/* Objetos de las escenas de mundo (escala real en metros, base en y=0, frente hacia +z), low-poly
 * con colores planos. S3D.props.world(ctx, nombre) → THREE.Group o null.
 * Un objeto animado expone group.userData.tick(t) (lo llama el escenario en cada seek): todo es
 * función pura de t, como el resto del runtime.
 */
(function () {
  'use strict';
  var S3D = window.S3D;
  S3D.props = S3D.props || {};

  function duck(ctx, male) {
    var THREE = ctx.THREE, kit = ctx.kit;
    var g = new THREE.Group();
    var body = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8), kit.mat(male ? '#9CA3AF' : '#A16207'));
    body.scale.set(1.35, 0.8, 0.95);
    body.position.y = 0.12;
    body.castShadow = true;
    g.add(body);
    var head = new THREE.Mesh(new THREE.SphereGeometry(0.085, 10, 8), kit.mat(male ? '#15803D' : '#854D0E'));
    head.position.set(0.17, 0.27, 0);
    head.castShadow = true;
    g.add(head);
    var bill = kit.box(0.09, 0.03, 0.06, '#F59E0B', [0.27, 0.245, 0]);
    g.add(bill);
    g.add(kit.box(0.14, 0.05, 0.2, male ? '#6B7280' : '#78350F', [-0.05, 0.16, 0])); // alas
    if (male) g.add(kit.box(0.02, 0.02, 0.17, '#F8FAFC', [0.12, 0.2, 0]));             // collar
    return g;
  }

  function cornPlant(ctx, h) {
    var THREE = ctx.THREE, kit = ctx.kit;
    var g = new THREE.Group();
    g.add(kit.cyl(0.035, 0.05, h, '#4D7C0F', [0, 0, 0], 6));
    for (var i = 0; i < 6; i++) {
      var leaf = kit.box(0.7, 0.02, 0.12, i % 2 ? '#65A30D' : '#4D7C0F', null);
      leaf.position.set(0, 0.35 + i * (h * 0.13), 0);
      leaf.rotation.set(0, (i * 2.1) % 6.28, 0.35);
      leaf.geometry.translate(0.35, 0, 0);
      g.add(leaf);
    }
    g.add(kit.box(0.08, 0.28, 0.08, '#FDE047', [0.06, h * 0.55, 0.05]));   // mazorca
    g.add(kit.box(0.02, 0.22, 0.02, '#FACC15', [0, h, 0]));                // espiga
    return g;
  }

  function make(ctx, name) {
    var THREE = ctx.THREE, kit = ctx.kit;
    var g = new THREE.Group();
    var add = function (m) { g.add(m); return m; };
    switch (name) {
      case 'duck':
        add(duck(ctx, true));
        g.userData.tick = function (t) { g.children[0].position.y = 0.02 * Math.sin(t * 2.1); g.children[0].rotation.y = 0.15 * Math.sin(t * 0.7); };
        break;
      case 'ducks': {
        // Bandada en fila: 6 patos repartidos en ~2,6 m, cada uno con su vaivén
        for (var i = 0; i < 6; i++) {
          var d = duck(ctx, i === 2);
          d.position.set(-1.3 + i * 0.52, 0, ((i * 37) % 5) * 0.06 - 0.12);
          d.rotation.y = (i % 2 ? 0.25 : -0.2);
          add(d);
        }
        g.userData.tick = function (t) {
          g.children.forEach(function (c, k) { c.position.y = 0.025 * Math.sin(t * 2 + k * 1.3); c.position.x = -1.3 + k * 0.52 + 0.06 * Math.sin(t * 0.5 + k); });
        };
        break;
      }
      case 'corn':
        // Fila de 3 matas de maíz (~2 m de alto)
        [-0.55, 0, 0.55].forEach(function (x, k) { var c = cornPlant(ctx, 1.9 + k * 0.12); c.position.x = x; c.rotation.y = k; add(c); });
        g.userData.tick = function (t) { g.children.forEach(function (c, k) { c.rotation.z = 0.025 * Math.sin(t * 1.1 + k); }); };
        break;
      case 'beans':
        [-0.4, 0.4].forEach(function (x) {
          add(kit.cyl(0.015, 0.02, 0.9, '#3F6212', [x, 0, 0], 5));
          for (var j = 0; j < 4; j++) add(kit.box(0.16, 0.12, 0.02, '#84CC16', [x + (j % 2 ? 0.08 : -0.08), 0.2 + j * 0.18, 0.02]));
        });
        break;
      case 'squash': {
        var s = new THREE.Mesh(new THREE.SphereGeometry(0.26, 10, 8), kit.mat('#EA580C'));
        s.scale.set(1.1, 0.75, 1);
        s.position.y = 0.2;
        s.castShadow = true;
        add(s);
        add(kit.cyl(0.03, 0.04, 0.1, '#3F6212', [0, 0.36, 0], 5));
        for (var q = 0; q < 5; q++) add(kit.box(0.6, 0.03, 0.5, q % 2 ? '#15803D' : '#16A34A', [Math.cos(q * 1.3) * 0.55, 0.02 + q * 0.01, Math.sin(q * 1.3) * 0.45]));
        g.scale.setScalar(1.8);
        break;
      }
      case 'seeds':
        [[0, '#FACC15'], [0.12, '#DC2626'], [-0.12, '#F5F5F4']].forEach(function (sd) {
          var m = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), kit.mat(sd[1]));
          m.scale.set(1.3, 0.8, 1);
          m.position.set(sd[0], 0.05, 0);
          m.castShadow = true;
          add(m);
        });
        break;
      case 'tree': {
        add(kit.cyl(0.14, 0.2, 1.4, '#7C4A26', [0, 0, 0], 7));
        [[0, 1.9, 0, 1.0], [0.45, 1.6, 0.2, 0.7], [-0.4, 1.7, -0.15, 0.75]].forEach(function (b) {
          var m = new THREE.Mesh(new THREE.IcosahedronGeometry(b[3], 0), kit.mat('#15803D'));
          m.position.set(b[0], b[1], b[2]);
          m.castShadow = true;
          add(m);
        });
        break;
      }
      case 'rock': {
        var r = new THREE.Mesh(new THREE.DodecahedronGeometry(0.45, 0), kit.mat('#9CA3AF'));
        r.scale.set(1.3, 0.75, 1);
        r.position.y = 0.3;
        r.castShadow = true;
        add(r);
        break;
      }
      case 'house':
        add(kit.box(2.6, 1.8, 2.2, '#FDE68A', [0, 0, 0]));
        var roof = new THREE.Mesh(new THREE.ConeGeometry(2.1, 1.1, 4), kit.mat('#B91C1C'));
        roof.position.y = 2.35;
        roof.rotation.y = Math.PI / 4;
        roof.scale.set(1.0, 1, 0.85);
        roof.castShadow = true;
        add(roof);
        add(kit.box(0.5, 1.0, 0.05, '#7C2D12', [0, 0, 1.11]));
        add(kit.box(0.5, 0.45, 0.05, '#BAE6FD', [0.8, 0.8, 1.11]));
        add(kit.box(0.5, 0.45, 0.05, '#BAE6FD', [-0.8, 0.8, 1.11]));
        break;
      case 'pumpjack': {
        // Balancín petrolero: base, poste en A, viga que cabecea (tick), cabeza de caballo y contrapeso
        add(kit.box(2.6, 0.18, 0.9, '#57534E', [0, 0, 0]));
        add(kit.box(0.14, 1.7, 0.14, '#1F2937', [0.1, 0.18, -0.25]));
        add(kit.box(0.14, 1.7, 0.14, '#1F2937', [0.1, 0.18, 0.25]));
        var beam = new THREE.Group();
        beam.position.set(0.1, 1.95, 0);
        beam.add(kit.box(2.8, 0.18, 0.18, '#F59E0B', [0, -0.09, 0]));
        var headM = kit.box(0.35, 0.8, 0.3, '#F59E0B', [1.45, -0.55, 0]);
        beam.add(headM);
        beam.add(kit.box(0.5, 0.5, 0.4, '#374151', [-1.25, -0.6, 0]));
        add(beam);
        add(kit.cyl(0.03, 0.03, 1.4, '#9CA3AF', [1.55, 0.18, 0], 6));      // varilla
        add(kit.box(0.5, 0.3, 0.5, '#6B7280', [-0.9, 0.18, 0]));           // motor
        g.userData.tick = function (t) { beam.rotation.z = 0.22 * Math.sin(t * 1.6); };
        break;
      }
      case 'tank':
        add(kit.cyl(1.0, 1.0, 2.2, '#E5E7EB', [0, 0, 0], 16));
        add(kit.cyl(1.02, 1.02, 0.12, '#B91C1C', [0, 1.5, 0], 16));
        add(kit.box(0.1, 2.3, 0.1, '#6B7280', [0.95, 0, 0.2]));
        break;
      case 'barrel':
        add(kit.cyl(0.3, 0.3, 0.9, '#1D4ED8', [0, 0, 0], 12));
        add(kit.cyl(0.31, 0.31, 0.05, '#1E3A8A', [0, 0.3, 0], 12));
        add(kit.cyl(0.31, 0.31, 0.05, '#1E3A8A', [0, 0.62, 0], 12));
        break;
      case 'truck':
        add(kit.box(1.0, 1.2, 1.4, '#DC2626', [1.0, 0.35, 0]));
        add(kit.box(0.05, 0.45, 1.1, '#BAE6FD', [1.51, 0.9, 0]));
        add(kit.box(2.2, 1.1, 1.5, '#E5E7EB', [-0.7, 0.35, 0]));
        [[1.0, 0.72], [-0.3, 0.72], [-1.3, 0.72], [1.0, -0.72], [-0.3, -0.72], [-1.3, -0.72]].forEach(function (w) {
          var m = kit.cyl(0.32, 0.32, 0.22, '#111827', null, 12);
          m.rotation.x = Math.PI / 2;
          m.position.set(w[0], 0.32, w[1]);
          add(m);
        });
        break;
      case 'tractor':
        add(kit.box(1.4, 0.7, 1.0, '#16A34A', [0.2, 0.45, 0]));
        add(kit.box(0.9, 0.9, 0.9, '#15803D', [-0.5, 0.9, 0]));
        add(kit.box(0.85, 0.6, 0.92, '#BAE6FD', [-0.5, 1.15, 0]));
        [[-0.6, 0.55, 0.6], [0.8, 0.35, 0.4]].forEach(function (w) {
          [-1, 1].forEach(function (side) {
            var m = kit.cyl(w[1], w[1], 0.3, '#111827', null, 12);
            m.rotation.x = Math.PI / 2;
            m.position.set(w[0], w[1], side * w[2]);
            add(m);
          });
        });
        break;
      case 'cow':
        add(kit.box(1.3, 0.65, 0.55, '#F8FAFC', [0, 0.65, 0]));
        add(kit.box(0.5, 0.3, 0.56, '#111827', [-0.2, 1.0, 0]));            // mancha
        add(kit.box(0.4, 0.4, 0.4, '#F8FAFC', [0.8, 0.95, 0]));
        add(kit.box(0.2, 0.15, 0.3, '#FBCFE8', [1.0, 0.9, 0]));
        [[0.45, 0.2], [0.45, -0.2], [-0.45, 0.2], [-0.45, -0.2]].forEach(function (l) { add(kit.box(0.14, 0.65, 0.14, '#E5E7EB', [l[0], 0, l[1]])); });
        break;
      case 'fence':
        for (var f = 0; f < 4; f++) add(kit.box(0.1, 0.9, 0.1, '#A16207', [-0.9 + f * 0.6, 0, 0]));
        add(kit.box(2.0, 0.08, 0.05, '#CA8A04', [0, 0.35, 0]));
        add(kit.box(2.0, 0.08, 0.05, '#CA8A04', [0, 0.7, 0]));
        break;
      default:
        return null;
    }
    return g;
  }

  S3D.props.world = make;
})();
