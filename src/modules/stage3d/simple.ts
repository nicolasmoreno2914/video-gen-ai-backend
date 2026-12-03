import { normalizeToken } from '../slides/reveal-timing';
import { checkStage3dNumbers } from './numbers';
import { resolveStage3dSpec, Stage3dSpec } from './spec';

// "3D simple": respaldo determinista (sin IA) cuando el guion 3D de la IA no pasa sus revisiones.
// Aula con el presentador, la imagen de la escena (o el título) en una tarjeta grande de la pizarra
// y el título escrito con tiza; los beats caen al inicio de las frases de la narración, así que sus
// cues siempre son literales. Mantiene el video en 3D en vez de saltar a una diapositiva.

const CUE_WORDS = 3;
/** Palabras mínimas entre dos cues (~3 s de voz). */
const MIN_GAP_WORDS = 6;

/** Corta en el último espacio antes de max (sin puntos suspensivos) y quita la puntuación final. */
function clip(text: string, max: number): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t.replace(/[.,;:]+$/, '');
  const cut = t.slice(0, max + 1);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.5 ? cut.slice(0, sp) : t.slice(0, max)).replace(/[.,;:¿¡-]+$/, '');
}

/** Cues: primeras palabras de las frases, separados por ≥ MIN_GAP_WORDS palabras. */
export function sentenceCues(narration: string, want: number): string[] {
  const words = narration.split(/\s+/).filter(Boolean);
  const isStart = (i: number) => i === 0 || /[.!?…:;]$/.test(words[i - 1]);
  const usable = (i: number) => i + CUE_WORDS <= words.length && words.slice(i, i + CUE_WORDS).every((w) => normalizeToken(w));
  const starts: number[] = [];
  for (let i = 0; i < words.length; i++) {
    if (isStart(i) && usable(i) && (!starts.length || i - starts[starts.length - 1] >= MIN_GAP_WORDS)) starts.push(i);
  }
  // Pocas frases: se completan con puntos repartidos en la narración
  for (let k = 1; starts.length < want && k < want; k++) {
    const i = Math.round((k * words.length) / want);
    if (usable(i) && starts.every((s) => Math.abs(s - i) >= MIN_GAP_WORDS)) starts.push(i);
  }
  starts.sort((a, b) => a - b);
  // Si sobran, se queda con unos repartidos (siempre el primero)
  const chosen = starts.length <= want ? starts : [0, 1, 2, 3].slice(0, want).map((k) => starts[Math.round((k * (starts.length - 1)) / (want - 1))]);
  return [...new Set(chosen)].map((i) => words.slice(i, i + CUE_WORDS).join(' ').replace(/[.,;:!?¿¡…"]+/g, ''));
}

/** Pieza de texto válida: corta, sin palabras demasiado largas y sin cifras que la narración no diga. */
function usableText(text: string, narration: string): string | null {
  const t = clip(text, 40);
  if (t.length < 2 || t.split(' ').some((w) => w.length > 18)) return null;
  try {
    checkStage3dNumbers(resolveStage3dSpec({
      stage: 'classroom', pattern: 'steps',
      pieces: [{ id: 'x', kind: 'label', spot: 'center', text: t }],
      beats: sentenceCues(narration, 3).map((cue, i) => ({ cue, actions: [i === 0 ? { do: 'show', target: 'x' } : { do: 'highlight', target: 'x' }] })),
    }, narration), narration);
    return t;
  } catch {
    return null;
  }
}

/**
 * Guion 3D simple de una escena; null si la narración es demasiado corta para 3 beats.
 * Piezas: el presentador, el título con tiza y, en la pizarra, la imagen de la escena (centro) y los
 * textos cortos de pantalla del guion (`on_screen_text`), que aparecen uno por frase.
 */
export function buildSimpleStage3d(
  scene: { title: string; narration: string; on_screen_text?: string[] | null },
  opts: { sceneImage: boolean },
): Stage3dSpec | null {
  const narration = scene.narration ?? '';
  const cues = sentenceCues(narration, 4);
  if (cues.length < 3) return null;

  const spots = opts.sceneImage ? ['board_left', 'board_right'] : ['board_left', 'board', 'board_right'];
  const texts = (scene.on_screen_text ?? []).map((t) => usableText(String(t ?? ''), narration)).filter((t): t is string => !!t)
    .slice(0, Math.min(spots.length, cues.length - 1));
  const firstSentence = narration.split(/(?<=[.!?])\s+/)[0] ?? narration;
  const title = [scene.title, firstSentence].map((t) => usableText(t ?? '', narration)).find(Boolean) ?? null;

  const pieces: Array<Record<string, unknown>> = [{ id: 'guia', kind: 'actor', spot: 'right' }];
  if (opts.sceneImage) pieces.push({ id: 'imagen', kind: 'card', spot: 'board', image: 'scene_image' });
  texts.forEach((t, i) => pieces.push({ id: `texto${i + 1}`, kind: 'card', spot: spots[i], text: t }));
  // Sin imagen ni textos, el título va en una tarjeta para que la pizarra no quede vacía
  if (!opts.sceneImage && !texts.length && title) pieces.push({ id: 'texto1', kind: 'card', spot: 'board', text: title });

  const reveal = pieces.filter((p) => p.kind === 'card').map((p) => String(p.id));
  const beats: Array<Record<string, unknown>> = [{
    cue: cues[0],
    actions: [...(title ? [{ do: 'stage', name: 'write', args: { text: title } }] : []), { do: 'gesture', actor: 'guia', anim: 'talk' }],
  }];
  // Imagen primero (centro); luego cada texto en su frase. La toma se acerca una vez, a la mitad.
  for (let i = 1; i < cues.length; i++) {
    const id = reveal[i - 1];
    const actions: Array<Record<string, unknown>> = [];
    if (id) actions.push({ do: 'show', target: id }, { do: 'point', actor: 'guia', target: id });
    if (i === 2) actions.push({ do: 'shot', name: 'focus' });
    if (i === cues.length - 1 && i !== 2) actions.push({ do: 'shot', name: 'wide' });
    if (!actions.length) actions.push({ do: 'gesture', actor: 'guia', anim: 'nod' });
    beats.push({ cue: cues[i], actions });
  }
  // Tarjetas que no alcanzaron frase propia aparecen con la última
  const last = beats[beats.length - 1].actions as Array<Record<string, unknown>>;
  for (const id of reveal.slice(cues.length - 1)) if (last.length < 4) last.unshift({ do: 'show', target: id });

  try {
    const spec = resolveStage3dSpec({ stage: 'classroom', pattern: 'steps', seed: normalizeToken(scene.title ?? '') || 'simple', pieces, beats }, narration);
    checkStage3dNumbers(spec, narration);
    return spec;
  } catch {
    return null;
  }
}
