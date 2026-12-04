import * as fs from 'fs';
import * as path from 'path';
import { illustrationCatalogText } from '../slides/motion/assets';
import { ALL_SHOTS, PATTERN_DEFS, PATTERNS } from './library/patterns';
import { STAGE_DEFS, STAGES, WEARABLES, WORLD_GROUNDS, WORLD_LAYERS, WORLD_SKIES } from './library/stages';
import { GESTURES, MAX_ACTIONS_PER_BEAT, MAX_BIG_ACTIONS_PER_BEAT, TEXT_MAX } from './spec';

// Prompts del director 3D. Se generan del catálogo (escenarios, lugares, acciones, patrones,
// límites de texto) para que nunca se desincronicen del motor: library/prompt.test lo verifica.

const SHOT_NOTES: Record<string, string> = {
  wide: 'general, la de apertura',
  focus: 'acerca la superficie principal',
  over_shoulder: 'por detrás del hombro del presentador',
  left: 'mitad izquierda',
  right: 'mitad derecha',
  two_shot: 'dos personajes',
  close: 'primer plano',
};

function stageBlock(id: typeof STAGES[number]): string {
  const st = STAGE_DEFS[id];
  const spots = st.spotSummary ? `    ${st.spotSummary}` : st.spots.map((s) => `    - ${s}: ${st.spotNotes[s]}`).join('\n');
  const actions = Object.keys(st.actions).map((a) => `    - ${a}: ${st.actionNotes[a]}`).join('\n');
  const shots = ALL_SHOTS.map((s) => `${s} (${st.shotNotes[s] ?? SHOT_NOTES[s]})`).join(', ');
  return `- "${id}": ${st.use}
  Lugares (un lugar = una pieza):
${spots}
  Objetos 3D (kind "prop"): ${st.props.length ? st.props.join(', ') : 'ninguno'}
  Acciones propias ({"do": "stage", "name": ..., "args": {...}}):
${actions}
  Tomas: ${shots}
  Máximo ${st.maxPieces} piezas.`;
}

function patternBlock(): string {
  return PATTERNS.map((p) => {
    const d = PATTERN_DEFS[p];
    const req = d.requires.length ? ` Requiere: ${d.requires.map((r) => (r === 'actor' ? 'al menos un actor' : 'piezas a la izquierda y a la derecha (lugares que terminan en left y right)')).join(' y ')}.` : '';
    return `- "${p}": ${d.use}. Entre ${d.minBeats} y ${d.maxBeats} beats. Tomas sugeridas: ${d.shots.join(', ')}.${req}`;
  }).join('\n');
}

/** Elige escenario y patrón para cada escena (modelo barato, una llamada por video). */
export function stage3dDirectorPrompt(): string {
  return `Eres director de videos educativos en 3D (estilo voxel, como bloques de juguete). Recibes las escenas de un
video (título y narración) y para cada una eliges escenario y patrón para mostrarla en 3D, o "classic" si no conviene.

ESCENARIOS:
${STAGES.map((s) => `- "${s}": ${STAGE_DEFS[s].use}`).join('\n')}

PATRONES:
${patternBlock()}

REGLAS:
1. Casi todas las escenas van en 3D. "classic" SOLO si es la portada, una demostración de software o una pregunta
   de práctica, o si la narración no tiene NADA que se pueda mostrar.
2. "world" cuando la escena trata de un LUGAR o un PROCESO FÍSICO que se puede mostrar estando ahí: campo, cultivo,
   finca, estanque, pozo, obra, terreno, subsuelo, agua, construcción, extracción (lo que pasa bajo tierra se ve en
   corte). "spreadsheet" SOLO para Excel o una tabla de cifras. "office" para el trabajo, la atención, la seguridad
   laboral. "studio" cuando la escena gira en torno a UN objeto concreto que se nombra (un órgano, un aparato, una
   máquina, una planta): se exhibe grande y de cerca, con sus partes. "classroom" para explicaciones abstractas
   (conceptos, normas, pasos de algo que no es un lugar ni un objeto).
3. Varía: el video debe pasar por distintos lugares. No uses el mismo escenario en tres escenas seguidas ni el mismo
   patrón en dos seguidas.
4. "scene_image": true si una imagen ilustrativa de la escena ayudaría (va en una tarjeta grande); false si no.
5. "entities": de 1 a 4 cosas CONCRETAS que la narración nombra y que se pueden mostrar como objeto 3D: {"es": como lo dice
   la narración, "en": búsqueda en inglés de ese objeto (2 a 6 palabras, concreta: "blood pressure monitor with arm cuff"),
   "anatomy": true si es una parte del cuerpo humano}. Nada que la narración no nombre; no conceptos abstractos.
   Para una parte de un órgano (válvula, ventrículo, aurícula, alvéolo) pide el órgano completo (corazón, pulmones): la
   escena resalta la parte.
6. NUNCA elijas un escenario por metáfora: el corazón no es un pozo, la sangre no es petróleo. El cuerpo humano, la salud
   va en "studio" (el órgano o el aparato que se nombra) o en "classroom" (conceptos), o "office" si es una situación de trabajo.
Responde SOLO JSON: {"scenes": [{"scene_order": 2, "stage": "classroom", "pattern": "steps", "idea": "qué se ve, en una frase",
"scene_image": true, "entities": [{"es": "tensiómetro", "en": "blood pressure monitor with arm cuff", "anatomy": false}]}, {"scene_order": 3, "classic": true, "reason": "..."}]}`;
}

let examples = '';
function exampleBlock(): string {
  if (!examples) {
    const dir = path.join(__dirname, 'examples');
    examples = ['lavado-manos', 'epp-seguridad', 'excel-suma', 'mundo-estanque'].map((id) => {
      const s = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')) as { narration: string; spec: unknown };
      return `NARRACIÓN: ${s.narration}\nGUION 3D: ${JSON.stringify(s.spec)}`;
    }).join('\n\n');
  }
  return examples;
}

let catalog = '';

/** Escribe el guion 3D de UNA escena. */
export function stage3dSpecPrompt(): string {
  catalog ||= illustrationCatalogText();
  return `Eres animador de videos educativos en 3D. Conviertes la narración de UNA escena en un guion 3D en JSON.
No escribes posiciones ni cámaras: eliges LUGARES con nombre, PIEZAS y ACCIONES de un catálogo cerrado.

FORMATO: {"stage": "...", "pattern": "...", "pieces": [...], "beats": [...]}
Solo con stage "world", además: "world": {"ground": ${WORLD_GROUNDS.join(' | ')}, "layers": [capas del subsuelo de arriba
abajo, 1 a 5, de: ${WORLD_LAYERS.join(', ')}], "sky": ${WORLD_SKIES.join(' | ')}}. En "world" no hay presentador ni pizarra: el
tema ES el lugar; muestra los procesos (cavar, llenar, crecer, perforar, fluir) y usa etiquetas cortas.

ESCENARIOS:
${STAGES.map(stageBlock).join('\n')}

PATRONES:
${patternBlock()}

PIEZAS (cada una con "id" único de letras, "kind" y "spot"; dos piezas nunca en el mismo lugar):
- actor: un personaje voxel. Empieza visible. Puede caminar, señalar, hacer gestos y ponerse equipo.
- prop: un objeto 3D del escenario {"prop": nombre}. Empieza visible.
- card: tarjeta con "text" (máx. ${TEXT_MAX.card} caracteres) y/o "image": "scene_image" (la imagen ilustrativa de la
  escena, si te la dan) o el nombre EXACTO de una ilustración de la lista. En una superficie queda pegada. Empieza oculta.
- label: etiqueta corta "text" (máx. ${TEXT_MAX.label} caracteres, ninguna palabra de más de 18 letras). Empieza oculta.
- number: cifra grande {"value": valor inicial (normalmente 0), "text"?: rótulo debajo, máx. ${TEXT_MAX.number}}. Empieza oculta.
"tone" opcional en cualquier pieza: correct | incorrect | neutral.

BEATS (en el orden de la narración). Cada uno: {"cue": frase LITERAL de 2 a 5 palabras copiada de la narración, justo
donde ocurre lo que se muestra, "actions": [1 a ${MAX_ACTIONS_PER_BEAT} acciones que ocurren a la vez]}.
Máximo ${MAX_BIG_ACTIONS_PER_BEAT} acciones grandes por beat (walk, shot, stage, wear).
ACCIONES:
- {"do": "show", "target": id} / {"do": "hide", "target": id}  (tarjetas, etiquetas y números aparecen con show)
- {"do": "highlight", "target": id}  (pulso para llamar la atención; la pieza debe estar visible)
- {"do": "point", "actor": id, "target": id de una pieza visible o un lugar}
- {"do": "walk", "actor": id, "to": lugar}
- {"do": "gesture", "actor": id, "anim": ${GESTURES.join(' | ')}}
- {"do": "wear", "actor": id, "target": id de un prop ${WEARABLES.join(' | ')}}  (se lo pone; una vez por objeto)
- {"do": "stamp", "text": máx. ${TEXT_MAX.stamp} caracteres, "tone": correct | incorrect | neutral}  (sello grande: "¡LISTO!", "✓ ASÍ SÍ")
- {"do": "count", "target": id de un number, "to": número}
- {"do": "mark", "target": id, "as": "correct" | "incorrect"}
- {"do": "shot", "name": toma}  (cambio de cámara; úsalo poco: 1 a 3 por escena)
- {"do": "stage", "name": acción propia del escenario, "args": {...}}

REGLAS:
1. Muestra SOLO lo que dice la narración de esta escena. Toda cifra en pantalla debe decirse en la narración, salvo
   las filas de una hoja de cálculo (datos de práctica): su total debe ser la suma exacta de esas filas.
2. Pocas piezas, grandes y claras (3 a 6). Textos en español, cortos: frases de 2 a 6 palabras, no oraciones largas.
3. Lo que la narración introduce después aparece con show en su beat; nada aparece antes de nombrarse.
4. Cada cue aparece tal cual en la narración y los cues van en el mismo orden que en ella. Deja al menos 3 segundos
   (unas 6 palabras) entre un cue y el siguiente.
5. Usa EXACTAMENTE el escenario y el patrón que te indican.
6. Si te dan "scene_image", úsala en una tarjeta grande (en una superficie) cuando se hable de lo que muestra.
7. Los pasos o ideas van como TARJETAS en las superficies (pizarra, tablero, pantalla; máximo una por superficie). Las
   etiquetas y números flotan en lugares de piso: como mucho 2 a la vez (oculta con hide la anterior si hace falta). Los objetos (prop)
   deben ser EXACTAMENTE de la lista del escenario elegido. En la oficina, desk y
   chair están juntos: no pongas etiquetas o números en los dos.
8. Hoja de cálculo: fill empieza en la fila 2, así que con N filas el total va en la fila N + 2 (4 filas → "B6").
9. Muestra LITERALMENTE lo que te piden en MUESTRA. NUNCA uses un objeto como metáfora de otra cosa (un balancín no es
   un corazón). Un objeto (prop) solo si la narración lo nombra; si lo que se nombra no está en la lista de objetos
   del escenario, usa una TARJETA con su ilustración (si existe) y su nombre.

EJEMPLOS:
${exampleBlock()}

ILUSTRACIONES DISPONIBLES (estilo 3D). "image" de una tarjeta debe ser EXACTAMENTE uno de estos nombres o "scene_image":
${catalog}
Si el concepto no tiene ilustración, usa solo texto. NUNCA uses la ilustración de otra cosa con un texto que diga lo
que no es.
Responde SOLO el JSON.`;
}
