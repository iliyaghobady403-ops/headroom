/** Small, dependency-free formatting helpers shared by the terminal view, statusline and web view. */
export interface FmtOpts { timeZone?: string; now: number }

export function clock(ts: number, o: FmtOpts, withDay = false): string {
  const sameDay = new Date(ts).toLocaleDateString("en-CA", { timeZone: o.timeZone }) === new Date(o.now).toLocaleDateString("en-CA", { timeZone: o.timeZone });
  const t = new Date(ts).toLocaleTimeString("en-GB", { timeZone: o.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  if (sameDay && !withDay) return t;
  const d = new Date(ts).toLocaleDateString("en-GB", { timeZone: o.timeZone, weekday: "short" });
  return Math.abs(ts - o.now) > 6 * 86_400_000 ? new Date(ts).toLocaleDateString("en-GB", { timeZone: o.timeZone, day: "numeric", month: "short" }) + " " + t : d + " " + t;
}

export function dur(ms: number): string {
  const neg = ms < 0; ms = Math.abs(ms);
  const m = Math.round(ms / 60_000);
  let s: string;
  if (m < 1) s = "<1m";
  else if (m < 60) s = m + "m";
  else if (m < 48 * 60) s = Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m";
  else s = Math.floor(m / 1440) + "d " + Math.floor((m % 1440) / 60) + "h";
  return neg ? "-" + s : s;
}

export function tokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + "k";
  return String(Math.round(n));
}

export function usd(n: number): string {
  return n >= 100 ? "$" + n.toFixed(0) : n >= 1 ? "$" + n.toFixed(2) : "$" + n.toFixed(3);
}

export function pct(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return "–";
  return (n >= 100 || digits === 0 ? Math.round(n).toString() : n.toFixed(digits)) + "%";
}

export function severity(p: number | null): "ok" | "warn" | "hot" | "none" {
  if (p == null) return "none";
  return p >= 90 ? "hot" : p >= 70 ? "warn" : "ok";
}
