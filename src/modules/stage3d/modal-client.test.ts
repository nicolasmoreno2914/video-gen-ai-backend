import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { priceModalGpu, repriceUsageLog } from '../costs/cost-config';
import { containerOverheadSeconds, looksLikeMp4, renderStage3dScene, Stage3dModalConfig, stage3dModalConfigFromEnv } from './modal-client';

// Servidor falso que imita los puntos web de Modal (submit/result): costo $0.

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(4000, 1)]);
const METRICS = { frames: 300, fps: 30, workers: 4, renderer: 'ANGLE (NVIDIA Tesla T4)', launch_seconds: 3, frames_seconds: 11, total_seconds: 14.5, seconds_per_frame: 0.036, bytes: MP4.length };

type Mode = 'ok' | 'pending2' | 'error' | 'never' | 'badmp4' | 'reject' | 'nometrics';
let mode: Mode = 'ok';
let polls = 0;
let lastAuth: string | undefined;
let lastBody: any;
let server: http.Server;
let base = '';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's3d-client-'));

before(async () => {
  server = http.createServer((req, res) => {
    lastAuth = `${req.headers['modal-key']}:${req.headers['modal-secret']}`;
    if (req.url === '/submit') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        lastBody = JSON.parse(raw);
        polls = 0;
        if (mode === 'reject') { res.writeHead(400); res.end('{"error":"html inválido"}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"call_id":"fc-123"}');
      });
      return;
    }
    if (req.url?.startsWith('/result?call_id=fc-123')) {
      polls++;
      if (mode === 'never' || (mode === 'pending2' && polls <= 2)) { res.writeHead(202); res.end('{"status":"pending"}'); return; }
      if (mode === 'error') { res.writeHead(500); res.end('{"status":"error","error":"sin GPU"}'); return; }
      if (mode === 'badmp4') { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end('<html>no</html>'); return; }
      const h: Record<string, string> = { 'Content-Type': 'video/mp4' };
      if (mode !== 'nometrics') h['X-Stage3d-Metrics'] = JSON.stringify(METRICS);
      res.writeHead(200, h);
      res.end(MP4);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const cfg = (extra: Partial<Stage3dModalConfig> = {}): Stage3dModalConfig =>
  ({ submitUrl: `${base}/submit`, resultUrl: `${base}/result`, key: 'wk-1', secret: 'ws-1', pollMs: 20, ...extra });
const REQ = { html: '<script>window.__anim={}</script>', duration: 10 };

test('dibuja: envía con las cabeceras de Modal, guarda el MP4 y calcula el costo', async () => {
  mode = 'ok';
  const out = path.join(tmp, 'a.mp4');
  const r = await renderStage3dScene(cfg(), REQ, out);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  assert.equal(lastAuth, 'wk-1:ws-1');
  assert.equal(lastBody.fps, 30);
  assert.deepEqual(fs.readFileSync(out), MP4);
  assert.equal(r.billedSeconds, 14.5 + containerOverheadSeconds());
  assert.equal(r.cost.cost, priceModalGpu(14.5 + 22).cost);
  assert.equal(r.metrics?.renderer, METRICS.renderer);
});

test('espera mientras el render está pendiente (202)', async () => {
  mode = 'pending2';
  const r = await renderStage3dScene(cfg(), REQ, path.join(tmp, 'b.mp4'));
  assert.equal(r.ok, true);
  assert.equal(polls, 3);
});

test('sin métricas cobra el tiempo de espera (cota superior)', async () => {
  mode = 'nometrics';
  const r = await renderStage3dScene(cfg(), REQ, path.join(tmp, 'c.mp4'));
  assert.equal(r.ok, true);
  if (r.ok) { assert.equal(r.metrics, null); assert.equal(r.billedSeconds, r.wallSeconds); }
});

for (const [m, re] of [
  ['error', /result respondió 500.*sin GPU/],
  ['badmp4', /no es un MP4/],
  ['reject', /submit respondió 400/],
] as const) {
  test(`respaldo a classic, sin lanzar: ${m}`, async () => {
    mode = m;
    const out = path.join(tmp, `${m}.mp4`);
    const r = await renderStage3dScene(cfg(), REQ, out);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, re);
    assert.equal(fs.existsSync(out), false);
  });
}

test('respaldo a classic: tiempo agotado', async () => {
  mode = 'never';
  const r = await renderStage3dScene(cfg({ timeoutMs: 250 }), REQ, path.join(tmp, 'd.mp4'));
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /tiempo agotado/);
  assert.ok(r.wallSeconds < 2);
});

test('respaldo a classic: servidor caído y sin configuración', async () => {
  const down = await renderStage3dScene(cfg({ submitUrl: 'http://127.0.0.1:1/submit' }), REQ, path.join(tmp, 'e.mp4'));
  assert.equal(down.ok, false);
  if (!down.ok) assert.match(down.reason, /error de red/);
  const none = await renderStage3dScene(null, REQ, path.join(tmp, 'f.mp4'));
  assert.equal(none.ok, false);
  if (!none.ok) assert.match(none.reason, /no está configurado/);
});

test('configuración desde el entorno: null si falta algo', () => {
  assert.equal(stage3dModalConfigFromEnv({ STAGE3D_MODAL_SUBMIT_URL: 'x' }), null);
  const c = stage3dModalConfigFromEnv({ STAGE3D_MODAL_SUBMIT_URL: 'a', STAGE3D_MODAL_RESULT_URL: 'b', STAGE3D_MODAL_KEY: 'k', STAGE3D_MODAL_SECRET: 's', STAGE3D_MODAL_TIMEOUT_MS: '5000' });
  assert.equal(c?.timeoutMs, 5000);
});

test('reconoce un MP4', () => {
  assert.equal(looksLikeMp4(MP4), true);
  assert.equal(looksLikeMp4(Buffer.from('hola')), false);
});

test('costo de GPU: tarifa por segundo y recálculo desde el log', () => {
  // 40 s de T4 + 4 núcleos + 8 GiB
  const expected = 40 * (0.00015 + 4 * 0.0000131 + 8 * 0.00000222);
  assert.ok(Math.abs(priceModalGpu(40).cost - expected) < 1e-6);
  assert.equal(priceModalGpu(40).pricing.verified, false);
  const again = repriceUsageLog({ provider: 'modal_gpu', operation: 'stage3d_render', model_name: 'T4', input_units: 40, output_units: null, metadata: { cpu_cores: 4, memory_gib: 8 } });
  assert.equal(again?.cost, priceModalGpu(40).cost);
});
