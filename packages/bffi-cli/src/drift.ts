/** Never print source lines. A stale generated file may contain local edits. */
export function driftSummary(actual: string, expected: string): string {
  const limit = 65536;
  if (
    actual.length > limit ||
    expected.length > limit ||
    Buffer.byteLength(actual) > limit ||
    Buffer.byteLength(expected) > limit
  )
    return "diff omitted (64 KiB limit)";
  const oldLines = actual.split("\n");
  const newLines = expected.split("\n");
  const first = oldLines.findIndex((line, i) => line !== newLines[i]);
  const summary = `first change at line ${first < 0 ? oldLines.length + 1 : first + 1}`;
  if (oldLines.length + newLines.length > 4096 || typeof Bun.diff?.createPatch !== "function") return summary;
  try {
    const patch = Bun.diff.createPatch(actual, expected, { context: 0 });
    const ranges = patch.match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm) ?? [];
    return ranges.length
      ? `${summary}, current → expected ${ranges.slice(0, 5).join(" ")}${ranges.length > 5 ? " …" : ""}`
      : summary;
  } catch {
    return summary;
  }
}
