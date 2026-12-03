import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as puppeteer from 'puppeteer';

// Chrome sin pantalla con WebGL por GPU.
// - Linux con NVIDIA: ANGLE sobre EGL (medido: 0,10 s/fotograma en T4; Vulkan se colgaba).
// - Linux sin GPU (servidor): SwiftShader, solo para revisar distribución sin dibujar.
// - macOS: ANGLE sobre Metal (GPU del Mac).
// pipe:true en vez de websocket (el websocket falla dentro del sandbox local).
// En macOS se usa el Chrome instalado: el de Puppeteer (121) se cierra al arrancar en el sandbox local.
// Cada navegador usa un perfil temporal propio (STAGE3D_CHROME_PROFILE_DIR para elegir dónde).

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function chromePath(): string | undefined {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH;
  if (process.platform === 'darwin' && fs.existsSync(MAC_CHROME)) return MAC_CHROME;
  return undefined;
}

/**
 * STAGE3D_GL elige cómo dibuja WebGL: `metal` (Mac, predeterminado allí), `egl` (Linux con NVIDIA) o
 * `swiftshader` (CPU; predeterminado en Linux: el servidor de Videogen no tiene GPU y solo revisa
 * distribución sin dibujar — el dibujo de verdad se hace en Modal).
 */
export function stage3dChromeArgs(platform: NodeJS.Platform = process.platform, gl = process.env.STAGE3D_GL): string[] {
  const mode = gl || (platform === 'darwin' ? 'metal' : 'swiftshader');
  const flags: Record<string, string[]> = {
    metal: ['--use-angle=metal', '--ignore-gpu-blocklist'],
    egl: ['--use-gl=angle', '--use-angle=gl-egl', '--ignore-gpu-blocklist', '--enable-gpu'],
    swiftshader: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  };
  // Varias pestañas revisan escenas a la vez: que Chrome no deje de dibujar las de segundo plano
  // (sin esto, una captura en una pestaña oculta espera un cuadro que nunca llega).
  const background = ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'];
  return ['--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars', ...background, ...(flags[mode] ?? flags.swiftshader)];
}

export async function launchStage3dBrowser(): Promise<puppeteer.Browser> {
  const base = process.env.STAGE3D_CHROME_PROFILE_DIR ?? os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const userDataDir = fs.mkdtempSync(path.join(base, 's3d-chrome-'));
  const browser = await puppeteer.launch({
    headless: 'new',
    pipe: true,
    executablePath: chromePath(),
    userDataDir,
    args: stage3dChromeArgs(),
    protocolTimeout: 60_000,
  });
  browser.once('disconnected', () => {
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Chrome aún escribía: se limpia después */ }
  });
  return browser;
}

/** Página 1920×1080 con la escena cargada y lista (fuentes e imágenes). */
export async function openStage3dPage(browser: puppeteer.Browser, html: string): Promise<puppeteer.Page> {
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load', timeout: 30000 });
  // Tras 'load' los scripts ya corrieron. (waitForFunction no avanza: su sondeo usa requestAnimationFrame.)
  const ok = await page.evaluate(`window.__anim ? Promise.resolve(window.__anim.ready).then(() => document.fonts.ready).then(() => true) : false`);
  if (!ok) throw new Error('la escena 3D no arrancó (window.__anim no existe)');
  return page;
}

/** Renderer WebGL que está usando la página (para confirmar que es GPU y no SwiftShader). */
export async function webglRenderer(page: puppeteer.Page): Promise<string> {
  return page.evaluate(`(() => { const r = window.__anim.ctx.renderer.getContext();
    const e = r.getExtension('WEBGL_debug_renderer_info'); return e ? r.getParameter(e.UNMASKED_RENDERER_WEBGL) : r.getParameter(r.RENDERER); })()`) as Promise<string>;
}
