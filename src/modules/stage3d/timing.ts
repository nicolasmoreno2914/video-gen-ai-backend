import { computeRevealTimes, WordTiming } from '../slides/reveal-timing';
import { PATTERN_DEFS } from './library/patterns';
import { Stage3dAction, Stage3dSpec } from './spec';

// Línea de tiempo de una escena 3D: en qué segundo empieza y termina cada acción.
//
// El inicio de cada beat sale de su frase (cue) con computeRevealTimes, la misma función de las
// diapositivas: ya adelanta 0,15 s respecto de la palabra, separa los beats y reparte de forma
// uniforme los que no encuentra. Aquí se ordenan y escalonan las acciones dentro del beat, se
// separan los cortes de cámara y nada termina en el último medio segundo.

export interface TimedAction { start: number; end: number; beat: number; action: Stage3dAction }
export interface Stage3dShot { start: number; name: string; /** Beat cuya acción shot lo pidió (la apertura no tiene). */ beat?: number }
export interface Stage3dTimeline {
  duration: number;
  actions: TimedAction[];
  shots: Stage3dShot[];
  /** Tramos en que suena la voz (el presentador principal "habla" en ellos). */
  speech: Array<[number, number]>;
}

/** Une palabras separadas por menos de `gap` s en tramos de habla. */
export function speechSpans(words: WordTiming[] | null, gap = 0.3): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const w of words ?? []) {
    const last = out[out.length - 1];
    if (last && w.start - last[1] < gap) last[1] = Math.max(last[1], w.end);
    else out.push([w.start, w.end]);
  }
  return out;
}

/** Duración (s) de cada acción; las acciones propias del escenario dependen de sus argumentos. */
export const ACTION_SECONDS = {
  show: 0.5, hide: 0.5, highlight: 0.8, point: 1.0, walk: 1.6, gesture: 1.4, wear: 1.3,
  stamp: 0.7, count: 1.2, mark: 0.6, shot: 1.8,
  focus_part: 1.0, explode: 1.8, cut: 1.6, stream: 1.0,
} as const;

/** Acciones que van "al ritmo de la voz" (escribir, teclear, llenar filas): se estiran hasta el siguiente beat. */
/** (dig, grow, roots, drill, flow, cover: procesos de las escenas de mundo.) */
export const PROGRESSIVE = new Set(['write', 'screen', 'type_formula', 'fill', 'dig', 'grow', 'roots', 'drill', 'cover']);
export const MAX_PROGRESSIVE = 6;
const PROGRESSIVE_GAP = 0.4;

export const STAGGER = 0.2;        // separación entre acciones del mismo beat
export const MIN_SHOT_GAP = 2.5;   // mínimo entre dos cortes de cámara (C5)
export const END_GUARD = 0.5;      // ninguna acción termina en el último medio segundo
const MIN_ACTION = 0.25;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function stageSeconds(a: Extract<Stage3dAction, { do: 'stage' }>): number {
  const txt = typeof a.args.text === 'string' ? a.args.text.length : 0;
  switch (a.name) {
    case 'write':
    case 'screen':
      return clamp(0.4 + 0.06 * txt, 0.6, 2.0);
    case 'type_formula':
      return clamp(0.3 + 0.07 * txt, 0.6, 2.0);
    case 'fill':
      return clamp(0.3 + 0.3 * (Array.isArray(a.args.rows) ? a.args.rows.length : 1), 0.6, 2.0);
    case 'chart_bars':
      return 1.5;
    // Escenas de mundo: duración mínima (se estiran hasta el siguiente beat; flow sigue sin fin)
    case 'dig':
    case 'grow':
    case 'roots':
    case 'drill':
      return 2.0;
    case 'cover':
      return 1.4;
    case 'flow':
      return 1.0;
    case 'result':
      return 1.0;
    default:
      return 0.6;
  }
}

export function actionSeconds(a: Stage3dAction): number {
  return a.do === 'stage' ? stageSeconds(a) : ACTION_SECONDS[a.do];
}

const actorOf = (a: Stage3dAction): string | null => ('actor' in a ? a.actor : null);

export function buildTimeline(spec: Stage3dSpec, words: WordTiming[] | null, duration: number): Stage3dTimeline {
  const cues = spec.beats.map((b) => b.cue);
  const beatStarts = computeRevealTimes(cues, cues, words, duration);
  const limit = Math.max(MIN_ACTION, duration - END_GUARD);

  const actions: TimedAction[] = [];
  spec.beats.forEach((beat, bi) => {
    // Tomas y caminatas primero (orden estable para el resto)
    const ordered = [...beat.actions].sort((x, y) => Number(y.do === 'shot' || y.do === 'walk') - Number(x.do === 'shot' || x.do === 'walk'));
    const walkEnd = new Map<string, number>();
    let next = beatStarts[bi];
    for (const action of ordered) {
      let start = next;
      const who = actorOf(action);
      if (who && action.do !== 'walk' && walkEnd.has(who)) start = Math.max(start, walkEnd.get(who)!);
      let end = start + actionSeconds(action);
      // El flujo de partículas sigue mientras se habla de él (como los procesos del mundo)
      if ((action.do === 'stage' && PROGRESSIVE.has(action.name)) || action.do === 'stream') {
        const nextBeat = bi + 1 < beatStarts.length ? beatStarts[bi + 1] : duration;
        end = Math.max(end, Math.min(nextBeat - PROGRESSIVE_GAP, start + MAX_PROGRESSIVE));
      }
      if (end > limit) {
        end = limit;
        start = Math.min(start, end - MIN_ACTION);
      }
      start = Math.max(0, start);
      actions.push({ start, end, beat: bi, action });
      if (action.do === 'walk') walkEnd.set(action.actor, end);
      // Un corte de cámara no retrasa lo demás: arranca con el beat y se mezcla durante 1,8 s
      if (action.do !== 'shot') next += STAGGER;
    }
  });

  // Cortes de cámara: apertura en t=0; cada corte al menos MIN_SHOT_GAP después del anterior.
  // Si al correrlo ya no cabe antes del siguiente beat (o del final), se descarta.
  const shots: Stage3dShot[] = [{ start: 0, name: PATTERN_DEFS[spec.pattern].shots[0] }];
  const kept: TimedAction[] = [];
  for (const ta of actions) {
    if (ta.action.do !== 'shot') {
      kept.push(ta);
      continue;
    }
    const prev = shots[shots.length - 1].start;
    const start = Math.max(ta.start, prev + MIN_SHOT_GAP);
    const nextBeat = ta.beat + 1 < beatStarts.length ? beatStarts[ta.beat + 1] : duration;
    if (start >= nextBeat || start + ACTION_SECONDS.shot > limit) continue;
    const moved = { ...ta, start, end: start + ACTION_SECONDS.shot };
    kept.push(moved);
    shots.push({ start, name: ta.action.name, beat: ta.beat });
  }

  kept.sort((a, b) => a.start - b.start || a.beat - b.beat);
  return { duration, actions: kept, shots, speech: speechSpans(words) };
}
