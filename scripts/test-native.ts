// Native tests keep process-global callbacks. Use a fresh Bun process per suite.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { suffix } from "bun:ffi";
import { checkNativeJUnit, testNativeV2 } from "./test-native-v2.ts";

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
const suites = [
  { args: ["packages/bffi/test/e2e-string-return.test.ts"], minimum: 1 },
  { args: ["packages/bffi/test/e2e-workers.test.ts"], minimum: 1 },
  { args: ["packages/bffi/test/e2e-async.test.ts"], minimum: 3 },
  { args: ["packages/bffi-cli/test/scaffold-e2e.test.ts"], minimum: 3 },
  { args: ["packages/bffi-cli/test/inspect.test.ts", "-t", "trusted mixed"], minimum: 1 },
  {
    args: [
      "packages/bffi/test/e2e-plugin.test.ts",
      "packages/bffi/test/e2e-plugin-registry.test.ts",
      "-t",
      "bundle a trusted|two same-name cdylibs",
    ],
    minimum: 2,
  },
];
const reports = await mkdtemp("target/v1-junit-");
try {
  for (const [index, { args, minimum }] of suites.entries()) {
    const report = join(reports, index + ".xml");
    await Bun.$`${process.execPath} test ${args} --reporter=junit --reporter-outfile=${report}`.env(env);
    await checkNativeJUnit(report, args.join(" "), minimum);
  }
} finally {
  await rm(reports, { recursive: true, force: true });
}

if (!mode) await testNativeV2(false);
