/**
 * Fix round 1 (bloque C) — ventanas de audio para Speech-to-Text v2 `recognize` (síncrono: máx. 60 s por llamada).
 * La duración se MIDE en el archivo (ffprobe), nunca se confía en duration_seconds. Si el audio pasa de 55 s se parte
 * en ventanas ≤ 55 s cortando preferentemente en silencios (silencedetect); los tiempos de cada ventana se desplazan
 * por su inicio y se unen.
 */
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const STT_WINDOW_MAX_SECONDS = 55;
/** Un corte en silencio solo se acepta si deja una ventana de al menos esto (si no, corte duro en 55 s). */
const STT_WINDOW_MIN_SECONDS = 20;

/** Duración real del archivo en segundos (ffprobe), o null si no se pudo medir. */
export function probeDurationSeconds(file: string): Promise<number | null> {
  return new Promise((resolve) => {
    childProcess.execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', file], (err, stdout) => {
      if (err) return resolve(null);
      try {
        const d = parseFloat((JSON.parse(stdout) as { format?: { duration?: string } }).format?.duration ?? '');
        resolve(Number.isFinite(d) && d > 0 ? d : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Puntos medios de los silencios (s) detectados por ffmpeg. [] si no hay o si falla. */
export function detectSilenceMidpoints(file: string): Promise<number[]> {
  return new Promise((resolve) => {
    childProcess.execFile(
      'ffmpeg',
      ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-35dB:d=0.25', '-f', 'null', '-'],
      { maxBuffer: 16 * 1024 * 1024 },
      (_err, _stdout, stderr) => {
        const out: number[] = [];
        let start: number | null = null;
        for (const line of String(stderr).split('\n')) {
          const s = /silence_start: (-?[\d.]+)/.exec(line);
          if (s) start = Math.max(0, Number(s[1]));
          const e = /silence_end: ([\d.]+)/.exec(line);
          if (e && start != null) {
            out.push((start + Number(e[1])) / 2);
            start = null;
          }
        }
        resolve(out);
      },
    );
  });
}

/** Ventanas [inicio, fin) ≤ max s que cubren [0, duración], cortando en el último silencio disponible de cada tramo. */
export function planSttWindows(
  duration: number,
  silences: number[],
  max = STT_WINDOW_MAX_SECONDS,
  min = STT_WINDOW_MIN_SECONDS,
): Array<{ start: number; end: number }> {
  const windows: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (duration - start > max) {
    const limit = start + max;
    const cut = silences.filter((t) => t > start + min && t <= limit).pop() ?? limit;
    windows.push({ start, end: cut });
    start = cut;
  }
  windows.push({ start, end: duration });
  return windows;
}

/**
 * Extrae [inicio, inicio+largo) como FLAC mono 16 kHz (sin pérdida, aceptado por Speech-to-Text). Se escribe a un
 * archivo temporal (no a un pipe) para que la cabecera STREAMINFO lleve la duración completa.
 */
export async function extractWindowFlac(file: string, start: number, length: number): Promise<Buffer> {
  const tmp = path.join(os.tmpdir(), `stt-window-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.flac`);
  try {
    await new Promise<void>((resolve, reject) => {
      childProcess.execFile(
        'ffmpeg',
        ['-y', '-loglevel', 'error', '-ss', start.toFixed(3), '-t', length.toFixed(3), '-i', file, '-ac', '1', '-ar', '16000', '-c:a', 'flac', tmp],
        (err) => (err ? reject(new Error(`ffmpeg no pudo extraer la ventana ${start.toFixed(1)}s: ${err.message}`)) : resolve()),
      );
    });
    return fs.readFileSync(tmp);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
