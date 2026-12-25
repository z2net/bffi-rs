// Keep the facade usable without pulling in unrelated default features.
for (const slice of [
  "",
  "core",
  "types",
  "error",
  "dts",
  "object",
  "build",
  "callback",
  "event-loop",
  "stream",
  "class",
  "macros,async",
]) {
  console.info("bffi features:", slice || "(none)");
  await Bun.$`cargo check --locked -p bffi --no-default-features ${slice ? ["--features", slice] : []}`;
}
