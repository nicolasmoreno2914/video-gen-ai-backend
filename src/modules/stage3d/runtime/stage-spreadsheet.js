/* Escenario: hoja de cálculo en un estudio limpio. Unidades ≈ metros, piso en y=0.
 *
 * La hoja es un panel 3D de pie, apenas inclinado hacia atrás: columnas A–D, filas 1–8, barra de
 * fórmulas arriba. Las celdas son losetas 3D; su texto es una capa HTML pegada al panel (nítida).
 * A la derecha, una plataforma donde crecen barras 3D con los datos de la hoja.
 *
 * Acciones propias: fill(rows) · select_cell(cell) · type_formula(text) · result(cell, value) · chart_bars
 * Lugares: sheet (sobre la hoja: título) · chart (sobre el gráfico) · left / right (piso)
 * Tomas: wide, focus (hoja), over_shoulder (hoja en ángulo), left (hoja), right (gráfico), two_shot, close (barra de fórmulas)
 */
(function () {
  'use strict';
  var S3D = window.S3D;
  var M = S3D.math;
  var PX = 220;

  var COLS = 4;
  var ROWS = 8;
  var HEAD_W = 0.42;
  var COL_WS = [1.25, 1.15, 0.8, 0.8];   // A: nombres; B: valores (caben millones); C–D angostas
  function colX(c) { var x = HEAD_W; for (var k = 0; k < c - 1; k++) x += COL_WS[k]; return x; } // borde izquierdo de la columna c (1..4)
  var ROW_H = 0.33;
  var BAR_H = 0.4;           // barra de fórmulas
  var SHEET_W = HEAD_W + COL_WS.reduce(function (a, b) { return a + b; }, 0);
  var SHEET_H = ROW_H * (ROWS + 1);
  var TILT = 0.12;           // rad hacia atrás
  var ORIGIN = { x: 0, y: 0.35, z: -1.2 };      // centro inferior de la hoja
  var CHART = { x0: 4.4, x1: 8.4, z: -0.9, maxH: 2.2 };   // a la derecha, fuera de la toma wide
  var TITLE_H = 0.5;

  function pick(rand, list) { return list[Math.floor(rand() * list.length)]; }
  function fmt(n) { return Number(n).toLocaleString('es-CO', { maximumFractionDigits: 2 }); }

  S3D.stages.spreadsheet = function (ctx) {
    var THREE = ctx.THREE, kit = ctx.kit, scene = ctx.scene, rand = ctx.rand;
    var brand = ctx.brand;

    ctx.renderer.toneMappingExposure = 1.08;
    ctx.lights.hemi.intensity = 1.35;
    ctx.lights.sun.position.set(-3, 8, 8);
    var bg = pick(rand, ['#E6EDF7', '#F6EADA', '#DFF0E4', '#EEE0F3', '#F6E1E1']);
    scene.background = new THREE.Color(bg);
    scene.fog = new THREE.Fog(bg, 12, 26);
    scene.add(kit.box(40, 0.1, 30, '#' + new THREE.Color(bg).multiplyScalar(0.97).getHexString(), [0, -0.1, -4], { roughness: 1 }));

    // ---- formas decorativas al fondo (posición, forma y color según la semilla) ----
    var shapes = ['box', 'ball', 'cone'];
    for (var k = 0; k < 7; k++) {
      var kind = pick(rand, shapes);
      var col = pick(rand, ['#93C5FD', '#FCA5A5', '#FDE68A', '#86EFAC', '#C4B5FD', '#F9A8D4', brand.secondaryColor]);
      var size = 0.6 + rand() * 1.4;
      var geo = kind === 'box' ? new THREE.BoxGeometry(size, size, size)
        : kind === 'ball' ? new THREE.IcosahedronGeometry(size * 0.6, 1) : new THREE.ConeGeometry(size * 0.6, size * 1.2, 6);
      var m = new THREE.Mesh(geo, kit.mat(col));
      var side = k % 2 === 0 ? -1 : 1;
      // Lejos del gráfico (x 4–9): a la izquierda de la hoja o pasado el gráfico
      m.position.set(side < 0 ? -3.6 - rand() * 4.5 : 9.8 + rand() * 3, size * 0.5 + rand() * 2.2, -4.5 - rand() * 4);
      m.rotation.set(rand() * 0.6, rand() * Math.PI, 0);
      m.castShadow = true;
      scene.add(m);
    }

    // ---- panel de la hoja (grupo inclinado; origen = esquina inferior izquierda, frente +z) ----
    var panel = new THREE.Group();
    panel.position.set(ORIGIN.x - SHEET_W / 2 + HEAD_W / 2, ORIGIN.y, ORIGIN.z);
    panel.rotation.x = -TILT;
    scene.add(panel);
    var px0 = -HEAD_W / 2; // x local donde empieza la hoja (ver posición del grupo)
    var backH = SHEET_H + BAR_H + TITLE_H + 0.3;
    var frameC = pick(rand, ['#1F2937', '#1E3A5F', '#3F3F46', '#14532D', '#4C1D95']);
    var back = kit.box(SHEET_W + 0.24, backH, 0.1, frameC, null);
    back.position.set(px0 + SHEET_W / 2, backH / 2 - 0.12, -0.06);
    panel.add(back);
    // pata / soporte
    scene.add(kit.box(0.5, ORIGIN.y, 0.5, frameC, [panel.position.x + SHEET_W / 2 - HEAD_W / 2, 0, ORIGIN.z - 0.15]));
    scene.add(kit.box(2.2, 0.06, 1.0, frameC, [panel.position.x + SHEET_W / 2 - HEAD_W / 2, 0, ORIGIN.z - 0.1]));

    // Losetas: cabeceras grises, celdas blancas; centro de cada celda en coordenadas locales
    function cellCenter(c, r) { // c: 0 = cabecera de fila, 1..4 = A..D ; r: 0 = cabecera, 1..8
      var x = c === 0 ? px0 + HEAD_W / 2 : px0 + colX(c) + COL_WS[c - 1] / 2;
      var y = SHEET_H - (r + 0.5) * ROW_H;
      return [x, y];
    }
    var tiles = {};
    for (var r = 0; r <= ROWS; r++) {
      for (var c = 0; c <= COLS; c++) {
        var w = c === 0 ? HEAD_W : COL_WS[c - 1];
        var head = r === 0 || c === 0;
        var tile = kit.box(w - 0.025, ROW_H - 0.025, 0.04, head ? '#E5E7EB' : '#FFFFFF', null);
        var cc = cellCenter(c, r);
        tile.position.set(cc[0], cc[1], 0.02);
        tile.castShadow = false;
        panel.add(tile);
        tiles[c + ':' + r] = tile;
      }
    }
    // barra de fórmulas
    var bar = kit.box(SHEET_W, BAR_H - 0.06, 0.04, '#FFFFFF', null);
    bar.position.set(px0 + SHEET_W / 2, SHEET_H + BAR_H / 2 + 0.02, 0.02);
    panel.add(bar);
    // marco de selección (verde tipo Excel), se mueve a la celda elegida
    var sel = new THREE.Group();
    var green = '#16A34A';
    [[0, 0.5, 1, 0.06], [0, -0.5, 1, 0.06], [-0.5, 0, 0.05, 1], [0.5, 0, 0.05, 1]].forEach(function (b) {
      var m = kit.box(1, 1, 0.07, green, null);
      m.userData.edge = b;
      sel.add(m);
    });
    sel.visible = false;
    panel.add(sel);
    function placeSel(cell) {
      var c = cell.charCodeAt(0) - 64, row = Number(cell.slice(1));
      var cc = cellCenter(c, row);
      sel.position.set(cc[0], cc[1], 0.06);
      sel.children.forEach(function (m) {
        var e = m.userData.edge;
        var cw = COL_WS[c - 1];
        var sx = e[2] === 1 ? cw : 0.05, sy = e[3] === 1 ? ROW_H : 0.05;
        m.scale.set(sx, sy, 1);
        m.position.set(e[0] * cw, e[1] * ROW_H, 0);
      });
    }

    // ---- gráfico: plataforma + barras ----
    var chartCx = (CHART.x0 + CHART.x1) / 2;
    scene.add(kit.box(CHART.x1 - CHART.x0 + 0.5, 0.12, 1.4, '#E2E8F0', [chartCx, 0, CHART.z + 0.1]));
    var fills = ctx.cfg.timeline.actions.filter(function (a) { return a.action.do === 'stage' && a.action.name === 'fill'; });
    var chartRows = fills.length ? fills[0].action.args.rows : [];
    var maxV = Math.max.apply(null, chartRows.map(function (r) { return Math.abs(r[1]); }).concat([1e-9]));
    var palette = [brand.primaryColor, brand.secondaryColor, '#F59E0B', '#10B981', '#EF4444', '#8B5CF6'];
    var slot = (CHART.x1 - CHART.x0) / Math.max(1, chartRows.length);
    var bars = chartRows.map(function (row, i) {
      var b = kit.box(Math.min(0.42, slot * 0.6), 1, 0.42, palette[i % palette.length], null);
      b.position.set(CHART.x0 + slot * (i + 0.5), 0.12, CHART.z);
      b.userData.h = Math.max(0.06, (Math.abs(row[1]) / maxV) * CHART.maxH);
      b.visible = false;
      scene.add(b);
      return b;
    });

    // ---- capa HTML: nombres de las barras (franja de pie delante de la plataforma) ----
    var LABEL_H = 0.3;
    var namesEl = null;
    var namesSpot = null;

    // ---- capa HTML de la hoja: barra de fórmulas + celdas ----
    var ov = document.getElementById('ov');
    function surface(cls, wM, hM) {
      var el = document.createElement('div');
      el.className = 'ov-item ' + cls;
      el.style.width = Math.round(wM * PX) + 'px';
      el.style.height = Math.round(hM * PX) + 'px';
      el.style.visibility = 'visible';
      ov.appendChild(el);
      return el;
    }
    // Vectores del panel inclinado (mundo)
    var up = [0, Math.cos(TILT), -Math.sin(TILT)];
    function worldOf(lx, ly, lz) {
      var v = new THREE.Vector3(lx, ly, lz);
      panel.updateMatrixWorld(true);
      return panel.localToWorld(v).toArray();
    }
    var gridEl = surface('ss-grid', SHEET_W, SHEET_H);
    var gridSpot = { kind: 'surface', pos: worldOf(px0 + SHEET_W / 2, SHEET_H / 2, 0.045), right: [1, 0, 0], up: up, size: [SHEET_W, SHEET_H] };
    var barEl = surface('ss-bar', SHEET_W, BAR_H - 0.06);
    var barSpot = { kind: 'surface', pos: worldOf(px0 + SHEET_W / 2, SHEET_H + BAR_H / 2 + 0.02, 0.045), right: [1, 0, 0], up: up, size: [SHEET_W, BAR_H - 0.06] };
    var fx = document.createElement('span');
    fx.className = 'ss-fx';
    fx.textContent = 'fx';
    barEl.appendChild(fx);
    var barTxt = document.createElement('span');
    barTxt.className = 'ss-bar-text';
    barEl.appendChild(barTxt);
    var cells = {};
    for (var rr = 0; rr <= ROWS; rr++) {
      for (var c2 = 0; c2 <= COLS; c2++) {
        var d = document.createElement('div');
        var head2 = rr === 0 || c2 === 0;
        d.className = 'ss-cell' + (head2 ? ' ss-head' : '') + (c2 >= 2 ? ' ss-num' : '');
        var x0 = c2 === 0 ? 0 : colX(c2);
        d.style.left = Math.round(x0 * PX) + 'px';
        d.style.top = Math.round(rr * ROW_H * PX) + 'px';
        d.style.width = Math.round((c2 === 0 ? HEAD_W : COL_WS[c2 - 1]) * PX) + 'px';
        d.style.height = Math.round(ROW_H * PX) + 'px';
        if (rr === 0 && c2 > 0) d.textContent = String.fromCharCode(64 + c2);
        if (c2 === 0 && rr > 0) d.textContent = String(rr);
        gridEl.appendChild(d);
        cells[String.fromCharCode(64 + c2) + rr] = d;
      }
    }
    if (bars.length) {
      namesEl = surface('ss-names', CHART.x1 - CHART.x0, LABEL_H);
      chartRows.forEach(function (row, i) {
        var n = document.createElement('div');
        n.className = 'ss-name';
        n.style.width = (100 / chartRows.length) + '%';
        n.style.borderTopColor = palette[i % palette.length];
        n.textContent = row[0];
        namesEl.appendChild(n);
      });
      namesSpot = { kind: 'surface', pos: [chartCx, 0.12 + LABEL_H / 2 + 0.02, CHART.z + 0.62], right: [1, 0, 0], up: [0, 1, 0], size: [CHART.x1 - CHART.x0, LABEL_H] };
    }

    // ---- lugares y tomas ----
    // Título: franja oscura del panel, arriba de la barra de fórmulas (superficie)
    var spots = {
      sheet: { kind: 'surface', pos: worldOf(px0 + SHEET_W / 2, SHEET_H + BAR_H + TITLE_H / 2 + 0.02, 0.0), right: [1, 0, 0], up: up, size: [SHEET_W * 0.62, TITLE_H - 0.1] },
      chart: { kind: 'floor', pos: [chartCx, CHART.maxH + 0.6, CHART.z], anchorY: 0, propScale: 1 },
      left: { kind: 'floor', pos: [-2.9, 0, 0.3], yaw: 0.5, anchorY: 1.25, propScale: 2.2 },
      right: { kind: 'floor', pos: [CHART.x1 + 0.9, 0, -1.2], yaw: -0.5, anchorY: 1.25, propScale: 2.2 },
    };
    var cy = ORIGIN.y + (SHEET_H + BAR_H + TITLE_H) / 2;
    var shots = {
      wide: { pos: [0, cy + 0.25, 4.6], look: [0, cy, ORIGIN.z], fov: 46 },
      focus: { pos: [0, cy + 0.1, 2.9], look: [0, cy - 0.15, ORIGIN.z], fov: 44 },
      over_shoulder: { pos: [2.5, cy + 0.5, 2.4], look: [-0.3, cy - 0.1, ORIGIN.z], fov: 44 },
      left: { pos: [-1.0, cy, 2.1], look: [-1.0, cy - 0.2, ORIGIN.z], fov: 42 },
      right: { pos: [chartCx + 0.2, 2.0, 3.9], look: [chartCx + 0.2, 1.2, CHART.z], fov: 48 },
      two_shot: { pos: [2.8, 2.3, 6.4], look: [2.8, 1.5, -1.0], fov: 48 },
      close: { pos: [-0.6, ORIGIN.y + SHEET_H + 0.6, 1.0], look: [-0.6, ORIGIN.y + SHEET_H + 0.3, ORIGIN.z], fov: 40 },
    };

    function seek(t, acts) {
      // Estado base: hoja vacía (solo cabeceras)
      var content = {};
      var alpha = {};
      var formula = '';
      var typedIn = null;
      var selCell = null;
      var selP = 0;
      var barsP = -1;
      var barsStart = 0;
      var totals = {};
      acts.forEach(function (ta) {
        var ac = ta.action;
        if (ac.do !== 'stage' || t < ta.start) return;
        var p = M.track(t, ta.start, ta.end);
        switch (ac.name) {
          case 'fill': {
            var rows = ac.args.rows;
            rows.forEach(function (row, i) {
              var t0 = ta.start + (i * (ta.end - ta.start)) / rows.length;
              var a = M.ease.out(M.track(t, t0, t0 + 0.35));
              if (t < t0) return;
              content['A' + (i + 2)] = row[0];
              content['B' + (i + 2)] = fmt(row[1]);
              alpha['A' + (i + 2)] = a;
              alpha['B' + (i + 2)] = a;
            });
            break;
          }
          case 'select_cell':
            selCell = ac.args.cell;
            selP = M.ease.back(p);
            break;
          case 'type_formula': {
            var txt = ac.args.text;
            formula = txt.slice(0, Math.ceil(txt.length * p));
            typedIn = selCell;
            if (typedIn) { content[typedIn] = formula; alpha[typedIn] = 1; }
            break;
          }
          case 'result': {
            content[ac.args.cell] = fmt(Math.round(M.lerp(0, ac.args.value, M.ease.out(p))));
            alpha[ac.args.cell] = 1;
            // Como en una hoja real: si a la izquierda del total no hay nada, se rotula "Total"
            var leftKey = String.fromCharCode(ac.args.cell.charCodeAt(0) - 1) + ac.args.cell.slice(1);
            if (ac.args.cell[0] === 'B' && content[leftKey] == null) { content[leftKey] = 'Total'; alpha[leftKey] = M.ease.out(p); }
            totals[ac.args.cell] = true;
            totals[leftKey] = true;
            typedIn = null;
            break;
          }
          case 'chart_bars':
            barsP = M.track(t, ta.start, ta.end);
            barsStart = ta.start;
            break;
        }
      });

      Object.keys(cells).forEach(function (k) {
        var col = k.charCodeAt(0) - 64;
        var row = Number(k.slice(1));
        if (col <= 0 || row <= 0) return;
        var d = cells[k];
        d.textContent = content[k] != null ? content[k] : '';
        d.style.opacity = (alpha[k] != null ? alpha[k] : 1).toFixed(3);
        d.classList.toggle('ss-typing', k === typedIn);
        d.classList.toggle('ss-total', !!totals[k]);
      });
      barTxt.textContent = formula;
      sel.visible = !!selCell;
      if (selCell) {
        placeSel(selCell);
        sel.scale.setScalar(0.85 + 0.15 * selP);
      }
      if (namesEl) namesEl.style.opacity = barsP < 0 ? '0' : M.ease.out(M.track(t, barsStart, barsStart + 0.6)).toFixed(3);
      bars.forEach(function (b, i) {
        if (barsP < 0) { b.visible = false; return; }
        var t0 = barsStart + i * 0.18;
        var g = M.ease.out(M.track(t, t0, t0 + 0.9));
        b.visible = g > 0.001;
        b.scale.y = Math.max(0.001, b.userData.h * g);
        b.position.y = 0.12 + (b.userData.h * g) / 2;
      });
    }

    return {
      spots: spots,
      shots: shots,
      makeProp: null,
      extraSurfaces: [{ el: gridEl, spot: gridSpot }, { el: barEl, spot: barSpot }].concat(namesEl ? [{ el: namesEl, spot: namesSpot }] : []),
      seek: seek,
    };
  };
})();
