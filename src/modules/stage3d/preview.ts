import type { Browser } from 'puppeteer';
import { launchStage3dBrowser, openStage3dPage } from './browser';
import { fakeWordTimings } from './estimated-timings';
import { checkStage3dLayout, Stage3dIssue } from './layout-check';
import { Stage3dSpec } from './spec';
import { buildStage3dTemplate, resolveImages, Stage3dBrand } from './template';
import { buildTimeline, Stage3dTimeline } from './timing';

// Revisión de un guion 3D antes de que exista la voz (la hace el director): tiempos estimados de la
// narración, distribución sin dibujar WebGL y un mosaico de 4 cuadros dibujados para la revisión
// visual. Un solo navegador para todas las escenas de un video; cada revisión abre su pestaña.

/** PNG gris 4:3 que ocupa el lugar de la imagen de la escena (aún no generada) con su misma proporción. */
const PLACEHOLDER_IMAGE = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768"><rect width="1024" height="768" fill="#CBD5E1"/></svg>',
).toString('base64');

const DEFAULT_BRAND: Stage3dBrand = { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: '' };

export interface Stage3dPreviewResult {
  issues: Stage3dIssue[];
  /** Mosaico JPEG (base64) de 4 instantes; null si no se pidió. */
  mosaic: string | null;
  timeline: Stage3dTimeline;
}

export interface Stage3dChecker {
  check(spec: Stage3dSpec, narration: string, opts?: { mosaic?: boolean }): Promise<Stage3dPreviewResult>;
  /** Modelos de la biblioteca que pueden aparecer en los guiones (clave → malla S3D). */
  addModels?(models: Record<string, unknown>): void;
  close(): Promise<void>;
}

/** 4 instantes repartidos: el final de beats a lo largo de la escena (lo que la revisión visual debe ver). */
export function mosaicTimes(tl: Stage3dTimeline): number[] {
  const ends = new Map<number, number>();
  for (const a of tl.actions) ends.set(a.beat, Math.max(ends.get(a.beat) ?? 0, a.end));
  const beats = [...ends.values()].sort((a, b) => a - b).map((t) => Math.min(t + 0.4, tl.duration - 0.1));
  if (beats.length <= 4) return beats.length ? beats : [tl.duration / 2];
  return [0, 1, 2, 3].map((k) => beats[Math.round((k * (beats.length - 1)) / 3)]);
}

export class Stage3dPreview implements Stage3dChecker {
  private browser: Promise<Browser> | null = null;
  /** Los cuadros del mosaico se dibujan de a uno (sin GPU, dibujar en paralelo solo se estorba). */
  private drawing: Promise<unknown> = Promise.resolve();

  private readonly models: Record<string, unknown> = {};

  constructor(private readonly brand: Stage3dBrand = DEFAULT_BRAND) {}

  addModels(models: Record<string, unknown>): void {
    Object.assign(this.models, models);
  }

  private getBrowser(): Promise<Browser> {
    this.browser ??= launchStage3dBrowser();
    return this.browser;
  }

  async check(spec: Stage3dSpec, narration: string, opts: { mosaic?: boolean } = {}): Promise<Stage3dPreviewResult> {
    const { words, duration } = fakeWordTimings(narration);
    const timeline = buildTimeline(spec, words, duration);
    const browser = await this.getBrowser();
    const html = buildStage3dTemplate(spec, timeline, { brand: this.brand, images: resolveImages(spec, PLACEHOLDER_IMAGE), models: this.models });
    const page = await openStage3dPage(browser, html);
    try {
      const issues = await checkStage3dLayout(page, timeline, { draw: false });
      if (!opts.mosaic) return { issues, mosaic: null, timeline };
      // Los cuadros y el mosaico se dibujan por turnos (sin GPU, dibujar en paralelo solo se estorba).
      // Si la captura falla, la escena no se pierde: sigue sin revisión visual (ya pasó la distribución).
      const turn = this.drawing.then(() => this.drawMosaic(page, timeline));
      this.drawing = turn.catch(() => undefined);
      const mosaic = await turn.catch((err: unknown) => {
        this.onMosaicError?.(err instanceof Error ? err.message : String(err));
        return null;
      });
      return { issues, mosaic, timeline };
    } finally {
      await page.close();
    }
  }

  /** Aviso cuando el mosaico no se pudo dibujar (para el registro). */
  onMosaicError?: (message: string) => void;

  private async drawMosaic(page: import('puppeteer').Page, timeline: Stage3dTimeline): Promise<string> {
    await page.bringToFront();
    const frames: string[] = [];
    for (const t of mosaicTimes(timeline)) {
      await page.evaluate((x: number) => (window as any).__anim.seek(x), t);
      frames.push((await page.screenshot({ type: 'jpeg', quality: 70, encoding: 'base64' })) as string);
    }
    // Mosaico 2×2 a 1920×1080 (cada cuadro a la mitad): una sola imagen para el modelo de visión
    await page.setContent(`<html><body style="margin:0;display:grid;grid-template-columns:960px 960px;background:#000">${
      frames.map((f) => `<img src="data:image/jpeg;base64,${f}" style="width:960px;height:540px;display:block">`).join('')}</body></html>`,
    { waitUntil: 'load' });
    return (await page.screenshot({ type: 'jpeg', quality: 75, encoding: 'base64', clip: { x: 0, y: 0, width: 1920, height: 1080 } })) as string;
  }

  async close(): Promise<void> {
    if (!this.browser) return;
    const b = this.browser;
    this.browser = null;
    await (await b).close().catch(() => undefined);
  }
}
