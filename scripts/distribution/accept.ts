// SPDX-License-Identifier: MIT
// Local release rehearsal. No registry writes, remote actions or edits to examples.
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { suffix } from "bun:ffi";
import { loadConfigFile, localArtifactPath, platformTriple, tripleWithLibc } from "@z2net/bffi";
import { version } from "../../package.json";
import { verifyArtifacts, referenceArtifactBuilds } from "../artifact-manifest.ts";
import {
  checkNativeJUnit,
  checkV2Artifacts,
  v2ArtifactBuilds,
  v2ArtifactRecord,
  v2FixtureManifest,
} from "../test-native-v2.ts";

const examplesCommit = "b85cb214d787a5a5f322cfa4106092e23727870f";
const archiveHash = "d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6";
const [archive, ...flags] = Bun.argv.slice(2);
if (
  !archive ||
  new Set(flags).size !== flags.length ||
  flags.some((flag) => !["--wry", "--reuse-native"].includes(flag))
)
  throw Error("Usage: bun scripts/distribution/accept.ts examples.tar.gz [--wry] [--reuse-native]");
const reuseNative = flags.includes("--reuse-native");
const root = resolve(import.meta.dir, "../..");
const bun = process.execPath;
const gui = flags.includes("--wry") && process.platform === "win32";
const exe = process.platform === "win32" ? ".exe" : "";
// Counts from the pinned example suites, including both Wry tests.
const expected = {
  sqlite: 5,
  async: 13,
  "event-loop": 6,
  callbacks: 5,
  workers: 3,
  records: 12,
  streams: 15,
  errors: 8,
  wry: 2,
};
const jobs = Object.keys(expected);
const work = await mkdtemp(join(tmpdir(), "bffi-accept-"));
const sha = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
const bytes = (path: string) => Bun.file(path).bytes();
const results: Record<string, { status: "PASS" | "FAIL" | "NOT RUN"; detail?: string }> = Object.fromEntries(
  [
    "inputs",
    "build",
    "pack",
    "partial",
    "install",
    "inspect",
    "loaders",
    "v2-fixture",
    "v2-installed",
    "standalone",
    "workspace",
    "worker",
    ...jobs,
    "candidate",
  ].map((name) => [name, { status: "NOT RUN" }]),
);
if (!gui) {
  results.wry = { status: "NOT RUN", detail: "requires --wry on interactive Windows with WebView2" };
}
results.worker = { status: "NOT RUN", detail: "record the separate workspace Worker run for this candidate" };
type PackageEvidence = {
  intendedVersion: string;
  tarballSha256: string;
  installed?: { version: string; manifestSha256: string; path: string };
};
const report = {
  version,
  commit: examplesCommit,
  candidateCommit: "",
  examplesCommit,
  archiveHash,
  bun: Bun.version,
  platform: process.platform,
  arch: process.arch,
  tree: "",
  target: "",
  rust: "",
  rustHost: "",
  cargo: "",
  cargoLocks: { candidate: "", v2: "", examplesOriginal: "", examplesResolved: "" },
  nativeEvidence: {
    build: reuseNative ? "verified-manifest" : "from-source",
    execution: "matching-host-required",
  },
  installedPlatform: undefined as { name: string; path: string; sha256: string } | undefined,
  npm: {} as Record<string, PackageEvidence>,
  packages: {} as Record<string, string>,
  artifacts: {} as Record<string, string>,
  results,
};
let step = "inputs";
function pass(detail?: string) {
  results[step] = { status: "PASS", detail };
  console.error("PASS", step, detail ?? "");
}
function fail(e: unknown) {
  results[step] = { status: "FAIL", detail: String(e) };
  process.exitCode = 1;
}
async function run(cwd: string, ...cmd: string[]) {
  const p = Bun.spawn(cmd, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    env: {
      ...process.env,
      CARGO_TARGET_DIR: undefined,
      BFFI_WRY_E2E: step === "wry" ? "1" : undefined,
      BUN_INSTALL_CACHE_DIR: cmd[1] === "install" ? join(cwd, ".accept-cache") : join(work, "cache"),
    },
  });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  if (code !== 0) throw Error(`${step}: ${cmd[1] ?? cmd[0]} exited ${code}`);
  return out.trim();
}
const base = "@z2net/bffi-native";
const binary = (suffix === "dll" ? "" : "lib") + "bffi_native." + suffix;
const packs = new Map<string, { manifest: Record<string, unknown>; data: Uint8Array }>();
async function pack(dir: string) {
  const dest = join(work, "pack-" + packs.size);
  await mkdir(dest);
  await run(dir, bun, "pm", "pack", "--ignore-scripts", "--destination", dest);
  const manifest = await Bun.file(join(dir, "package.json")).json();
  const files = await readdir(dest);
  assert.equal(files.length, 1);
  assert(files[0]);
  const data = await bytes(join(dest, files[0]));
  assert.equal(manifest.version, version);
  assert(!packs.has(manifest.name), `duplicate packed package ${manifest.name}`);
  const tarballSha256 = sha(data);
  report.packages[manifest.name] = tarballSha256;
  report.npm[manifest.name] = { intendedVersion: version, tarballSha256 };
  packs.set(manifest.name, { manifest, data });
}

// Serve only the packed bytes. Separate projects and caches keep the failed
// optional resolution out of the clean retry's lockfile.
async function install(app: string, partial: boolean) {
  await mkdir(app);
  const native = base + "-" + report.target;
  const nativePack = packs.get(base);
  assert.equal(
    (nativePack?.manifest.optionalDependencies as Record<string, string> | undefined)?.[native],
    version,
    "native package must pin the matching optional dependency",
  );
  const served = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname.slice(1));
      const name = path.replace(/\.tgz$/, "");
      const pkg = packs.get(name);
      if (req.method !== "GET" || !pkg || (partial && name === native))
        return new Response("absent", { status: 404 });
      if (path !== name) {
        served.add(name);
        return new Response(pkg.data);
      }
      const dist = {
        tarball: new URL("/" + name + ".tgz", req.url).href,
        integrity: "sha512-" + new Bun.CryptoHasher("sha512").update(pkg.data).digest("base64"),
      };
      return Response.json({
        name,
        "dist-tags": { latest: version },
        versions: { [version]: { ...pkg.manifest, dist } },
      });
    },
  });
  try {
    const url = server.url.href;
    await Bun.write(
      join(app, "bunfig.toml"),
      `[install]\nregistry = "${url}"\n[install.scopes]\n"@z2net" = "${url}"\n`,
    );
    await Bun.write(
      join(app, "package.json"),
      JSON.stringify({
        private: true,
        dependencies: { "@z2net/bffi": version, "@z2net/bffi-cli": version, [base]: version },
      }),
    );
    await run(app, bun, "install", "--ignore-scripts", "--registry", url);
    for (const [name, pkg] of packs) {
      if (partial && name === native) continue;
      assert(served.has(name), name + " did not come from the temporary registry");
      const path = join(app, "node_modules", name, "package.json");
      const file = Bun.file(path);
      const installed = await file.json();
      for (const field of ["name", "version", "dependencies", "optionalDependencies", "integrity"]) {
        assert.deepEqual(installed[field], pkg.manifest[field], `installed ${name} differs in ${field}`);
      }
      if (!partial) {
        const evidence = report.npm[name];
        assert(evidence);
        evidence.installed = { version: installed.version, manifestSha256: sha(await file.bytes()), path };
      }
    }
  } finally {
    server.stop(true);
  }
  const actual = join(app, "node_modules", native, binary);
  if (!partial) {
    assert.equal(sha(await bytes(actual)), report.artifacts.referenceLibrary);
    return;
  }
  assert(!served.has(native), "withheld platform package was served");
  assert(!(await Bun.file(join(dirname(actual), "package.json")).exists()));
  assert(!(await Bun.file(actual).exists()));
  const lock = await bytes(join(app, "bun.lock"));
  await Bun.write(
    join(app, "missing.ts"),
    `
 import {resolvePlatformBinary} from "@z2net/bffi";
 import {strict as assert} from "node:assert";
 await assert.rejects(resolvePlatformBinary("${base}",{abi:2,binary:"bffi_native",triple:"${report.target}",from:import.meta.dir}), e=>["${native} is not installed", "optional dependencies are enabled", "retry in a clean project"].every(text=>String(e).includes(text)));
 `,
  );
  await run(work, bun, "--no-install", join(app, "missing.ts"));
  assert.deepEqual(await bytes(join(app, "bun.lock")), lock);
}

async function candidateTree() {
  await run(root, "git", "diff", "--exit-code", "--quiet");
  assert.equal(
    await run(root, "git", "ls-files", "--others", "--exclude-standard"),
    "",
    "untracked candidate files",
  );
  const head = await run(root, "git", "rev-parse", "HEAD");
  const tree = await run(root, "git", "write-tree");
  assert.equal(tree, await run(root, "git", "rev-parse", "HEAD^{tree}"), "staged changes to candidate");
  return { head, tree };
}

async function buildV2Fixture() {
  if (reuseNative) {
    await verifyArtifacts(v2ArtifactRecord, await v2ArtifactBuilds());
    return checkV2Artifacts("target/runtime-v2");
  }
  const target = join(work, "runtime-v2-target");
  await run(
    root,
    "cargo",
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    v2FixtureManifest,
    "--target-dir",
    target,
  );
  return checkV2Artifacts(target);
}

async function checkInstalledV2(app: string, fixture: Awaited<ReturnType<typeof checkV2Artifacts>>) {
  step = "v2-fixture";
  try {
    const { emitter, library } = fixture;
    const source = await run(work, emitter);
    const manifest = new TextEncoder().encode(source);
    report.artifacts.v2Emitter = sha(await bytes(emitter));
    report.artifacts.v2Library = sha(await bytes(library));
    report.artifacts.v2Manifest = sha(manifest);
    pass("matching-host fixture emitter executed");

    step = "v2-installed";
    const entry = join(app, "consumer-v2.ts");
    await Bun.write(
      entry,
      `
import { strict as assert } from "node:assert";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { loadRuntimeV2, pumpUntil } from "@z2net/bffi";

const resolved = await realpath(Bun.resolveSync("@z2net/bffi", import.meta.dir));
const installed = await realpath(join(import.meta.dir, "node_modules/@z2net/bffi/src/index.ts"));
assert.equal(resolved, installed);
const api = loadRuntimeV2(${JSON.stringify(source)}, ${JSON.stringify(library)});
const timeout = setTimeout(() => {
  throw new Error("Timed out waiting for the installed v2 consumer");
}, 30_000);
try {
  const { find, later } = api.functions;
  assert.equal(find(0n), 42);
  assert.equal(await pumpUntil(later(0n), api.pump), 42);
} finally {
  clearTimeout(timeout);
  api.dispose();
}
console.log("ok");
`,
    );
    assert.equal(await run(work, bun, "--no-install", entry), "ok");
    pass("installed @z2net/bffi: sync and native async completion");
  } catch (e) {
    fail(e);
  }
}

async function buildReferenceLibrary() {
  if (reuseNative) {
    await verifyArtifacts("target/reference-artifacts.json", referenceArtifactBuilds());
    return join(root, "target", "release", binary);
  }
  const nativeTarget = join(work, "reference-target");
  await run(
    root,
    "cargo",
    "build",
    "--locked",
    "--release",
    "-p",
    "bffi-native",
    "--target-dir",
    nativeTarget,
  );
  return join(nativeTarget, "release", binary);
}

async function check() {
  assert(archive);
  const input = await bytes(resolve(archive));
  assert.equal(sha(input), archiveHash, "unexpected examples archive");
  const verified = join(work, "examples.tar.gz");
  await Bun.write(verified, input);
  const candidate = await candidateTree();
  report.tree = candidate.tree;
  report.candidateCommit = candidate.head;
  report.cargoLocks.candidate = sha(await bytes(join(root, "Cargo.lock")));
  report.cargoLocks.v2 = sha(await bytes(join(root, dirname(v2FixtureManifest), "Cargo.lock")));
  report.cargo = await run(root, "cargo", "--version");
  report.rust = await run(root, "rustc", "-vV");
  const host = report.rust.match(/^host: (\S+)/m)?.[1];
  assert(host, "rustc did not report its host");
  report.rustHost = host;
  const triple = platformTriple();
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const musl = host === arch + "-unknown-linux-musl";
  const nativeHost =
    process.platform === "win32"
      ? arch + "-pc-windows-msvc"
      : process.platform === "darwin"
        ? arch + "-apple-darwin"
        : arch + "-unknown-linux-" + (musl ? "musl" : "gnu");
  assert.equal(host, nativeHost, "Rust host must match the native Bun platform and toolchain");
  report.target = tripleWithLibc(triple, musl ? "musl" : "glibc");
  if (process.platform === "linux") {
    const maps = await Bun.file("/proc/self/maps").text();
    assert(maps.includes("ld-musl") || maps.includes("libc.so.6"), "cannot identify Bun libc");
    assert.equal(maps.includes("ld-musl"), musl, "Bun and Rust must target the same libc");
  }
  assert(!process.env.CARGO_BUILD_TARGET, "Use the native Rust host without CARGO_BUILD_TARGET");
  pass(report.target);
  step = "build";
  const referenceLibrary = await buildReferenceLibrary();
  const libraryBytes = await bytes(referenceLibrary);
  assert(libraryBytes.length > 0, "empty reference library");
  report.artifacts.referenceLibrary = sha(libraryBytes);
  pass(report.artifacts.referenceLibrary);
  step = "pack";
  const out = join(work, "platform");
  await run(
    root,
    bun,
    "run",
    "bffi",
    "pack",
    "--abi",
    "2",
    "--profile",
    "full-1",
    "--src",
    referenceLibrary,
    "--triple",
    report.target,
    "--binary",
    "bffi_native",
    "--out",
    out,
  );
  for (const dir of ["bffi", "bffi-cli", "native"]) await pack(join(root, "packages", dir));
  await pack(join(out, "bffi-native-" + report.target));
  assert.deepEqual(
    [...packs.keys()].toSorted(),
    ["@z2net/bffi", "@z2net/bffi-cli", base, base + "-" + report.target].toSorted(),
  );
  pass();
  step = "partial";
  await install(join(work, "incomplete"), true);
  pass("missing optional package diagnosed with clean-project guidance; unchanged lock");
  step = "install";
  const app = join(work, "consumer");
  await install(app, false);
  pass("fresh cache and project");
  const cli = join(app, "node_modules/@z2net/bffi-cli/bin/bffi.ts");
  const module = join(app, "node_modules", base, "src/bffi.api.json");
  const platformName = base + "-" + report.target;
  const path = await realpath(join(app, "node_modules", platformName, binary));
  step = "inspect";
  const config = await loadConfigFile(join(root, "crates/bffi-native"));
  assert.equal(config.abi, 2);
  assert.equal(config.profile ?? "full-1", "full-1");
  assert.equal(config.version, version);
  const manifestBytes = await bytes(module);
  assert.deepEqual(manifestBytes, await bytes(join(root, "packages/native/src/bffi.api.json")));
  report.artifacts.referenceManifest = sha(manifestBytes);
  const source = new TextDecoder().decode(manifestBytes);
  const inspection = JSON.parse(
    await run(
      app,
      bun,
      "--no-install",
      cli,
      "inspect",
      module,
      "--abi",
      "2",
      "--profile",
      "full-1",
      "--json",
      "--library",
      path,
    ),
  );
  assert.equal(inspection.ok, true);
  assert.equal(inspection.verification, "probe-and-contract");
  assert.equal(inspection.probe.symbol, "bffi_contract_probe_v2");
  assert.equal(inspection.manifest.abiVersion, config.abi);
  assert.equal(inspection.manifest.profile, "full-1");
  assert.equal(inspection.manifest.module, config.module);
  assert.match(inspection.manifest.contractHash, /^sha256:[a-f0-9]{64}$/);
  pass(inspection.verification);
  step = "loaders";
  const entry = join(app, "consumer.ts");
  await Bun.write(
    entry,
    `
import { strict as assert } from "node:assert";
import { realpath } from "node:fs/promises";
import { load, manageSession, resolvePlatformBinary } from "@z2net/bffi";
import { createNative } from "@z2net/bffi-native";

async function main() {
  const sidecar = process.argv[2];
  const path = sidecar ?? await resolvePlatformBinary("${base}", {
    abi: 2,
    binary: "bffi_native",
    from: import.meta.dir,
    libc: "${musl ? "musl" : "glibc"}",
  });
  if (!sidecar) {
    assert.equal(await realpath(path), ${JSON.stringify(path)});
    const apiEntry = await realpath(join(import.meta.dir, "node_modules/@z2net/bffi/src/index.ts"));
    assert.equal(await realpath(Bun.resolveSync("@z2net/bffi", import.meta.dir)), apiEntry);
    assert.equal(await realpath(Bun.resolveSync("${base}", import.meta.dir)),
      await realpath(join(import.meta.dir, "node_modules/${base}/src/index.ts")));
    for (const owner of ["@z2net/bffi-cli/bin", "${base}/src"]) {
      const from = join(import.meta.dir, "node_modules", owner);
      assert.equal(await realpath(Bun.resolveSync("@z2net/bffi", from)), apiEntry);
    }
  }
  for (const open of [
    () => createNative(sidecar ?? ${musl ? "path" : "undefined"}),
    () => load(${JSON.stringify(source)}, path, { abi: 2, profile: "full-1" }),
  ]) {
    const api = await open();
    try {
      assert.equal(api.contract.profile, "full-1");
      assert.equal(api.contract.contractHash, ${JSON.stringify(inspection.manifest.contractHash)});
      assert.equal(api.add(20, 22), 42);
      assert.equal(api.version(), "${version}");
    } finally {
      assert.equal(await manageSession(api).close({ pump: api.pump, timeoutMs: 1000 }), "closed");
    }
  }
  console.log(sidecar ? "ok" : await realpath(path));
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
  );
  const resolvedPlatform = await run(work, bun, "--no-install", entry);
  assert.equal(resolvedPlatform, path);
  report.installedPlatform = { name: platformName, path: resolvedPlatform, sha256: sha(await bytes(path)) };
  assert.equal(report.installedPlatform.sha256, report.artifacts.referenceLibrary);
  pass("matching-host calls through installed generic and generated loaders");
  step = "v2-fixture";
  try {
    await checkInstalledV2(app, await buildV2Fixture());
  } catch (e) {
    fail(e);
  }
  step = "standalone";
  try {
    const moved = join(work, "relocated");
    await mkdir(moved);
    const file = "candidate" + exe;
    await run(app, bun, "build", "--compile", "--bytecode", entry, "--outfile", file);
    const sidecar = join(moved, binary);
    const standalone = join(moved, file);
    await Bun.write(sidecar, Bun.file(path));
    await rename(join(app, file), standalone);
    report.artifacts.sidecar = sha(await bytes(sidecar));
    assert.equal(report.artifacts.sidecar, report.artifacts.referenceLibrary);
    report.artifacts.standalone = sha(await bytes(standalone));
    assert.equal(await run(work, standalone, sidecar), "ok");
    pass("relocated sidecar");
  } catch (e) {
    fail(e);
  }
  step = "workspace";
  const src = join(app, "examples");
  await mkdir(src);
  await run(src, "tar", "-xzf", verified, "--strip-components=1");
  report.cargoLocks.examplesOriginal = sha(await bytes(join(src, "Cargo.lock")));
  const manifest = join(src, "Cargo.toml");
  const original = await Bun.file(manifest).text();
  assert(original.includes('"wry",'), "missing Wry workspace member");
  const members = gui ? original : original.replace(/^\s*"wry",/m, "");
  await Bun.write(
    manifest,
    members + "\n[patch.crates-io]\nbffi = { path = " + JSON.stringify(join(root, "crates/bffi")) + " }\n",
  );
  // Keep the historical tests and their ABI, but resolve the candidate Rust crates.
  for (const name of jobs) {
    if (name === "wry" && !gui) continue;
    const directory = join(src, name);
    const cargo = join(directory, "Cargo.toml");
    const content = await Bun.file(cargo).text();
    const pin = /^(bffi\s*=\s*(?:\{\s*version\s*=\s*)?)"[^"]+"/m;
    assert(pin.test(content), "Missing bffi dependency in " + name);
    await Bun.write(
      cargo,
      content.replace(pin, (_old, prefix: string) => prefix + '"=' + version + '"'),
    );
    const file = join(directory, ".bffi/bffi.json");
    const legacy = await Bun.file(file).json();
    assert.equal(legacy.profile, undefined, "Unexpected profile in pinned example " + name);
    await Bun.write(file, JSON.stringify({ ...legacy, abi: 1 }, null, 2) + "\n");
  }
  await run(src, "cargo", "update", "-p", "bffi", "--quiet");
  const lock = await bytes(join(src, "Cargo.lock"));
  report.cargoLocks.examplesResolved = sha(lock);
  const graph = JSON.parse(
    await run(src, "cargo", "metadata", "--locked", "--format-version", "1", "--filter-platform", host),
  );
  for (const name of ["bffi", "bffi-macros"]) {
    const matches = graph.packages.filter((p: { name: string }) => p.name === name);
    assert.equal(matches.length, 1, "Expected one resolved Cargo package for " + name);
    assert.equal(matches[0].version, version, "Unexpected Cargo version for " + name);
    assert.equal(
      await realpath(matches[0].manifest_path),
      await realpath(join(root, "crates", name, "Cargo.toml")),
    );
  }
  // The examples all resolve ../../target from their own crate root.
  const target = join(app, "target");
  await run(src, "cargo", "build", "--locked", "--release", "--workspace", "--target-dir", target);
  assert.deepEqual(await bytes(join(src, "Cargo.lock")), lock, "downstream build changed Cargo.lock");
  pass(report.cargoLocks.examplesResolved);
  for (const [name, minimum] of Object.entries(expected)) {
    if (name === "wry" && !gui) continue;
    step = name;
    try {
      const example = join(src, name);
      assert.equal(
        await realpath(Bun.resolveSync("@z2net/bffi", example)),
        await realpath(join(app, "node_modules/@z2net/bffi/src/index.ts")),
      );
      const dir = join(example, ".bffi");
      const emitter = join(target, "release", "emit-json-" + name + exe);
      const library = localArtifactPath(await loadConfigFile(example), example);
      assert.equal(
        dirname(resolve(library)),
        join(target, "release"),
        "example must use the rehearsal target",
      );
      assert(Bun.file(library).size > 0, "missing or empty example library");
      report.artifacts[name + "Emitter"] = sha(await bytes(emitter));
      await run(src, emitter);
      await run(
        src,
        bun,
        "--no-install",
        cli,
        "codegen",
        join(dir, "bffi.api.json"),
        "--abi",
        "1",
        "-o",
        join(dir, "api.gen.ts"),
      );
      const xml = join(src, name + ".xml");
      await run(
        src,
        bun,
        "--no-install",
        "test",
        "./" + name + "/test/" + name + ".test.ts",
        "--reporter=junit",
        "--reporter-outfile=" + xml,
      );
      assert.deepEqual(
        await bytes(join(src, "Cargo.lock")),
        lock,
        "example modified the resolved Cargo lock",
      );
      const count = await checkNativeJUnit(xml, name, minimum);
      assert.equal(count, minimum, `Unexpected test count for ${name}`);
      report.artifacts[name + "Library"] = sha(await bytes(library));
      pass(count + " tests");
    } catch (e) {
      fail(e);
    }
  }
}
try {
  await check();
} catch (e) {
  fail(e);
} finally {
  if (report.tree) {
    step = "candidate";
    try {
      assert.deepEqual(
        await candidateTree(),
        { head: report.candidateCommit, tree: report.tree },
        "candidate commit or tree changed during acceptance",
      );
      assert.equal(sha(await bytes(join(root, "Cargo.lock"))), report.cargoLocks.candidate);
      assert.equal(
        sha(await bytes(join(root, dirname(v2FixtureManifest), "Cargo.lock"))),
        report.cargoLocks.v2,
      );
      pass(report.tree);
    } catch (e) {
      fail(e);
    }
  }
  console.info(JSON.stringify(report, null, 2));
  await rm(work, { recursive: true, force: true });
}
