import { findAsset } from '../slides/motion/assets';
import { STAGE_DEFS, StageId, STAGES } from './library/stages';
import { GESTURES } from './spec';

// Acomodador del guion 3D: corrige en código los errores mecánicos que la IA repite aunque se los
// expliquen (medido con gpt-4.1-mini en el set de prueba), sin gastar otro intento:
//  - ids con tildes o "ñ" → sin tildes (y se actualizan las referencias);
//  - lugares de otro escenario ("board" en la oficina) → su equivalente (aliases del catálogo);
//  - dos piezas en el mismo lugar → la segunda pasa a un lugar libre del mismo tipo (superficie o piso);
//  - una acción de actor (point, walk, gesture, wear) con algo que no es actor → el único actor de la
//    escena; si no hay actores, point se vuelve highlight y lo demás se quita;
//  - un objeto que no existe en el escenario → tarjeta con la ilustración más parecida (o se quita);
//  - la acción propia de otro escenario (write en la oficina) → su equivalente; un gesto inválido → talk.
// Lo que no se puede acomodar con seguridad se deja: el validador lo explica a la IA.

type Raw = Record<string, unknown>;

const cleanId = (id: string): string => {
  const s = id.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^[^A-Za-z]+/, '');
  return s || 'pieza';
};

const ACTOR_ACTIONS = new Set(['point', 'walk', 'gesture', 'wear']);
const REF_KEYS = ['target', 'actor', 'from'] as const;

export function repairStage3dRaw(raw: Raw): string[] {
  const fixes: string[] = [];
  const stageId = typeof raw.stage === 'string' ? (raw.stage.trim().toLowerCase() as StageId) : null;
  if (!stageId || !(STAGES as readonly string[]).includes(stageId)) return fixes;
  const st = STAGE_DEFS[stageId];
  const pieces = Array.isArray(raw.pieces) ? (raw.pieces.filter((p) => p && typeof p === 'object') as Raw[]) : [];
  const beats = Array.isArray(raw.beats) ? (raw.beats.filter((b) => b && typeof b === 'object') as Raw[]) : [];

  // 1. ids
  const rename = new Map<string, string>();
  const used = new Set<string>();
  for (const p of pieces) {
    if (typeof p.id !== 'string') continue;
    let id = cleanId(p.id);
    while (used.has(id)) id = `${id}_2`;
    used.add(id);
    if (id !== p.id) { rename.set(p.id, id); fixes.push(`id "${p.id}" → "${id}"`); p.id = id; }
  }
  if (rename.size) {
    for (const b of beats) for (const a of (Array.isArray(b.actions) ? b.actions : []) as Raw[]) {
      for (const k of REF_KEYS) if (typeof a?.[k] === 'string' && rename.has(a[k] as string)) a[k] = rename.get(a[k] as string);
    }
  }

  // 2. lugares de otro escenario y lugares repetidos
  const isSurface = (spot: string) => st.surfaces.includes(spot);
  const taken = new Set<string>();
  const free = (surface: boolean) => st.spots.find((s) => !taken.has(s) && isSurface(s) === surface && !s.includes('door'));
  for (const p of pieces) {
    let spot = typeof p.spot === 'string' ? p.spot.trim() : '';
    if (!st.spots.includes(spot) && st.aliases[spot.toLowerCase()]) {
      fixes.push(`lugar "${spot}" → "${st.aliases[spot.toLowerCase()]}"`);
      spot = st.aliases[spot.toLowerCase()];
      p.spot = spot;
    }
    if (st.spots.includes(spot) && taken.has(spot)) {
      // Una tarjeta va a otra superficie; lo demás, a otro lugar de piso
      const alt = free(p.kind === 'card' && isSurface(spot)) ?? free(!isSurface(spot));
      if (alt) { fixes.push(`"${String(p.id)}": lugar "${spot}" ocupado → "${alt}"`); p.spot = alt; spot = alt; }
    }
    if (st.spots.includes(spot)) taken.add(spot);
  }

  // 3. objetos inexistentes → tarjeta con ilustración (aparece en el primer beat si estaba visible)
  for (const p of pieces) {
    if (p.kind !== 'prop' || typeof p.prop !== 'string' || st.props.includes(p.prop)) continue;
    const hit = findAsset('illustration', p.prop);
    if (!hit) continue;
    fixes.push(`objeto "${p.prop}" → tarjeta con la ilustración "${hit.name}"`);
    const shown = beats.some((b) => Array.isArray(b.actions) && (b.actions as Raw[]).some((a) => a?.do === 'show' && a.target === p.id));
    p.kind = 'card';
    p.image = hit.name;
    delete p.prop;
    if (!shown && beats[0] && Array.isArray(beats[0].actions) && beats[0].actions.length < 4) (beats[0].actions as Raw[]).unshift({ do: 'show', target: p.id });
    // Un objeto no se "pone": quita wear sobre él
    for (const b of beats) if (Array.isArray(b.actions)) b.actions = (b.actions as Raw[]).filter((a) => !(a?.do === 'wear' && a.target === p.id));
  }

  // 4. acciones propias de otro escenario y gestos inválidos
  const ACTION_ALIAS: Record<string, string> = { write: 'screen', screen: 'write' };
  for (const b of beats) for (const a of (Array.isArray(b.actions) ? b.actions : []) as Raw[]) {
    if (a?.do === 'stage' && typeof a.name === 'string' && !st.actions[a.name] && st.actions[ACTION_ALIAS[a.name]]) {
      fixes.push(`acción "${a.name}" → "${ACTION_ALIAS[a.name]}"`);
      a.name = ACTION_ALIAS[a.name];
    }
    if (a?.do === 'gesture' && !(GESTURES as readonly string[]).includes(String(a.anim))) {
      fixes.push(`gesto "${String(a.anim)}" → "talk"`);
      a.anim = 'talk';
    }
  }

  // 5. acciones de actor sobre algo que no es actor
  const actors = pieces.filter((p) => p.kind === 'actor').map((p) => String(p.id));
  for (const b of beats) {
    if (!Array.isArray(b.actions)) continue;
    b.actions = (b.actions as Raw[]).flatMap((a) => {
      if (!a || !ACTOR_ACTIONS.has(String(a.do)) || actors.includes(String(a.actor))) return [a];
      if (actors.length === 1) { fixes.push(`${String(a.do)}: actor "${String(a.actor)}" → "${actors[0]}"`); return [{ ...a, actor: actors[0] }]; }
      if (actors.length === 0) {
        if (a.do === 'point' && typeof a.target === 'string') { fixes.push(`point sin actor → highlight "${a.target}"`); return [{ do: 'highlight', target: a.target }]; }
        fixes.push(`${String(a.do)} sin actor: quitado`);
        return [];
      }
      return [a];
    });
  }
  return fixes;
}
