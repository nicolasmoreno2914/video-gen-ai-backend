/**
 * Registro de uso de las llamadas a Google en el mismo sistema de costos (api_usage_logs) con proveedor
 * `google_vertex`. El precio sale de la tabla central (cost-config.ts → priceGoogleVertex); si no está confirmado,
 * el costo queda null (y cost-config deja una advertencia en el log).
 */
import { GoogleUsageKind, priceGoogleVertex } from '../costs/cost-config';

export interface UsageLogger {
  logApiUsage(data: {
    videoJobId: string;
    institutionId: string | null;
    provider: 'google_vertex';
    operation: string;
    inputUnits?: number;
    outputUnits?: number;
    estimatedCost?: number;
    modelName?: string;
    unitType?: string;
    metadata?: object;
  }): Promise<void>;
}

export async function logGoogleUsage(
  videosService: UsageLogger,
  data: {
    jobId: string;
    institutionId: string | null | undefined;
    operation: string;
    kind: GoogleUsageKind;
    model: string;
    inputUnits: number;
    outputUnits?: number;
    unitType: 'tokens' | 'seconds';
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const price = priceGoogleVertex(data.kind, data.model, data.inputUnits, data.outputUnits ?? 0);
  await videosService.logApiUsage({
    videoJobId: data.jobId,
    institutionId: data.institutionId ?? null,
    provider: 'google_vertex',
    operation: data.operation,
    inputUnits: Math.round(data.inputUnits),
    outputUnits: Math.round(data.outputUnits ?? 0),
    // null = precio no confirmado (la columna admite null); nunca un número inventado
    estimatedCost: price.cost as number,
    modelName: data.model,
    unitType: data.unitType,
    metadata: { ...(data.metadata ?? {}), google_kind: data.kind, pricing: price.pricing },
  });
}
