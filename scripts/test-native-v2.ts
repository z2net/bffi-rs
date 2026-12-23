// Linux host fixtures. Keep each feature's emitter next to its matching cdylib.
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";

const fixture = "packages/bffi/test/testdata/runtime-v2";
const old = "target/runtime-v2-before-registry";
const profiles = ["runtime-v2", "typed", "mixed", "push", "classes", "extended"];

// Wave10 ff16c3cd757988f1ce149a1382e4464aa76de994, built against the current
// workspace. This checks an absent registry symbol, not a historic Rust runtime.
async function buildPreviousFixture(dir: string) {
  // Retain the original five-level relative path to crates/bffi.
  const source = dir + "/testdata/runtime-v2";
  await mkdir(source + "/src", { recursive: true });
  for (const file of ["Cargo.toml", "Cargo.lock"]) await copyFile(fixture + "/" + file, source + "/" + file);
  for (const [file, hash] of [
    ["lib.rs", "5a9d433371b6b86e4f8396349084c545eddb513ffa05f63e0aa70d352ad2e149"],
    ["main.rs", "09ebcf8833fd4c241787f206a60d34fd0f2e95022ffaedbebfc9316271c3fa45"],
  ] as const) {
    const text = (await Bun.file(fixture + "/src/" + file).text()).replaceAll("\r\n", "\n");
    const previous = text.replace(/\nbffi::bffi_registry_v1!\(\);\n$/, "");
    if (new Bun.CryptoHasher("sha256").update(previous).digest("hex") !== hash)
      throw new Error("Review compatibility fixture against Wave10 before updating " + file);
    await Bun.write(source + "/src/" + file, previous);
  }
  await Bun.$`cargo build --locked --release --manifest-path ${source}/Cargo.toml --target-dir ${old}`;
}

async function build() {
  for (const profile of profiles) {
    const flags = profile === "runtime-v2" ? [] : ["--features", profile];
    await Bun.$`cargo build --locked --release --manifest-path ${fixture}/Cargo.toml --target-dir target/${profile} ${flags}`;
  }
  await mkdir(old, { recursive: true });
  const dir = await mkdtemp(old + "/input-");
  try {
    await buildPreviousFixture(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Minimum counts include the ungated tests in these files. A missing file,
// empty suite or silently disabled native case must fail the native job.
const suites = [
  ["bffi/test/runtime-v2", 9],
  ["bffi/test/typed-v2", 2],
  ["bffi/test/mixed-v2", 1],
  ["bffi/test/streams-v2", 1],
  ["bffi/test/classes-v2", 2],
  ["bffi/test/diagnostics", 2],
  ["bffi/test/registry-v1", 5],
  ["bffi-cli/test/inspect-v2", 5],
] as const;

export async function testNativeV2(reuse: boolean) {
  if (process.platform !== "linux") throw new Error("The native v2 check requires Linux");
  if (!reuse) await build();
  for (const dir of [...profiles.map((name) => "target/" + name), old]) {
    for (const name of ["runtime-v2", "libruntime_v2.so"]) {
      const file = Bun.file(dir + "/release/" + name);
      if (!file.size) throw new Error("Missing or empty native fixture: " + file.name);
    }
  }
  const env = {
    ...process.env,
    BFFI_V2_E2E: "1",
    BFFI_TYPED_E2E: "1",
    BFFI_MIXED_E2E: "1",
    BFFI_PUSH_E2E: "1",
    BFFI_CLASSES_E2E: "1",
    BFFI_EXTENDED_E2E: "1",
    BFFI_OLD_FIXTURE: resolve(old, "release"),
  };
  const reports = await mkdtemp("target/v2-junit-");
  try {
    for (const [suite, minimum] of suites) {
      const file = "packages/" + suite + ".test.ts";
      const report = reports + "/" + suite.split("/").pop() + ".xml";
      await Bun.$`${process.execPath} test ${file} --reporter=junit --reporter-outfile=${report}`.env(env);
      const xml = await Bun.file(report).text();
      const summary = xml.match(/<testsuites\b[^>]*>/)?.[0] ?? "";
      const tests = Number(summary.match(/\btests="(\d+)"/)?.[1]);
      if (!(tests >= minimum) || !summary.includes('skipped="0"') || !summary.includes('failures="0"'))
        throw new Error(`Expected at least ${minimum} tests and no skips in ${file}: ${summary}`);
    }
  } finally {
    await rm(reports, { recursive: true, force: true });
  }
}
