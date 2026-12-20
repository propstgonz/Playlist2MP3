import { T } from "../texts.js";

const relative = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

export type TimeStyle = "rel" | "abs" | "clock";

export function formatRelative(ms: number, now = Date.now()): string {
  const seconds = Math.round((ms - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) {
    return seconds <= 0 ? T.time.justNow : relative.format(seconds, "second");
  }
  if (abs < 2700) {
    return relative.format(Math.round(seconds / 60), "minute");
  }
  if (abs < 79_200) {
    return relative.format(Math.round(seconds / 3600), "hour");
  }
  return relative.format(Math.round(seconds / 86_400), "day");
}

export function formatTime(ms: number, style: TimeStyle, timeZone?: string): string {
  if (style === "rel") {
    return formatRelative(ms);
  }
  const options: Intl.DateTimeFormatOptions =
    style === "clock"
      ? { hour: "2-digit", minute: "2-digit" }
      : { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" };
  try {
    return new Intl.DateTimeFormat("es", { ...options, timeZone }).format(ms);
  } catch {
    return new Intl.DateTimeFormat("es", options).format(ms);
  }
}

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
export const UNITS = ["s", "m", "h", "d"] as const;

export function splitDuration(value: string): { amount: string; unit: string } {
  const match = /^(\d+(?:\.\d+)?)\s*([smhd])$/i.exec(value.trim());
  if (!match) {
    return { amount: "", unit: "m" };
  }
  const ms = Number(match[1]) * (UNIT_MS[(match[2] ?? "m").toLowerCase()] ?? 60_000);
  for (const unit of ["d", "h", "m", "s"]) {
    const size = UNIT_MS[unit] ?? 1000;
    if (ms % size === 0) {
      return { amount: String(ms / size), unit };
    }
  }
  return { amount: String(Math.round(ms / 1000)), unit: "s" };
}

export function humanDuration(value: string): string {
  const { amount, unit } = splitDuration(value);
  if (amount === "") {
    return value;
  }
  return `${amount} ${(amount === "1" ? T.settings.unitsOne : T.settings.units)[unit] ?? unit}`;
}
