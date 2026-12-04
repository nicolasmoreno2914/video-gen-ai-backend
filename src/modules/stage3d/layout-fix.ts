import { STAGE_DEFS } from './library/stages';
import { Stage3dChecker } from './preview';
import { resolveStage3dSpec, Stage3dSpec } from './spec';
import { Stage3dIssue } from './layout-check';

// Acomodador de distribución: corrige en código los problemas de una pieza que flota (etiqueta,
// número o tarjeta en un lugar de piso) que tapa a otra o se sale del cuadro, moviéndola al lugar
// libre más cercano del mismo tipo y volviendo a revisar. Medido en el set de prueba: las piezas
// encimadas eran el fallo más común y ningún modelo de IA lo corrige bien (depende de la
// perspectiva de la cámara). No toca tarjetas pegadas a superficies, actores ni objetos.

const FLOAT_KINDS = new Set(['label', 'number', 'card']);
const FIXABLE = new Set(['overlap', 'offscreen']);

/** Pieza flotante culpable de un problema (la primera nombrada en el detalle). */
function culprit(issue: Stage3dIssue): string | null {
  if (!FIXABLE.has(issue.kind)) return null;
  const m = /la pieza "([^"]+)"/.exec(issue.detail);
  return m ? m[1] : null;
}

/** Lugares candidatos para mover una pieza: libres, del mismo tipo, del más cercano al más lejano. */
export function candidateSpots(spec: Stage3dSpec, pieceId: string): string[] {
  const st = STAGE_DEFS[spec.stage];
  const piece = spec.pieces.find((p) => p.id === pieceId);
  if (!piece) return [];
  const taken = new Set(spec.pieces.map((p) => p.spot));
  const underground = (s: string) => s.includes('-');
  const free = st.spots.filter((s) => !taken.has(s) && !st.surfaces.includes(s) && s !== 'door' && underground(s) === underground(piece.spot));
  const order = st.spots;
  const dist = (s: string) => {
    if (/^[A-G][1-4]$/.test(s) && /^[A-G][1-4]$/.test(piece.spot)) {
      return Math.abs(s.charCodeAt(0) - piece.spot.charCodeAt(0)) + Math.abs(Number(s[1]) - Number(piece.spot[1])) * 0.8;
    }
    return Math.abs(order.indexOf(s) - order.indexOf(piece.spot));
  };
  return free.sort((a, b) => dist(a) - dist(b));
}

/** Beat en que aparece una pieza (primer show), o -1 si empieza visible. */
function shownAt(spec: Stage3dSpec, id: string): number {
  return spec.beats.findIndex((b) => b.actions.some((a) => a.do === 'show' && a.target === id));
}

/**
 * Para dos piezas flotantes encimadas sin lugar libre: agrega un hide de la que apareció antes en el
 * beat en que aparece la otra (si ese beat tiene espacio y no se vuelve a usar la anterior después).
 */
function hideEarlier(spec: Stage3dSpec, issue: Stage3dIssue): { raw: Stage3dSpec; move: string } | null {
  const m = /la pieza "([^"]+)" tapa a "([^"]+)"/.exec(issue.detail);
  if (!m) return null;
  const [a, b] = [m[1], m[2]];
  const [sa, sb] = [shownAt(spec, a), shownAt(spec, b)];
  if (sa < 0 || sb < 0 || sa === sb) return null;
  const [early, late, at] = sa < sb ? [a, b, sb] : [b, a, sa];
  const beat = spec.beats[at];
  if (beat.actions.length >= 4 || beat.actions.some((x) => x.do === 'hide' && x.target === early)) return null;
  // Si la anterior se usa después (highlight, count, mark, point…), no se puede ocultar
  const usedLater = spec.beats.slice(at).some((bb) => bb.actions.some((x) => ('target' in x && x.target === early) || ('to' in x && x.to === early)));
  if (usedLater) return null;
  const beats = spec.beats.map((bb, i) => (i === at ? { ...bb, actions: [{ do: 'hide' as const, target: early }, ...bb.actions] } : bb));
  return { raw: { ...spec, beats }, move: `"${early}" se oculta cuando aparece "${late}"` };
}

/** Toma que no muestra ninguna pieza: se quita la acción shot de ese beat (sigue la toma anterior). */
export function dropEmptyShot(spec: Stage3dSpec, issue: Stage3dIssue): { raw: Stage3dSpec; move: string } | null {
  const m = /la toma "([^"]+)" \(beat (\d+)\) no muestra/.exec(issue.detail);
  if (!m) return null;
  const at = Number(m[2]) - 1;
  const beat = spec.beats[at];
  if (!beat || !beat.actions.some((a) => a.do === 'shot')) return null;
  const beats = spec.beats.map((b, i) => (i === at ? { ...b, actions: b.actions.filter((a) => a.do !== 'shot') } : b));
  return { raw: { ...spec, beats }, move: `beat ${at + 1}: sin la toma "${m[1]}" (no mostraba ninguna pieza)` };
}

export interface LayoutFixResult {
  spec: Stage3dSpec;
  issues: Stage3dIssue[];
  moves: string[];
}

/**
 * Revisa y, mientras queden problemas que se puedan acomodar, mueve la pieza culpable al siguiente
 * lugar candidato. Devuelve el mejor guion encontrado (el de menos problemas) y sus problemas.
 */
export async function autoFixLayout(spec: Stage3dSpec, narration: string, checker: Stage3dChecker, maxChecks = 8): Promise<LayoutFixResult> {
  let current = spec;
  let { issues } = await checker.check(current, narration);
  let best: LayoutFixResult = { spec: current, issues, moves: [] };
  const moves: string[] = [];
  const tried = new Map<string, Set<string>>();
  for (let n = 1; n < maxChecks && issues.length; n++) {
    const empty = issues.map((i) => dropEmptyShot(current, i)).find((x) => x);
    if (empty) {
      try {
        current = resolveStage3dSpec(empty.raw, narration);
      } catch {
        break;
      }
      moves.push(empty.move);
      ({ issues } = await checker.check(current, narration));
      if (issues.length < best.issues.length) best = { spec: current, issues, moves: [...moves] };
      continue;
    }
    const id = issues.map(culprit).find((x): x is string => !!x && FLOAT_KINDS.has(current.pieces.find((p) => p.id === x)?.kind ?? ''));
    if (!id) break;
    const piece = current.pieces.find((p) => p.id === id)!;
    const seen = tried.get(id) ?? new Set([piece.spot]);
    tried.set(id, seen);
    const next = candidateSpots(current, id).find((s) => !seen.has(s));
    let raw: Stage3dSpec;
    let move: string;
    if (next) {
      seen.add(next);
      // Se vuelve a validar el guion con el lugar nuevo (las reglas de visibilidad no cambian)
      raw = { ...current, pieces: current.pieces.map((p) => (p.id === id ? { ...p, spot: next } : p)) };
      move = `"${id}": ${piece.spot} → ${next}`;
    } else {
      // Sin lugar libre: la pieza que apareció antes se oculta cuando aparece la otra (como borrar
      // la pizarra para el siguiente punto)
      const hidden = hideEarlier(current, issues.find((i) => culprit(i) === id)!);
      if (!hidden) break;
      ({ raw, move } = hidden);
    }
    try {
      current = resolveStage3dSpec(raw, narration);
    } catch {
      continue;
    }
    moves.push(move);
    ({ issues } = await checker.check(current, narration));
    if (issues.length < best.issues.length) best = { spec: current, issues, moves: [...moves] };
  }
  return best;
}
