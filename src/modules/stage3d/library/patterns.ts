// Catálogo de patrones pedagógicos: la forma de explicar (no el tema). Cada patrón trae sus tomas
// de cámara probadas (la IA solo elige por nombre) y sus reglas mínimas.

export const PATTERNS = ['steps', 'right_wrong', 'parts', 'compare', 'situation'] as const;
export type PatternId = typeof PATTERNS[number];

export type PatternRequirement = 'actor' | 'two_sides';

/** Tomas que todo escenario define (probadas una por una). La IA puede usar cualquiera. */
export const ALL_SHOTS = ['wide', 'focus', 'over_shoulder', 'left', 'right', 'two_shot', 'close'] as const;

export interface PatternDef {
  id: PatternId;
  /** Tomas recomendadas para el patrón (guía para la IA); la primera es la de apertura. */
  shots: readonly string[];
  minBeats: number;
  maxBeats: number;
  requires: readonly PatternRequirement[];
}

export const PATTERN_DEFS: Record<PatternId, PatternDef> = {
  steps: { id: 'steps', shots: ['wide', 'focus', 'over_shoulder'], minBeats: 3, maxBeats: 7, requires: [] },
  right_wrong: { id: 'right_wrong', shots: ['wide', 'left', 'right'], minBeats: 2, maxBeats: 6, requires: ['two_sides'] },
  parts: { id: 'parts', shots: ['wide', 'focus'], minBeats: 3, maxBeats: 7, requires: [] },
  compare: { id: 'compare', shots: ['wide', 'left', 'right'], minBeats: 2, maxBeats: 6, requires: ['two_sides'] },
  situation: { id: 'situation', shots: ['wide', 'two_shot', 'close'], minBeats: 3, maxBeats: 7, requires: ['actor'] },
};
