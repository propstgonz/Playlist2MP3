import { T } from "../texts.js";
import { UNIT_MS, parseDuration } from "./duration.js";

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

export const UNITS = ["s", "m", "h", "d"] as const;

export function splitDuration(value: string): { amount: string; unit: string } {
  const parsed = parseDuration(value);
  if (parsed === undefined) {
    return { amount: "", unit: "m" };
  }
  for (const unit of ["d", "h", "m", "s"]) {
    const size = UNIT_MS[unit] ?? 1000;
    if (parsed.ms % size === 0) {
      return { amount: String(parsed.ms / size), unit };
    }
  }
  return { amount: String(Math.round(parsed.ms / 1000)), unit: "s" };
}

export function amountLimits(minMs: number, maxMs: number, unit: string): { min: number; max: number } {
  const size = UNIT_MS[unit] ?? 1000;
  return { min: Math.max(1, Math.ceil(minMs / size)), max: Math.max(1, Math.floor(maxMs / size)) };
}

export function humanDuration(value: string): string {
  const { amount, unit } = splitDuration(value);
  if (amount === "") {
    return value;
  }
  return `${amount} ${(amount === "1" ? T.settings.unitsOne : T.settings.units)[unit] ?? unit}`;
}

export function exampleFileName(template: string): string {
  return template.replace(/\{([^}]*)\}/g, (whole, key: string) => T.settings.sample[key] ?? whole).replace(/[<>:"/\\|?*]/g, "");
}
