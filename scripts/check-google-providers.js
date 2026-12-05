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

function pcmSine(seconds, rate = 24000) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 9000), i * 2);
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
  imageReply: () => ({ mimeType: 'image/png', data: PNG_16_9 }),
  sttWords: null,
  reset() {
    this.faults = [];
    this.requests = [];
    this.textReply = () => '{"app": null}';
    this.imageReply = () => ({ mimeType: 'image/png', data: PNG_16_9 });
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
      const words = fake.sttWords || [
        { word: 'mundo', startOffset: '0.600s', endOffset: '1.100s' },
        { word: 'Hola', startOffset: '0.100s', endOffset: '0.500s' },
      ];
      return send(200, { results: [{ alternatives: [{ transcript: 'Hola mundo', words }] }], metadata: { totalBilledDuration: '2s' } });
    }
    const modalities = json.generationConfig?.responseModalities || [];
    if (modalities.includes('IMAGE')) {
      const img = fake.imageReply();
      return send(200, {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: img.mimeType, data: img.data.toString('base64') } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 1120 },
      });
    }
    if (modalities.includes('AUDIO')) {
      return send(200, {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: PCM.toString('base64') } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 900 },
      });
    }
    return send(200, {
      candidates: [{ content: { parts: [{ text: fake.textReply(json) }] }, finishReason: 'STOP' }],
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
const { providerCategory } = require(path.join(BACKEND, 'src/modules/costs/costs.service.ts'));
const axios = require('axios');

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
    check('guion: maxOutputTokens/temperature traducidos', req && req.body.generationConfig.maxOutputTokens === 4000 && req.body.generationConfig.temperature === 0.3);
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
    check('voz: costo = 20×0,5 + 900×6 por 1M', ttsLogs.every((l) => approx(l.estimatedCost, (20 * 0.5 + 900 * 6) / 1e6, 1e-6)));
    audioFile = u1 && u1.audio_url;

    fake.reset();
    fake.faults = [429, 500];
    await svc.regenerateScenesAudio(JOB, [scene(3, { narration: 'Otra.' })]);
    check('voz: 429 y 500 reintentables → tercera petición exitosa', googleReqs().length === 3 && videos.updates.some((u) => u.id === 'scene-3'));
    fake.reset();
    fake.faults = [400];
    const v400 = await rejects(() => svc.regenerateScenesAudio(JOB, [scene(4, { narration: 'Otra.' })]));
    check('voz: 400 no reintentable → lanza con una sola petición', v400 && /no reintentable/.test(v400.message) && googleReqs().length === 1, String(v400));
  }

  // ─── 5. Tiempos por palabra (audio-alignment.service) con Google ───────────
  setEnv(port, { VIDEOGEN_STT_PROVIDER: 'google' });
  fake.reset();
  {
    const { svc, videos } = build(AudioAlignmentService);
    svc.client.audio.transcriptions.create = async () => { throw new Error('Whisper NO debe llamarse'); };
    await svc.alignScenes(JOB, [
      scene(1, { audio_url: audioFile, duration_seconds: 1.5 }),
      scene(2, { audio_url: audioFile, duration_seconds: 75 }),
    ]);
    const sttReqs = googleReqs('stt');
    check('stt: una petición recognize (la escena de 75 s se omite)', sttReqs.length === 1, sttReqs.length);
    check('stt: enableWordTimeOffsets + modelo + idioma', sttReqs[0] && sttReqs[0].body.config.features.enableWordTimeOffsets === true &&
      sttReqs[0].body.config.model === 'long' && sttReqs[0].body.config.languageCodes[0] === 'es-US');
    check('stt: audio en base64', sttReqs[0] && Buffer.from(sttReqs[0].body.content, 'base64').length === fs.readFileSync(audioFile).length);
    check('stt: ruta v2 del proyecto de la cuenta de servicio', sttReqs[0] && sttReqs[0].url.startsWith('/v2/projects/cursia-check-proj/locations/global/'));
    const wt = videos.updates.find((u) => u.id === 'scene-1')?.word_timings;
    check('stt: palabras ordenadas con start/end en segundos', wt && wt.length === 2 && wt[0].text === 'Hola' && wt[0].start === 0.1 &&
      wt[0].end === 0.5 && wt[1].start === 0.6 && wt.every((w, i) => w.start <= w.end && (i === 0 || wt[i - 1].start <= w.start)), wt);
    const sttLog = videos.logs.find((l) => l.metadata.google_kind === 'stt');
    check('stt: uso registrado en segundos, costo null (precio no confirmado)',
      sttLog && sttLog.unitType === 'seconds' && sttLog.inputUnits === 2 && sttLog.estimatedCost == null && sttLog.metadata.pricing.missing === true, sttLog);

    fake.reset();
    fake.faults = [503];
    const s1 = [scene(5, { audio_url: audioFile, duration_seconds: 1.5 })];
    await svc.alignScenes(JOB, s1);
    check('stt: 503 reintentable → segunda petición exitosa', googleReqs('stt').length === 2 && s1[0].word_timings?.length === 2);
    fake.reset();
    fake.faults = [403];
    const s403 = await rejects(() => svc.alignScenes(JOB, [scene(6, { audio_url: audioFile, duration_seconds: 1.5 })]));
    check('stt: 403 no reintentable → falla visible', s403 && /no reintentable/.test(s403.message) && googleReqs('stt').length === 1, String(s403));
  }

  // ─── 6. Interruptores vacíos → OpenAI (sin tocar Google) ───────────────────
  setEnv(port);
  fake.reset();
  {
    const ai = build(AiService);
    let called = 0;
    ai.svc.client.chat.completions.create = async (p) => {
      called++;
      return { model: p.model, choices: [{ message: { content: '{"app": null}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    };
    await ai.svc.jsonCall(JOB, [{ role: 'user', content: 'x' }], 'detect_software', 'gpt-4o-mini');
    check('defecto: guion por OpenAI (openai_chat)', called === 1 && ai.videos.logs[0].provider === 'openai_chat' && ai.videos.logs[0].modelName === 'gpt-4o-mini');

    const im = build(DalleService);
    let imgCalls = 0;
    im.svc.client.images.generate = async () => { imgCalls++; return { data: [{ b64_json: PNG_16_9.toString('base64') }] }; };
    await im.svc.generateAllImages(JOB, [scene(1)]);
    check('defecto: imágenes por OpenAI (openai_dalle)', imgCalls === 1 && im.videos.logs[0].provider === 'openai_dalle');

    const tts = build(OpenAiTtsService);
    const origPost = axios.post;
    let ttsUrl = null;
    axios.post = async (url) => { ttsUrl = url; const e = new Error('simulado'); e.isAxiosError = true; e.response = { status: 400, data: Buffer.from('{"error":{"message":"x"}}') }; throw e; };
    const tErr = await rejects(() => tts.svc.generateAllAudio(JOB, [scene(1, { narration: 'Hola.' })]));
    axios.post = origPost;
    check('defecto: voz por OpenAI (api.openai.com)', ttsUrl === 'https://api.openai.com/v1/audio/speech' && /OpenAI TTS error 400/.test(String(tErr)), String(tErr));

    const al = build(AudioAlignmentService);
    let whisper = 0;
    al.svc.client.audio.transcriptions.create = async () => { whisper++; return { duration: 1.5, words: [{ word: 'Hola', start: 0, end: 0.4 }] }; };
    await al.svc.alignScenes(JOB, [scene(1, { audio_url: audioFile, duration_seconds: 1.5 })]);
    check('defecto: tiempos por Whisper (openai_stt)', whisper === 1 && al.videos.logs[0].provider === 'openai_stt');
    check('defecto: cero peticiones al Google falso', googleReqs().length === 0, googleReqs().length);
  }

  // ─── 7. Costos centrales ───────────────────────────────────────────────────
  const dec = new Date(Date.UTC(2026, 11, 15));
  const jan = new Date(Date.UTC(2027, 0, 2));
  check('costos: Gemini 3.8 Flash introductorio (dic-2026)', approx(priceGoogleVertex('text', 'gemini-3.8-flash', 1e6, 1e6, dec).cost, 4.5, 1e-9));
  check('costos: Gemini 3.8 Flash desde 2027-01-01', approx(priceGoogleVertex('text', 'gemini-3.8-flash', 1e6, 1e6, jan).cost, 9, 1e-9));
  check('costos: modelo desconocido → null (nunca inventado)', priceGoogleVertex('text', 'gemini-9-ultra', 1e6, 0, dec).cost === null);
  const rep = repriceUsageLog({ provider: 'google_vertex', operation: 'image_generation', model_name: 'gemini-nano-banana-2.1', input_units: 120,
    output_units: 1120, metadata: { google_kind: 'image' }, created_at: dec });
  check('costos: re-tarifar un log google_vertex', rep && approx(rep.cost, (120 * 1.5 + 1120 * 30) / 1e6, 1e-6), rep);
  check('costos: rubros por operación', providerCategory('google_vertex', 'tts') === 'elevenlabs' &&
    providerCategory('google_vertex', 'image_generation') === 'openai_images' && providerCategory('google_vertex', 'thumbnail_generation') === 'openai_images' &&
    providerCategory('google_vertex', 'audio_alignment') === 'render' && providerCategory('google_vertex', 'generate_script') === 'openai_text' &&
    providerCategory('openai_tts') === 'elevenlabs');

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
