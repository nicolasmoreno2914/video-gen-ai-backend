import { norm } from '../ai/narration-numbers';
import { Stage3dSpec, Stage3dSpecError } from './spec';

// Fase 0 de la biblioteca (docs/video3d/BIBLIOTECA.md): cada escena muestra lo que la narración nombra, nunca
// una metáfora inventada (medido: un balancín petrolero para explicar el corazón en un video de presión arterial).
//  - Un objeto 3D (prop) debe corresponder a algo que la narración nombra; los adornos del escenario (planta,
//    reloj, libro…) se permiten siempre porque no "explican" nada.
//  - El escenario de mundo solo si la narración habla de un lugar o proceso físico real.

/** Raíces en español (sin tildes) que nombran cada objeto. Basta con que una aparezca en la narración. */
export const PROP_WORDS: Readonly<Record<string, readonly string[]>> = {
  // aula / oficina
  book: ['libro', 'lectura', 'leer', 'estudi'],
  globe: ['mundo', 'globo', 'pais', 'geograf', 'planeta'],
  laptop: ['computador', 'portatil', 'laptop', 'ordenador', 'correo', 'internet', 'digital', 'sistema', 'software', 'archivo'],
  phone: ['telefon', 'celular', 'llamad', 'movil', 'whatsapp', 'mensaje'],
  folder: ['carpeta', 'document', 'archivo', 'papel', 'expediente', 'contrato', 'formato'],
  coffee: ['cafe', 'pausa', 'descanso', 'bebida'],
  printer: ['impres', 'imprimir', 'copia'],
  helmet: ['casco', 'proteccion', 'epp', 'seguridad'],
  vest: ['chaleco', 'reflectiv', 'epp', 'seguridad'],
  gloves: ['guante', 'mano', 'epp', 'proteccion'],
  trophy: ['logro', 'premio', 'meta', 'exito', 'trofeo', 'ganar', 'ganador'],
  // mundo
  duck: ['pato', 'ave'],
  ducks: ['pato', 'aves'],
  corn: ['maiz', 'milpa', 'cultivo', 'mazorca'],
  beans: ['frijol', 'frejol', 'milpa', 'legumbre'],
  squash: ['calabaza', 'ahuyama', 'zapallo', 'milpa'],
  seeds: ['semilla', 'siembra', 'sembrar'],
  tree: ['arbol', 'bosque', 'sombra', 'fruta'],
  rock: ['roca', 'piedra'],
  house: ['casa', 'vivienda', 'hogar', 'finca'],
  pumpjack: ['balancin', 'bomba de varilla', 'pozo', 'petrole', 'crudo'],
  tank: ['tanque', 'almacen', 'deposito'],
  truck: ['camion', 'carrotanque', 'transport', 'vehiculo', 'carga', 'se lleva', 'se envia', 'distribu', 'despach'],
  tractor: ['tractor', 'maquinaria agricola', 'arar', 'labranza'],
  cow: ['vaca', 'ganado', 'bovino', 'leche'],
  fence: ['cerca', 'cerco', 'lindero', 'potrero'],
  barrel: ['barril', 'tambor', 'caneca'],
};

/** Adornos de escenario: no explican nada, se aceptan sin que la narración los nombre. */
export const DECOR_PROPS: ReadonlySet<string> = new Set(['plant', 'clock', 'book', 'globe', 'coffee', 'laptop', 'folder']);
/** Paisaje del mundo (árbol, casa, cerca, roca): ambientan un lugar real; el mundo solo se usa si la narración nombra uno. */
export const WORLD_DECOR: ReadonlySet<string> = new Set(['tree', 'house', 'fence', 'rock']);

/** Palabras que indican un lugar o proceso físico que se puede mostrar "estando ahí". */
const WORLD_WORDS = [
  'campo', 'cultivo', 'cosecha', 'siembra', 'sembr', 'finca', 'granja', 'potrero', 'ganad', 'estanque', 'lago', 'rio',
  'pozo', 'petrole', 'crudo', 'yacimiento', 'perfora', 'excava', 'obra', 'construc', 'terreno', 'suelo', 'subsuelo',
  'tierra', 'roca', 'mina', 'raiz', 'raices', 'riego', 'agua subterr', 'acuifero', 'bosque', 'arbol', 'huerta', 'milpa',
  'planta de maiz', 'semilla', 'tanque', 'oleoducto', 'cantera', 'carretera', 'vias', 'puente',
];

/** Cada palabra cuenta solo al inicio de una palabra de la narración ("res" no cuenta dentro de "presión"). */
const has = (text: string, words: readonly string[]): boolean => words.some((w) => text.includes(` ${norm(w)}`));

/** ¿La narración habla de un lugar o proceso físico real (escenario de mundo)? */
export function narrationFitsWorld(narration: string): boolean {
  return has(` ${norm(narration)} `, WORLD_WORDS);
}

/** ¿La narración nombra este objeto? */
export function propNamed(prop: string, narration: string): boolean {
  const words = PROP_WORDS[prop];
  if (!words) return true; // objeto sin palabras registradas: no se puede juzgar
  return has(` ${norm(narration)} `, words);
}

/**
 * Objetos 3D que no corresponden a nada que la narración nombre (una metáfora inventada). Lanza un
 * Stage3dSpecError que explica cómo corregirlo (la IA reintenta).
 */
export function checkLiteralProps(spec: Stage3dSpec, narration: string): void {
  const decor = (prop: string) => DECOR_PROPS.has(prop) || (spec.stage === 'world' && WORLD_DECOR.has(prop));
  const wrong = spec.pieces.filter((p) => p.kind === 'prop' && p.prop && !decor(p.prop) && !propNamed(p.prop, narration));
  if (!wrong.length) return;
  throw new Stage3dSpecError(wrong.map((p) =>
    `pieza "${p.id}": el objeto "${p.prop}" no aparece en la narración (no uses un objeto como metáfora de otra cosa; ` +
    'muestra lo que la narración nombra con una tarjeta con su ilustración y su nombre)').join('; '));
}

/** Entidades que da el director: textos cortos, sin repetir, como mucho 5. */
export function cleanEntities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const e of raw) {
    const t = typeof e === 'string' ? e.trim().slice(0, 60) : '';
    if (t && !out.some((x) => norm(x) === norm(t))) out.push(t);
  }
  return out.slice(0, 5);
}

/** Entidades con su búsqueda en inglés: {es, en, anatomy} (o solo un texto, que vale para los dos). */
/** Partes de un órgano que solas no se reconocen → el órgano completo (con sus partes nombradas en BodyParts3D). */
const WHOLE_ORGAN = [
  { es: 'corazón', en: 'heart', parts: /\b(valvul|ventricul|auricul|coronari|nodulo sinusal|miocardi|tabique|cavidad)/, partsEn: /\b(valve|ventric|atri(um|a|al)\b|coronary|myocard|septum|sinoatrial|chamber)/ },
  { es: 'pulmones', en: 'lung', parts: /\b(alveol|bronqui|lobulo pulmonar|pleura)/, partsEn: /\b(alveol|bronch|lobe of (the )?lung|pleura)/ },
  { es: 'riñón', en: 'kidney', parts: /\b(nefron|corteza renal|pelvis renal|medula renal)/, partsEn: /\b(nephron|renal (cortex|pelvis|medulla))/ },
];

export function cleanEntities3d(raw: unknown): Array<{ es: string; en: string; anatomy: boolean }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ es: string; en: string; anatomy: boolean }> = [];
  for (const e of raw) {
    const o = (e && typeof e === 'object' ? e : { es: e, en: e }) as Record<string, unknown>;
    const es = typeof o.es === 'string' ? o.es.trim().slice(0, 60) : '';
    const en = typeof o.en === 'string' ? o.en.trim().slice(0, 100) : es;
    if (!es || !en) continue;
    // Una parte suelta de un órgano (una válvula, un ventrículo) no se reconoce: se pide el órgano completo y la
    // escena resalta la parte con focus_part
    const organ = o.anatomy === true ? WHOLE_ORGAN.find((w) => w.parts.test(norm(es)) || w.partsEn.test(en.toLowerCase())) : undefined;
    const item = organ ? { es: organ.es, en: organ.en, anatomy: true } : { es, en, anatomy: o.anatomy === true };
    if (!out.some((x) => norm(x.es) === norm(item.es))) out.push(item);
  }
  return out.slice(0, 4);
}

/** Preguntas de sí/no para la revisión visual (una por entidad), al estilo DSG. */
export function entityQuestions(entities: string[]): string {
  if (!entities.length) return '';
  return '\nPREGUNTAS (si alguna es "no", es un problema): ' +
    entities.map((e, i) => `${i + 1}) ¿Se ve o se nombra claramente "${e}" en algún cuadro?`).join(' ') +
    ` ${entities.length + 1}) ¿Hay algún objeto que represente algo distinto de lo que dice la narración (por ejemplo, una máquina para explicar un órgano)? (si sí, es un problema)`;
}
