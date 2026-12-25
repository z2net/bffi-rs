// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { isAbsolute, relative } from "node:path";
import { suffix } from "bun:ffi";

export type ArtifactInput = { kind: "emitter" | "metadata" | "library" | "generated-api"; path: string };
export type ArtifactBuild = {
  profile: string;
  target?: string;
  features: string[];
  source?: string;
  flags: string[];
  lockfiles: string[];
  outputs: ArtifactInput[];
};

async function sha256(path: string) {
  const file = Bun.file(path);
  assert(await file.exists(), "Missing artifact input: " + path);
  const bytes = await file.bytes();
  assert(bytes.length > 0, "Empty artifact input: " + path);
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function relativeName(path: string) {
  assert(!isAbsolute(path), "Artifact paths must be relative to the checkout");
  const name = relative(process.cwd(), path).replaceAll("\\", "/");
  assert(name && name !== ".." && !name.startsWith("../"), "Artifact path escapes the checkout");
  return name;
}

export async function cleanCheckout() {
  if ((await Bun.$`git diff --no-ext-diff --quiet HEAD --`.quiet().nothrow()).exitCode !== 0) {
    return false;
  }
  return (await Bun.$`git ls-files --others --exclude-standard`.quiet().text()).length === 0;
}

async function identity(producerBun: string) {
  assert(await cleanCheckout(), "Artifact reuse requires an exact, clean Git checkout");
  const git = await Bun.$`git rev-parse HEAD 'HEAD^{tree}'`.quiet().text();
  const [checkoutSha, tree] = git.trim().split(/\r?\n/);
  assert(checkoutSha && tree, "Could not identify the checked-out commit and tree");
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const event = eventPath ? await Bun.file(eventPath).json() : null;
  const prHeadSha = event?.pull_request?.head?.sha ?? null;
  const rust = (await Bun.$`rustc -vV`.quiet().text()).trim();
  const host = rust.match(/^host: (\S+)/m)?.[1];
  assert(host, "Could not identify the Rust host");
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  assert(host.startsWith(arch + "-"), "Bun and Rust architectures differ");
  const cargo = (await Bun.$`cargo -V`.quiet().text()).trim();
  let libc = null;
  if (process.platform === "linux") {
    const maps = await Bun.file("/proc/self/maps").text();
    assert(maps.includes("ld-musl") || maps.includes("libc.so.6"), "Could not identify Bun libc");
    libc = maps.includes("ld-musl") ? "musl" : "glibc";
    assert.equal(host.endsWith("-musl"), libc === "musl", "Bun and Rust libc differ");
  }
  const buildVariable =
    /^(?:RUSTFLAGS|RUSTC(?:_WORKSPACE_WRAPPER|_WRAPPER)?|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_.+|CARGO_TARGET_.+)$/;
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => buildVariable.test(key)),
  );
  return {
    checkoutSha,
    tree,
    prHeadSha,
    producerBun,
    rust,
    cargo,
    host,
    libc,
    platform: process.platform,
    arch: process.arch,
    environment,
  };
}

export async function artifactManifest(builds: ArtifactBuild[], producerBun = Bun.version) {
  const checkout = await identity(producerBun);
  return {
    version: 1,
    ...checkout,
    builds: await Promise.all(
      builds.map(async (build) => ({
        profile: build.profile,
        target: build.target ?? checkout.host,
        features: build.features,
        source: build.source ?? null,
        flags: build.flags,
        lockfiles: await Promise.all(
          build.lockfiles.map(async (path) => ({ path: relativeName(path), sha256: await sha256(path) })),
        ),
        outputs: await Promise.all(
          build.outputs.map(async ({ kind, path }) => ({
            kind,
            path: relativeName(path),
            sha256: await sha256(path),
          })),
        ),
      })),
    ),
  };
}

export function assertArtifactManifest(actual: unknown, expected: unknown) {
  assert.deepEqual(actual, expected, "Artifact manifest differs from the expected checkout, build or bytes");
}

export async function verifyArtifacts(path: string, builds: ArtifactBuild[], allowBunBE = false) {
  const actual = await Bun.file(path).json();
  const be =
    allowBunBE &&
    process.platform === "linux" &&
    process.arch === "x64" &&
    /^1\.4\.[2-5]$/.test(Bun.version) &&
    actual.producerBun === "1.5.0";
  const expected = await artifactManifest(builds, be ? "1.5.0" : Bun.version);
  assert(!be || expected.libc === "glibc", "Bun x64 BE replay requires GNU artifacts");
  assertArtifactManifest(actual, expected);
}

const exe = suffix === "dll" ? ".exe" : "";

export function referenceArtifactBuilds(): ArtifactBuild[] {
  const emitter = "target/release/emit-json" + exe;
  const metadata = "crates/bffi-native/.bffi/full.api.json";
  const generated = "target/reference.gen.ts";
  const library = "target/release/" + (exe ? "" : "lib") + "bffi_native." + suffix;
  return [
    {
      profile: "release",
      features: [],
      source: "crates/bffi-native/Cargo.toml",
      flags: ["--locked", "--release", "-p", "bffi-native"],
      lockfiles: ["Cargo.lock", "bun.lock"],
      outputs: [
        { kind: "emitter", path: emitter },
        { kind: "metadata", path: metadata },
        { kind: "library", path: library },
        { kind: "generated-api", path: generated },
        { kind: "metadata", path: "crates/bffi-native/.bffi/bffi.api.json" },
        { kind: "metadata", path: "packages/native/src/bffi.api.json" },
        { kind: "generated-api", path: "packages/native/src/api.gen.ts" },
      ],
    },
  ];
}

async function buildReference() {
  await Bun.$`cargo build --locked --release -p bffi-native`;
  const builds = referenceArtifactBuilds();
  const emitter = "target/release/emit-json" + exe;
  await Bun.$`${emitter}`;
  await Bun.$`bun --no-install crates/bffi-native/.bffi/reference.ts check`;
  await Bun.$`bun run codegen crates/bffi-native/.bffi/bffi.api.json --abi 1 -o target/reference.gen.ts`;
  if (!(await cleanCheckout())) return;
  await Bun.write("target/reference-artifacts.json", JSON.stringify(await artifactManifest(builds), null, 2));
}

async function buildProfile() {
  await Bun.$`cargo build --locked --release --manifest-path scripts/profiling/fixture/Cargo.toml --target-dir target/profile`;
  const emitter = "target/profile/release/profile-fixture" + exe;
  const output = await Bun.$`${emitter}`.quiet().text();
  assert(output.trim(), "Profiling emitter returned empty metadata");
  await Bun.write("target/profile/module.json", output);
}

if (import.meta.main) {
  const mode = Bun.argv[2];
  if (mode === "reference") await buildReference();
  else if (mode === "profile") await buildProfile();
  else throw new Error("Expected reference or profile");
}
