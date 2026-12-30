// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { platformTriple } from "@z2net/bffi";
import { version } from "../../package.json";
import { checkStagedConsumer } from "./staged-consumer.ts";
import { checkPublishedExamples } from "./published-examples.ts";
import { base, bun, loadTarballs, packages, root, serveTarballs, sha } from "./staged-npm.ts";
import type { StagedConsumerContext, StagedPlatformReport } from "./staged-types.ts";

export type { StagedConsumerContext, StagedPlatformReport };

type Run = (cwd: string, ...args: string[]) => Promise<string>;

const reference = join(root, "crates/bffi-native/.bffi");
const npmRegistry = "https://registry.npmjs.org/";

async function checkPublishedSources(app: string) {
  for (const [dir, name] of Object.entries(packages)) {
    const source = join(root, dir);
    const files = [...new Bun.Glob("src/**/*").scanSync({ cwd: source, onlyFiles: true })];
    if (name.endsWith("-cli")) files.push("bin/bffi.ts");
    assert(files.length > 0, "Package source files missing");
    for (const file of files) {
      assert.deepEqual(
        await Bun.file(join(app, "node_modules", name, file)).bytes(),
        await Bun.file(join(source, file)).bytes(),
        name + "/" + file + " differs from the candidate checkout",
      );
    }
  }
}

async function runtime(triple: string, work: string, run: Run): Promise<NonNullable<StagedPlatformReport["host"]>> {
  const musl = triple.endsWith("-musl");
  const actual = platformTriple();
  assert.equal(actual, musl ? triple.replace(/-musl$/, "-gnu") : triple,
    "Bun architecture and OS must match the platform package");
  let libc: string | null = null;
  if (process.platform === "linux") {
    const maps = await Bun.file("/proc/self/maps").text();
    const hasMusl = maps.includes("ld-musl");
    const hasGlibc = maps.includes("libc.so.6");
    assert(musl ? hasMusl && !hasGlibc : hasGlibc && !hasMusl, "Unexpected libc mapped into Bun");
    libc = musl ? "musl" : "glibc";
  }
  if (process.platform === "win32") {
    assert.equal(process.env.PROCESSOR_ARCHITEW6432 ?? process.env.PROCESSOR_ARCHITECTURE,
      process.arch === "arm64" ? "ARM64" : "AMD64", "Windows OS and Bun architecture must agree");
  }
  if (process.platform === "darwin") {
    const native = await run(work, "sysctl", "-i", "-n", "hw.optional.arm64");
    assert.equal(native === "1", process.arch === "arm64", "macOS requires the native CPU architecture");
  }
  const rust = await run(work, "rustc", "-Vv");
  if (musl) assert.match(rust, new RegExp("^host: " + (process.arch === "arm64" ? "aarch64" : "x86_64") + "-unknown-linux-musl$", "m"));
  return { os: process.platform, cpu: process.arch, libc, bun: Bun.version, rust };
}

function checkBinary(bytes: Uint8Array, triple: string) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const arm = triple.includes("arm64") || triple.includes("aarch64");
  if (triple.startsWith("linux-")) {
    assert.equal(data.getUint32(0), 0x7f454c46, "Expected ELF");
    assert.equal(data.getUint16(4), 0x0201, "Expected 64-bit little-endian ELF");
    assert.equal(data.getUint16(18, true), arm ? 183 : 62, "Wrong ELF CPU");
  } else if (triple.startsWith("win32-")) {
    assert.equal(data.getUint16(0), 0x4d5a, "Expected DOS/PE");
    const pe = data.getUint32(0x3c, true);
    assert.equal(data.getUint32(pe), 0x50450000, "Expected PE");
    assert.equal(data.getUint16(pe + 4, true), arm ? 0xaa64 : 0x8664, "Wrong PE CPU");
  } else {
    assert.equal(data.getUint32(0, true), 0xfeedfacf, "Expected thin 64-bit Mach-O");
    assert.equal(data.getUint32(4, true), arm ? 0x0100000c : 0x01000007, "Wrong Mach-O CPU");
  }
}

async function install(work: string, registry: string, names: string[], run: Run, stage: boolean) {
  await Bun.write(join(work, "bunfig.toml"),
    `[install]\n${stage ? 'auto = "disable"\n' : ""}registry = "${registry}"\n[install.scopes]\n"@z2net" = "${registry}"\n`);
  await Bun.write(join(work, "package.json"), JSON.stringify({
    private: true,
    dependencies: Object.fromEntries((stage ? names : Object.values(packages)).map((name) => [name, version])),
  }));
  await run(work, bun, "install", "--ignore-scripts", "--registry", registry);
  for (const name of names) {
    const directory = join(work, "node_modules", name);
    assert.equal(await realpath(directory), join(await realpath(work), "node_modules", name),
      "Package must be installed outside the workspace: " + name);
    const manifest = await Bun.file(join(directory, "package.json")).json();
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
  }
  await checkPublishedSources(work);
}

async function checkResolutions(work: string, names: string[], binary: string, run: Run) {
  const probe = join(work, "resolve-packages.ts");
  await Bun.write(probe, `
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
for (const name of ${JSON.stringify(names)}) {
  const directory = join(import.meta.dir, "node_modules", name);
  const specifier = name === "@z2net/bffi-cli" ? name + "/bin/bffi.ts" : name;
  const path = fileURLToPath(import.meta.resolve(specifier));
  const rel = relative(directory, path);
  assert(rel && !rel.startsWith("..") && !isAbsolute(rel), name + " resolves outside its install");
}
const platform = ${JSON.stringify(names.at(-1))};
const resolved = await import(platform);
assert.equal(resolve(resolved.default.path), join(dirname(fileURLToPath(import.meta.resolve(platform))), ${JSON.stringify(binary)}));
`);
  await run(work, bun, "--no-install", probe);
}

async function stableConsumer(context: StagedConsumerContext, run: Run) {
  assert.equal(context.mode, "published");
  const { work, installed, sha: checkoutSha, report } = context;
  const cli = join(work, "node_modules/@z2net/bffi-cli/bin/bffi.ts");
  const schema = join(work, "node_modules", base, "src/bffi.api.json");
  report.checks.load = { status: "FAIL" };
  const result = JSON.parse(await run(work, bun, "--no-install", cli, "inspect",
    schema, "--abi", "2", "--json", "--library", installed));
  assert.equal(result.ok, true);
  assert.equal(result.verification, "probe-and-contract");
  assert.equal(result.probe.symbol, "bffi_contract_probe_v2");
  assert.equal(result.manifest.abiVersion, 2);
  assert.equal(result.manifest.profile, "full-1");
  assert.deepEqual(result.manifest, await Bun.file(schema).json());
  const hash = result.manifest.contractHash;
  assert.match(hash, /^sha256:[a-f0-9]{64}$/);
  report.checks.load = { status: "PASS", detail: "probe-and-contract full-1 " + hash };

  report.checks.execute = { status: "FAIL" };
  const consumer = join(work, "consumer.ts");
  await Bun.write(consumer, `
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { load, manageSession, resolvePlatformBinary } from "@z2net/bffi";
import { createNative } from "@z2net/bffi-native";

const [schema, installed, version, hash] = Bun.argv.slice(2);
assert(schema && installed && version && hash);
const source = await Bun.file(schema).text();
const resolved = await resolvePlatformBinary("@z2net/bffi-native", {
  abi: 2, binary: "bffi_native", from: import.meta.dir,
});
assert.equal(await realpath(resolved), await realpath(installed));

for (const open of [() => createNative(), () => load(source, installed, { abi: 2 })]) {
  const api = await open();
  try {
    assert.equal(api.contract.profile, "full-1");
    assert.equal(api.contract.contractHash, hash);
    assert(typeof api.add === "function" && typeof api.version === "function");
    assert.equal(api.add(20, 22), 42);
    assert.equal(api.version(), version);
  } finally {
    assert.equal(await manageSession(api).close({ pump: api.pump, timeoutMs: 1000 }), "closed");
  }
}
console.log("ok");
`);
  assert.equal(await run(work, bun, "--no-install", consumer, schema, installed, version, hash), "ok");
  report.checks.execute = { status: "PASS", detail: "createNative and load, add/version and acknowledged close" };

  report.checks.downstream = { status: "FAIL" };
  const detail = await checkPublishedExamples(work, run, checkoutSha, cli, version);
  report.checks.downstream = { status: "PASS", detail };
}

async function useConsumer(context: StagedConsumerContext, run: Run) {
  if (context.mode === "published") {
    await stableConsumer(context, run);
    return;
  }
  await checkStagedConsumer(context);
  for (const check of ["load", "execute", "downstream"]) {
    assert.equal(context.report.checks[check]?.status, "PASS", "RC consumer did not pass " + check);
  }
}

const [route, triple, binary, payloadArg, commonArg, evidenceArg] = Bun.argv.slice(2);
assert((route === "stage-local" || route === "published") && triple && binary && payloadArg);
assert(basename(binary) === binary);
assert(route !== "published" || /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(version),
  "Published checks require a stable version");
const payload = resolve(payloadArg);
const work = await mkdtemp(join(tmpdir(), "bffi-platform-"));
const report: StagedPlatformReport = {
  packageVersion: version,
  triple,
  mode: route,
  checkoutSha: "",
  tree: "",
  artifacts: {},
  checks: Object.fromEntries(
    ["build", "pack", "install", "load", "execute", "downstream"].map((name) => [name, { status: "NOT RUN" }]),
  ),
};
let step = "build";
const pass = (detail?: string) => { report.checks[step] = { status: "PASS", detail }; };
const run: Run = async (cwd, ...args) => {
  const child = Bun.spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(work, "cache"), CARGO_TARGET_DIR: undefined },
  });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(code, 0, step + " failed: " + args[0]);
  return out.trim();
};
let local: ReturnType<typeof serveTarballs> | undefined;

try {
  report.checkoutSha = await run(root, "git", "rev-parse", "HEAD");
  report.tree = await run(root, "git", "rev-parse", "HEAD^{tree}");
  assert.equal(report.checkoutSha, process.env.GITHUB_SHA);
  const platform = base + "-" + triple;
  const library = await Bun.file(join(payload, binary)).bytes();
  assert(library.length > 0, "Missing built platform binary");
  report.artifacts.library = sha(library);
  if (route === "stage-local") checkBinary(library, triple);
  pass();

  const names = [...Object.values(packages), platform];
  if (route === "stage-local") {
    step = "pack";
    assert(commonArg && evidenceArg, "Stage-local requires paths to common tarballs and platform evidence");
    const evidence = resolve(evidenceArg);
    report.evidence = evidence;
    const sources = new Map<string, string>(Object.entries(packages).map(([dir, name]) => [name, join(root, dir)]));
    sources.set(platform, payload);
    const { packed, hashes } = await loadTarballs([resolve(commonArg), evidence], sources, report.checkoutSha, report.tree);
    Object.assign(report.artifacts, hashes);
    local = serveTarballs(packed, version);
    await mkdir(join(evidence, "reference"), { recursive: true });
    await Bun.write(join(evidence, "reference", binary), library);
    for (const file of ["bffi.api.json", "bffi.json", "api.gen.ts"]) {
      const source = file === "bffi.json" ? reference : join(root, "packages/native/src");
      const bytes = await Bun.file(join(source, file)).bytes();
      assert(bytes.byteLength > 0, "Missing reference " + file);
      await Bun.write(join(evidence, "reference", file), bytes);
      report.artifacts[file] = sha(bytes);
    }
    const cli = await Bun.file(join(root, "packages/bffi-cli/bin/bffi.ts")).bytes();
    await Bun.write(join(evidence, "bffi.ts"), cli);
    report.artifacts["bffi.ts"] = sha(cli);
    pass("three retained common tarballs and one retained platform tarball");
  }

  if (route === "published" && triple.endsWith("-musl")) {
    for (const name of ["install", "load", "execute"]) {
      report.checks[name] = { status: "NOT RUN", detail: "Requires native musl Bun and Rust; this row builds on GNU" };
    }
  } else {
    step = "install";
    if (route === "stage-local") {
      report.host = await runtime(triple, work, run);
    } else {
      assert.equal(platformTriple(), triple, "Bun architecture and OS must match the platform package");
      if (process.platform === "linux") {
        const maps = await Bun.file("/proc/self/maps").text();
        assert(maps.includes("libc.so.6") && !maps.includes("ld-musl"), "GNU package requires glibc Bun");
      }
    }
    const registry = local?.server.url.href ?? npmRegistry;
    await install(work, registry, names, run, route === "stage-local");
    if (local) {
      const evidence = report.evidence;
      assert(route === "stage-local" && evidenceArg && evidence === resolve(evidenceArg),
        "Missing or mismatched stage-local evidence directory");
      const requested = [...local.requested].toSorted();
      assert.deepEqual(requested, names.toSorted());
      await checkResolutions(work, names, binary, run);
      const lock = await Bun.file(join(work, "bun.lock")).bytes();
      await Bun.write(join(evidence, "consumer.bun.lock"), lock);
      await Bun.write(join(evidence, "npm-requests.json"), JSON.stringify(requested) + "\n");
      report.artifacts["consumer.bun.lock"] = sha(lock);
      for (const file of ["bffi.api.json", "api.gen.ts"]) {
        const shipped = join(work, "node_modules", base, "src", file);
        assert.equal(sha(await Bun.file(shipped).bytes()), report.artifacts[file]);
      }
    }
    const installed = join(work, "node_modules", platform, binary);
    assert.equal(sha(await Bun.file(installed).bytes()), report.artifacts.library);
    if (route === "stage-local") {
      const manifest = await Bun.file(join(dirname(installed), "package.json")).json();
      assert.equal(manifest.integrity, "sha256-" + report.artifacts.library);
    }
    pass("exact installed versions, sources and platform bytes");

    step = "load";
    await useConsumer({ mode: route, work, triple, version, sha: report.checkoutSha, installed, registry, report }, run);
  }
} catch (error) {
  const failed = Object.entries(report.checks).find(([, check]) => check.status === "FAIL")?.[0];
  const current = failed ?? (report.checks[step]?.status === "PASS" ? "downstream" : step);
  report.checks[current] = { status: "FAIL", detail: String(error) };
  process.stderr.write(String(error) + "\n");
  process.exitCode = 1;
} finally {
  local?.server.stop(true);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  await rm(work, { recursive: true, force: true });
}
