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
}

export const STAGE_DEFS: Record<StageId, StageDef> = {
  classroom: {
    id: 'classroom',
    spots: ['board', 'board_left', 'board_right', 'desk', 'left', 'center', 'right'],
    props: ['book', 'globe', 'plant', 'laptop', 'clock', 'trophy'],
    actions: { write: { text: 'text40' }, erase: {} },
    maxPieces: 8,
  },
  office: {
    id: 'office',
    spots: ['screen', 'desk', 'whiteboard_left', 'whiteboard_right', 'door', 'left', 'center', 'right', 'chair', 'cabinet', 'side_table'],
    props: ['laptop', 'phone', 'folder', 'coffee', 'plant', 'printer', 'helmet', 'vest', 'gloves'],
    actions: { screen: { text: 'text40' } },
    maxPieces: 8,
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
  },
};

/** Objetos que un actor puede ponerse (acción wear). */
export const WEARABLES = ['helmet', 'vest', 'gloves'] as const;

/** Celdas de la hoja: columnas A–D, filas 1–8. */
export const SHEET_CELL = /^[A-D][1-8]$/;
export const SHEET_MAX_ROWS = 6;
