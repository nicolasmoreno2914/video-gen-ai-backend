import { normalizeToken } from '../slides/reveal-timing';
import { ALL_SHOTS, PATTERN_DEFS, PATTERNS, PatternDef, PatternId } from './library/patterns';
import {
  ArgKind, SHEET_CELL, SHEET_MAX_ROWS, STAGE_DEFS, STAGES, StageDef, StageId, WEARABLES,
  WORLD_COVERS, WORLD_GRID, WORLD_GROUNDS, WORLD_LAYERS, WORLD_LIQUIDS, WORLD_SIZES, WORLD_SKIES,
} from './library/stages';

// Guion 3D de una escena (tipo de video stage3d). La IA lo escribe en JSON; aquí se valida y se
// normaliza. Cualquier problema lanza Stage3dSpecError con un mensaje en español pensado para
// devolverlo a la IA ("corrige esto"), que lista las opciones válidas. La IA nunca escribe
// posiciones ni cámaras: elige lugares con nombre (spots) y tomas del patrón.

export class Stage3dSpecError extends Error {}

export { STAGES, PATTERNS };
export type { StageId, PatternId };

export const TONES = ['correct', 'incorrect', 'neutral'] as const;
export type Tone = typeof TONES[number];
export const PIECE_KINDS = ['card', 'label', 'number', 'prop', 'actor'] as const;
export type PieceKind = typeof PIECE_KINDS[number];
export const GESTURES = ['talk', 'nod', 'shake', 'celebrate', 'think'] as const;

export const MAX_ACTIONS_PER_BEAT = 4;
export const MAX_BIG_ACTIONS_PER_BEAT = 2;
const BIG_ACTIONS = new Set(['walk', 'shot', 'stage', 'wear']);
export const TEXT_MAX = { label: 40, stamp: 14, card: 90, number: 40 } as const;
const MAX_WORD = 18;

export interface Stage3dPiece {
  id: string;
  kind: PieceKind;
  spot: string;
  text: string | null;
  /** card: 'scene_image' (imagen de la escena) o nombre de ilustración. */
  image: string | null;
  prop: string | null;
  value: number | null;
  tone: Tone;
  /** Actores y objetos empiezan visibles (un objeto cuya primera acción es `show`, no); tarjetas, etiquetas y
   *  números aparecen con `show`. */
  visible: boolean;
  /** Objeto de biblioteca: tamaño de exhibición (small, medium, large, huge). */
  size?: ModelSize;
}

export const MODEL_SIZES = ['small', 'medium', 'large', 'huge'] as const;
export type ModelSize = typeof MODEL_SIZES[number];

export type StageArgValue = string | number | Array<[string, number]>;

export type Stage3dAction =
  | { do: 'show' | 'hide' | 'highlight'; target: string }
  | { do: 'point'; actor: string; target: string }
  | { do: 'walk'; actor: string; to: string }
  | { do: 'gesture'; actor: string; anim: typeof GESTURES[number] }
  /** El actor se pone un objeto (casco, chaleco, guantes): vuela hasta él y queda puesto. */
  | { do: 'wear'; actor: string; target: string }
  | { do: 'stamp'; text: string; tone: Tone }
  | { do: 'count'; target: string; to: number }
  | { do: 'mark'; target: string; as: 'correct' | 'incorrect' }
  | { do: 'shot'; name: string }
  | { do: 'stage'; name: string; args: Record<string, StageArgValue> }
  /** Objetos de biblioteca (fase 3): resaltar una parte con su nombre en español, separar partes, cortar para ver
   *  por dentro; y un flujo de partículas entre dos piezas (sangre, agua, petróleo, aire, energía, datos). */
  | { do: 'focus_part'; target: string; part: string; text: string | null }
  | { do: 'explode'; target: string }
  | { do: 'cut'; target: string }
  | { do: 'stream'; from: string; to: string; what: typeof STREAM_KINDS[number] };

export const STREAM_KINDS = ['blood', 'water', 'oil', 'air', 'energy', 'data'] as const;

export interface Stage3dBeat { cue: string; actions: Stage3dAction[] }

/** Ambiente de una escena de mundo: suelo, capas del subsuelo (de arriba abajo) y cielo. */
export interface Stage3dWorld {
  ground: typeof WORLD_GROUNDS[number];
  layers: Array<typeof WORLD_LAYERS[number]>;
  sky: typeof WORLD_SKIES[number];
}

export interface Stage3dSpec {
  stage: StageId;
  pattern: PatternId;
  seed: string;
  /** Solo en stage "world". */
  world?: Stage3dWorld;
  pieces: Stage3dPiece[];
  beats: Stage3dBeat[];
}

const str = (v: unknown, max = 400): string =>
  (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : typeof v === 'number' ? String(v) : '').slice(0, max);

function pick<T extends string>(v: unknown, options: readonly T[], what: string): T {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  const hit = options.find((o) => o.toLowerCase() === s);
  if (!hit) throw new Stage3dSpecError(`${what} inválido: "${String(v)}" (opciones: ${options.join(', ')})`);
  return hit;
}

function num(v: unknown, what: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n)) throw new Stage3dSpecError(`${what}: debe ser un número (llegó "${String(v)}")`);
  return n;
}

function text(v: unknown, max: number, what: string, opts: { required: boolean; maxWord?: number }): string | null {
  const raw = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : typeof v === 'number' ? String(v) : '';
  if (!raw) {
    if (opts.required) throw new Stage3dSpecError(`${what}: falta el texto`);
    return null;
  }
  if (raw.length > max) throw new Stage3dSpecError(`${what}: texto demasiado largo (${raw.length} caracteres, máx. ${max}): "${raw}"`);
  if (opts.maxWord) {
    const long = raw.split(' ').find((w) => w.length > opts.maxWord!);
    if (long) throw new Stage3dSpecError(`${what}: la palabra "${long}" es demasiado larga para una etiqueta (máx. ${opts.maxWord} letras); usa otra más corta`);
  }
  return raw;
}

const isLeft = (spot: string) => spot === 'left' || spot.endsWith('_left');
const isRight = (spot: string) => spot === 'right' || spot.endsWith('_right');

/** Objetos de la biblioteca (fase 1): `prop: "m:<concepto>"`. Sin lista, se acepta cualquier clave bien formada. */
export const MODEL_PREFIX = 'm:';
export interface ResolveContext {
  models?: ReadonlySet<string>;
  /** Partes con nombre de cada objeto de biblioteca (anatomía: "left ventricle"…). */
  modelParts?: Readonly<Record<string, string[]>>;
}
export const isModelProp = (prop: string | null | undefined): boolean => !!prop && prop.startsWith(MODEL_PREFIX);

function parsePiece(raw: Record<string, unknown>, i: number, stage: StageDef, ctx: ResolveContext = {}): Stage3dPiece {
  const id = str(raw.id, 30);
  if (!/^[a-zA-Z][\w-]*$/.test(id)) throw new Stage3dSpecError(`pieza ${i + 1}: id inválido "${String(raw.id)}" (letras, números, guion)`);
  const where = `pieza "${id}"`;
  const kind = pick(raw.kind, PIECE_KINDS, `${where}: kind`);
  const spot = str(raw.spot, 30);
  if (!stage.spots.includes(spot)) {
    throw new Stage3dSpecError(`${where}: el lugar "${spot}" no existe en el escenario ${stage.id} (lugares: ${stage.spots.join(', ')})`);
  }
  const tone = raw.tone == null ? 'neutral' : pick(raw.tone, TONES, `${where}: tone`);
  const base = { id, kind, spot, text: null, image: null, prop: null, value: null, tone, visible: kind === 'actor' || kind === 'prop' };

  switch (kind) {
    case 'actor':
      return base;
    case 'prop': {
      const prop = str(raw.prop, 60);
      if (isModelProp(prop)) {
        const key = prop.slice(MODEL_PREFIX.length);
        if (!/^[a-z0-9][a-z0-9_-]{0,50}$/.test(key)) throw new Stage3dSpecError(`${where}: objeto de biblioteca inválido "${prop}"`);
        if (ctx.models && !ctx.models.has(key)) {
          throw new Stage3dSpecError(`${where}: el objeto "${prop}" no está disponible` +
            (ctx.models.size ? ` (objetos de biblioteca: ${[...ctx.models].map((m) => MODEL_PREFIX + m).join(', ')})` : ''));
        }
        const size = raw.size == null ? undefined : pick(raw.size, MODEL_SIZES, `${where}: size`);
        // Nombre que se muestra bajo el objeto (lo pone el director con el nombre del concepto)
        const name = text(raw.text, TEXT_MAX.label, `${where}: text`, { required: false, maxWord: MAX_WORD });
        return { ...base, prop, text: name, ...(size ? { size } : {}) };
      }
      if (!stage.props.includes(prop)) {
        throw new Stage3dSpecError(`${where}: el objeto "${prop}" no existe en el escenario ${stage.id}` +
          (stage.props.length ? ` (objetos: ${stage.props.join(', ')})` : ' (este escenario no tiene objetos)'));
      }
      return { ...base, prop };
    }
    case 'card': {
      const t = text(raw.text, TEXT_MAX.card, where, { required: false });
      const image = str(raw.image, 60) || null;
      if (!t && !image) throw new Stage3dSpecError(`${where}: una tarjeta necesita texto o imagen`);
      return { ...base, text: t, image };
    }
    case 'label':
      return { ...base, text: text(raw.text, TEXT_MAX.label, where, { required: true, maxWord: MAX_WORD }) };
    case 'number':
      return { ...base, value: num(raw.value ?? 0, `${where}: value`), text: text(raw.text, TEXT_MAX.number, where, { required: false, maxWord: MAX_WORD }) };
  }
}

function parseStageArgs(name: string, rawArgs: unknown, kinds: Readonly<Record<string, ArgKind>>, where: string): Record<string, StageArgValue> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
  const out: Record<string, StageArgValue> = {};
  for (const [key, kind] of Object.entries(kinds)) {
    const v = args[key];
    const w = `${where} (${name}.${key})`;
    if (v == null || v === '') throw new Stage3dSpecError(`${w}: falta el argumento "${key}"`);
    switch (kind) {
      case 'text40':
      case 'text30':
        out[key] = text(v, kind === 'text40' ? 40 : 30, w, { required: true })!;
        break;
      case 'number':
        out[key] = num(v, w);
        break;
      case 'cell': {
        const c = str(v, 4).toUpperCase();
        if (!SHEET_CELL.test(c)) throw new Stage3dSpecError(`${w}: celda inválida "${String(v)}" (columnas A–D, filas 1–8, p. ej. "B6")`);
        out[key] = c;
        break;
      }
      case 'grid': {
        const c = str(v, 4).toUpperCase();
        if (!WORLD_GRID.test(c)) throw new Stage3dSpecError(`${w}: lugar inválido "${String(v)}" (columnas A–G, filas 1–4, p. ej. "C1")`);
        out[key] = c;
        break;
      }
      case 'size':
        out[key] = pick(v, WORLD_SIZES, w);
        break;
      case 'cover':
        out[key] = pick(v, WORLD_COVERS, w);
        break;
      case 'liquid':
        out[key] = pick(v, WORLD_LIQUIDS, w);
        break;
      case 'level': {
        const n = num(v, w);
        if (n < 0.1 || n > 1) throw new Stage3dSpecError(`${w}: el nivel va de 0.1 a 1 (llegó ${n})`);
        out[key] = n;
        break;
      }
      case 'depth':
        out[key] = Math.round(num(v, w));
        break;
      case 'piece':
        out[key] = str(v, 30);
        break;
      case 'rows': {
        if (!Array.isArray(v) || v.length === 0 || v.length > SHEET_MAX_ROWS) {
          throw new Stage3dSpecError(`${w}: se esperan entre 1 y ${SHEET_MAX_ROWS} filas [etiqueta, número]`);
        }
        out[key] = v.map((r, j) => {
          if (!Array.isArray(r) || r.length !== 2) throw new Stage3dSpecError(`${w}: la fila ${j + 1} debe ser [etiqueta, número]`);
          return [text(r[0], 20, `${w} fila ${j + 1}`, { required: true })!, num(r[1], `${w} fila ${j + 1}: el valor`)] as [string, number];
        });
        break;
      }
    }
  }
  return out;
}

const ACTION_KINDS = ['show', 'hide', 'highlight', 'point', 'walk', 'gesture', 'wear', 'stamp', 'count', 'mark', 'shot', 'stage', 'focus_part', 'explode', 'cut', 'stream'] as const;
const MODEL_ACTIONS = ['focus_part', 'explode', 'cut', 'stream'] as const;

function parseAction(raw: Record<string, unknown>, where: string, stage: StageDef, pattern: PatternDef): Stage3dAction {
  // El modelo a veces escribe una acción del escenario directo en "do" ({"do":"grow",…}): se acepta como stage
  if (typeof raw.do === 'string' && stage.actions[raw.do] && !(ACTION_KINDS as readonly string[]).includes(raw.do)) {
    const { do: name, args, ...rest } = raw;
    return parseAction({ do: 'stage', name, args: args ?? rest }, where, stage, pattern);
  }
  const d = pick(raw.do, ACTION_KINDS, `${where}: do`);
  switch (d) {
    case 'show':
    case 'hide':
    case 'highlight':
      return { do: d, target: str(raw.target, 30) };
    case 'point':
      return { do: d, actor: str(raw.actor, 30), target: str(raw.target, 30) };
    case 'walk':
      return { do: d, actor: str(raw.actor, 30), to: str(raw.to, 30) };
    case 'gesture':
      return { do: d, actor: str(raw.actor, 30), anim: pick(raw.anim, GESTURES, `${where}: anim`) };
    case 'wear':
      return { do: d, actor: str(raw.actor, 30), target: str(raw.target, 30) };
    case 'stamp':
      return { do: d, text: text(raw.text, TEXT_MAX.stamp, `${where}: sello`, { required: true })!, tone: raw.tone == null ? 'neutral' : pick(raw.tone, TONES, `${where}: tone`) };
    case 'count':
      return { do: d, target: str(raw.target, 30), to: num(raw.to, `${where}: to`) };
    case 'mark':
      return { do: d, target: str(raw.target, 30), as: pick(raw.as, ['correct', 'incorrect'] as const, `${where}: as`) };
    case 'shot': {
      const name = str(raw.name, 30);
      if (!(ALL_SHOTS as readonly string[]).includes(name)) {
        throw new Stage3dSpecError(`${where}: la toma "${name}" no existe (tomas: ${ALL_SHOTS.join(', ')})`);
      }
      return { do: d, name };
    }
    case 'focus_part':
      return { do: d, target: str(raw.target, 30), part: str(raw.part, 80), text: text(raw.text, TEXT_MAX.label, `${where}: text`, { required: false, maxWord: MAX_WORD }) };
    case 'explode':
    case 'cut':
      return { do: d, target: str(raw.target, 30) };
    case 'stream':
      return { do: d, from: str(raw.from, 30), to: str(raw.to, 30), what: raw.what == null ? 'blood' : pick(raw.what, STREAM_KINDS, `${where}: what`) };
    case 'stage': {
      const name = str(raw.name, 30);
      // El modelo a veces escribe las acciones de objetos de biblioteca como acción del escenario
      if ((MODEL_ACTIONS as readonly string[]).includes(name)) {
        const args = raw.args && typeof raw.args === 'object' ? (raw.args as Record<string, unknown>) : {};
        return parseAction({ ...args, ...raw, do: name }, where, stage, pattern);
      }
      const argKinds = stage.actions[name];
      if (!argKinds) {
        const list = Object.keys(stage.actions);
        throw new Stage3dSpecError(`${where}: la acción "${name}" no existe en el escenario ${stage.id} (acciones: ${list.join(', ')})`);
      }
      return { do: d, name, args: parseStageArgs(name, raw.args, argKinds, where) };
    }
  }
}

/** Revisa que cada acción apunte a algo que existe y que la visibilidad sea coherente en el tiempo. */
function checkReferences(beats: Stage3dBeat[], pieces: Stage3dPiece[], stage: StageDef, ctx: ResolveContext = {}): void {
  const byId = new Map(pieces.map((p) => [p.id, p]));
  const visible = new Map(pieces.map((p) => [p.id, p.visible]));
  const ids = pieces.map((p) => p.id).join(', ');
  const piece = (id: string, where: string): Stage3dPiece => {
    const p = byId.get(id);
    if (!p) throw new Stage3dSpecError(`${where}: no existe la pieza "${id}" (piezas: ${ids})`);
    return p;
  };
  const actor = (id: string, where: string): Stage3dPiece => {
    const p = piece(id, where);
    if (p.kind !== 'actor') throw new Stage3dSpecError(`${where}: "${id}" no es un actor`);
    return p;
  };
  const worn = new Set<string>();
  const mustBeVisible = (id: string, where: string) => {
    if (!visible.get(id)) throw new Stage3dSpecError(`${where}: la pieza "${id}" todavía está oculta (muéstrala antes con show)`);
  };

  beats.forEach((b, i) => b.actions.forEach((a, j) => {
    const where = `beat ${i + 1} acción ${j + 1}`;
    switch (a.do) {
      case 'show':
        piece(a.target, where);
        if (visible.get(a.target)) throw new Stage3dSpecError(`${where}: la pieza "${a.target}" ya está visible`);
        visible.set(a.target, true);
        break;
      case 'hide':
        piece(a.target, where);
        if (!visible.get(a.target)) throw new Stage3dSpecError(`${where}: la pieza "${a.target}" ya está oculta`);
        visible.set(a.target, false);
        break;
      case 'highlight':
      case 'mark':
        piece(a.target, where);
        mustBeVisible(a.target, where);
        break;
      case 'focus_part':
      case 'explode':
      case 'cut': {
        const p = piece(a.target, where);
        mustBeVisible(a.target, where);
        const parts = isModelProp(p.prop) ? ctx.modelParts?.[p.prop!.slice(MODEL_PREFIX.length)] : undefined;
        // Sin modelo de biblioteca, o sin partes nombradas: se resalta el objeto entero (no se gasta un intento)
        if (!isModelProp(p.prop) || (a.do !== 'cut' && parts && !parts.length)) {
          b.actions[j] = { do: 'highlight', target: a.target };
          break;
        }
        if (a.do === 'focus_part' && parts) {
          if (!parts.some((n) => n.includes(a.part))) {
            throw new Stage3dSpecError(`${where}: la parte "${a.part}" no existe en "${p.prop}"` + (parts.length ? ` (partes: ${parts.slice(0, 30).join(', ')})` : ' (este objeto no tiene partes)'));
          }
        }
        break;
      }
      case 'stream':
        piece(a.from, where);
        piece(a.to, where);
        mustBeVisible(a.from, where);
        mustBeVisible(a.to, where);
        if (a.from === a.to) throw new Stage3dSpecError(`${where}: stream necesita dos piezas distintas`);
        break;
      case 'count': {
        const p = piece(a.target, where);
        if (p.kind !== 'number') throw new Stage3dSpecError(`${where}: "${a.target}" no es un número`);
        mustBeVisible(a.target, where);
        break;
      }
      case 'point':
        actor(a.actor, where);
        // Se puede señalar una pieza visible o un lugar del escenario
        if (!stage.spots.includes(a.target)) {
          piece(a.target, where);
          mustBeVisible(a.target, where);
        }
        break;
      case 'walk':
        actor(a.actor, where);
        if (!stage.spots.includes(a.to)) {
          throw new Stage3dSpecError(`${where}: el lugar "${a.to}" no existe en el escenario ${stage.id} (lugares: ${stage.spots.join(', ')})`);
        }
        break;
      case 'gesture':
        actor(a.actor, where);
        break;
      case 'wear': {
        actor(a.actor, where);
        const p = piece(a.target, where);
        if (p.kind !== 'prop' || !(WEARABLES as readonly string[]).includes(p.prop ?? '')) {
          throw new Stage3dSpecError(`${where}: "${a.target}" no se puede poner (solo objetos: ${WEARABLES.join(', ')})`);
        }
        mustBeVisible(a.target, where);
        const key = `${a.actor}|${p.prop}`;
        if (worn.has(key)) throw new Stage3dSpecError(`${where}: "${a.actor}" ya lleva puesto ${p.prop}`);
        worn.add(key);
        visible.set(a.target, false); // ya no está en su lugar: lo lleva el actor
        break;
      }
      default:
        break;
    }
  }));
}

/** Tokens normalizados de un texto (sin tildes, mayúsculas ni puntuación). */
function tokens(s: string): string[] {
  return s.split(/\s+/).map(normalizeToken).filter(Boolean);
}

function indexOfSeq(hay: string[], needle: string[], from: number): number {
  outer: for (let i = Math.max(0, from); i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return i;
  }
  return -1;
}

/** Cada cue debe ser una frase literal de la narración y aparecer después del anterior. */
function checkCues(beats: Stage3dBeat[], narration: string): void {
  const words = tokens(narration);
  let from = 0;
  beats.forEach((b, i) => {
    const cue = tokens(b.cue);
    if (!cue.length) throw new Stage3dSpecError(`beat ${i + 1}: falta cue (frase literal de la narración)`);
    const at = indexOfSeq(words, cue, from);
    if (at < 0) {
      if (indexOfSeq(words, cue, 0) >= 0) {
        throw new Stage3dSpecError(`beat ${i + 1}: la frase "${b.cue}" está fuera de orden (debe aparecer en la narración después de la del beat ${i})`);
      }
      throw new Stage3dSpecError(`beat ${i + 1}: la frase "${b.cue}" no aparece en la narración (copia 2–5 palabras literales)`);
    }
    from = at + 1;
  });
}

function parseWorld(v: unknown): Stage3dWorld {
  const w = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const layersRaw = Array.isArray(w.layers) && w.layers.length ? w.layers : ['soil', 'rock'];
  if (layersRaw.length > 5) throw new Stage3dSpecError('world.layers: máximo 5 capas');
  return {
    ground: w.ground == null ? 'grass' : pick(w.ground, WORLD_GROUNDS, 'world.ground'),
    layers: layersRaw.map((l, i) => pick(l, WORLD_LAYERS, `world.layers[${i + 1}]`)),
    sky: w.sky == null ? 'day' : pick(w.sky, WORLD_SKIES, 'world.sky'),
  };
}

/** Reglas de los procesos del mundo: dónde se pueden hacer y en qué orden. */
function checkWorld(beats: Stage3dBeat[], pieces: Stage3dPiece[], world: Stage3dWorld): void {
  const dug = new Set<string>();
  const drilled = new Set<string>();
  const grown = new Set<string>();
  beats.forEach((b, i) => b.actions.forEach((a, j) => {
    if (a.do !== 'stage') return;
    const where = `beat ${i + 1} acción ${j + 1} (${a.name})`;
    const cell = typeof a.args.cell === 'string' ? a.args.cell : '';
    const front = ['dig', 'roots', 'drill', 'fill', 'flow'];
    if (front.includes(a.name) && !cell.endsWith('1')) {
      throw new Stage3dSpecError(`${where}: solo en la fila 1 (el borde del corte, donde se ve bajo tierra); usa p. ej. "${cell[0] ?? 'C'}1"`);
    }
    switch (a.name) {
      case 'dig':
        if (dug.has(cell)) throw new Stage3dSpecError(`${where}: ya hay un hoyo en ${cell}`);
        dug.add(cell);
        break;
      case 'fill':
        if (!dug.has(cell)) throw new Stage3dSpecError(`${where}: primero cava el hoyo en ${cell} (dig)`);
        break;
      case 'drill': {
        const d = a.args.depth as number;
        if (d < 1 || d > world.layers.length) {
          throw new Stage3dSpecError(`${where}: depth va de 1 a ${world.layers.length} (las capas son: ${world.layers.join(', ')})`);
        }
        drilled.add(cell);
        break;
      }
      case 'flow':
        if (!drilled.has(cell)) throw new Stage3dSpecError(`${where}: primero perfora en ${cell} (drill)`);
        break;
      case 'grow': {
        const id = String(a.args.target);
        const p = pieces.find((x) => x.id === id);
        if (!p || p.kind !== 'prop') throw new Stage3dSpecError(`${where}: "${id}" no es un objeto de la escena (kind "prop")`);
        if (grown.has(id)) throw new Stage3dSpecError(`${where}: "${id}" ya creció`);
        grown.add(id);
        break;
      }
      default:
        break;
    }
  }));
}

export function resolveStage3dSpec(raw: unknown, narration: string, ctx: ResolveContext = {}): Stage3dSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Stage3dSpecError('el guion 3D debe ser un objeto JSON');
  const r = raw as Record<string, unknown>;
  const stageId = pick(r.stage, STAGES, 'escenario (stage)');
  let patternId = pick(r.pattern, PATTERNS, 'patrón (pattern)');
  const stage = STAGE_DEFS[stageId];
  let pattern = PATTERN_DEFS[patternId];

  if (!Array.isArray(r.pieces)) throw new Stage3dSpecError('pieces debe ser una lista');
  if (!Array.isArray(r.beats)) throw new Stage3dSpecError('beats debe ser una lista');

  const pieces = r.pieces.map((p, i) => parsePiece((p ?? {}) as Record<string, unknown>, i, stage, ctx));
  if (pieces.length > stage.maxPieces) throw new Stage3dSpecError(`demasiadas piezas (${pieces.length}, máx. ${stage.maxPieces} en ${stage.id})`);
  const seenId = new Set<string>();
  const seenSpot = new Map<string, string>();
  for (const p of pieces) {
    if (seenId.has(p.id)) throw new Stage3dSpecError(`id repetido: "${p.id}"`);
    seenId.add(p.id);
    const other = seenSpot.get(p.spot);
    if (other) throw new Stage3dSpecError(`pieza "${p.id}": el lugar "${p.spot}" ya está ocupado por "${other}" (usa otro lugar)`);
    seenSpot.set(p.spot, p.id);
  }

  for (const req of pattern.requires) {
    const sided = pieces.filter((p) => p.kind !== 'actor');
    if (req === 'two_sides' && !(sided.some((p) => isLeft(p.spot)) && sided.some((p) => isRight(p.spot)))) {
      // Sin dos lados la escena sigue siendo válida como pasos (lo que se muestra no cambia)
      const steps = PATTERN_DEFS.steps;
      if (r.beats.length >= steps.minBeats && r.beats.length <= steps.maxBeats) {
        patternId = 'steps';
        pattern = steps;
        break;
      }
      throw new Stage3dSpecError(`el patrón ${pattern.id} necesita piezas a la izquierda y a la derecha (lugares que terminan en left y right)`);
    }
    if (req === 'actor' && !pieces.some((p) => p.kind === 'actor')) {
      throw new Stage3dSpecError(`el patrón ${pattern.id} necesita al menos un actor (kind: "actor")`);
    }
  }

  if (r.beats.length < pattern.minBeats || r.beats.length > pattern.maxBeats) {
    throw new Stage3dSpecError(`el patrón ${pattern.id} necesita entre ${pattern.minBeats} y ${pattern.maxBeats} beats (llegaron ${r.beats.length})`);
  }
  const beats: Stage3dBeat[] = r.beats.map((b, i) => {
    const rb = (b ?? {}) as Record<string, unknown>;
    const where = `beat ${i + 1}`;
    const acts = Array.isArray(rb.actions) ? rb.actions : [];
    if (!acts.length) throw new Stage3dSpecError(`${where}: no tiene acciones`);
    if (acts.length > MAX_ACTIONS_PER_BEAT) throw new Stage3dSpecError(`${where}: máximo ${MAX_ACTIONS_PER_BEAT} acciones por beat (tiene ${acts.length})`);
    const actions = acts.map((a, j) => parseAction((a ?? {}) as Record<string, unknown>, `${where} acción ${j + 1}`, stage, pattern));
    const big = actions.filter((a) => BIG_ACTIONS.has(a.do)).length;
    if (big > MAX_BIG_ACTIONS_PER_BEAT) {
      throw new Stage3dSpecError(`${where}: máximo ${MAX_BIG_ACTIONS_PER_BEAT} acciones grandes (walk, shot, stage) por beat; reparte en otro beat`);
    }
    return { cue: str(rb.cue, 160), actions };
  });

  // Un objeto cuya primera acción es show empieza oculto (llega cuando se nombra)
  for (const p of pieces) {
    if (p.kind !== 'prop') continue;
    const first = beats.flatMap((b) => b.actions).find((a) => (a.do === 'show' || a.do === 'hide') && a.target === p.id);
    if (first?.do === 'show') p.visible = false;
  }
  checkReferences(beats, pieces, stage, ctx);
  if (stageId === 'studio' && !pieces.some((p) => p.kind === 'prop' && p.spot === 'center' && isModelProp(p.prop))) {
    throw new Stage3dSpecError('el estudio necesita un objeto de biblioteca (prop "m:…") en center: es lo que se exhibe');
  }
  const world = stageId === 'world' ? parseWorld(r.world) : undefined;
  if (world) checkWorld(beats, pieces, world);
  checkCues(beats, narration);

  const seed = str(r.seed, 40) || tokens(narration).join(' ').slice(0, 40) || 'stage3d';
  return { stage: stageId, pattern: patternId, seed, ...(world ? { world } : {}), pieces, beats };
}
