import { WordTiming } from '../slides/reveal-timing';

// Tiempos por palabra estimados (sin voz ni Whisper, costo $0). Los usa el director 3D para revisar
// la distribución antes de que exista la voz, y el banco de pruebas. Ritmo: 122 palabras por minuto, que es el
// ritmo real medido en los videos, con pausas tras puntos (0,35 s) y comas (0,15 s).

const WPM = 122;

export function fakeWordTimings(narration: string, start = 0.4): { words: WordTiming[]; duration: number } {
  const per = 60 / WPM;
  const words: WordTiming[] = [];
  let t = start;
  for (const w of narration.split(/\s+/).filter(Boolean)) {
    const len = per * (0.7 + 0.3 * Math.min(2, w.length / 6)); // palabras largas tardan un poco más
    words.push({ text: w, start: t, end: t + len * 0.92 });
    t += len;
    if (/[.!?¡¿…]$/.test(w)) t += 0.35;
    else if (/[,;:]$/.test(w)) t += 0.15;
  }
  return { words, duration: Math.ceil((t + 0.8) * 10) / 10 };
}
