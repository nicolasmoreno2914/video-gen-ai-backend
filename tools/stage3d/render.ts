import { spawn } from 'child_process';
import type { Browser } from 'puppeteer';
import { openStage3dPage } from '../../src/modules/stage3d/browser';

// Render local de una escena 3D a MP4 (banco de pruebas). Captura cada fotograma con seek(t) y lo
// envía por tubería a ffmpeg. Devuelve los segundos por fotograma medidos (criterio C7).

export interface RenderResult { frames: number; secondsPerFrame: number }

export async function renderToMp4(
  browser: Browser,
  html: string,
  duration: number,
  outFile: string,
  opts: { fps?: number; subtitlesFile?: string } = {},
): Promise<RenderResult> {
  const fps = opts.fps ?? 30;
  const page = await openStage3dPage(browser, html);
  const vf = opts.subtitlesFile ? ['-vf', `subtitles=${opts.subtitlesFile.replace(/:/g, '\\:')}`] : [];
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
    ...vf, '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', outFile], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise<void>((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg salió con código ${code}`))));
  });
  const frames = Math.round(duration * fps);
  const t0 = process.hrtime.bigint();
  try {
    for (let i = 0; i < frames; i++) {
      await page.evaluate((t) => (window as any).__anim.seek(t), i / fps);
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
