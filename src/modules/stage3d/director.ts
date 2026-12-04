import { Logger } from '@nestjs/common';
import type { JsonCall, VisionCall } from '../ai/motion-director';
import { findAsset, suggestAssets } from '../slides/motion/assets';
import { PATTERN_DEFS, PatternId, PATTERNS } from './library/patterns';
import { STAGES, StageId } from './library/stages';
import { checkStage3dNumbers } from './numbers';
import { checkLiteralProps, cleanEntities3d, entityQuestions, narrationFitsWorld } from './literal';
import type { Entity3d, ResolvedConcept } from './asset-library';
import { MODEL_PREFIX } from './spec';
import { repairStage3dRaw } from './repair';
import { autoFixLayout } from './layout-fix';
import { Stage3dChecker } from './preview';
import { stage3dDirectorPrompt, stage3dSpecPrompt } from './prompt';
import { buildSimpleStage3d } from './simple';
import { resolveStage3dSpec, Stage3dSpec, Stage3dSpecError } from './spec';

// Director 3D (fase 3, docs/video3d/FASE3.md). Para un video stage3d:
//  1. Elige (modelo barato, una llamada): escenario + patrón por escena, o classic.
//  2. Escribe el guion 3D de cada escena y lo revisa: formato y cues, ilustraciones, cifras,
//     distribución (sin dibujar) y revisión visual de un mosaico de 4 cuadros. Antes, el acomodador
//     (repair.ts) corrige los errores mecánicos sin gastar un intento.
//  3. Hasta 3 intentos: la IA ve su intento anterior y el problema.
//  4. Si no lo logra: "3D simple" (sin IA) y, si ni eso pasa, classic.
// Nunca lanza: cualquier error deja la escena en un nivel más bajo de la escalera.

export interface Stage3dSceneInput {
  scene_order: number;
  title: string;
  narration: string;
  layout_type?: string;
  /** Textos cortos de pantalla del guion normal (los usa el 3D simple). */
  on_screen_text?: string[] | null;
}

export type Stage3dMode = '3d' | 'simple' | 'classic';

export interface Stage3dOutcome {
  scene_order: number;
  mode: Stage3dMode;
  /** Guion validado (3d o simple). */
  spec: Stage3dSpec | null;
  stage: StageId | null;
  pattern: PatternId | null;
  /** ¿La escena usa la imagen generada? (si sí, el video debe generarla). */
  sceneImage: boolean;
  /** Intentos de la IA para esta escena (0 si no se intentó). */
  attempts: number;
  /** Problemas de cada intento fallido y por qué bajó de nivel. */
  problems: string[];
}

export interface Stage3dDirectorOptions {
  jobId: string;
  call: JsonCall;
  classifierModel: string;
  /** Modelo que escribe los guiones (si no, el principal de `call`). */
  writerModel?: string;
  vision?: VisionCall;
  checker: Stage3dChecker;
  logger: Logger;
  maxAttempts?: number;
  concurrency?: number;
  /** Biblioteca de conceptos 3D (fase 1): convierte las entidades de cada escena en modelos 3D. */
  library?: { resolveAll(entities: Entity3d[]): Promise<ResolvedConcept[]> };
}

/** Diseños que siempre quedan classic (tienen su propio motor o son portada/práctica). */
const KEEP_CLASSIC = new Set(['cover', 'software_demo', 'practice_question']);
const MIN_WORDS = 12;

const VISION_PROMPT = `Revisas 4 cuadros (mosaico 2×2, en orden) de una escena 3D de un video educativo. El estilo es voxel
(personajes y objetos de bloques, simples a propósito); las ilustraciones son estilo emoji 3D y la tarjeta gris lisa
reemplaza una imagen que aún no existe: nada de eso es un problema.
Marca como problema SOLO lo que claramente confundiría al estudiante:
- un texto encimado con otra pieza, cortado o ilegible;
- una ilustración que muestra algo DISTINTO u OPUESTO a su texto;
- algo marcado como incorrecto (rojo, ✗) que la narración considera correcto, o al revés;
- un personaje o pieza importante fuera de cuadro o tapado.
NO reportes estilo, colores, posiciones aproximadas ni detalles que falten.
Responde SOLO JSON: {"ok": true|false, "problems": ["problema concreto, en una frase", ...]}.`;

interface Pick {
  scene: Stage3dSceneInput;
  stage: StageId;
  pattern: PatternId;
  idea: string;
  sceneImage: boolean;
  /** Lo que la narración nombra y se puede mostrar (literal, en español, con su búsqueda en inglés). */
  entities: Entity3d[];
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Patrones válidos para cambiar uno repetido (sin requisitos que la escena quizá no cumpla). */
const ROTATE: PatternId[] = ['steps', 'parts'];

/** Corrige repeticiones: el mismo escenario + patrón tres veces seguidas cambia de patrón. */
export function enforceVariety<T extends { stage: StageId; pattern: PatternId }>(picks: T[]): T[] {
  const out = picks.map((p) => ({ ...p }));
  for (let i = 2; i < out.length; i++) {
    const [a, b, c] = [out[i - 2], out[i - 1], out[i]];
    if (a.stage === c.stage && b.stage === c.stage && a.pattern === c.pattern && b.pattern === c.pattern) {
      c.pattern = ROTATE.find((p) => p !== c.pattern) ?? c.pattern;
    }
    // Tres escenas seguidas en el mismo lugar cansan: aula ↔ estudio cuando hay un objeto que exhibir
    const ents = (x: T) => ((x as { entities?: unknown[] }).entities ?? []).length;
    if (a.stage === c.stage && b.stage === c.stage) {
      if (c.stage === 'classroom' && ents(c) > 0) c.stage = 'studio';
      else if (c.stage === 'studio') c.stage = 'classroom';
    }
  }
  return out;
}

/**
 * Objetos de biblioteca en el guion: cada uno lleva su nombre bajo la base (si la IA no puso otro) y el estudio
 * siempre exhibe uno en center (se mueve allí el primero; sin ninguno, la escena pasa al aula).
 */
export function placeLibraryPieces(raw: Record<string, unknown>, labels: Record<string, string>): string[] {
  const fixes: string[] = [];
  const pieces = Array.isArray(raw.pieces) ? (raw.pieces as Array<Record<string, unknown>>) : [];
  const isModel = (x: Record<string, unknown>) => x?.kind === 'prop' && typeof x.prop === 'string' && x.prop.startsWith(MODEL_PREFIX);
  for (const x of pieces) {
    if (!isModel(x)) continue;
    // Siempre el nombre del objeto (la IA a veces pone ahí el tema de la escena)
    const label = labels[(x.prop as string).slice(MODEL_PREFIX.length)];
    if (label) x.text = label.charAt(0).toUpperCase() + label.slice(1);
  }
  if (raw.stage !== 'studio' || pieces.some((x) => isModel(x) && x.spot === 'center')) return fixes;
  const model = pieces.find(isModel);
  if (model) {
    const occupant = pieces.find((x) => x.spot === 'center');
    if (occupant) occupant.spot = model.spot;
    model.spot = 'center';
    fixes.push(`"${String(model.id)}" al centro del estudio`);
  } else {
    raw.stage = 'classroom';
    for (const x of pieces) {
      if (x.spot === 'panel_left') x.spot = 'board_left';
      else if (x.spot === 'panel_right') x.spot = 'board_right';
    }
    fixes.push('estudio sin objeto de biblioteca → aula');
  }
  return fixes;
}

/** Cambia nombres de ilustraciones aproximados por el exacto; error con sugerencias si no existe. */
function fixImages(raw: Record<string, unknown>, sceneImage: boolean): void {
  const pieces = Array.isArray(raw.pieces) ? (raw.pieces as Array<Record<string, unknown>>) : [];
  for (const p of pieces) {
    if (p?.kind !== 'card' || typeof p.image !== 'string' || !p.image.trim()) continue;
    if (p.image === 'scene_image') {
      if (!sceneImage) throw new Stage3dSpecError(`pieza "${String(p.id)}": esta escena no tiene imagen ("scene_image"); usa una ilustración de la lista o solo texto`);
      continue;
    }
    const hit = findAsset('illustration', p.image);
    if (!hit) {
      const near = suggestAssets('illustration', p.image, 5);
      throw new Stage3dSpecError(`pieza "${String(p.id)}": la ilustración "${p.image}" no existe` +
        (near.length ? ` (parecidas: ${near.join(', ')})` : '') + '; usa una de la lista o solo texto');
    }
    p.image = hit.name;
  }
}

async function pool<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

export async function directStage3dScenes(scenes: Stage3dSceneInput[], opts: Stage3dDirectorOptions): Promise<Stage3dOutcome[]> {
  const { jobId, logger } = opts;
  const maxAttempts = opts.maxAttempts ?? 3;
  const outcomes = new Map<number, Stage3dOutcome>(scenes.map((s) => [s.scene_order, {
    scene_order: s.scene_order, mode: 'classic', spec: null, stage: null, pattern: null, sceneImage: false, attempts: 0, problems: [],
  }]));

  const candidates = scenes.filter((s) => !KEEP_CLASSIC.has(s.layout_type ?? '') && (s.narration ?? '').split(/\s+/).length >= MIN_WORDS);

  // 1. Elegir escenario y patrón (si falla, todas las candidatas prueban aula + pasos)
  let picks: Pick[] = [];
  try {
    const raw = await opts.call([
      { role: 'system', content: stage3dDirectorPrompt() },
      { role: 'user', content: candidates.map((s) => `ESCENA ${s.scene_order} — ${s.title}\n${s.narration}`).join('\n\n') },
    ], 'stage3d_director', opts.classifierModel);
    const list = Array.isArray(raw.scenes) ? (raw.scenes as Array<Record<string, unknown>>) : [];
    const byOrder = new Map(list.map((c) => [Number(c.scene_order), c]));
    for (const s of candidates) {
      const c = byOrder.get(s.scene_order);
      if (c?.classic === true) {
        outcomes.get(s.scene_order)!.problems.push(`el director la dejó classic: ${String(c.reason ?? '')}`);
        continue;
      }
      let stage = (STAGES as readonly string[]).includes(String(c?.stage)) ? (c!.stage as StageId) : 'classroom';
      // El mundo es para lugares y procesos reales que la narración nombra, nunca una metáfora
      if (stage === 'world' && !narrationFitsWorld(s.narration)) {
        logger.log(`[Stage3dDirector] [${jobId}] Escena ${s.scene_order}: world → classroom (la narración no habla de un lugar)`);
        stage = 'classroom';
      }
      const pattern = (PATTERNS as readonly string[]).includes(String(c?.pattern)) ? (c!.pattern as PatternId) : 'steps';
      picks.push({ scene: s, stage, pattern, idea: String(c?.idea ?? ''), sceneImage: c?.scene_image === true, entities: cleanEntities3d(c?.entities) });
    }
  } catch (err) {
    logger.warn(`[Stage3dDirector] [${jobId}] Elección omitida (${msg(err)}); se usa aula + pasos`);
    picks = candidates.map((s) => ({ scene: s, stage: 'classroom', pattern: 'steps', idea: '', sceneImage: false, entities: [] }));
  }
  picks = enforceVariety(picks);

  // 2–4. Escribir, revisar, reintentar; escalera de respaldo
  await pool(picks, opts.concurrency ?? 4, async (p) => {
    const out = outcomes.get(p.scene.scene_order)!;
    Object.assign(out, { stage: p.stage, pattern: p.pattern, sceneImage: p.sceneImage });
    const narration = p.scene.narration;
    // Objetos de la biblioteca para lo que la narración nombra (si no hay, la escena usa tarjetas)
    const concepts = opts.library && p.entities.length && p.stage !== 'spreadsheet'
      ? await opts.library.resolveAll(p.entities).catch((err: unknown) => {
        logger.warn(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: biblioteca omitida (${msg(err)})`);
        return [] as ResolvedConcept[];
      })
      : [];
    if (concepts.length) {
      opts.checker.addModels?.(Object.fromEntries(concepts.map((c) => [c.key, c.mesh])));
      logger.log(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: biblioteca ${concepts.map((c) => `${c.label}=${c.key}`).join(', ')}`);
    }
    // El estudio exhibe un objeto de la biblioteca: sin ninguno, la escena vuelve al aula
    if (p.stage === 'studio' && !concepts.length) {
      logger.log(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: studio → classroom (no hay objeto de biblioteca)`);
      p.stage = 'classroom';
    }
    const models = new Set(concepts.map((c) => c.key));
    const modelParts = Object.fromEntries(concepts.map((c) => [c.key, [...new Set(c.mesh.groups.map((g) => g.n).filter((n): n is string => !!n))]]));
    const partsText = (key: string) => {
      const parts = modelParts[key] ?? [];
      return parts.length ? ` (partes: ${parts.slice(0, 40).join(', ')})` : '';
    };
    const library = concepts.length
      ? `OBJETOS DE BIBLIOTECA (modelos 3D reales de lo que se nombra; úsalos como protagonistas con kind "prop" y prop ` +
        `"${MODEL_PREFIX}<clave>", en un lugar de piso como center, left o right; size opcional small|medium|large|huge): ` +
        `${concepts.map((c) => `${MODEL_PREFIX}${c.key} = ${c.label}${partsText(c.key)}`).join('; ')}\n` +
        'ACCIONES CON ESTOS OBJETOS: {"do":"focus_part","target":id,"part":"<parte o palabra de una parte, en inglés>","text":"nombre en ' +
        'español"} resalta esa parte; {"do":"explode","target":id} separa sus partes; {"do":"cut","target":id} lo corta para ver ' +
        'por dentro; {"do":"stream","from":id,"to":id,"what":"blood|water|oil|air|energy|data"} muestra un flujo entre dos piezas. ' +
        'Son acciones propias (van en "do", no dentro de "stage"); focus_part y explode solo con objetos que listan partes.\n'
      : '';
    let feedback = '';
    let lastRaw = '';
    let infraRetry = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      out.attempts = attempt;
      try {
        const raw = await opts.call([
          { role: 'system', content: stage3dSpecPrompt() },
          { role: 'user', content: `ESCENARIO: ${p.stage}\nPATRÓN: ${p.pattern} (${PATTERN_DEFS[p.pattern].use})\nIDEA: ${p.idea}\n` +
            (p.entities.length ? `MUESTRA (lo que la narración nombra): ${p.entities.map((e) => e.es).join('; ')}\n` : '') + library +
            `IMAGEN DE LA ESCENA: ${p.sceneImage ? 'disponible (usa "scene_image" en una tarjeta)' : 'no hay'}\n` +
            `TÍTULO: ${p.scene.title}\nNARRACIÓN:\n${narration}${feedback}` },
        ], 'stage3d_spec', opts.writerModel);
        const fixes = repairStage3dRaw(raw);
        if (fixes.length) logger.log(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: acomodado ${fixes.join('; ')}`);
        lastRaw = JSON.stringify(raw);
        fixImages(raw, p.sceneImage);
        const placed = placeLibraryPieces(raw, Object.fromEntries(concepts.map((c) => [c.key, c.label])));
        if (placed.length) logger.log(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: acomodado ${placed.join('; ')}`);
        const parsed = resolveStage3dSpec(raw, narration, { models, modelParts });
        checkStage3dNumbers(parsed, narration);
        checkLiteralProps(parsed, narration);
        // Distribución: lo que se pueda acomodar en código (piezas flotantes encimadas o fuera de
        // cuadro) se acomoda; lo demás vuelve a la IA
        const fixed = await autoFixLayout(parsed, narration, opts.checker);
        if (fixed.moves.length) logger.log(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: distribución acomodada ${fixed.moves.join('; ')}`);
        const issues = fixed.issues;
        if (issues.length) {
          throw new Stage3dSpecError(issues.slice(0, 6).map((i) => `${i.kind} en t=${i.t.toFixed(1)} s: ${i.detail}`).join('; '));
        }
        const spec = fixed.spec;
        const mosaic = opts.vision ? (await opts.checker.check(spec, narration, { mosaic: true })).mosaic : null;
        // (Sin mosaico —falló la captura— se acepta sin revisión visual: ya pasó la distribución)
        if (opts.vision && mosaic) {
          const verdict = await opts.vision(mosaic, `${VISION_PROMPT}\n\nTÍTULO: ${p.scene.title}\nNARRACIÓN: ${narration}${entityQuestions(p.entities.map((e) => e.es))}`)
            .catch((err: unknown) => {
              // Si la API de visión falla, se acepta: ya pasó las demás revisiones
              logger.warn(`[Stage3dDirector] [${jobId}] Revisión visual omitida: ${msg(err)}`);
              return { ok: true } as Record<string, unknown>;
            });
          const problems = Array.isArray(verdict.problems) ? verdict.problems.map(String).filter(Boolean) : [];
          if (verdict.ok === false && problems.length) throw new Stage3dSpecError(`revisión visual: ${problems.join('; ')}`);
        }
        Object.assign(out, { mode: '3d', spec, stage: spec.stage, pattern: spec.pattern, sceneImage: p.sceneImage && spec.pieces.some((x) => x.image === 'scene_image') });
        logger.log(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: 3D (${spec.stage}/${spec.pattern}, intento ${attempt})`);
        return;
      } catch (err) {
        const m = msg(err);
        out.problems.push(`intento ${attempt}: ${m}`);
        logger.warn(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order} intento ${attempt}: ${m}`);
        // Errores de la API (o del navegador) no se corrigen con explicaciones. Un navegador lento (servidor
        // ocupado) se reintenta una vez sin gastar el intento
        if (!(err instanceof Stage3dSpecError) && !(err instanceof SyntaxError)) {
          if (/timed? ?out|timeout|Target closed|Protocol error/i.test(m) && !infraRetry) {
            infraRetry = true;
            attempt--;
            continue;
          }
          break;
        }
        feedback = `\n\nTU INTENTO ANTERIOR:\n${lastRaw.slice(0, 6000)}\n\nNO ERA VÁLIDO: ${m}.\n` +
          'Corrige SOLO esos problemas y devuelve el JSON completo.';
      }
    }

    // Respaldo: 3D simple (sin IA), revisado igual pero sin revisión visual
    try {
      const simple = buildSimpleStage3d(p.scene, { sceneImage: p.sceneImage });
      if (simple) {
        const { issues } = await opts.checker.check(simple, narration);
        if (!issues.length) {
          Object.assign(out, { mode: 'simple', spec: simple, stage: simple.stage, pattern: simple.pattern });
          logger.log(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: 3D simple`);
          return;
        }
        out.problems.push(`3D simple: ${issues.map((i) => i.detail).join('; ')}`);
      } else {
        out.problems.push('3D simple: la narración es muy corta');
      }
    } catch (err) {
      out.problems.push(`3D simple: ${msg(err)}`);
    }
    Object.assign(out, { mode: 'classic', spec: null, sceneImage: false });
    logger.warn(`[Stage3dDirector] [${jobId}] Escena ${p.scene.scene_order}: classic`);
  });

  return scenes.map((s) => outcomes.get(s.scene_order)!);
}
