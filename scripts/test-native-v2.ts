// Native host fixtures. Keep each feature's emitter next to its matching cdylib.
import { strict as assert } from "node:assert";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { suffix } from "bun:ffi";
import { artifactManifest, cleanCheckout, verifyArtifacts, type ArtifactBuild } from "./artifact-manifest.ts";

const fixture = "packages/bffi/test/testdata/runtime-v2";
export const v2FixtureManifest = fixture + "/Cargo.toml";
const old = "target/runtime-v2-before-registry";
const profiles = ["runtime-v2", "typed", "mixed", "push", "classes", "extended"];
export const v2ArtifactRecord = "target/v2-artifacts.json";

export async function checkV2Artifacts(target: string) {
  const windows = suffix === "dll";
  const artifacts = {
    emitter: join(target, "release", windows ? "runtime-v2.exe" : "runtime-v2"),
    library: join(target, "release", (windows ? "" : "lib") + "runtime_v2." + suffix),
  };
  for (const path of Object.values(artifacts)) {
    const file = Bun.file(path);
    if (!(await file.exists()) || file.size === 0)
      throw new Error("Missing or empty native fixture: " + path);
  }
  return artifacts;
}

export type FilteredNativeTests = { selected: readonly string[]; excluded: readonly string[] };

export function validateNativeJUnit(
  xml: string,
  suite: string,
  minimum: number,
  filter?: FilteredNativeTests,
) {
  const summary = xml.match(/<testsuites\b[^>]*>/)?.[0] ?? "";
  const count = Number(summary.match(/\btests="(\d+)"/)?.[1]);
  const skipped = Number(summary.match(/\bskipped="(\d+)"/)?.[1]);
  const errors = summary.match(/\berrors="([^"]+)"/)?.[1];
  assert(
    count - skipped >= minimum &&
      skipped === (filter?.excluded.length ?? 0) &&
      summary.includes('failures="0"') &&
      (errors === undefined || errors === "0"),
    `Expected at least ${minimum} executed tests and only planned filters in ${suite}: ${summary}`,
  );
  if (filter) {
    const selected: string[] = [];
    const excluded: string[] = [];
    for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const name = match[1]?.match(/(?:^|\s)name="([^"]*)"/)?.[1] ?? "";
      const body = match[2] ?? "";
      assert(!/<(?:failure|error)\b/.test(body), `Failed test ${name} in ${suite}`);
      if (/<skipped\b/.test(body)) excluded.push(name);
      else selected.push(name);
    }
    assert.deepEqual(selected.toSorted(), filter.selected.toSorted(), `Wrong executed tests in ${suite}`);
    assert.equal(count, filter.selected.length + filter.excluded.length, `Wrong test count in ${suite}`);
    // Bun can account for filtered cases in the summary without writing a row.
    assert.equal(new Set(excluded).size, excluded.length, `Duplicate skipped tests in ${suite}`);
    assert(
      excluded.every((name) => filter.excluded.includes(name)),
      `Unexpected skipped tests in ${suite}`,
    );
  }
  return count - skipped;
}

export async function checkNativeJUnit(
  report: string,
  suite: string,
  minimum: number,
  filter?: FilteredNativeTests,
) {
  return validateNativeJUnit(await Bun.file(report).text(), suite, minimum, filter);
}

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
    await Bun.$`cargo build --locked --release --manifest-path ${v2FixtureManifest} --target-dir target/${profile} ${flags}`;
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

export async function v2ArtifactBuilds(emitMetadata = false): Promise<ArtifactBuild[]> {
  const builds: ArtifactBuild[] = [];
  const dirs = [...profiles.map((name) => "target/" + name), old];
  for (const dir of dirs) {
    const { emitter, library } = await checkV2Artifacts(dir);
    const metadata = join(dir, "release", "ci-module.json");
    if (emitMetadata) {
      const output = await Bun.$`${emitter}`.quiet().text();
      assert(output.trim(), "Native v2 emitter returned empty metadata: " + emitter);
      await Bun.write(metadata, output);
    }
    const profile = dir.slice("target/".length);
    const features = profile === "runtime-v2" || dir === old ? [] : [profile];
    builds.push({
      profile: "release",
      features,
      source: dir === old ? v2FixtureManifest + "#wave10-verified-source" : v2FixtureManifest,
      flags: [
        "--locked",
        "--release",
        "--target-dir",
        dir,
        ...(features.length ? ["--features", profile] : []),
      ],
      lockfiles: [fixture + "/Cargo.lock", "Cargo.lock", "bun.lock"],
      outputs: [
        { kind: "emitter", path: emitter },
        { kind: "metadata", path: metadata },
        { kind: "library", path: library },
      ],
    });
  }
  return builds;
}

export async function testNativeV2(reuse: boolean) {
  assert(!process.env.CARGO_BUILD_TARGET, "Native v2 profiles require the host Cargo target");
  if (!reuse) {
    await rm(v2ArtifactRecord, { force: true });
    await build();
  }
  const builds = await v2ArtifactBuilds(!reuse);
  if (reuse) {
    await verifyArtifacts(v2ArtifactRecord, builds, true);
  } else if (process.env.GITHUB_ACTIONS === "true" || (await cleanCheckout())) {
    await Bun.write(v2ArtifactRecord, JSON.stringify(await artifactManifest(builds), null, 2));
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
      await checkNativeJUnit(report, file, minimum);
    }
  } finally {
    await rm(reports, { recursive: true, force: true });
  }
}
