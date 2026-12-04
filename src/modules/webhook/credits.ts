/** Créditos de modelos 3D CC BY en texto, uno por línea (null si no hay). */
export function creditsText(raw: unknown): string | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const lines = raw.map((c: { title?: string; author?: string; url?: string; license?: string }) =>
    `"${c.title ?? 'Modelo 3D'}"${c.author ? ` de ${c.author}` : ''}${c.url ? ` (${c.url})` : ''}, ${c.license ?? 'CC BY 4.0'}`);
  return `Modelos 3D:\n${[...new Set(lines)].join('\n')}`;
}
