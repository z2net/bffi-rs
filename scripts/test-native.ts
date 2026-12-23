// Native tests keep process-global callbacks. Use a fresh Bun process per suite.
import { suffix } from "bun:ffi";
import { testNativeV2 } from "./test-native-v2.ts";

const mode = process.argv[2];
if (mode === "--v2-only" || mode === "--v2-reuse") {
  await testNativeV2(mode === "--v2-reuse");
  process.exit(0);
}
if (mode && mode !== "--v1-only") throw new Error("Unknown native test selection: " + mode);

for (const [dir, name] of [
  ["", "bffi_native"],
  ["async-fixture/", "async_fixture"],
] as const) {
  const path = `target/${dir}release/${suffix === "dll" ? "" : "lib"}${name}.${suffix}`;
  if (!(await Bun.file(path).exists())) throw new Error(`Missing native fixture: ${path}`);
}
const env = { ...process.env, BFFI_E2E: "1" };
for (const args of [
  ["packages/bffi/test/e2e-string-return.test.ts"],
  ["packages/bffi/test/e2e-workers.test.ts"],
  ["packages/bffi/test/e2e-async.test.ts"],
  ["packages/bffi-cli/test/scaffold-e2e.test.ts"],
  ["packages/bffi-cli/test/inspect.test.ts", "-t", "trusted mixed"],
  [
    "packages/bffi/test/e2e-plugin.test.ts",
    "packages/bffi/test/e2e-plugin-registry.test.ts",
    "-t",
    "bundle a trusted|two same-name cdylibs",
  ],
]) {
  await Bun.$`${process.execPath} test ${args}`.env(env);
}

if (!mode && process.platform === "linux") await testNativeV2(false);
