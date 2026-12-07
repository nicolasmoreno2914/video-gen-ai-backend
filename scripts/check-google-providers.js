#!/usr/bin/env node
/**
 * Gemini/Vertex 2026-12 (bloque C) — check de los proveedores Google de Videogen. USD 0: levanta un Google FALSO en
 * 127.0.0.1 (token OAuth, generateContent texto/imagen/audio, Speech-to-Text v2 recognize) y ejecuta los servicios
 * reales (ai.service, dalle.service, openai-tts.service, audio-alignment.service) contra él. OpenAI se apunta a un
 * puerto cerrado y se intercepta: ninguna llamada sale de la máquina.
 *
 * Uso: node scripts/check-google-providers.js   (desde backend/; requiere ffmpeg/ffprobe como el servicio)
 * Sale con código 1 si falla cualquier verificación.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const BACKEND = path.resolve(__dirname, '..');
require('ts-node').register({ transpileOnly: true, project: path.join(BACKEND, 'tsconfig.json') });
require('reflect-metadata');
require('@nestjs/common').Logger.overrideLogger(process.env.CHECK_VERBOSE ? ['log', 'warn', 'error'] : false);

let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) passed++;
  else failures.push(`${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}
async function rejects(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err;
  }
}
const approx = (a, b, tol) => Math.abs(a - b) <= tol;

// ─── Fixtures ───────────────────────────────────────────────────────────────

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-google-check-'));

function png(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw[y * (width * 3 + 1) + 1 + x * 3 + 2] = 200;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function pcmSilence(seconds, rate = 24000) {
  return Buffer.alloc(Math.round(seconds * rate) * 2);
}

function pcmSine(seconds, rate = 24000, amp = 9000) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * amp), i * 2);
  return buf;
}

const PNG_16_9 = png(64, 36);
const JPEG_16_9 = (() => {
  const f = path.join(TMP, 'fake.jpg');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x36', '-frames:v', '1', f]);
  return fs.readFileSync(f);
})();
const PCM_SECONDS = 1.5;
const PCM = pcmSine(PCM_SECONDS);

// Cuenta de servicio de PRUEBA (clave generada aquí, nunca una real)
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA_FILE = path.join(TMP, 'sa-test.json');
fs.writeFileSync(
  SA_FILE,
  JSON.stringify({
    type: 'service_account',
    client_email: 'check@cursia-check-proj.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    project_id: 'cursia-check-proj',
  }),
  { mode: 0o600 },
);

function validScript() {
  const scene = (i) => ({
    scene_order: i, scene_type: i === 1 ? 'hook' : 'explanation', layout_type: 'icon_cards', requires_ai_image: false,
    learning_goal: 'x', title: `Escena ${i}`, narration: `Narración de la escena ${i}.`, on_screen_text: ['a'],
    visual_direction: 'x', image_prompt: null, estimated_duration_seconds: 30, icons: [],
  });
  return JSON.stringify({ video_title: 'Video de prueba', scenes: [1, 2, 3, 4, 5].map(scene) });
}

// ─── Google falso ───────────────────────────────────────────────────────────

const fake = {
  tokensIssued: 0,
  valid: new Set(),
  faults: [], // estados HTTP a devolver (uno por petición) antes de responder bien
  requests: [],
  textReply: () => '{"app": null}',
  textFinish: [], // finishReason por respuesta de texto (cola); vacío = STOP
  imageReply: () => ({ mimeType: 'image/png', data: PNG_16_9 }),
  audioReply: () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: PCM }),
  sttWords: null,
  sttSeconds: [], // duración real (ffprobe) de cada audio recibido por recognize
  reset() {
    this.faults = [];
    this.requests = [];
    this.textFinish = [];
    this.sttWords = null;
    this.sttSeconds = [];
    this.sttFault = null;
    this.textReply = () => '{"app": null}';
    this.imageReply = () => ({ mimeType: 'image/png', data: PNG_16_9 });
    this.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: PCM });
  },
  revokeAll() {
    this.valid.clear();
  },
};

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && req.url === '/token') {
      const params = new URLSearchParams(body);
      if (params.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || !params.get('assertion')) {
        return send(400, { error: 'invalid_grant' });
      }
      fake.tokensIssued++;
      const tok = `tok-${fake.tokensIssued}`;
      fake.valid.add(tok);
      return send(200, { access_token: tok, expires_in: 3600, token_type: 'Bearer' });
    }
    const json = body ? JSON.parse(body) : {};
    const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
    const gen = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/google\/models\/([^/:]+):generateContent$/.exec(req.url);
    const stt = /^\/v2\/projects\/([^/]+)\/locations\/([^/]+)\/recognizers\/_:recognize$/.exec(req.url);
    if (!gen && !stt) return send(404, { error: { status: 'NOT_FOUND', message: 'ruta desconocida' } });
    fake.requests.push({ url: req.url, kind: gen ? 'generate' : 'stt', model: gen ? decodeURIComponent(gen[3]) : null, body: json, auth });
    if (!fake.valid.has(auth)) return send(401, { error: { status: 'UNAUTHENTICATED', message: 'token inválido' } });
    if (fake.faults.length) {
      const status = fake.faults.shift();
      return send(status, { error: { status: status === 429 ? 'RESOURCE_EXHAUSTED' : 'INVALID_ARGUMENT', message: `falla simulada ${status}` } });
    }
    if (stt) {
      // Como el real: recognize síncrono rechaza audio de más de 60 s con 400
      const f = path.join(TMP, `stt-${fake.requests.length}.bin`);
      fs.writeFileSync(f, Buffer.from(json.content || '', 'base64'));
      let secs = 0;
      try {
        secs = parseFloat(JSON.parse(execFileSync('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', f]).toString()).format.duration);
      } catch { /* audio ilegible */ }
      fake.sttSeconds.push(secs);
      if (!(secs > 0)) return send(400, { error: { status: 'INVALID_ARGUMENT', message: 'audio ilegible' } });
      const sf = fake.sttFault && fake.sttFault(secs);
      if (sf) return send(sf, { error: { status: 'UNAVAILABLE', message: `falla simulada ${sf}` } });
      if (secs > 60) return send(400, { error: { status: 'INVALID_ARGUMENT', message: 'Audio can be of a maximum of 60 seconds' } });
      const words = fake.sttWords || [
        { word: 'mundo', startOffset: '0.600s', endOffset: '1.100s' },
        { word: 'Hola', startOffset: '0.100s', endOffset: '0.500s' },
      ];
      return send(200, { results: [{ alternatives: [{ transcript: 'Hola mundo', words }] }], metadata: { totalBilledDuration: `${Math.ceil(secs)}s` } });
    }
    const modalities = json.generationConfig?.responseModalities || [];
    if (modalities.includes('IMAGE')) {
      const img = fake.imageReply();
      if (img.blocked) {
        return send(200, { candidates: [{ content: { parts: [] }, finishReason: img.blocked }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 0 } });
      }
      return send(200, {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: img.mimeType, data: img.data.toString('base64') } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 1120 },
      });
    }
    if (modalities.includes('AUDIO')) {
      const a = fake.audioReply(json);
      return send(200, {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: a.mimeType, data: a.data.toString('base64') } }] }, finishReason: a.finishReason || 'STOP' }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 900 },
      });
    }
    const finish = fake.textFinish.length ? fake.textFinish.shift() : 'STOP';
    return send(200, {
      candidates: [{ content: { parts: finish === 'MAX_TOKENS' ? [{ text: '{"cortado": ' }] : [{ text: fake.textReply(json) }] }, finishReason: finish }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 50 },
      modelVersion: decodeURIComponent(gen[3]),
    });
  });
});

// ─── Entorno ────────────────────────────────────────────────────────────────

const BASE_ENV = { ...process.env };
function setEnv(port, overrides) {
  for (const k of Object.keys(process.env)) if (!(k in BASE_ENV)) delete process.env[k];
  Object.assign(process.env, BASE_ENV, {
    NODE_ENV: 'test',
    OPENAI_API_KEY: 'sk-check-fake',
    OPENAI_BASE_URL: 'http://127.0.0.1:9/v1', // puerto cerrado: si algo llegara a OpenAI, falla
    STORAGE_BASE_PATH: path.join(TMP, 'storage'),
    GOOGLE_APPLICATION_CREDENTIALS: SA_FILE,
    GEMINI_VERTEX_BASE_URL: `http://127.0.0.1:${port}`,
    GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${port}/token`,
    GOOGLE_STT_BASE_URL: `http://127.0.0.1:${port}`,
    GEMINI_TTS_VOICE: 'Charon',
    VIDEOGEN_SCRIPT_PROVIDER: '',
    VIDEOGEN_IMAGE_PROVIDER: '',
    VIDEOGEN_VOICE_PROVIDER: '',
    VIDEOGEN_STT_PROVIDER: '',
  });
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const configuration = require(path.join(BACKEND, 'src/config/configuration.ts')).default;
const { loadGoogleProvidersConfig, resolveProvider } = require(path.join(BACKEND, 'src/modules/google/google-config.ts'));
const { GoogleVertexClient, GoogleApiError } = require(path.join(BACKEND, 'src/modules/google/google-vertex.client.ts'));
const { resetGoogleTokenCacheForTests } = require(path.join(BACKEND, 'src/modules/google/vertex-auth.ts'));
const { AiService } = require(path.join(BACKEND, 'src/modules/ai/ai.service.ts'));
const { DalleService, pngSize } = require(path.join(BACKEND, 'src/modules/image-generator/dalle.service.ts'));
const { OpenAiTtsService } = require(path.join(BACKEND, 'src/modules/voice/openai-tts.service.ts'));
const { AudioAlignmentService } = require(path.join(BACKEND, 'src/modules/voice/audio-alignment.service.ts'));
const { priceGoogleVertex, repriceUsageLog } = require(path.join(BACKEND, 'src/modules/costs/cost-config.ts'));
const { providerCategory, CostsService } = require(path.join(BACKEND, 'src/modules/costs/costs.service.ts'));
const { RendererService } = require(path.join(BACKEND, 'src/modules/renderer/renderer.service.ts'));
const { planSttWindows } = require(path.join(BACKEND, 'src/modules/voice/audio-windows.ts'));
const axios = require('axios');
const ttsConst = require(path.join(BACKEND, 'src/modules/voice/openai-tts.constants.ts'));

function fakeVideos() {
  return {
    logs: [],
    updates: [],
    async logApiUsage(d) {
      this.logs.push(d);
    },
    async updateScene(id, patch) {
      this.updates.push({ id, ...patch });
    },
  };
}
function build(Svc) {
  const cfg = configuration();
  const videos = fakeVideos();
  const svc = new Svc({ get: (k) => cfg[k] }, videos);
  svc.sleep = async () => undefined; // sin esperas reales en los reintentos
  return { svc, videos, cfg };
}
const JOB = {
  id: 'job-check-1', institution_id: null, title: 'Prueba', content_txt: 'Texto', generated_script: { visual_family: 'illustration' },
  brand_primary_color: '#003366', brand_secondary_color: '#00AEEF', external_metadata: { tts_voice: 'cedar' },
};
const scene = (order, extra) => ({ id: `scene-${order}`, scene_order: order, requires_ai_image: true, image_prompt: 'Un volcán', ...extra });
const googleReqs = (kind) => fake.requests.filter((r) => !kind || r.kind === kind);

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // ─── 1. Interruptores y guarda de hosts ────────────────────────────────────
  setEnv(port);
  const def = configuration().google;
  check('interruptores vacíos → openai en las 4 piezas',
    [def.scriptProvider, def.imageProvider, def.voiceProvider, def.sttProvider].every((p) => p === 'openai'), def);
  check('modelos por defecto', def.textModel === 'gemini-3.8-flash' && def.imageModel === 'gemini-nano-banana-2.1' &&
    def.ttsModel === 'gemini-3.8-flash-lite-tts' && def.ttsVoice === 'Charon', def);
  check('"openai" explícito → openai', resolveProvider({ X: 'openai' }, 'X') === 'openai');
  check('"GOOGLE" → google', resolveProvider({ X: ' GOOGLE ' }, 'X') === 'google');
  setEnv(port, { VIDEOGEN_IMAGE_PROVIDER: 'azure' });
  check('valor desconocido → error al arrancar', !!(await rejects(() => configuration())));
  setEnv(port, { GEMINI_VERTEX_BASE_URL: 'https://evil.example.com' });
  check('host no oficial en GEMINI_VERTEX_BASE_URL → error al arrancar', /GOOGLE_BASE_URL_NOT_ALLOWED/.test(String(await rejects(() => configuration()))));
  setEnv(port, { GOOGLE_OAUTH_TOKEN_URL: 'https://oauth2.googleapis.com.evil.io/token' });
  check('sufijo falso en GOOGLE_OAUTH_TOKEN_URL → error', !!(await rejects(() => configuration())));
  setEnv(port, { GOOGLE_STT_BASE_URL: 'http://speech.googleapis.com' });
  check('STT oficial sin https → error', !!(await rejects(() => configuration())));
  for (const ok of ['https://aiplatform.googleapis.com', 'https://us-central1-aiplatform.googleapis.com', 'http://localhost:8099', 'http://[::1]:7000']) {
    check(`override aceptada: ${ok}`, !(await rejects(() => loadGoogleProvidersConfig({ GEMINI_VERTEX_BASE_URL: ok }))));
  }
  setEnv(port, { NODE_ENV: 'production' });
  check('localhost con NODE_ENV=production → error al arrancar', /producción/.test(String(await rejects(() => configuration()))));
  setEnv(port, { NODE_ENV: 'production', GEMINI_VERTEX_BASE_URL: undefined, GOOGLE_OAUTH_TOKEN_URL: undefined, GOOGLE_STT_BASE_URL: 'https://us-speech.googleapis.com' });
  check('producción sin overrides locales + STT multirregión us → arranca', !(await rejects(() => configuration())));
  check('STT multirregión eu aceptada', !(await rejects(() => loadGoogleProvidersConfig({ GOOGLE_STT_BASE_URL: 'https://eu-speech.googleapis.com' }))));
  setEnv(port, { VIDEOGEN_STT_PROVIDER: 'google', VIDEOGEN_GOOGLE_STT_LOCATION: 'us' });
  check('VIDEOGEN_GOOGLE_STT_LOCATION=us aceptada', !(await rejects(() => configuration())));
  setEnv(port, { VIDEOGEN_STT_PROVIDER: 'google', VIDEOGEN_GOOGLE_STT_LOCATION: 'evil.com/x' });
  check('VIDEOGEN_GOOGLE_STT_LOCATION inválida → error', !!(await rejects(() => configuration())));
  setEnv(port, { VIDEOGEN_VOICE_PROVIDER: 'google', GOOGLE_APPLICATION_CREDENTIALS: undefined });
  check('google sin cuenta de servicio → error al arrancar', /GOOGLE_APPLICATION_CREDENTIALS/.test(String(await rejects(() => configuration()))));

  // Cliente con host no permitido: rechazado sin hacer la llamada
  fake.reset();
  const evil = new GoogleVertexClient({ ...process.env, GOOGLE_APPLICATION_CREDENTIALS: SA_FILE, GEMINI_VERTEX_BASE_URL: 'http://evil.example.com' });
  const evilErr = await rejects(() => evil.generateText({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'x' }] }));
  check('cliente: host no permitido rechazado (no reintentable)', evilErr instanceof GoogleApiError && evilErr.retryable === false, String(evilErr));
  check('cliente: host no permitido → cero peticiones', fake.tokensIssued === 0 && googleReqs().length === 0);

  // ─── 2. Guion (ai.service) con Google ──────────────────────────────────────
  resetGoogleTokenCacheForTests();
  setEnv(port, { VIDEOGEN_SCRIPT_PROVIDER: 'google' });
  fake.reset();
  {
    const { svc, videos } = build(AiService);
    svc.client.chat.completions.create = async () => { throw new Error('OpenAI NO debe llamarse'); };
    const out = await svc.jsonCall(JOB, [
      { role: 'system', content: 'Clasifica.' },
      { role: 'user', content: 'Capítulo' },
    ], 'detect_software', 'gpt-4o-mini');
    const req = googleReqs('generate')[0];
    check('guion: JSON devuelto con la misma forma', out && out.app === null, out);
    check('guion: modelo Gemini (no el de OpenAI)', req && req.model === 'gemini-3.8-flash', req && req.model);
    check('guion: systemInstruction + responseMimeType JSON',
      req && req.body.systemInstruction?.parts?.[0]?.text === 'Clasifica.' && req.body.generationConfig?.responseMimeType === 'application/json');
    check('guion: maxOutputTokens = 4000 + reserva de razonamiento 4096', req && req.body.generationConfig.maxOutputTokens === 4000 + 4096,
      req && req.body.generationConfig);
    check('guion: thinkingLevel low y temperatura 1.0 (guía Gemini 3)', req && req.body.generationConfig.thinkingConfig?.thinkingLevel === 'low' &&
      req.body.generationConfig.temperature === 1);
    const log = videos.logs[0];
    const expected = (1000 * 0.75 + 250 * 3.75) / 1e6;
    check('guion: uso registrado google_vertex/text (salida incluye razonamiento)',
      log && log.provider === 'google_vertex' && log.inputUnits === 1000 && log.outputUnits === 250 && log.metadata.google_kind === 'text', log);
    check('guion: costo con tarifa central', log && approx(log.estimatedCost, expected, 1e-6), log && log.estimatedCost);
    check('guion: una sola emisión de token', fake.tokensIssued === 1, fake.tokensIssued);

    // Visión (motion_vision) con imagen
    fake.reset();
    await svc.visionCall(JOB, Buffer.from('jpeg').toString('base64'), 'Revisa');
    const vreq = googleReqs('generate')[0];
    check('visión: imagen enviada como inlineData', vreq && vreq.body.contents[0].parts.some((p) => p.inlineData?.mimeType === 'image/jpeg'));

    // Guion completo: 429 → reintenta; 400 → no reintenta
    fake.reset();
    fake.textReply = validScript;
    fake.faults = [429, 503];
    const script = await svc.callGptWithRetry(JOB.id, [{ role: 'user', content: 'x' }], 'generate_script', null);
    check('guion: 429 y 503 se reintentan y luego sale el guion', script.scenes.length === 5 && googleReqs('generate').length === 3, googleReqs().length);
    fake.reset();
    fake.faults = [400, 400, 400];
    const err400 = await rejects(() => svc.callGptWithRetry(JOB.id, [{ role: 'user', content: 'x' }], 'generate_script', null));
    check('guion: 400 no se reintenta (una sola petición) y falla visible', err400 && googleReqs('generate').length === 1, String(err400));

    // MAX_TOKENS: error explícito + uso registrado igual
    fake.reset();
    videos.logs.length = 0;
    fake.textFinish = ['MAX_TOKENS'];
    const eMax = await rejects(() => svc.jsonCall(JOB, [{ role: 'user', content: 'x' }], 'detect_software'));
    check('MAX_TOKENS → error explícito (no JSON truncado)', eMax && /MAX_TOKENS/.test(eMax.message), String(eMax));
    check('MAX_TOKENS → el uso cobrado se registra igual', videos.logs.length === 1 && videos.logs[0].outputUnits === 250 &&
      videos.logs[0].operation === 'detect_software', videos.logs);
    fake.reset();
    videos.logs.length = 0;
    fake.textReply = () => 'esto no es json';
    fake.textFinish = ['STOP', 'STOP', 'STOP'];
    const eJson = await rejects(() => svc.callGptWithRetry(JOB.id, [{ role: 'user', content: 'x' }], 'generate_script', null));
    check('guion inválido 3 veces → los 3 cobros quedan registrados', eJson && videos.logs.length === 3 &&
      videos.logs.every((l) => l.provider === 'google_vertex' && l.operation === 'generate_script'), videos.logs.length);
    // Visión: cortada una vez → reintento con más presupuesto; cortada dos veces → NO se acepta sin revisar
    fake.reset();
    fake.textReply = () => '{"ok": true, "problems": []}';
    fake.textFinish = ['MAX_TOKENS'];
    const v1 = await svc.visionCall(JOB, Buffer.from('jpeg').toString('base64'), 'Revisa');
    const vr = googleReqs('generate');
    check('visión: MAX_TOKENS → reintento con más presupuesto y veredicto real', v1.ok === true && vr.length === 2 &&
      vr[1].body.generationConfig.maxOutputTokens > vr[0].body.generationConfig.maxOutputTokens, vr.map((r) => r.body.generationConfig.maxOutputTokens));
    fake.reset();
    fake.textFinish = ['MAX_TOKENS', 'MAX_TOKENS'];
    const v2 = await rejects(() => svc.visionCall(JOB, Buffer.from('jpeg').toString('base64'), 'Revisa'));
    check('visión: cortada dos veces → «revisión no disponible» (lanza; el director conserva la escena, no regenera)',
      v2 && /no disponible/.test(v2.message), String(v2));
    // Guion: MAX_TOKENS → el siguiente intento pide ×1,5 (tope 36000 + reserva)
    fake.reset();
    fake.textReply = validScript;
    fake.textFinish = ['MAX_TOKENS', 'STOP'];
    await svc.callGptWithRetry(JOB.id, [{ role: 'user', content: 'x' }], 'generate_script', null);
    const bud = googleReqs('generate').map((r) => r.body.generationConfig.maxOutputTokens);
    check('guion: tras MAX_TOKENS sube el presupuesto (16000→24000 + reserva)', JSON.stringify(bud) === JSON.stringify([20096, 28096]), bud);
    fake.reset();
    fake.textFinish = ['MAX_TOKENS', 'MAX_TOKENS', 'MAX_TOKENS'];
    await rejects(() => svc.callGptWithRetry(JOB.id, [{ role: 'user', content: 'x' }], 'generate_script', null));
    const bud3 = googleReqs('generate').map((r) => r.body.generationConfig.maxOutputTokens);
    check('guion: presupuesto ×1,5 con tope (16000, 24000, 30000 + reserva)', JSON.stringify(bud3) === JSON.stringify([20096, 28096, 34096]), bud3);
    fake.reset();
    fake.textReply = () => 'no json';
    fake.textFinish = ['STOP', 'STOP', 'STOP'];
    await rejects(() => svc.callGptWithRetry(JOB.id, [{ role: 'user', content: 'x' }], 'generate_script', null));
    const budJ = googleReqs('generate').map((r) => r.body.generationConfig.maxOutputTokens);
    check('guion: JSON inválido (sin corte) no sube el presupuesto', budJ.every((b) => b === 20096), budJ);
    // Mensajes de asistente: se mapean a «model», nunca se descartan
    fake.reset();
    await svc.google.generateText({ model: 'gemini-3.8-flash', messages: [
      { role: 'system', content: 's' }, { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' },
    ] });
    const roles = googleReqs('generate')[0].body.contents.map((c) => c.role);
    check('asistente → rol model (orden conservado)', JSON.stringify(roles) === '["user","model","user"]', roles);
    const eRole = await rejects(() => svc.google.generateText({ model: 'gemini-3.8-flash', messages: [{ role: 'tool', content: 'x' }] }));
    check('rol desconocido → rechazado', eRole instanceof GoogleApiError && !eRole.retryable);

    // 401 → token renovado
    fake.reset();
    const before = fake.tokensIssued;
    fake.revokeAll();
    const out401 = await svc.jsonCall(JOB, [{ role: 'user', content: 'x' }], 'detect_software');
    check('401 → se invalida el token, se pide uno nuevo y la llamada sale', out401 && fake.tokensIssued === before + 1 && googleReqs().length === 2,
      { tokens: fake.tokensIssued - before, reqs: googleReqs().length });
  }

  // ─── 3. Imágenes (dalle.service) con Google ────────────────────────────────
  setEnv(port, { VIDEOGEN_IMAGE_PROVIDER: 'google' });
  fake.reset();
  {
    const { svc, videos } = build(DalleService);
    svc.client.images.generate = async () => { throw new Error('OpenAI NO debe llamarse'); };
    svc.client.chat.completions.create = async () => { throw new Error('OpenAI NO debe llamarse'); };
    fake.textReply = () => '{"ok": true, "problems": ""}';
    let n = 0;
    fake.imageReply = () => (++n === 2 ? { mimeType: 'image/jpeg', data: JPEG_16_9 } : { mimeType: 'image/png', data: PNG_16_9 });
    await svc.generateAllImages(JOB, [scene(1), scene(2, { image_precision: 'high', image_check: 'cráter visible' })]);
    const imgReqs = googleReqs('generate').filter((r) => r.body.generationConfig?.responseModalities?.includes('IMAGE'));
    check('imagen: 2 peticiones a Nano Banana', imgReqs.length === 2 && imgReqs.every((r) => r.model === 'gemini-nano-banana-2.1'), imgReqs.map((r) => r.model));
    check('imagen: aspecto 16:9 pedido', imgReqs.every((r) => r.body.generationConfig.imageConfig?.aspectRatio === '16:9'));
    check('imagen: prompt con la regla sin texto/letras/números/rótulos',
      imgReqs.every((r) => /no text, letters, numbers, labels/i.test(r.body.contents[0].parts[0].text)));
    const files = videos.updates.filter((u) => u.image_url).map((u) => u.image_url);
    const sizes = files.map((f) => pngSize(fs.readFileSync(f)));
    check('imagen: 2 PNG escritos (JPEG convertido a PNG)', files.length === 2 && sizes.every(Boolean), sizes);
    check('imagen: salida 16:9', sizes.every((s) => s && approx(s.width / s.height, 16 / 9, 0.03)), sizes);
    const imgLogs = videos.logs.filter((l) => l.metadata.google_kind === 'image');
    check('imagen: uso registrado (google_vertex/image, 120+1120 tokens)',
      imgLogs.length === 2 && imgLogs.every((l) => l.provider === 'google_vertex' && l.inputUnits === 120 && l.outputUnits === 1120), imgLogs);
    check('imagen: costo = 120×1,5 + 1120×30 por 1M', imgLogs.every((l) => approx(l.estimatedCost, (120 * 1.5 + 1120 * 30) / 1e6, 1e-6)));
    check('imagen: verificación por visión con Gemini registrada',
      videos.logs.some((l) => l.operation === 'image_verification' && l.provider === 'google_vertex'));

    fake.reset();
    fake.faults = [429];
    const ok429 = await svc.generate(JOB, 'gemini-nano-banana-2.1', 'p', 'image_generation', 3);
    check('imagen: 429 reintentable → segunda petición exitosa', ok429 && googleReqs().length === 2, googleReqs().length);
    fake.reset();
    fake.faults = [400];
    const e400 = await rejects(() => svc.generate(JOB, 'gemini-nano-banana-2.1', 'p', 'image_generation', 4));
    check('imagen: 400 no reintentable → lanza con una sola petición', e400 && /no reintentable/.test(e400.message) && googleReqs().length === 1, String(e400));
    fake.reset();
    fake.faults = [403];
    const e403 = await rejects(() => svc.generateAllImages(JOB, [scene(9)]));
    check('imagen: 403 hace fallar el paso (la escena no queda "lista")', !!e403 && googleReqs().length === 1);

    // Bloqueo de seguridad en UNA escena: esa queda sin imagen (aviso), las demás siguen, el uso se registra
    fake.reset();
    videos.updates.length = 0;
    videos.logs.length = 0;
    let k = 0;
    fake.imageReply = () => (++k === 1 ? { blocked: 'IMAGE_SAFETY' } : { mimeType: 'image/png', data: PNG_16_9 });
    const eSafe = await rejects(() => svc.generateAllImages(JOB, [scene(11), scene(12)]));
    const withImg = videos.updates.filter((u) => u.image_url).map((u) => u.id);
    check('imagen: IMAGE_SAFETY no tumba el video (1 escena sin imagen, la otra con imagen)', !eSafe && withImg.length === 1 &&
      googleReqs().length === 2, { err: String(eSafe), withImg, reqs: googleReqs().length });
    check('imagen: el intento bloqueado también queda registrado', videos.logs.filter((l) => l.metadata.google_kind === 'image').length === 2);

    // No 16:9 → recortada a 16:9
    fake.reset();
    fake.imageReply = () => ({ mimeType: 'image/png', data: png(64, 64) });
    const sq = await svc.generate(JOB, 'gemini-nano-banana-2.1', 'p', 'image_generation', 13);
    const sqSize = sq && pngSize(Buffer.from(sq, 'base64'));
    check('imagen: 64x64 → recortada a 16:9', sqSize && approx(sqSize.width / sqSize.height, 16 / 9, 0.02), sqSize);
  }

  // ─── 4. Voz (openai-tts.service) con Google ────────────────────────────────
  setEnv(port, { VIDEOGEN_VOICE_PROVIDER: 'google' });
  fake.reset();
  let audioFile = null;
  {
    const { svc, videos } = build(OpenAiTtsService);
    const origPost = axios.post;
    axios.post = async () => { throw new Error('OpenAI TTS NO debe llamarse'); };
    try {
      await svc.generateAllAudio(JOB, [
        scene(1, { narration: 'Hola mundo.' }),
        scene(2, { narration: 'Primera parte. [PAUSA] Segunda parte.' }),
      ], { voice: 'cedar', model: 'gpt-4o-mini-tts' });
    } finally {
      axios.post = origPost;
    }
    const ttsReqs = googleReqs('generate');
    check('voz: 3 peticiones (1 + 2 por [PAUSA])', ttsReqs.length === 3, ttsReqs.length);
    check('voz: modelo y voz de Gemini (se ignoran voz/modelo de OpenAI)', ttsReqs.every((r) => r.model === 'gemini-3.8-flash-lite-tts' &&
      r.body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName === 'Charon'));
    const u1 = videos.updates.find((u) => u.id === 'scene-1');
    const u2 = videos.updates.find((u) => u.id === 'scene-2');
    check('voz: MP3 escrito', u1 && /\.mp3$/.test(u1.audio_url) && fs.existsSync(u1.audio_url) && fs.readFileSync(u1.audio_url).length > 1000);
    const probe = (f) => execFileSync('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', f]).toString();
    check('voz: el archivo es MP3 real', u1 && JSON.parse(probe(u1.audio_url)).streams[0].codec_name === 'mp3');
    check('voz: duración medida ≈ 1,5 s', u1 && approx(u1.duration_seconds, PCM_SECONDS, 0.25), u1 && u1.duration_seconds);
    check('voz: [PAUSA] = silencio real (≈ 1,5 + 5 + 1,5 s)', u2 && approx(u2.duration_seconds, 2 * PCM_SECONDS + 5, 0.5), u2 && u2.duration_seconds);
    const ttsLogs = videos.logs.filter((l) => l.metadata.google_kind === 'tts');
    check('voz: uso registrado (google_vertex/tts, tokens de audio)', ttsLogs.length === 3 && ttsLogs.every((l) => l.operation === 'tts' && l.outputUnits === 900));
    check('voz: costo = tokens × tarifa (0,50 texto / 6,00 audio por 1M)', ttsLogs.every((l) => l.estimatedCost > 0 &&
      approx(l.estimatedCost, (l.inputUnits * 0.5 + l.outputUnits * 6) / 1e6, 1e-9) && l.metadata.pricing.missing === false), ttsLogs.map((l) => l.estimatedCost));
    // Orden de bytes: la senoide de 220 Hz decodificada bien cruza cero ≈ 440 veces/s; con los bytes al revés es ruido
    const zcr = (file) => {
      const raw = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', '24000', 'pipe:1'], { maxBuffer: 64 << 20 });
      let z = 0;
      for (let i = 2; i < raw.length; i += 2) if ((raw.readInt16LE(i) >= 0) !== (raw.readInt16LE(i - 2) >= 0)) z++;
      return z / (raw.length / 2 / 24000);
    };
    const zc = u1 && zcr(u1.audio_url);
    check('voz: PCM little-endian decodificado bien (≈ 440 cruces/s)', zc && zc > 380 && zc < 520, zc);
    audioFile = u1 && u1.audio_url;

    fake.reset();
    fake.faults = [429, 500];
    await svc.regenerateScenesAudio(JOB, [scene(3, { narration: 'Otra.' })]);
    check('voz: 429 y 500 reintentables → tercera petición exitosa', googleReqs().length === 3 && videos.updates.some((u) => u.id === 'scene-3'));
    fake.reset();
    fake.faults = [400];
    const v400 = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(4, { narration: 'Otra.' })]));
    check('voz: 400 no reintentable → lanza con una sola petición', v400 && /no reintentable/.test(v400.message) && googleReqs().length === 1, String(v400));

    // Big-endian declarado en el mimeType → se respeta
    fake.reset();
    videos.updates.length = 0;
    const be = Buffer.alloc(PCM.length);
    for (let i = 0; i < PCM.length; i += 2) be.writeInt16BE(PCM.readInt16LE(i), i);
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000;endianness=big', data: be });
    await svc.regenerateScenesAudio(JOB, [scene(5, { narration: 'Otra.' })]);
    const ube = videos.updates.find((u) => u.id === 'scene-5');
    const zbe = ube && zcr(ube.audio_url);
    check('voz: mimeType big-endian respetado (≈ 440 cruces/s)', zbe && zbe > 380 && zbe < 520, zbe);

    // 2026-12-06 (Vertex real): gemini-3.8-flash-lite-tts devuelve audio/wav → se quita la cabecera y la tasa sale del WAV
    const wavOf = (pcm, rate, channels = 1, bits = 16) => {
      const h = Buffer.alloc(44);
      h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8, 'latin1'); h.write('fmt ', 12, 'latin1');
      h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
      h.writeUInt32LE(rate * channels * bits / 8, 28); h.writeUInt16LE(channels * bits / 8, 32); h.writeUInt16LE(bits, 34);
      h.write('data', 36, 'latin1'); h.writeUInt32LE(pcm.length, 40);
      return Buffer.concat([h, pcm]);
    };
    fake.reset();
    videos.updates.length = 0;
    fake.audioReply = () => ({ mimeType: 'audio/wav', data: wavOf(PCM, 24000) });
    await svc.regenerateScenesAudio(JOB, [scene(40, { narration: 'Otra.' })]);
    const uw = videos.updates.find((u) => u.id === 'scene-40');
    const zw = uw && zcr(uw.audio_url);
    check('voz: audio/wav (lite) se decodifica — cabecera fuera, ≈ 440 cruces/s', zw && zw > 380 && zw < 520, zw);
    fake.reset();
    videos.updates.length = 0;
    fake.audioReply = () => ({ mimeType: 'audio/wav', data: wavOf(PCM, 12000) });
    await svc.regenerateScenesAudio(JOB, [scene(41, { narration: 'Otra.' })]);
    const uw2 = videos.updates.find((u) => u.id === 'scene-41');
    const zw2 = uw2 && zcr(uw2.audio_url);
    check('voz: la tasa sale de la cabecera WAV (12 kHz → ≈ 220 cruces/s)', zw2 && zw2 > 180 && zw2 < 260, zw2);
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/wav', data: wavOf(PCM, 24000, 2) });
    const vSt = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(42, { narration: 'Otra.' })]));
    check('voz: WAV estéreo → error visible no reintentable (una sola petición)', vSt && /formato inesperado/.test(vSt.message) && googleReqs().length === 1, String(vSt));
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/wav', data: wavOf(PCM, 24000).subarray(0, 44 + 6) });
    const vTr = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(43, { narration: 'Otra.' })]));
    check('voz: WAV truncado → error visible no reintentable', vTr && /truncado/.test(vTr.message) && googleReqs().length === 1, String(vTr));
    fake.reset();
    videos.updates.length = 0;
    const wOpen = wavOf(PCM, 24000); wOpen.writeUInt32LE(0, 40);
    fake.audioReply = () => ({ mimeType: 'audio/wav', data: wOpen });
    await svc.regenerateScenesAudio(JOB, [scene(44, { narration: 'Otra.' })]);
    const uo = videos.updates.find((u) => u.id === 'scene-44');
    const zo = uo && zcr(uo.audio_url);
    check('voz: WAV con data de tamaño 0 (streaming) = hasta el final', zo && zo > 380 && zo < 520, zo);

    // Audio siempre demasiado rápido para el texto (30 palabras en 6 s = 5 pal/s, sobre el mínimo de audio vacío
    // 4,5 s): 3 intentos del fragmento y en el último se acepta con advertencia; los 3 cobros quedan registrados
    fake.reset();
    videos.updates.length = 0;
    videos.logs.length = 0;
    const words = (n, p = 'palabra') => Array.from({ length: n }, (_, i) => `${p}${i}`).join(' ');
    const longText = words(30);
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmSine(6) });
    const vShort = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(6, { narration: longText })]));
    check('voz: fuera de banda 3 veces → se acepta en el último intento (el job no cae)', !vShort && videos.updates.some((u) => u.id === 'scene-6') &&
      googleReqs().length === 3, String(vShort));
    check('voz: los 3 cobros quedan registrados', videos.logs.filter((l) => l.metadata.google_kind === 'tts').length === 3);
    // Ronda 3: PCM mudo (no vacío) → audio vacío, se reintenta y falla visible; NUNCA se acepta en el último intento
    for (const [n, sid] of [[6, 'scene-30'], [3, 'scene-31']]) {
      fake.reset();
      fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmSilence(4) });
      const vMute = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(Number(sid.slice(6)), { narration: words(n) })]));
      check(`voz: PCM mudo con ${n} palabras → falla visible tras 3 intentos (no se acepta)`,
        vMute && /audio (vacío|mudo)/.test(vMute.message) && googleReqs().length === 3 && !videos.updates.some((u) => u.id === sid), String(vMute));
    }
    // Voz real muy corta para el texto (12 palabras en 0,5 s < 1,8 s) → vacío, falla (no es «rápido» aceptable)
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmSine(0.5) });
    const vTiny = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(32, { narration: words(12) })]));
    check('voz: 12 palabras en 0,5 s → audio vacío, falla visible', vTiny && /audio vacío/.test(vTiny.message) && googleReqs().length === 3, String(vTiny));
    // Mudo el primer intento, voz el segundo → listo con 2 peticiones
    fake.reset();
    let mt = 0;
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: ++mt === 1 ? pcmSilence(3) : pcmSine(1.5) });
    await svc.regenerateScenesAudio(JOB, [scene(33, { narration: 'Hola mundo.' })]);
    check('voz: mudo → se reintenta y la voz del 2º intento se usa', googleReqs().length === 2 && videos.updates.some((u) => u.id === 'scene-33'));
    // Unidad: umbrales de audio vacío/mudo
    const { emptyAudioProblem } = require(path.join(BACKEND, 'src/modules/voice/openai-tts.service.ts'));
    check('voz: vacío por duración (1 palabra < 0,3 s; 10 palabras < 1,5 s)', !!emptyAudioProblem('Hola.', 0.2, -3) &&
      emptyAudioProblem('Hola.', 0.4, -3) === null && !!emptyAudioProblem(words(10), 1.4, -3) && emptyAudioProblem(words(10), 1.6, -3) === null);
    check('voz: mudo por volumen (pico < -50 dB o -inf; null = sin medir)', !!emptyAudioProblem('Hola.', 2, -60) &&
      !!emptyAudioProblem('Hola.', 2, -Infinity) && emptyAudioProblem('Hola.', 2, -20) === null && emptyAudioProblem('Hola.', 2, null) === null &&
      emptyAudioProblem('', 0, null) === null);
    // ffprobe o ffmpeg fallan dentro del bucle → error reintentable de ese fragmento (no se mide con 30 s inventados)
    {
      const origProbe = svc.probeDurationStrict;
      let pf = 0;
      svc.probeDurationStrict = function (f) { return ++pf === 1 ? Promise.reject(new Error('ffprobe simulado')) : origProbe.call(this, f); };
      fake.reset();
      fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmSine(1.5) });
      await svc.regenerateScenesAudio(JOB, [scene(34, { narration: 'Hola mundo.' })]);
      check('voz: ffprobe falla → se reintenta el fragmento', googleReqs().length === 2 && videos.updates.some((u) => u.id === 'scene-34'));
      svc.probeDurationStrict = function () { return Promise.reject(new Error('ffprobe simulado')); };
      fake.reset();
      const vProbe = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(35, { narration: words(30) })]));
      check('voz: ffprobe falla siempre → falla visible (no se usa 30 s)', vProbe && /ffprobe simulado/.test(vProbe.message) &&
        googleReqs().length === 3 && !videos.updates.some((u) => u.id === 'scene-35'), String(vProbe));
      svc.probeDurationStrict = origProbe;
      const origMp3 = svc.pcmToMp3;
      let mf = 0;
      svc.pcmToMp3 = function (...a) { return ++mf === 1 ? Promise.reject(new Error('ffmpeg simulado')) : origMp3.apply(this, a); };
      fake.reset();
      await svc.regenerateScenesAudio(JOB, [scene(36, { narration: 'Hola mundo.' })]);
      check('voz: pcmToMp3 falla → se reintenta el fragmento', googleReqs().length === 2 && videos.updates.some((u) => u.id === 'scene-36'));
      svc.pcmToMp3 = origMp3;
    }
    // 12 palabras con 25 s de silencio interno: crudo 0,43 pal/s, recortado ≈ 3 pal/s → se mide recortado → 1 sola petición
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.concat([pcmSine(1.5), pcmSilence(25), pcmSine(1.5)]) });
    await svc.regenerateScenesAudio(JOB, [scene(9, { narration: words(12) })]);
    const u9 = videos.updates.find((u) => u.id === 'scene-9');
    check('voz: banda medida tras recortar silencios (1 sola petición)', googleReqs().length === 1 && u9 && u9.duration_seconds < 6, u9 && u9.duration_seconds);
    // 8 palabras con 1,5 s de voz + 12 s de silencio final: < 10 palabras → el piso no aplica → 1 sola petición
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.concat([pcmSine(1.5), pcmSilence(0.5), pcmSine(1.5), pcmSilence(12)]) });
    await svc.regenerateScenesAudio(JOB, [scene(10, { narration: words(8) })]);
    check('voz: fragmento < 10 palabras sin piso (1 sola petición)', googleReqs().length === 1 && videos.updates.some((u) => u.id === 'scene-10'));
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmSine(20) });
    await svc.regenerateScenesAudio(JOB, [scene(16, { narration: words(8) })]);
    check('voz: 8 palabras en 20 s de voz (0,4 pal/s) → sin piso, 1 sola petición', googleReqs().length === 1);
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmSine(15) });
    await svc.regenerateScenesAudio(JOB, [scene(17, { narration: words(12) })]);
    check('voz: 12 palabras en 15 s (0,8 pal/s) dentro del piso 0,6 → 1 sola petición', googleReqs().length === 1);
    // Dos fragmentos ([PAUSA]); solo el segundo sale corto la primera vez → se repite SOLO ese (3 peticiones, no 4)
    fake.reset();
    let betaCalls = 0;
    fake.audioReply = (json) => {
      const txt = json.contents[0].parts[0].text;
      const bad = txt.startsWith('beta') && ++betaCalls === 1;
      return { mimeType: 'audio/L16;codec=pcm;rate=24000', data: bad ? pcmSine(0.5) : pcmSine(4) };
    };
    await svc.regenerateScenesAudio(JOB, [scene(14, { narration: `${words(12, 'alfa')} [PAUSA] ${words(12, 'beta')}` })]);
    const fragTexts = googleReqs().map((r) => r.body.contents[0].parts[0].text.slice(0, 4));
    check('voz: se reintenta solo el fragmento malo (alfa ×1, beta ×2)', JSON.stringify(fragTexts) === JSON.stringify(['alfa', 'beta', 'beta']) &&
      videos.updates.some((u) => u.id === 'scene-14'), fragTexts);
    // Audio vacío del proveedor → falla visible tras 3 intentos (no se acepta)
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(0) });
    const vEmpty = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(15, { narration: words(12) })]));
    check('voz: audio vacío → falla visible tras 3 intentos', vEmpty && googleReqs().length === 3 && !videos.updates.some((u) => u.id === 'scene-15'),
      String(vEmpty));
    // Mismo texto con audio de duración coherente (12 s) → listo
    fake.reset();
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcmSine(12) });
    await svc.regenerateScenesAudio(JOB, [scene(7, { narration: longText })]);
    check('voz: duración coherente con el texto → lista', videos.updates.some((u) => u.id === 'scene-7'));
    // finishReason MAX_TOKENS en TTS → reintento
    fake.reset();
    let t = 0;
    fake.audioReply = () => ({ mimeType: 'audio/L16;codec=pcm;rate=24000', data: PCM, finishReason: ++t === 1 ? 'MAX_TOKENS' : 'STOP' });
    await svc.regenerateScenesAudio(JOB, [scene(8, { narration: 'Otra.' })]);
    check('voz: finishReason MAX_TOKENS → se descarta y se reintenta', googleReqs().length === 2 && videos.updates.some((u) => u.id === 'scene-8'));
  }

  // ─── 5. Tiempos por palabra (audio-alignment.service) con Google ───────────
  setEnv(port, { VIDEOGEN_STT_PROVIDER: 'google' });
  fake.reset();
  {
    const { svc, videos } = build(AudioAlignmentService);
    svc.client.audio.transcriptions.create = async () => { throw new Error('Whisper NO debe llamarse'); };
    await svc.alignScenes(JOB, [
      // duration_seconds mentiroso: se mide el archivo real (1,5 s) → una sola llamada
      scene(1, { audio_url: audioFile, duration_seconds: 75 }),
    ]);
    const sttReqs = googleReqs('stt');
    check('stt: una petición recognize (duración medida, no la guardada)', sttReqs.length === 1, sttReqs.length);
    check('stt: enableWordTimeOffsets + modelo + idioma', sttReqs[0] && sttReqs[0].body.config.features.enableWordTimeOffsets === true &&
      sttReqs[0].body.config.model === 'long' && sttReqs[0].body.config.languageCodes[0] === 'es-US');
    check('stt: audio en base64', sttReqs[0] && Buffer.from(sttReqs[0].body.content, 'base64').length === fs.readFileSync(audioFile).length);
    check('stt: ruta v2 del proyecto de la cuenta de servicio', sttReqs[0] && sttReqs[0].url.startsWith('/v2/projects/cursia-check-proj/locations/global/'));
    const wt = videos.updates.find((u) => u.id === 'scene-1')?.word_timings;
    check('stt: palabras ordenadas con start/end en segundos', wt && wt.length === 2 && wt[0].text === 'Hola' && wt[0].start === 0.1 &&
      wt[0].end === 0.5 && wt[1].start === 0.6 && wt.every((w, i) => w.start <= w.end && (i === 0 || wt[i - 1].start <= w.start)), wt);
    const sttLog = videos.logs.find((l) => l.metadata.google_kind === 'stt');
    check('stt: uso registrado en segundos, costo USD 0,016/min',
      sttLog && sttLog.unitType === 'seconds' && sttLog.inputUnits === 2 && approx(sttLog.estimatedCost, (2 / 60) * 0.016, 1e-6) && sttLog.metadata.pricing.missing === false, sttLog);

    // Escena de > 60 s con duration_seconds null: se parte en ventanas ≤ 55 s cortando en el silencio
    fake.reset();
    videos.updates.length = 0;
    videos.logs.length = 0;
    fake.sttWords = [{ word: 'w', startOffset: '0.500s', endOffset: '0.900s' }];
    const longFile = path.join(TMP, 'long.mp3');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=40', '-f', 'lavfi', '-i',
      'anullsrc=r=24000:cl=mono:d=1.2', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=30', '-filter_complex',
      '[0:a]aresample=24000,aformat=channel_layouts=mono[a];[2:a]aresample=24000,aformat=channel_layouts=mono[c];[a][1:a][c]concat=n=3:v=0:a=1[o]',
      '-map', '[o]', '-b:a', '64k', longFile]);
    const longScene = scene(20, { audio_url: longFile, duration_seconds: null });
    await svc.alignScenes(JOB, [longScene]);
    check('stt largo: 2 ventanas, todas ≤ 55 s (ninguna 400 por longitud)', fake.sttSeconds.length === 2 && fake.sttSeconds.every((x) => x <= 55.2),
      fake.sttSeconds);
    check('stt largo: el corte cae en el silencio (~40,6 s)', approx(fake.sttSeconds[0], 40.6, 0.8), fake.sttSeconds);
    const lw = longScene.word_timings || [];
    check('stt largo: tiempos desplazados por ventana y unidos en orden', lw.length === 2 && lw[0].start === 0.5 &&
      approx(lw[1].start, fake.sttSeconds[0] + 0.5, 0.1) && lw[1].start > lw[0].end, lw);
    check('stt largo: un registro de uso por ventana', videos.logs.filter((l) => l.metadata.google_kind === 'stt').length === 2);
    // Cliente directo: devuelve las palabras ya ordenadas aunque Google las mande desordenadas
    fake.reset();
    const direct = await svc.google.recognizeWords({ audio: fs.readFileSync(audioFile), model: 'long', location: 'global', language: 'es-US' });
    check('cliente STT: palabras ordenadas', direct.words.length === 2 && direct.words[0].text === 'Hola' && direct.billedSeconds === 2, direct);
    const plan = planSttWindows(130, []);
    check('plan de ventanas sin silencios: cortes duros ≤ 55 s que cubren todo', plan.length === 3 && plan.every((w) => w.end - w.start <= 55) &&
      plan[0].start === 0 && plan[2].end === 130 && plan[1].start === plan[0].end, plan);

    fake.reset();
    svc.sttWindowCache.clear();
    fake.faults = [503];
    const s1 = [scene(5, { audio_url: audioFile, duration_seconds: 1.5 })];
    await svc.alignScenes(JOB, s1);
    check('stt: 503 reintentable → segunda petición exitosa', googleReqs('stt').length === 2 && s1[0].word_timings?.length === 2);
    fake.reset();
    svc.sttWindowCache.clear();
    fake.faults = [403];
    const s403 = await rejects(() => svc.alignScenes(JOB, [scene(6, { audio_url: audioFile, duration_seconds: 1.5 })]));
    check('stt: 403 no reintentable → falla visible', s403 && /no reintentable/.test(s403.message) && googleReqs('stt').length === 1, String(s403));

    // Ventana 2 falla 3 veces en el pipeline → escena sin tiempos; el renderer reintenta y NO vuelve a pagar la ventana 1
    svc.sttWindowCache.clear();
    fake.reset();
    let w2fails = 0;
    fake.sttFault = (secs) => (secs < 35 && w2fails++ < 3 ? 503 : null);
    const partial = scene(21, { audio_url: longFile, duration_seconds: null, narration: 'x' });
    await svc.alignScenes(JOB, [partial]);
    check('stt caché: pipeline sin tiempos tras agotar la ventana 2', !partial.word_timings?.length && googleReqs('stt').length === 4, googleReqs('stt').length);
    fake.reset();
    const rcfgC = configuration();
    const rC = new RendererService({ get: (k) => rcfgC[k] }, svc);
    await rC.ensureWordTimings(JOB, [partial]);
    check('stt caché: el renderer solo paga la ventana que faltaba (1 petición)', googleReqs('stt').length === 1 && partial.word_timings?.length === 4 && partial.word_timings[2].start > 40,
      { reqs: googleReqs('stt').length, wt: partial.word_timings });
  }

  // ─── 5b. Renderer con STT=google (videos classic sin slides animados) ──────
  setEnv(port, { VIDEOGEN_STT_PROVIDER: 'google' });
  fake.reset();
  {
    const { svc: align, videos } = build(AudioAlignmentService);
    align.client.audio.transcriptions.create = async () => { throw new Error('Whisper NO debe llamarse'); };
    const rcfg = configuration();
    const r = new RendererService({ get: (k) => rcfg[k] }, align);
    r.openai.audio.transcriptions.create = async () => { throw new Error('Whisper del renderer NO debe llamarse'); };
    const sc = scene(30, { audio_url: audioFile, duration_seconds: 1.5, narration: 'Hola mundo.' });
    await r.ensureWordTimings(JOB, [sc]);
    check('renderer: escena sin tiempos → Google STT desde el renderer', googleReqs('stt').length === 1 && sc.word_timings?.length === 2,
      sc.word_timings);
    check('renderer: tiempos guardados y uso registrado', videos.updates.some((u) => u.id === 'scene-30' && u.word_timings) &&
      videos.logs.some((l) => l.metadata.google_kind === 'stt'));
    const jobDir = path.join(TMP, 'render-job');
    fs.mkdirSync(path.join(jobDir, 'scenes'), { recursive: true });
    const sttUsage = { audioSeconds: 0, calls: 0 };
    const { entries } = await r.writeSceneSubtitles(sc, jobDir, sttUsage);
    check('renderer: subtítulos con los tiempos de Google (no reparto uniforme)', entries.length >= 1 && entries[0].startMs === 100 && sttUsage.calls === 0,
      entries);
    // render() alinea ANTES de dibujar
    const r2 = new RendererService({ get: (k) => rcfg[k] }, align);
    r2.ensureWordTimings = async () => { throw new Error('centinela-alineación'); };
    const eRender = await rejects(() => r2.render(JOB, [sc]));
    check('renderer: render() pide los tiempos primero', eRender && eRender.message === 'centinela-alineación', String(eRender));
    // 403 de Google en el renderer → falla visible
    fake.reset();
    align.sttWindowCache.clear();
    fake.faults = [403];
    const sc2 = scene(31, { audio_url: audioFile, duration_seconds: 1.5, narration: 'Hola mundo.' });
    const eR403 = await rejects(() => r.ensureWordTimings(JOB, [sc2]));
    check('renderer: 403 de Google STT → falla visible', eR403 && /no reintentable/.test(eR403.message), String(eR403));
  }

  // ─── 6. Interruptores vacíos → OpenAI (sin tocar Google) ───────────────────
  setEnv(port);
  fake.reset();
  {
    const ai = build(AiService);
    let called = 0;
    const sent = [];
    ai.svc.client.chat.completions.create = async (p) => {
      called++;
      sent.push(JSON.stringify(p));
      const content = sent.length === 2 ? validScript() : '{"app": null}';
      return { model: p.model, choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    };
    await ai.svc.jsonCall(JOB, [{ role: 'user', content: 'x' }], 'detect_software', 'gpt-4o-mini');
    check('defecto: guion por OpenAI (openai_chat)', called === 1 && ai.videos.logs[0].provider === 'openai_chat' && ai.videos.logs[0].modelName === 'gpt-4o-mini');
    // Instantánea: el cuerpo enviado a OpenAI es idéntico al de antes del cambio (mismas claves, orden y valores)
    check('defecto: petición jsonCall idéntica', sent[0] === JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }],
      temperature: 0.3, max_tokens: 4000, response_format: { type: 'json_object' } }), sent[0]);
    await ai.svc.callGptWithRetry(JOB.id, [{ role: 'user', content: 'y' }], 'generate_script', null);
    check('defecto: petición del guion idéntica', sent[1] === JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'y' }],
      temperature: 0.7, max_tokens: 16000, response_format: { type: 'json_object' } }), sent[1]);

    const im = build(DalleService);
    let imgCalls = 0;
    let imgBody = null;
    im.svc.client.images.generate = async (p) => { imgCalls++; imgBody = JSON.stringify(p); return { data: [{ b64_json: PNG_16_9.toString('base64') }] }; };
    const sc1 = scene(1);
    await im.svc.generateAllImages(JOB, [sc1]);
    check('defecto: imágenes por OpenAI (openai_dalle)', imgCalls === 1 && im.videos.logs[0].provider === 'openai_dalle');
    check('defecto: petición de imagen idéntica', imgBody === JSON.stringify({ model: 'gpt-image-1-mini',
      prompt: `Un volcán ${im.svc.styleSuffix(JOB, sc1)}`, n: 1, size: '1536x1024', quality: 'medium' }), imgBody);

    const tts = build(OpenAiTtsService);
    const origPost = axios.post;
    let ttsUrl = null;
    let ttsBody = null;
    axios.post = async (url, body) => { ttsUrl = url; ttsBody = JSON.stringify(body); const e = new Error('simulado'); e.isAxiosError = true; e.response = { status: 400, data: Buffer.from('{"error":{"message":"x"}}') }; throw e; };
    const tErr = await rejects(() => tts.svc.generateAllAudio(JOB, [scene(1, { narration: 'Hola.' })]));
    axios.post = origPost;
    check('defecto: voz por OpenAI (api.openai.com)', ttsUrl === 'https://api.openai.com/v1/audio/speech' && /OpenAI TTS error 400/.test(String(tErr)), String(tErr));
    const ttsModel = ttsConst.DEFAULT_OPENAI_TTS_MODEL;
    check('defecto: petición de voz idéntica', ttsBody === JSON.stringify({ model: ttsModel, input: 'Hola.', voice: 'cedar', response_format: 'mp3',
      ...(ttsConst.ttsModelSupportsInstructions(ttsModel) ? { instructions: ttsConst.DEFAULT_OPENAI_TTS_INSTRUCTIONS } : {}) }), ttsBody);

    const al = build(AudioAlignmentService);
    let whisper = 0;
    let whisperParams = null;
    al.svc.client.audio.transcriptions.create = async (p) => { whisper++; const { file, ...rest } = p; whisperParams = JSON.stringify(rest); return { duration: 1.5, words: [{ word: 'Hola', start: 0, end: 0.4 }] }; };
    await al.svc.alignScenes(JOB, [scene(1, { audio_url: audioFile, duration_seconds: 1.5 })]);
    check('defecto: tiempos por Whisper (openai_stt)', whisper === 1 && al.videos.logs[0].provider === 'openai_stt');
    check('defecto: petición de Whisper idéntica', whisperParams === JSON.stringify({ model: 'whisper-1', language: 'es',
      response_format: 'verbose_json', timestamp_granularities: ['word'] }), whisperParams);
    // Renderer con OpenAI: no llama a la alineación (sigue Whisper como hoy)
    const rcfg = configuration();
    let alignCalls = 0;
    const rOpen = new RendererService({ get: (k) => rcfg[k] }, { alignScenes: async () => { alignCalls++; } });
    await rOpen.ensureWordTimings(JOB, [scene(1, { audio_url: audioFile })]);
    check('defecto: el renderer no alinea con Google', alignCalls === 0 && rOpen.whisperFallback === true);
    check('defecto: cero peticiones al Google falso', googleReqs().length === 0, googleReqs().length);
  }

  // ─── 7. Costos centrales ───────────────────────────────────────────────────
  const dec = new Date(Date.UTC(2026, 11, 15));
  const jan = new Date(Date.UTC(2027, 0, 2));
  check('costos: Gemini 3.8 Flash introductorio (dic-2026)', approx(priceGoogleVertex('text', 'gemini-3.8-flash', 1e6, 1e6, dec).cost, 4.5, 1e-9));
  check('costos: Gemini 3.8 Flash desde 2027-01-01', approx(priceGoogleVertex('text', 'gemini-3.8-flash', 1e6, 1e6, jan).cost, 9, 1e-9));
  check('costos: voz lite introductoria (dic-2026)', approx(priceGoogleVertex('tts', 'gemini-3.8-flash-lite-tts', 1e6, 1e6, dec).cost, 6.5, 1e-9));
  check('costos: voz lite desde 2027-01-01', approx(priceGoogleVertex('tts', 'gemini-3.8-flash-lite-tts', 1e6, 1e6, jan).cost, 13, 1e-9));
  check('costos: STT long 60 s = USD 0,016', approx(priceGoogleVertex('stt', 'long', 60, 0, dec).cost, 0.016, 1e-6));
  check('costos: modelo desconocido → null (nunca inventado)', priceGoogleVertex('text', 'gemini-9-ultra', 1e6, 0, dec).cost === null);
  const rep = repriceUsageLog({ provider: 'google_vertex', operation: 'image_generation', model_name: 'gemini-nano-banana-2.1', input_units: 120,
    output_units: 1120, metadata: { google_kind: 'image' }, created_at: dec });
  check('costos: re-tarifar un log google_vertex', rep && approx(rep.cost, (120 * 1.5 + 1120 * 30) / 1e6, 1e-6), rep);
  check('costos: rubros por operación', providerCategory('google_vertex', 'tts') === 'elevenlabs' &&
    providerCategory('google_vertex', 'image_generation') === 'openai_images' && providerCategory('google_vertex', 'thumbnail_generation') === 'openai_images' &&
    providerCategory('google_vertex', 'audio_alignment') === 'render' && providerCategory('google_vertex', 'generate_script') === 'openai_text' &&
    providerCategory('openai_tts') === 'elevenlabs');

  // ─── 8. costs.service: consultas agrupadas también por operación ───────────
  {
    const calls = [];
    const qb = (rows) => {
      const proxy = new Proxy({}, {
        get(_t, name) {
          if (name === 'getRawMany') return async () => rows.raw;
          if (name === 'getRawOne') return async () => rows.one;
          if (name === 'getMany') return async () => rows.jobs;
          if (name === 'getCount') return async () => rows.jobs.length;
          if (name === 'then') return undefined;
          return (...args) => { calls.push([name, ...args]); return proxy; };
        },
      });
      return proxy;
    };
    const jobId = 'job-c';
    const raw = [
      { job_id: jobId, provider: 'google_vertex', operation: 'image_generation', cost: '0.1', image_count: '2' },
      { job_id: jobId, provider: 'google_vertex', operation: 'tts', cost: '0.2', image_count: '0' },
      { job_id: jobId, provider: 'google_vertex', operation: 'generate_script', cost: '0.05', image_count: '0' },
      { job_id: jobId, provider: 'openai_dalle', operation: 'image_generation', cost: '0.3', image_count: '1' },
      { job_id: jobId, provider: 'openai_dalle', operation: 'thumbnail_generation', cost: '0.04', image_count: '1' },
    ];
    const logRepo = { createQueryBuilder: () => qb({ raw, one: { cnt: '1', total: '0' } }), find: async () => [] };
    const jobRepo = { createQueryBuilder: () => qb({ jobs: [{ id: jobId, title: 't', status: 'completed', created_at: new Date() }], one: { total: '0' } }) };
    const costs = new CostsService(logRepo, jobRepo);
    const vc = await costs.getVideoCosts({});
    const item = vc.items[0];
    check('costs SQL: getVideoCosts agrupa por operación', calls.some((c) => c[0] === 'addGroupBy' && c[1] === 'log.operation'));
    check('costs SQL: conteo de imágenes cuenta Google por operación', calls.some((c) => c[0] === 'addSelect' && /google_vertex' AND log.operation IN/.test(String(c[1]))));
    check('costs SQL: rubros y conteo de imágenes por job', item && approx(item.breakdown.openai_images, 0.44, 1e-9) && approx(item.breakdown.elevenlabs, 0.2, 1e-9) &&
      approx(item.breakdown.openai_text, 0.05, 1e-9) && item.ai_images_count === 4, item);
    calls.length = 0;
    raw.forEach((r) => { r.date = '2026-12-05'; r.total_cost = r.cost; r.total_input = '100'; r.total_output = '10'; r.call_count = '1'; });
    const daily2 = await costs.getDailyCosts();
    check('costs SQL: getDailyCosts agrupa por operación', calls.some((c) => c[0] === 'addGroupBy' && c[1] === 'log.operation'));
    check('costs SQL: diario por rubro con Google', daily2[0] && approx(daily2[0].breakdown.elevenlabs, 0.2, 1e-9) && approx(daily2[0].breakdown.openai_images, 0.44, 1e-9), daily2);
    const sum = await costs.getCostSummary();
    check('costs SQL: resumen con uso de Google (imágenes y tokens)', approx(sum.breakdown.elevenlabs, 0.2, 1e-9) && sum.usage.images_generated === 3 &&
      sum.usage.text_tokens_input === 100, sum.usage);
  }

  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`check-google-providers: ${passed} OK, ${failures.length} fallas`);
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  console.error('check-google-providers: error inesperado', err);
  try { server.close(); } catch { /* */ }
  process.exit(1);
});
