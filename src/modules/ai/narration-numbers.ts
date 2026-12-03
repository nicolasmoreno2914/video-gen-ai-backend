import { numberToSpanish } from '../slides/reveal-timing';

// Revisiones de la narración que comparten los directores de animación (2D y 3D): texto
// normalizado y "¿la narración dice esta cifra?". Una animación nunca muestra cifras inventadas.

export const norm = (t: string): string =>
  t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ%]+/g, ' ').trim();

/** Números de un texto: "1.200.000" → 1200000, "4,5" → 4.5, "60 %" → 60. */
export function numbersIn(text: string): number[] {
  return (text.match(/\d[\d.,]*/g) ?? []).map((raw) => {
    const t = raw.replace(/[.,]$/, '');
    // Punto o coma seguidos de 3 cifras son separadores de miles; si no, coma decimal
    const n = /^\d{1,3}([.,]\d{3})+$/.test(t) ? Number(t.replace(/[.,]/g, '')) : Number(t.replace(',', '.'));
    return n;
  }).filter((n) => Number.isFinite(n));
}

/** ¿La narración dice esta cifra (con números o con palabras)? */
export function said(n: number, digits: Set<number>, words: string): boolean {
  if (digits.has(n)) return true;
  // Del 0 al 10 suelen ser pasos, puestos o cantidades obvias ("Paso 2")
  if (Number.isInteger(n) && n >= 0 && n <= 10) return true;
  if (!Number.isInteger(n) || n < 0) return false;
  const inWords = (x: number): boolean => x < 1_000_000 && ` ${words} `.includes(` ${numberToSpanish(x)} `);
  if (n < 1_000_000) return inWords(n);
  // Millones: "un millón doscientos mil", "un millón 200000", "3 millones"
  const m = Math.floor(n / 1_000_000);
  const r = n % 1_000_000;
  const hasMillion = /\bmillon(es)?\b/.test(words);
  const millionsOk = m === 1 ? /\bun millon\b/.test(words) : digits.has(m) || inWords(m);
  return hasMillion && millionsOk && (r === 0 || digits.has(r) || inWords(r));
}

/**
 * Cifras en pantalla que la narración no dice. `shown`: [cifra, id de la pieza que la muestra].
 */
export function unsaidNumbers(shown: Array<[number, string]>, narration: string): Array<[number, string]> {
  const digits = new Set(numbersIn(narration));
  const words = norm(narration);
  return shown.filter(([n]) => !said(n, digits, words));
}
