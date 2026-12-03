import { spawn } from 'child_process';
import type { Browser } from 'puppeteer';
import { SubtitleCue } from '../../src/modules/renderer/subtitles';
import { openStage3dPage } from '../../src/modules/stage3d/browser';

// Render local de una escena 3D a MP4 (banco de pruebas). Captura cada fotograma con seek(t) y lo
// envía por tubería a ffmpeg. Devuelve los segundos por fotograma medidos (criterio C7).

export interface RenderResult { frames: number; secondsPerFrame: number }

export async function renderToMp4(
  browser: Browser,
  html: string,
  duration: number,
  outFile: string,
  opts: { fps?: number; subtitles?: { cues: SubtitleCue[]; color: string } } = {},
): Promise<RenderResult> {
  const fps = opts.fps ?? 30;
  const page = await openStage3dPage(browser, html);
  const sub = opts.subtitles;
  // El ffmpeg local no trae libass: los subtítulos se dibujan en la página imitando el estilo del
  // renderer (Arial negrita blanca sobre caja del color de la marca, abajo al centro).
  if (sub) {
    await page.evaluate((color: string) => {
      const d = document.createElement('div');
      d.id = '__subs';
      d.style.cssText = 'position:fixed;left:50%;bottom:44px;transform:translateX(-50%);max-width:1500px;text-align:center;' +
        `font:700 50px Arial,sans-serif;line-height:1.25;color:#fff;background:${color}D0;padding:8px 22px;` +
        'white-space:pre-line;z-index:99;visibility:hidden';
      document.body.appendChild(d);
    }, sub.color);
  }
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', outFile], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise<void>((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg salió con código ${code}`))));
  });
  const frames = Math.round(duration * fps);
  const t0 = process.hrtime.bigint();
  try {
    for (let i = 0; i < frames; i++) {
      const t = i / fps;
      const cue = sub?.cues.find((c) => t >= c.start && t < c.end);
      await page.evaluate((x: number, text: string | null) => {
        (window as any).__anim.seek(x);
        const d = document.getElementById('__subs');
        if (d) { d.textContent = text ?? ''; d.style.visibility = text ? 'visible' : 'hidden'; }
      }, t, cue?.text ?? null);
      const jpg = (await page.screenshot({ type: 'jpeg', quality: 92, optimizeForSpeed: true })) as Buffer;
      if (!ff.stdin.write(jpg)) await new Promise((r) => ff.stdin.once('drain', r));
    }
  } finally {
    ff.stdin.end();
    await page.close();
  }
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  await done;
  return { frames, secondsPerFrame: secs / frames };
}
