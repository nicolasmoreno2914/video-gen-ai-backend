// Catálogo de escenarios 3D: qué lugares con nombre (spots), objetos y acciones propias tiene cada
// uno. La IA solo puede usar lo que está aquí; el dibujo de cada escenario vive en runtime/stage-*.js.

export const STAGES = ['classroom', 'office', 'spreadsheet'] as const;
export type StageId = typeof STAGES[number];

/** Tipo de cada argumento de una acción propia del escenario. */
export type ArgKind = 'text40' | 'text30' | 'cell' | 'number' | 'rows';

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
  spotNotes: Readonly<Record<string, string>>;
  /** Para el prompt: qué hace cada acción propia. */
  actionNotes: Readonly<Record<string, string>>;
  /** Para el prompt: qué muestra cada toma en este escenario (las que no estén: "general"). */
  shotNotes: Readonly<Record<string, string>>;
}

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
};

/** Objetos que un actor puede ponerse (acción wear). */
export const WEARABLES = ['helmet', 'vest', 'gloves'] as const;

/** Celdas de la hoja: columnas A–D, filas 1–8. */
export const SHEET_CELL = /^[A-D][1-8]$/;
export const SHEET_MAX_ROWS = 6;
