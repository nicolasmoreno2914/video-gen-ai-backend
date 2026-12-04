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
      var m = new THREE.Mesh(geo, kit.mat(grp.c, { flatShading: true, side: THREE.DoubleSide }));
      m.castShadow = true;
      m.receiveShadow = true;
      body.add(m);
    });
    var size = mesh.size || [1, 1, 1];
    var tall = Math.max(size[1], 0.05);
    var h = HEIGHT[opts.size] || (opts.world ? HEIGHT.medium : 0.75);
    // La mayor medida del modelo es 1: se escala para que su alto sea h (sin pasar de 1,6 h de ancho)
    var s = Math.min(h / tall, (1.6 * h) / Math.max(size[0], size[2], 0.05));
    body.scale.setScalar(s);
    if (opts.world) {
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

  S3D.models = { build: build };
})();
