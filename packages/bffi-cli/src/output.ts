/** Exit codes of the CLI. */
export const EXIT = {
  ok: 0,
  usage: 1,
  fail: 2,
} as const;

/** Writes a line to stderr. */
export function writeErr(line: string): void {
  process.stderr.write(`${redact(line)}\n`);
}

/** Writes a line to stdout. */
export function writeOut(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** Keep parser source excerpts and common credential forms out of diagnostics. */
export function describeError(error: unknown): string {
  if (error instanceof SyntaxError) return "invalid JSON (check syntax and encoding)";
  return redact(String(error)).split("\n").slice(0, 4).join(" | ").slice(0, 800);
}

function redact(text: string): string {
  return Bun.stripANSI(text)
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/(https?:\/\/[^?\s]+)\?\S+/gi, "$1?[redacted]")
    .replace(/(token|password|secret|authorization)\s*[:=]\s*[^\n]+/gi, "$1=[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}
