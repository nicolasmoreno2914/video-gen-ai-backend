import * as fs from 'fs';
import * as path from 'path';
import { launchStage3dBrowser, openStage3dPage } from '../../src/modules/stage3d/browser';

// Capturas sueltas de una escena ya generada (HTML del banco) para revisar la composición.
// Uso: npx ts-node tools/stage3d/stills.ts <escena.html> <salida.jpg> t1 t2 ... (hoja de contacto 3 columnas)

(async () => {
  const [htmlFile, out, ...ts] = process.argv.slice(2);
  const html = fs.readFileSync(htmlFile, 'utf8');
  const browser = await launchStage3dBrowser();
  const page = await openStage3dPage(browser, html);
  const files: string[] = [];
  for (const t of ts.map(Number)) {
    await page.evaluate((x) => (window as any).__anim.seek(x), t);
    const f = path.join(path.dirname(out), `still-${t}.jpg`);
    await page.screenshot({ path: f, type: 'jpeg', quality: 85 });
    files.push(f);
  }
  await browser.close();
  // Hoja de contacto con ffmpeg (3 columnas, 640 px cada una)
  const { execFileSync } = await import('child_process');
  const cols = Math.min(3, files.length);
  const rows = Math.ceil(files.length / cols);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...files.flatMap((f) => ['-i', f]), '-filter_complex',
    files.map((_, i) => `[${i}:v]scale=640:-1[s${i}]`).join(';') + ';' + files.map((_, i) => `[s${i}]`).join('') +
    `xstack=inputs=${files.length}:layout=${files.map((_, i) => `${(i % cols) * 640}_${Math.floor(i / cols) * 360}`).join('|')}:fill=black`,
    '-frames:v', '1', out]);
  console.log(out, rows, 'filas');
  process.exit(0);
})();
