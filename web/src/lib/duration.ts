export const UNIT_MS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export interface DurationParts {
  readonly amount: string;
  readonly unit: string;
  readonly ms: number;
}

export function parseDuration(value: string): DurationParts | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([smhd])$/i.exec(value.trim());
  if (!match) {
    return undefined;
  }
  const amount = match[1] ?? "0";
  const unit = (match[2] ?? "s").toLowerCase();
  return { amount, unit, ms: Number(amount) * (UNIT_MS[unit] ?? 1000) };
}
