// Catálogo de escenarios 3D: qué lugares con nombre (spots), objetos y acciones propias tiene cada
// uno. La IA solo puede usar lo que está aquí; el dibujo de cada escenario vive en runtime/stage-*.js.

export const STAGES = ['classroom', 'studio', 'office', 'spreadsheet', 'world'] as const;
export type StageId = typeof STAGES[number];

/** Tipo de cada argumento de una acción propia del escenario. */
export type ArgKind = 'text40' | 'text30' | 'cell' | 'number' | 'rows'
  // escenas de mundo
  | 'grid' | 'size' | 'cover' | 'liquid' | 'level' | 'piece' | 'depth';

export interface StageDef {
  id: StageId;
  /** Lugares con nombre donde se ubican piezas y actores. */
  spots: readonly string[];
  /** Objetos 3D que se pueden poner en escena (dibujados en código). */
  props: readonly string[];
  /** Acción propia → argumentos obligatorios y su tipo. */
  actions: Readonly<Record<string, Readonly<Record<string, ArgKind>>>>;
  maxPieces: number;
  /** Lugares que son superficies (tarjetas pegadas); el resto es piso u objetos. */
  surfaces: readonly string[];
  /** Nombres que la IA suele usar por error → lugar real (los corrige el acomodador). */
  aliases: Readonly<Record<string, string>>;
  /** Para el prompt de la IA (en español): para qué temas sirve el escenario. */
  use: string;
  /** Para el prompt: qué es cada lugar. Toda entrada de `spots` debe tener nota (lo prueba library.test). */
  /** Si existe, el prompt usa este resumen en vez de listar cada lugar (cuadrículas). */
  spotSummary?: string;
  spotNotes: Readonly<Record<string, string>>;
  /** Para el prompt: qué hace cada acción propia. */
  actionNotes: Readonly<Record<string, string>>;
  /** Para el prompt: qué muestra cada toma en este escenario (las que no estén: "general"). */
  shotNotes: Readonly<Record<string, string>>;
}


/** Escenas de mundo: cuadrícula del terreno. Columnas A–G (izquierda a derecha), filas 1–4 (1 = borde
 * del corte, al frente; 4 = al fondo). Bajo tierra, en la cara del corte: "B-3" = columna B, capa 3 (textos). */
export const WORLD_COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'] as const;
export const WORLD_GRID = /^[A-G][1-4]$/;
const WORLD_SPOTS = WORLD_COLS.flatMap((c) => [...[1, 2, 3, 4].map((r) => `${c}${r}`), ...[1, 2, 3, 4, 5].map((l) => `${c}-${l}`)]);
export const WORLD_GROUNDS = ['grass', 'dirt', 'farm', 'sand', 'concrete'] as const;
export const WORLD_LAYERS = ['soil', 'clay', 'rock', 'sand', 'gravel', 'water', 'oil'] as const;
export const WORLD_SKIES = ['day', 'sunset', 'cloudy'] as const;
export const WORLD_LIQUIDS = ['water', 'oil', 'mud'] as const;
export const WORLD_COVERS = ['plastic', 'mulch', 'gravel', 'concrete'] as const;
export const WORLD_SIZES = ['s', 'm', 'l'] as const;

export const STAGE_DEFS: Record<StageId, StageDef> = {
  classroom: {
    id: 'classroom',
    spots: ['board', 'board_left', 'board_right', 'desk', 'left', 'center', 'right'],
    props: ['book', 'globe', 'plant', 'laptop', 'clock', 'trophy'],
    actions: { write: { text: 'text40' }, erase: {} },
    maxPieces: 8,
    surfaces: ['board_left', 'board', 'board_right'],
    aliases: { whiteboard: 'board', whiteboard_left: 'board_left', whiteboard_right: 'board_right', screen: 'board', pizarra: 'board', chalkboard: 'board', table: 'desk', floor: 'center' },
    use: 'Aula con pizarra verde: el comodín para cualquier tema que se explica (conceptos, pasos, salud, normas, etc.).',
    spotNotes: {
      board_left: 'tercio izquierdo de la pizarra (superficie: una tarjeta queda pegada)',
      board: 'tercio central de la pizarra (superficie)',
      board_right: 'tercio derecho de la pizarra (superficie)',
      desk: 'sobre el escritorio del profesor (objetos pequeños)',
      left: 'piso a la izquierda (actores, objetos, etiquetas o números de pie)',
      center: 'piso al centro, frente a la pizarra',
      right: 'piso a la derecha',
    },
    actionNotes: {
      write: 'escribe con tiza en la franja superior de la pizarra, al ritmo de la voz: {"text": máx. 40 caracteres}',
      erase: 'borra lo escrito con tiza: {}',
    },
    shotNotes: { focus: 'acerca la pizarra', left: 'mitad izquierda', right: 'mitad derecha', close: 'cerca del presentador' },
  },
  studio: {
    id: 'studio',
    spots: ['center', 'left', 'right', 'panel_left', 'panel_right'],
    props: [],
    actions: {},
    maxPieces: 6,
    surfaces: ['panel_left', 'panel_right'],
    aliases: { board: 'panel_left', board_left: 'panel_left', board_right: 'panel_right', screen: 'panel_left', panel: 'panel_left', pedestal: 'center', turntable: 'center', floor: 'center', desk: 'left' },
    use: 'Estudio de exhibición: UN objeto real de la biblioteca (órgano, aparato, máquina, planta) grande al centro, visto de ' +
      'cerca, con sus partes resaltadas (focus_part), corte (cut) o despiece (explode). Solo con un objeto de biblioteca (prop "m:…") en center.',
    spotNotes: {
      center: 'el objeto protagonista, grande sobre la base giratoria (un objeto de biblioteca "m:…")',
      left: 'a la izquierda: un segundo objeto (más chico) o el presentador',
      right: 'a la derecha: un segundo objeto (más chico) o el presentador',
      panel_left: 'panel flotante a la izquierda (superficie: una tarjeta)',
      panel_right: 'panel flotante a la derecha (superficie: una tarjeta)',
    },
    actionNotes: {},
    shotNotes: { focus: 'el objeto central de cerca (los paneles quedan fuera)', close: 'el objeto muy de cerca, en ángulo', left: 'panel izquierdo', right: 'panel derecho' },
  },
  office: {
    id: 'office',
    spots: ['screen', 'desk', 'whiteboard_left', 'whiteboard_right', 'door', 'left', 'center', 'right', 'chair', 'cabinet', 'side_table'],
    props: ['laptop', 'phone', 'folder', 'coffee', 'plant', 'printer', 'helmet', 'vest', 'gloves'],
    actions: { screen: { text: 'text40' } },
    maxPieces: 8,
    surfaces: ['screen', 'whiteboard_left', 'whiteboard_right'],
    aliases: { board: 'whiteboard_left', board_left: 'whiteboard_left', board_right: 'whiteboard_right', whiteboard: 'whiteboard_left', tablero: 'whiteboard_left', table: 'side_table', floor: 'center' },
    use: 'Oficina: trabajo, atención al cliente, seguridad laboral (equipo de protección), reuniones, ventas.',
    spotNotes: {
      screen: 'pantalla grande en la pared (superficie)',
      whiteboard_left: 'mitad izquierda del tablero blanco (superficie; para "así no")',
      whiteboard_right: 'mitad derecha del tablero blanco (superficie; para "así sí")',
      desk: 'sobre el escritorio (objetos pequeños)',
      chair: 'detrás del escritorio (un empleado que atiende)',
      door: 'junto a la puerta (quien llega; luego camina con walk)',
      cabinet: 'encima del mueble bajo de la izquierda (objetos)',
      side_table: 'mesa auxiliar bajo el tablero (objetos)',
      left: 'piso a la izquierda',
      center: 'piso al centro',
      right: 'piso a la derecha',
    },
    actionNotes: { screen: 'escribe en la franja inferior de la pantalla, al ritmo de la voz: {"text": máx. 40 caracteres}' },
    shotNotes: { focus: 'acerca la pantalla', left: 'mitad izquierda del tablero', right: 'mitad derecha del tablero', two_shot: 'dos personas', close: 'cerca del escritorio' },
  },
  spreadsheet: {
    id: 'spreadsheet',
    spots: ['sheet', 'chart', 'left', 'right'],
    props: [],
    actions: {
      fill: { rows: 'rows' },
      select_cell: { cell: 'cell' },
      type_formula: { text: 'text30' },
      result: { cell: 'cell', value: 'number' },
      chart_bars: {},
    },
    maxPieces: 6,
    surfaces: ['sheet'],
    aliases: { board: 'sheet', title: 'sheet', board_left: 'left', board_right: 'right', screen: 'sheet', center: 'left' },
    use: 'Hoja de cálculo 3D con gráfico de barras: SOLO Excel, fórmulas o cifras en una tabla (presupuesto, ventas, gastos).',
    spotNotes: {
      sheet: 'franja del título sobre la hoja (una etiqueta o tarjeta corta con el nombre de la tabla)',
      chart: 'encima del gráfico de barras (un número o una etiqueta)',
      left: 'piso a la izquierda (presentador o etiqueta)',
      right: 'piso a la derecha, junto al gráfico',
    },
    actionNotes: {
      fill: 'llena la tabla fila por fila desde la fila 2 (columna A el nombre, B el valor): {"rows": [["Arriendo", 800000], ...]} máx. 6 filas, nombres de máx. 20 caracteres',
      select_cell: 'marca una celda en verde: {"cell": "B6"} (columnas A–D, filas 1–8)',
      type_formula: 'teclea una fórmula en la celda marcada y en la barra de fórmulas: {"text": "=SUMA(B2:B5)"} máx. 30 caracteres',
      result: 'muestra el resultado en una celda (si la celda de la izquierda está vacía, se rotula "Total"): {"cell": "B6", "value": 1550000}',
      chart_bars: 'levanta el gráfico de barras con las filas de fill (usa la toma right para verlo): {}',
    },
    shotNotes: { focus: 'la hoja', over_shoulder: 'la hoja en ángulo', left: 'la hoja', right: 'el gráfico', close: 'la barra de fórmulas y las filas 1–6 (las filas 7 y 8 quedan bajo los subtítulos)' },
  },
  world: {
    id: 'world',
    spots: WORLD_SPOTS,
    props: ['duck', 'ducks', 'corn', 'beans', 'squash', 'seeds', 'tree', 'rock', 'house', 'pumpjack', 'tank', 'truck', 'tractor', 'cow', 'fence', 'barrel'],
    actions: {
      dig: { cell: 'grid', size: 'size' },
      cover: { cell: 'grid', material: 'cover' },
      fill: { cell: 'grid', liquid: 'liquid', level: 'level' },
      roots: { cell: 'grid' },
      drill: { cell: 'grid', depth: 'depth' },
      flow: { cell: 'grid', liquid: 'liquid' },
      grow: { target: 'piece' },
    },
    maxPieces: 10,
    surfaces: [],
    aliases: { center: 'D2', left: 'B2', right: 'F2', front: 'D1', back: 'D4' },
    use: 'Escena de mundo: el lugar mismo del tema (campo, finca, estanque, pozo, obra, terreno) con el suelo en corte para ver lo que hay debajo; procesos que ocurren con la voz (cavar, llenar, crecer, perforar, fluir).',
    spotNotes: Object.fromEntries(WORLD_SPOTS.map((s) => [s, s.includes('-')
      ? `bajo tierra, en la cara del corte: columna ${s[0]}, capa ${s.slice(2)} (solo etiquetas o números)`
      : `terreno, columna ${s[0]} (A izquierda … G derecha), fila ${s[1]} (${s[1] === '1' ? 'borde del corte, al frente' : s[1] === '4' ? 'al fondo' : 'en medio'})`])),
    spotSummary: 'cuadrícula del terreno "A1" … "G4": columnas A (izquierda) a G (derecha), filas 1 (borde del corte, al frente) a 4 (al fondo). '
      + 'Bajo tierra, en la cara del corte: "B-3" = columna B, capa 3 de world.layers (solo etiquetas o números).',
    actionNotes: {
      dig: 'cava un hoyo en el borde del corte (solo fila 1) y se ve en corte: {"cell": "C1", "size": "s|m|l"}',
      cover: 'cubre un hoyo cavado o un lugar del terreno: {"cell": "C1", "material": "plastic|mulch|gravel|concrete"}',
      fill: 'llena un hoyo cavado hasta un nivel (0 a 1): {"cell": "C1", "liquid": "water|oil|mud", "level": 0.8}',
      roots: 'raíces que crecen bajo una planta, vistas en el corte (fila 1): {"cell": "C1"}',
      drill: 'perfora un tubo desde el terreno hasta una capa del subsuelo (1 = la primera; fila 1): {"cell": "D1", "depth": 3}',
      flow: 'un líquido sube por un tubo perforado: {"cell": "D1", "liquid": "oil|water"}',
      grow: 'un objeto (planta, árbol, cultivo) crece desde el suelo: {"target": id}',
    },
    shotNotes: { wide: 'el lugar completo, terreno y corte', focus: 'de frente al corte, donde ocurre el proceso', close: 'a ras del suelo, junto a lo que pasa', over_shoulder: 'desde atrás y arriba', two_shot: 'media distancia' },
  },
};

/** Objetos que un actor puede ponerse (acción wear). */
export const WEARABLES = ['helmet', 'vest', 'gloves'] as const;

/** Celdas de la hoja: columnas A–D, filas 1–8. */
export const SHEET_CELL = /^[A-D][1-8]$/;
export const SHEET_MAX_ROWS = 6;
