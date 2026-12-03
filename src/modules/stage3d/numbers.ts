import { numbersIn, unsaidNumbers } from '../ai/narration-numbers';
import { Stage3dSpec, Stage3dSpecError } from './spec';

// Toda cifra que se ve en una escena 3D debe decirla la narración de la escena: tarjetas, etiquetas,
// números (valor inicial, texto y `count`), sellos y lo que escribe el escenario (pizarra, pantalla,
// fórmula y resultado de la hoja). Las celdas ("B6") no cuentan: son direcciones, no datos.
// Excepción: las filas de la hoja (`fill`) son datos de práctica de un ejercicio (como en cualquier
// tutorial de Excel), no afirmaciones; a cambio, el `result` debe decirlo la narración o ser la suma,
// el promedio, el máximo, el mínimo o la cantidad de esas filas, y un porcentaje solo vale si se dice o si es la parte redondeada de una fila
// sobre el total (p. ej. vivienda 1.200.000 de 2.650.000 → 45 %). Así la IA no puede mostrar un total
// o un porcentaje incoherente.

/** Cifras visibles de la escena: [cifra, dónde se ve]. */
export function shownNumbers(spec: Stage3dSpec): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  const fromText = (t: string | null | undefined, where: string) => {
    for (const n of numbersIn(t ?? '')) out.push([n, where]);
  };
  for (const p of spec.pieces) {
    fromText(p.text, p.id);
    if (p.kind === 'number' && p.value != null && p.value !== 0) out.push([p.value, p.id]);
  }
  spec.beats.forEach((b, i) => b.actions.forEach((a) => {
    const where = `beat ${i + 1}`;
    switch (a.do) {
      case 'count':
        out.push([a.to, a.target]);
        break;
      case 'stamp':
        fromText(a.text, `${where} sello`);
        break;
      case 'stage':
        for (const [key, v] of Object.entries(a.args)) {
          // Direcciones y parámetros que no se ven en pantalla (celda, nivel de llenado, profundidad)
          if (key === 'cell' || key === 'level' || key === 'depth') continue;
          if (typeof v === 'number') out.push([v, `${where} ${a.name}.${key}`]);
          else if (typeof v === 'string') fromText(v, `${where} ${a.name}.${key}`);
          else for (const [label] of v) fromText(label, `${where} ${a.name}`);
        }
        break;
      default:
        break;
    }
  }));
  return out;
}

/** Valores que llenan la hoja. */
function sheetRows(spec: Stage3dSpec): number[] {
  const out: number[] = [];
  for (const b of spec.beats) for (const a of b.actions) {
    if (a.do === 'stage' && a.name === 'fill' && Array.isArray(a.args.rows)) {
      for (const [, v] of a.args.rows as Array<[string, number]>) out.push(v);
    }
  }
  return out;
}

/** Lanza Stage3dSpecError (mensaje para la IA) si alguna cifra en pantalla no la dice la narración. */
export function checkStage3dNumbers(spec: Stage3dSpec, narration: string): void {
  const rows = sheetRows(spec);
  const sum = rows.reduce((a, b) => a + b, 0);
  const shares = new Set(sum > 0 ? rows.map((v) => Math.round((v / sum) * 100)) : []);
  const wrong = unsaidNumbers(shownNumbers(spec), narration).filter(([n, where]) => {
    if (!rows.length) return true;
    // El resultado de una fórmula sobre las filas: suma, promedio, máximo, mínimo o cantidad
    if (/result\.value$/.test(where)) {
      const ok = [sum, sum / rows.length, Math.max(...rows), Math.min(...rows), rows.length];
      return !ok.some((v) => Math.abs(n - v) < 0.01 || Math.abs(n - Math.round(v * 100) / 100) < 1e-9);
    }
    return !shares.has(n);
  });
  if (wrong.length) {
    throw new Stage3dSpecError(wrong.map(([n, where]) => `la cifra ${n.toLocaleString('es-CO')} (${where}) no aparece en la narración`).join('; ') +
      ': usa solo cifras que se dicen en esta escena');
  }
}
