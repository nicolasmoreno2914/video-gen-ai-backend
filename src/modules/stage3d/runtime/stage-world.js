/* Escenario: escena de mundo. El lugar mismo del tema, con el terreno en corte al frente para ver
 * lo que pasa bajo tierra (como un diorama). Unidades ≈ metros; terreno en y=0; cara del corte en
 * z=FRONT_Z, mirando a la cámara.
 *
 * Ambiente (spec.world): ground (grass|dirt|farm|sand|concrete) · layers (capas del subsuelo, de arriba
 *   abajo) · sky (day|sunset|cloudy).
 * Lugares: cuadrícula A–G (x) × 1–4 (fondo); fila 1 = borde del corte. Bajo tierra, en la cara del corte:
 *   "B-3" = columna B, capa 3 (para etiquetas).
 * Acciones propias: dig(cell,size) · cover(cell,material) · fill(cell,liquid,level) · roots(cell) ·
 *   drill(cell,depth) · flow(cell,liquid) · grow(target).
 * Tomas: wide, focus (de frente al corte, donde ocurre el proceso), close (a ras del suelo),
 *   left, right, over_shoulder, two_shot. Se centran en la columna del primer proceso.
 */
(function () {
  'use strict';
  var S3D = window.S3D;
  var M = S3D.math;

  var FRONT_Z = 2.4;
  var BACK_Z = -9;
  var WIDTH = 18;
  var DEPTH = 3.4;          // profundidad total del subsuelo visible
  var COLS = 'ABCDEFG';
  var colX = function (c) { return -6 + COLS.indexOf(c) * 2; };
  var ROW_Z = { 1: FRONT_Z - 0.9, 2: -0.3, 3: -2.1, 4: -3.9 };
  var PIT_R = { s: 0.8, m: 1.2, l: 1.6 };
  /** Alto aproximado de cada objeto (m): la toma cercana se aleja o se acerca según el tamaño. */
  var PROP_SIZE = { seeds: 0.15, duck: 0.35, ducks: 0.6, squash: 0.6, beans: 0.9, barrel: 0.9, rock: 0.6, fence: 0.9,
    corn: 2.1, tree: 3, house: 3, pumpjack: 2.5, tank: 2.3, truck: 1.6, tractor: 1.8, cow: 1.4 };

  var LAYER_C = { soil: '#7A4B2C', clay: '#B9642F', rock: '#7D756D', sand: '#DDBB7E', gravel: '#A39C93', water: '#3B8FD6', oil: '#1F1A17' };
  var GROUND_C = { grass: '#6AA530', dirt: '#A8743F', farm: '#6B4226', sand: '#E6CF95', concrete: '#B5B0A8' };
  var LIQUID_C = { water: '#38BDF8', oil: '#151312', mud: '#7A5534' };
  var COVER_C = { plastic: '#2F3B4A', mulch: '#D9B26F', gravel: '#9C968E', concrete: '#B9B4AC' };
  var SKY = {
    day: { bg: '#9FD6F6', sun: '#FFF6E0', hemi: 1.2, exp: 1.08 },
    sunset: { bg: '#F6B98E', sun: '#FFD2A1', hemi: 1.0, exp: 1.0 },
    cloudy: { bg: '#C9D4DF', sun: '#F1F5F9', hemi: 1.35, exp: 1.05 },
  };

  S3D.stages.world = function (ctx) {
    var THREE = ctx.THREE, kit = ctx.kit, scene = ctx.scene, rand = ctx.rand;
    var env = ctx.cfg.spec.world || { ground: 'grass', layers: ['soil', 'rock'], sky: 'day' };
    var acts = ctx.cfg.timeline.actions;
    var sky = SKY[env.sky] || SKY.day;

    scene.background = new THREE.Color(sky.bg);
    ctx.renderer.toneMappingExposure = sky.exp;
    ctx.lights.hemi.intensity = sky.hemi;
    ctx.lights.sun.color.set(sky.sun);
    ctx.lights.sun.position.set(-5, 10, 8);
    ctx.lights.sun.shadow.camera.left = -12;
    ctx.lights.sun.shadow.camera.right = 12;
    ctx.lights.sun.shadow.camera.top = 12;
    ctx.lights.sun.shadow.camera.bottom = -12;

    function own(color, opts) {
      return new THREE.MeshStandardMaterial(Object.assign({ color: color, roughness: 0.9, flatShading: true }, opts || {}));
    }

    // Hoyos que se cavarán (se conocen desde el inicio: la superficie del terreno lleva su hueco)
    var pitPlan = [];
    acts.forEach(function (ta) {
      var a = ta.action;
      if (a.do === 'stage' && a.name === 'dig') pitPlan.push({ x: colX(a.args.cell[0]), R: PIT_R[a.args.size] || PIT_R.m });
    });
    pitPlan.sort(function (a, b) { return a.x - b.x; });

    // ---- subsuelo en capas (la cara del frente es el corte). Las capas no tienen cara de arriba:
    // la superficie es una lámina aparte con los huecos de los hoyos. La última capa sigue hacia
    // abajo para que ninguna toma vea el cielo bajo el terreno.
    var hidden = new THREE.MeshBasicMaterial({ visible: false });
    var th = DEPTH / env.layers.length;
    env.layers.forEach(function (l, i) {
      var top = -i * th;
      var h = i === env.layers.length - 1 ? th + 10 : th;
      var m = kit.mat(LAYER_C[l]);
      var b = new THREE.Mesh(new THREE.BoxGeometry(WIDTH, h, FRONT_Z - BACK_Z), [m, m, hidden, m, hidden, m]);
      b.position.set(0, top - h / 2, (FRONT_Z + BACK_Z) / 2);
      b.receiveShadow = true;
      scene.add(b);
      // Cara del corte de esta capa, con el hueco de cada hoyo (lo sólido queda bajo el arco)
      var yb = top - h, yt = top;
      var face = new THREE.Shape();
      face.moveTo(-WIDTH / 2, yb);
      face.lineTo(WIDTH / 2, yb);
      for (var xi = WIDTH / 2; xi >= -WIDTH / 2 - 1e-6; xi -= 0.05) {
        var yTop = yt;
        pitPlan.forEach(function (pp) {
          var dx = xi - pp.x;
          if (Math.abs(dx) < pp.R) yTop = Math.min(yTop, -Math.sqrt(pp.R * pp.R - dx * dx));
        });
        face.lineTo(xi, Math.max(yb + 0.0005, yTop));
      }
      face.closePath();
      var fm = new THREE.Mesh(new THREE.ShapeGeometry(face), m);
      fm.position.z = FRONT_Z;
      scene.add(fm);
      // Piedritas y vetas en la cara del corte (decoración por semilla)
      for (var k = 0; k < 16; k++) {
        var px = -WIDTH / 2 + rand() * WIDTH, py = top - 0.1 - rand() * (th - 0.2);
        if (pitPlan.some(function (pp) { return Math.hypot(px - pp.x, py) < pp.R + 0.15; })) continue;
        var dot = kit.box(0.08 + rand() * 0.12, 0.05 + rand() * 0.08, 0.02, l === 'oil' ? '#3A2F28' : '#00000022', [px, py, FRONT_Z + 0.005]);
        dot.material = kit.mat(l === 'rock' ? '#6A625B' : l === 'oil' ? '#3A302A' : '#5E3A22');
        dot.castShadow = false;
        scene.add(dot);
      }
    });
    // Superficie del terreno: rectángulo con una media luna hacia adentro por cada hoyo (en el plano
    // XY se dibuja con v = -z y luego se acuesta)
    var groundC = GROUND_C[env.ground] || GROUND_C.grass;
    var outline = new THREE.Shape();
    outline.moveTo(-WIDTH / 2, -FRONT_Z);
    pitPlan.forEach(function (pp) {
      outline.lineTo(pp.x - pp.R, -FRONT_Z);
      for (var i = 1; i <= 24; i++) {
        var a = Math.PI - (Math.PI * i) / 24;
        outline.lineTo(pp.x + pp.R * Math.cos(a), -FRONT_Z + pp.R * Math.sin(a));
      }
    });
    outline.lineTo(WIDTH / 2, -FRONT_Z);
    outline.lineTo(WIDTH / 2, -BACK_Z);
    outline.lineTo(-WIDTH / 2, -BACK_Z);
    outline.closePath();
    var skin = new THREE.Mesh(new THREE.ShapeGeometry(outline), kit.mat(groundC));
    skin.geometry.rotateX(-Math.PI / 2);
    skin.receiveShadow = true;
    scene.add(skin);

    if (env.ground === 'farm') {
      for (var fz = BACK_Z + 0.6; fz < FRONT_Z - 0.3; fz += 0.9) scene.add(kit.box(WIDTH, 0.06, 0.35, '#5A361F', [0, 0, fz]));
    }
    if (env.ground === 'grass') {
      for (var gi = 0; gi < 40; gi++) {
        var gx = -WIDTH / 2 + rand() * WIDTH, gz = BACK_Z + rand() * (FRONT_Z - BACK_Z - 0.4);
        if (pitPlan.some(function (pp) { return Math.hypot(gx - pp.x, gz - FRONT_Z) < pp.R + 0.3; })) continue;
        scene.add(kit.box(0.12, 0.08 + rand() * 0.1, 0.12, rand() < 0.15 ? '#FDE047' : '#4D8A1F', [gx, 0, gz]));
      }
    }

    // ---- fondo: colinas, nubes y sol ----
    [[-9, 7, '#7DB34A'], [2, 9, '#6FA43F'], [12, 8, '#83BA52']].forEach(function (h) {
      var m = new THREE.Mesh(new THREE.SphereGeometry(h[1], 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), kit.mat(env.sky === 'sunset' ? '#8A9A4A' : h[2]));
      m.scale.set(1.4, 0.35, 0.6);
      m.position.set(h[0], -0.2, BACK_Z - 3);
      scene.add(m);
    });
    for (var ci = 0; ci < 4; ci++) {
      var cg = new THREE.Group();
      for (var cb = 0; cb < 3; cb++) {
        var puff = new THREE.Mesh(new THREE.SphereGeometry(0.9 + rand() * 0.5, 10, 8), kit.mat('#FFFFFF', { emissive: '#FFFFFF', emissiveIntensity: 0.25 }));
        puff.position.set(cb * 1.1, rand() * 0.4, 0);
        cg.add(puff);
      }
      cg.position.set(-12 + ci * 7 + rand() * 2, 7 + rand() * 2, BACK_Z - 6);
      scene.add(cg);
    }
    if (env.sky !== 'cloudy') {
      var sunM = new THREE.Mesh(new THREE.SphereGeometry(1.2, 16, 12), kit.mat('#FDE68A', { emissive: '#FDE68A', emissiveIntensity: 1 }));
      sunM.position.set(9, 9.5, BACK_Z - 8);
      scene.add(sunM);
    }

    // ---- lugares ----
    var spots = {};
    COLS.split('').forEach(function (c) {
      [1, 2, 3, 4].forEach(function (r) {
        spots[c + r] = { kind: 'floor', pos: [colX(c), 0, ROW_Z[r]], yaw: 0, anchorY: 2.2, propScale: 1 };
      });
      // Bajo tierra: "B-3" = columna B, en medio de la capa 3 (si hay menos capas, la última)
      for (var li = 1; li <= 5; li++) {
        var lk = Math.min(li, env.layers.length) - 1;
        spots[c + '-' + li] = { kind: 'floor', pos: [colX(c) + 0.6, -(lk + 0.5) * th, FRONT_Z + 0.1], yaw: 0, anchorY: 0, propScale: 1 };
      }
    });

    // ---- procesos (se arman una vez; seek solo ajusta escalas, niveles y posiciones) ----
    var features = { pits: {}, roots: [], drills: {}, flows: [], covers: [], grows: {} };
    var focusCol = null;
    acts.forEach(function (ta) {
      var a = ta.action;
      if (a.do !== 'stage') return;
      var cell = a.args.cell;
      if (cell && focusCol === null && /^(dig|drill|roots|fill)$/.test(a.name)) focusCol = cell[0];
      if (a.name === 'dig') features.pits[cell] = buildPit(colX(cell[0]), PIT_R[a.args.size] || PIT_R.m, ta);
      else if (a.name === 'roots') features.roots.push(buildRoots(colX(cell[0]), ta));
      else if (a.name === 'drill') features.drills[cell] = buildDrill(colX(cell[0]), a.args.depth, ta);
      else if (a.name === 'grow') features.grows[a.args.target] = ta;
    });
    // Coberturas, llenados y flujos dependen de lo anterior
    acts.forEach(function (ta) {
      var a = ta.action;
      if (a.do !== 'stage') return;
      var cell = a.args.cell;
      if (a.name === 'cover') features.covers.push(buildCover(cell, a.args.material, ta));
      else if (a.name === 'fill' && features.pits[cell]) features.pits[cell].fills.push({ ta: ta, liquid: a.args.liquid, level: a.args.level });
      else if (a.name === 'flow' && features.drills[cell]) features.flows.push(buildFlow(features.drills[cell], a.args.liquid, ta));
    });

    function buildPit(x, R, ta) {
      var g = new THREE.Group();
      g.position.set(x, 0, FRONT_Z);
      // Cuenco (el hueco ya existe en la superficie y en la cara del corte) y, antes
      // de cavar, lo tapa un anillo de terreno que se abre (ver seek)
      var bowl = new THREE.Mesh(new THREE.SphereGeometry(R, 24, 12, Math.PI, Math.PI, Math.PI / 2, Math.PI / 2), own('#5B3A24', { side: THREE.BackSide }));
      g.add(bowl);
      scene.add(g);
      // Montón de tierra sacada, al lado (fuera del grupo: no se encoge con el hoyo)
      var pile = new THREE.Mesh(new THREE.ConeGeometry(0.55, 0.45, 7), kit.mat('#8A5532'));
      pile.position.set(x + R + 0.75, 0.22, FRONT_Z - 0.9);
      pile.castShadow = true;
      scene.add(pile);
      // Tapa del hueco antes de cavar: superficie y cara del corte con el color de cada capa; al cavar se
      // desvanece (el hoyo ya tiene su tamaño final y el montón de tierra crece)
      var patch = new THREE.Group();
      var top = new THREE.Mesh(new THREE.CircleGeometry(R * 1.01, 32, 0, Math.PI), own(GROUND_C[env.ground] || GROUND_C.grass, { transparent: true }));
      top.geometry.rotateX(-Math.PI / 2);
      top.position.y = 0.002;
      patch.add(top);
      env.layers.forEach(function (l, i) {
        var yt = -i * th, yb = Math.max(-R, yt - th);
        if (yb >= yt) return;
        var sh = new THREE.Shape();
        var n = 16, k;
        for (k = 0; k <= n; k++) { var y1 = yt + ((yb - yt) * k) / n; if (k === 0) sh.moveTo(-Math.sqrt(Math.max(0, R * R - y1 * y1)) * 1.01, y1); else sh.lineTo(-Math.sqrt(Math.max(0, R * R - y1 * y1)) * 1.01, y1); }
        for (k = n; k >= 0; k--) { var y2 = yt + ((yb - yt) * k) / n; sh.lineTo(Math.sqrt(Math.max(0, R * R - y2 * y2)) * 1.01, y2); }
        sh.closePath();
        var m = new THREE.Mesh(new THREE.ShapeGeometry(sh), own(LAYER_C[l], { transparent: true }));
        m.position.z = 0.004;
        patch.add(m);
      });
      patch.position.set(x, 0, FRONT_Z);
      scene.add(patch);
      return { g: g, pile: pile, patch: patch, R: R, ta: ta, x: x, fills: [], liner: null, liquid: null };
    }

    function segmentShape(R, yl) {
      // Parte del semicírculo inferior por debajo de y = yl (lo que se ve de un líquido en el corte)
      var a = Math.asin(M.clamp(-yl / R, 0, 1));
      var s = new THREE.Shape();
      var a0 = Math.PI + a, a1 = 2 * Math.PI - a;
      s.moveTo(R * Math.cos(a0), R * Math.sin(a0));
      for (var i = 1; i <= 24; i++) {
        var ang = a0 + ((a1 - a0) * i) / 24;
        s.lineTo(R * Math.cos(ang), R * Math.sin(ang));
      }
      s.closePath();
      return s;
    }

    function buildRoots(x, ta) {
      var g = new THREE.Group();
      g.position.set(x, -0.05, FRONT_Z + 0.03);
      var r = M.prng('roots' + x);
      var mat = own('#F1DDB3');
      function root(x0, y0, len, ang, depth) {
        var pts = [new THREE.Vector3(x0, y0, 0)];
        var px = x0, py = y0;
        for (var i = 0; i < 5; i++) {
          px += Math.sin(ang) * len / 5 + (r() - 0.5) * 0.08;
          py -= Math.cos(ang) * len / 5;
          pts.push(new THREE.Vector3(px, py, 0));
        }
        var tube = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 16, 0.03 - depth * 0.009, 5), mat);
        g.add(tube);
        if (depth < 2) for (var b = 0; b < 3; b++) root(pts[2 + b].x, pts[2 + b].y, len * 0.45, ang + (b % 2 ? 0.9 : -0.9) * (0.6 + r() * 0.5), depth + 1);
        if (depth === 2 && r() < 0.6) {
          var nod = new THREE.Mesh(new THREE.SphereGeometry(0.035, 6, 4), own('#F9A8D4'));
          nod.position.copy(pts[5]);
          g.add(nod);
        }
      }
      [-0.5, -0.15, 0.2, 0.5].forEach(function (a) { root(0, 0, 1.6, a, 0); });
      g.scale.y = 0.001;
      scene.add(g);
      return { g: g, ta: ta };
    }

    function depthBottom(d) {
      return -(d - 1) * th - th * 0.6;
    }

    function buildDrill(x, d, ta) {
      var g = new THREE.Group();
      g.position.set(x, 0.05, FRONT_Z + 0.06);
      var bottom = depthBottom(d);
      var pipe = kit.cyl(0.1, 0.1, -bottom, '#A1A1AA', null, 10);
      pipe.geometry.translate(0, bottom / 2, 0);
      g.add(pipe);
      var tip = new THREE.Mesh(new THREE.ConeGeometry(0.14, 0.3, 8), kit.mat('#52525B'));
      tip.rotation.x = Math.PI;
      tip.position.y = bottom - 0.12;
      g.add(tip);
      g.scale.y = 0.001;
      scene.add(g);
      return { g: g, ta: ta, x: x, bottom: bottom };
    }

    function buildFlow(drill, liquid, ta) {
      var g = new THREE.Group();
      g.position.set(drill.x, 0, FRONT_Z + 0.2);
      var parts = [];
      for (var i = 0; i < 16; i++) {
        var m = new THREE.Mesh(new THREE.SphereGeometry(0.075, 8, 6), own(LIQUID_C[liquid] || LIQUID_C.oil, { emissive: liquid === 'water' ? '#0EA5E9' : '#000000', emissiveIntensity: 0.3 }));
        g.add(m);
        parts.push(m);
      }
      g.visible = false;
      scene.add(g);
      return { g: g, parts: parts, ta: ta, bottom: drill.bottom };
    }

    function buildCover(cell, material, ta) {
      var pit = features.pits[cell];
      var color = COVER_C[material] || COVER_C.mulch;
      var g = new THREE.Group();
      if (pit) {
        // Lona o capa que forra el hoyo: un cuenco un poco más pequeño y su borde en el corte
        var R = pit.R * 0.965;
        var liner = new THREE.Mesh(new THREE.SphereGeometry(R, 24, 12, Math.PI, Math.PI, Math.PI / 2, Math.PI / 2), own(color, { side: THREE.BackSide, transparent: true }));
        g.add(liner);
        var ring = new THREE.Mesh(new THREE.RingGeometry(R, pit.R * 1.02, 32, 1, Math.PI, Math.PI), own(color, { transparent: true }));
        ring.position.z = 0.02;
        g.add(ring);
        g.position.set(pit.x, 0, FRONT_Z);
        pit.liner = g;
      } else {
        var x = colX(cell[0]), z = ROW_Z[Number(cell[1])];
        g.add(kit.box(1.9, 0.07, 1.6, color, [0, 0, 0]));
        if (material === 'mulch') {
          var r = M.prng('mulch' + cell);
          for (var i = 0; i < 18; i++) {
            var st = kit.box(0.4, 0.02, 0.04, '#E9C98A', [(r() - 0.5) * 1.7, 0.07, (r() - 0.5) * 1.4]);
            st.rotation.y = r() * 3.14;
            g.add(st);
          }
        }
        g.position.set(x, 0, z);
      }
      g.visible = false;
      scene.add(g);
      return { g: g, ta: ta, material: material };
    }

    // ---- tomas: cada toma se centra en lo que pasa en su beat (la pieza o el lugar de sus acciones);
    // sin sujeto, en la columna del primer proceso ----
    var fx0 = focusCol ? colX(focusCol) : 0;
    var deepAll = Object.keys(features.drills).length > 0;
    function poses(fx, fz, deep, size) {
      var d = M.clamp((size || 1.4) * 3, 1.4, 4.2);
      return {
        wide: { pos: [fx * 0.35, 2.7, 11.2], look: [fx * 0.35, -0.9, 0.4], fov: 44 },
        focus: deep
          ? { pos: [fx, 0.9, 12.2], look: [fx, -1.5, FRONT_Z], fov: 42 }
          : { pos: [fx, 0.6, 8.0], look: [fx, -0.6, FRONT_Z - 0.4], fov: 40 },
        close: { pos: [fx + d * 0.28, Math.max(0.35, d * 0.25 + (size || 1.4) * 0.4), fz + d], look: [fx, (size || 1.4) * 0.35, fz], fov: 42 },
        left: { pos: [-4, 1.8, 9.5], look: [-4, -0.8, 1.2], fov: 40 },
        right: { pos: [4, 1.8, 9.5], look: [4, -0.8, 1.2], fov: 40 },
        over_shoulder: { pos: [fx - 3, 3.0, fz + 5.5], look: [fx + 0.8, -0.2, fz - 0.8], fov: 44 },
        two_shot: { pos: [fx, 1.8, fz + 7.0], look: [fx, 0.3, fz], fov: 42 },
      };
    }
    var shots = poses(fx0, ROW_Z[1], deepAll);
    var piecesById = {};
    ctx.cfg.spec.pieces.forEach(function (p) { piecesById[p.id] = p; });
    function subjectOf(beat) {
      var found = [];
      acts.forEach(function (ta) {
        if (ta.beat !== beat) return;
        var a = ta.action;
        var id = a.target || (a.args && a.args.target);
        var p = id && piecesById[id];
        if (p && /^[A-G][1-4]$/.test(p.spot)) found.push({ cell: p.spot, size: p.kind === 'prop' ? PROP_SIZE[p.prop] : null });
        if (a.args && a.args.cell) found.push({ cell: a.args.cell, size: null });
      });
      return found[0] || null;
    }
    ctx.cfg.timeline.shots.forEach(function (sh, i) {
      var shotAct = acts.find(function (ta) { return ta.action.do === 'shot' && Math.abs(ta.start - sh.start) < 1e-6; });
      var subj = shotAct ? subjectOf(shotAct.beat) : null;
      if (!subj) return;
      var cell = subj.cell;
      var deep = acts.some(function (ta) { return ta.beat === shotAct.beat && ta.action.do === 'stage' && /drill|flow/.test(ta.action.name); });
      var name = sh.name + '#' + i;
      shots[name] = poses(colX(cell[0]), ROW_Z[Number(cell[1])], deep, subj.size)[sh.name] || shots[sh.name];
      sh.name = name;
    });

    // ---- seek ----
    var pieceObjs = null;
    function objects() {
      if (!pieceObjs) {
        pieceObjs = {};
        scene.children.forEach(function (o) { if (o.userData && o.userData.pieceId) pieceObjs[o.userData.pieceId] = o; });
      }
      return pieceObjs;
    }
    var segCache = {};

    function seek(t) {
      // Hoyos: se abren con dig; el líquido sube con fill; la lona aparece con cover
      Object.keys(features.pits).forEach(function (cell) {
        var pit = features.pits[cell];
        var p = M.ease.inOut(M.track(t, pit.ta.start, pit.ta.end));
        pit.g.visible = p > 0.001;
        pit.pile.scale.setScalar(Math.max(0.001, p));
        pit.patch.visible = p < 0.999;
        pit.patch.children.forEach(function (m) { m.material.opacity = 1 - p; });
        var f = 0, liquid = 'water';
        pit.fills.forEach(function (fl) { if (t >= fl.ta.start) { f = fl.level * M.ease.inOut(M.track(t, fl.ta.start, fl.ta.end)); liquid = fl.liquid; } });
        if (pit.liquid) { pit.g.remove(pit.liquid); pit.liquid = null; }
        if (f > 0.01) {
          var yl = -pit.R * (1 - f);
          var key = pit.R + '|' + Math.round(f * 200) + '|' + liquid;
          if (!segCache[key]) {
            var lg = new THREE.Group();
            var mat = own(LIQUID_C[liquid], { emissive: liquid === 'water' ? '#0284C7' : '#000000', emissiveIntensity: liquid === 'water' ? 0.35 : 0, roughness: 0.4 });
            var seg = new THREE.Mesh(new THREE.ShapeGeometry(segmentShape(pit.R * 0.96, yl)), mat);
            seg.position.z = 0.03;
            lg.add(seg);
            var w = Math.sqrt(Math.max(0, pit.R * pit.R * 0.92 - yl * yl));
            var surf = new THREE.Mesh(new THREE.CircleGeometry(w, 32, 0, Math.PI), mat);
            surf.geometry.rotateX(-Math.PI / 2);
            surf.position.y = yl;
            lg.add(surf);
            lg.userData.yl = yl;
            segCache[key] = lg;
          }
          pit.liquid = segCache[key];
          pit.g.add(pit.liquid);
        }
        pit.level = f > 0.01 ? -pit.R * (1 - f) : null;
      });
      features.covers.forEach(function (c) {
        var p = M.ease.out(M.track(t, c.ta.start, c.ta.end));
        c.g.visible = p > 0.001;
        c.g.traverse(function (o) { if (o.material && o.material.transparent) o.material.opacity = p; });
        if (!features.pits[c.ta.action.args.cell]) c.g.scale.set(1, Math.max(0.001, p), 1);
      });
      features.roots.forEach(function (r) {
        var p = M.ease.out(M.track(t, r.ta.start, r.ta.end));
        r.g.visible = p > 0.001;
        r.g.scale.y = Math.max(0.001, p);
      });
      Object.keys(features.drills).forEach(function (cell) {
        var d = features.drills[cell];
        var p = M.ease.inOut(M.track(t, d.ta.start, d.ta.end));
        d.g.visible = p > 0.001;
        d.g.scale.y = Math.max(0.001, p);
      });
      features.flows.forEach(function (fl) {
        fl.g.visible = t >= fl.ta.start;
        var fade = M.track(t, fl.ta.start, fl.ta.start + 0.6);
        fl.parts.forEach(function (m, k) {
          var u = ((t - fl.ta.start) * 0.45 + k / fl.parts.length) % 1;
          m.position.y = fl.bottom + (0.1 - fl.bottom) * u;
          m.scale.setScalar(Math.max(0.001, fade * (0.8 + 0.3 * Math.sin(k))));
        });
      });

      // Objetos: crecen con grow (antes no se ven), flotan sobre el líquido de su hoyo y se animan
      var objs = objects();
      Object.keys(objs).forEach(function (id) {
        var o = objs[id];
        var ga = features.grows[id];
        if (ga) {
          var p = M.ease.out(M.track(t, ga.start, ga.end));
          o.visible = p > 0.001;
          o.scale.setScalar(o.userData.baseScale * Math.max(0.001, p));
          o.rotation.z = 0.04 * Math.sin(p * 9) * (1 - p);
        }
        var piece = ctx.cfg.spec.pieces.find(function (x) { return x.id === id; });
        var pit = piece && features.pits[piece.spot];
        if (pit && pit.level != null) {
          o.position.y = pit.level;
          o.position.z = FRONT_Z - pit.R * 0.5;
        }
        if (o.userData.tick) o.userData.tick(t);
      });
    }

    return {
      spots: spots,
      shots: shots,
      makeProp: function (name) {
        var p = S3D.props.world(ctx, name);
        if (p) p.traverse(function (m) { if (m.isMesh) m.castShadow = true; });
        return p;
      },
      seek: seek,
    };
  };
})();
