/* Objetos 3D compartidos por los escenarios. Cada uno: base en y=0 local, ~0,3–0,45 m de alto,
 * frente hacia +z. S3D.props.make(ctx, nombre) → THREE.Group (o null si no existe).
 * Los nombres válidos por escenario están en library/stages.ts.
 */
(function () {
  'use strict';
  var S3D = window.S3D;

  function make(ctx, name) {
    var THREE = ctx.THREE, kit = ctx.kit;
    var g = new THREE.Group();
    var add = function (m) { g.add(m); return m; };
    var at = function (m, x, y, z, rx, ry, rz) {
      m.position.set(x, y, z);
      m.rotation.set(rx || 0, ry || 0, rz || 0);
      return add(m);
    };
    switch (name) {
      case 'book':
        add(kit.box(0.34, 0.06, 0.24, '#C2410C', [0, 0, 0]));
        add(kit.box(0.32, 0.05, 0.23, '#1D4ED8', [0.01, 0.06, 0]));
        add(kit.box(0.3, 0.05, 0.22, '#15803D', [-0.01, 0.11, 0.01]));
        break;
      case 'globe': {
        add(kit.cyl(0.09, 0.11, 0.04, '#6B4F3A', [0, 0, 0]));
        add(kit.box(0.025, 0.12, 0.025, '#6B4F3A', [0, 0.04, 0]));
        var s = at(new THREE.Mesh(new THREE.IcosahedronGeometry(0.15, 1), kit.mat('#3B82F6')), 0, 0.3, 0);
        s.castShadow = true;
        var land = at(new THREE.Mesh(new THREE.IcosahedronGeometry(0.152, 1), kit.mat('#22C55E')), 0, 0.3, 0, 0.4, 0.9, 0.2);
        land.scale.set(0.7, 1, 0.75);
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
        at(kit.box(0.4, 0.26, 0.02, '#374151', null), 0, 0.15, -0.13, -0.25);
        var glow = at(kit.box(0.36, 0.22, 0.005, '#93C5FD', null), 0, 0.15, -0.118, -0.25);
        glow.material = kit.mat('#93C5FD', { emissive: '#3B82F6', emissiveIntensity: 0.4 });
        break;
      }
      case 'clock':
        add(kit.box(0.12, 0.03, 0.12, '#374151', [0, 0, 0]));
        at(kit.cyl(0.16, 0.16, 0.06, '#F9FAFB', null, 24), 0, 0.2, 0, Math.PI / 2);
        at(kit.box(0.015, 0.1, 0.01, '#111827', null), 0, 0.24, 0.035);
        at(kit.box(0.07, 0.015, 0.01, '#111827', null), 0.03, 0.2, 0.035);
        break;
      case 'trophy':
        add(kit.box(0.18, 0.06, 0.18, '#78350F', [0, 0, 0]));
        add(kit.cyl(0.03, 0.04, 0.1, '#EAB308', [0, 0.06, 0]));
        add(kit.cyl(0.12, 0.06, 0.16, '#FACC15', [0, 0.16, 0]));
        break;
      case 'phone':
        add(kit.box(0.22, 0.05, 0.18, '#1F2937', [0, 0, 0]));
        at(kit.box(0.24, 0.05, 0.06, '#111827', null), 0, 0.08, 0, 0, 0, 0);
        add(kit.box(0.1, 0.01, 0.08, '#60A5FA', [0.02, 0.05, 0.03]));
        break;
      case 'folder':
        add(kit.box(0.32, 0.03, 0.24, '#F59E0B', [0, 0, 0]));
        add(kit.box(0.3, 0.012, 0.22, '#FFFFFF', [0, 0.03, 0]));
        add(kit.box(0.32, 0.02, 0.24, '#D97706', [0, 0.042, 0]));
        break;
      case 'coffee':
        add(kit.cyl(0.06, 0.05, 0.12, '#FFFFFF', [0, 0, 0], 16));
        add(kit.cyl(0.052, 0.052, 0.005, '#6B3E26', [0, 0.115, 0], 16));
        at(kit.box(0.025, 0.07, 0.04, '#FFFFFF', null), 0.07, 0.06, 0);
        break;
      case 'printer':
        add(kit.box(0.45, 0.22, 0.36, '#E5E7EB', [0, 0, 0]));
        add(kit.box(0.36, 0.02, 0.12, '#9CA3AF', [0, 0.22, -0.08]));
        add(kit.box(0.3, 0.015, 0.16, '#FFFFFF', [0, 0.12, 0.22]));
        add(kit.box(0.06, 0.02, 0.02, '#22C55E', [0.15, 0.17, 0.181]));
        break;
      case 'helmet': {
        var dome = at(new THREE.Mesh(new THREE.SphereGeometry(0.15, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), kit.mat('#FACC15')), 0, 0.04, 0);
        dome.castShadow = true;
        add(kit.cyl(0.2, 0.2, 0.025, '#EAB308', [0, 0.03, 0.02], 16));
        add(kit.box(0.03, 0.03, 0.28, '#EAB308', [0, 0.18, 0]));
        break;
      }
      case 'vest':
        add(kit.box(0.36, 0.42, 0.06, '#F97316', [0, 0, 0]));
        add(kit.box(0.36, 0.04, 0.065, '#E5E7EB', [0, 0.12, 0]));
        add(kit.box(0.36, 0.04, 0.065, '#E5E7EB', [0, 0.24, 0]));
        add(kit.box(0.04, 0.42, 0.07, '#9CA3AF', [0, 0, 0]));
        break;
      case 'gloves':
        [-0.08, 0.08].forEach(function (x) {
          add(kit.box(0.12, 0.04, 0.2, '#2563EB', [x, 0, 0]));
          add(kit.box(0.04, 0.035, 0.06, '#2563EB', [x + (x < 0 ? -0.07 : 0.07), 0, 0.03]));
          add(kit.box(0.12, 0.045, 0.06, '#1E40AF', [x, 0, -0.12]));
        });
        break;
      default:
        return null;
    }
    return g;
  }

  S3D.props = { make: make };
})();
