// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { StagedConsumerContext } from "./staged-types.ts";
import { base, bun, root, sha } from "./staged-npm.ts";
import { checkStagedExamples } from "./published-examples.ts";

type Run = (cwd: string, ...args: string[]) => Promise<string>;

const installedConsumer = `
import assert from "node:assert/strict";
import { dlopen, ptr } from "bun:ffi";
import { bffi, load, manageSession, parseFullContract, resolvePlatformBinary } from "@z2net/bffi";
import { createNative } from "@z2net/bffi-native";
import { load as generatedLoad } from "./cli.gen.ts";
import { load as shippedLoad, type Api } from "./node_modules/@z2net/bffi-native/src/api.gen.ts";
import { realpath, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const [path, config, version, triple] = Bun.argv.slice(2);
assert(path && config && version && triple);
const source = await Bun.file("./node_modules/@z2net/bffi-native/src/bffi.api.json").text();
const platform = "@z2net/bffi-native-" + triple;
assert.equal(await realpath(path), await realpath((await import(platform)).default.path));
assert.equal(await realpath(await resolvePlatformBinary("@z2net/bffi-native", {
  abi: 2, binary: "bffi_native", from: import.meta.dir,
})), await realpath(path));

const descriptor = parseFullContract(source);
const probeImage = dlopen(path, {
  bffi_contract_probe_v2: { args: ["ptr", "u32"], returns: "u32" },
});
const probe = new Uint8Array(64);
try {
  assert.equal(probeImage.symbols.bffi_contract_probe_v2(ptr(probe), probe.length), 0);
} finally {
  probeImage.close();
}
assert.equal(new TextDecoder().decode(probe.subarray(0, 4)), "BFF2");
const probeData = new DataView(probe.buffer);
assert.equal(probeData.getUint32(4, true), 2);
assert.equal(probeData.getBigUint64(24, true), descriptor.mask);
assert.equal("sha256:" + Buffer.from(probe.subarray(32)).toString("hex"), descriptor.contract.contractHash);
const cases = [];
for (const [name, open] of [
  ["automatic-platform", () => createNative()],
  ["generic", () => load(source, path)],
  ["installed-generated", () => shippedLoad(path)],
  ["cli-generated", () => generatedLoad(path)],
  ["build-free-pipeline", () => bffi<Api>({config, skipBuild:true, libraryPath:path, trust:"explicit"})],
]) {
  const api = await open();
  try {
    assert.equal(api.contract.profile, "full-1");
    assert.equal(api.add(20, 22), 42);
    assert.equal(api.shout("Bun"), "HELLO Bun!");
    assert.equal(api.version(), version);
    const received = [];
    const handler = api.callbacks.bind("handler", message => { received.push(message); return "pong"; });
    try {
      assert.equal(api.roundtrip(handler), "pong");
      assert.deepEqual(received, ["ping"]);
    } finally {
      handler.revoke();
    }
    assert.throws(() => api.roundtrip(handler));
    assert.deepEqual(received, ["ping"]);
  } finally {
    assert.equal(await manageSession(api).close({ pump: api.pump, timeoutMs: 1000 }), "closed");
  }
  cases.push(name);
}

// Change the expected checksum in an isolated install and retain the exact binary.
const manifest = fileURLToPath(new URL("./package.json", import.meta.resolve(platform)));
const original = await Bun.file(manifest).text();
const bad = JSON.parse(original);
bad.integrity = "sha256-" + "0".repeat(64);
try {
  await writeFile(manifest, JSON.stringify(bad));
  await assert.rejects(() => createNative(), /integrity|sha256|digest/i);
} finally {
  await writeFile(manifest, original);
}
cases.push("integrity-mismatch");
console.log(JSON.stringify({ cases, skipped: [], profile: "full-1", version, triple, probe: Buffer.from(probe).toString("hex") }));
`;

async function checkSource(
  context: StagedConsumerContext,
  run: Run,
  retain: (name: string, bytes: string | Uint8Array) => Promise<void>,
  cli: string,
  mirror: string,
) {
  const { work, version, sha: checkoutSha, report } = context;
  const pack = await Bun.file(join(mirror, "pack.json")).json();
  assert.equal(pack.version, version);
  assert.equal(pack.sha, checkoutSha);
  assert.equal(pack.tree, report.tree);
  assert.deepEqual(pack.packages.map((item: { name: string }) => item.name).toSorted(), ["bffi", "bffi-macros"]);
  for (const { name, cksum } of pack.packages) {
    const archive = name + "-" + version + ".crate";
    assert.equal(sha(await Bun.file(join(mirror, archive)).bytes()), cksum);
    assert.equal(sha(await Bun.file(join(mirror, "mirror/archives", archive)).bytes()), cksum);
    report.artifacts[archive] = cksum;
  }
  const python = process.platform === "win32" ? "python" : "python3";
  const script = join(root, ".github/scripts/staged_cargo.py");
  const project = join(work, "source");
  await mkdir(project);
  await run(project, bun, "--no-install", cli, "init", "--module", "staged");
  const config = await Bun.file(join(project, ".bffi/bffi.json")).json();
  assert.equal(config.abi, 2);
  assert.equal(config.version, version);
  const manifest = join(project, config.crate.dir, "Cargo.toml");
  assert.match(await Bun.file(manifest).text(), new RegExp('^bffi = "' + ("=" + version).replaceAll(".", "\\.") + '"$', "m"));
  const out = join(project, "source-consumer.ts");
  await Bun.write(out, `
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { bffi, manageSession } from "@z2net/bffi";
import { bffiPlugin } from "@z2net/bffi/plugin";
import type { Api } from "./.bffi/api.gen.ts";
const config = ${JSON.stringify(config)};
const api = await bffi<Api>({skipBuild:true});
try { assert.equal(api.hello(), "hello from bffi"); }
finally { assert.equal(await manageSession(api).close({pump:api.pump,timeoutMs:1000}), "closed"); }
await Bun.write("plugin-entry.ts", \x60
import assert from "node:assert/strict";
import { manageSession } from "@z2net/bffi";
import { open } from "bffi:local";
const api = open();
try { assert.equal(api.hello(), "hello from bffi"); }
finally { assert.equal(await manageSession(api).close({pump:api.pump,timeoutMs:1000}), "closed"); }
\x60);
const result = await Bun.build({
  entrypoints: ["./plugin-entry.ts"], outdir: "./bundle", target: "bun",
  plugins: [bffiPlugin({trust:"explicit", crateDir: resolve(import.meta.dir, config.crate.dir), name: config.crate.name,
    binary: config.crate.binary, emitJsonBin: config.crate.emitJsonBin})],
});
assert(result.success);
const child = Bun.spawn([process.execPath, "--no-install", "./bundle/plugin-entry.js"], {stderr:"inherit"});
assert.equal(await child.exited, 0);
`);
  const inner = join(project, "locked-build.ts");
  await Bun.write(inner, `
import assert from "node:assert/strict";
const run = async (...args) => {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "inherit" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(code, 0, args.join(" "));
  return out;
};
const manifest = ${JSON.stringify(manifest)};
const lockPath = ${JSON.stringify(join(dirname(manifest), "Cargo.lock"))};
await run("cargo", "generate-lockfile", "--manifest-path", manifest);
const lock = await Bun.file(lockPath).text();
const graph = JSON.parse(await run("cargo", "metadata", "--locked", "--format-version", "1", "--manifest-path", manifest));
const ids = graph.packages.filter(pkg => ["bffi","bffi-macros"].includes(pkg.name));
assert.deepEqual(ids.map(pkg => pkg.name).sort(), ["bffi","bffi-macros"]);
for (const pkg of ids) {
  assert.equal(pkg.version, ${JSON.stringify(version)});
  assert.match(pkg.source, /^registry[+]/);
  const vcs = await Bun.file(new URL("./.cargo_vcs_info.json", Bun.pathToFileURL(pkg.manifest_path))).json();
  assert.equal(vcs.git.sha1, ${JSON.stringify(checkoutSha)});
  assert(!vcs.git.dirty);
}
await run(process.execPath, "--no-install", ${JSON.stringify(cli)}, "build");
await run(process.execPath, "--no-install", ${JSON.stringify(out)});
assert.equal(await Bun.file(lockPath).text(), lock);
await Bun.write("source-metadata.json", JSON.stringify(graph));
`);
  const provenance = JSON.parse(await run(project, python, script, "run", mirror, bun, "--no-install", inner));
  assert.equal(provenance.mode, "stage-local");
  for (const name of ["bffi", "bffi-macros"]) {
    assert(provenance.cargoRequests.includes("/archives/" + name + "-" + version + ".crate"));
  }
  await retain("source-requests.json", JSON.stringify(provenance, null, 2));
  await retain("source-metadata.json", await Bun.file(join(project, "source-metadata.json")).bytes());
  await retain("source.Cargo.lock", await Bun.file(join(dirname(manifest), "Cargo.lock")).bytes());
}

export async function checkStagedConsumer(context: StagedConsumerContext): Promise<void> {
  const { mode, work, installed, report, registry, version, triple, sha: checkoutSha } = context;
  assert.equal(mode, "stage-local");
  assert.equal(report.mode, mode);
  const origin = new URL(registry);
  assert.equal(origin.protocol, "http:");
  assert.equal(origin.hostname, "127.0.0.1");
  assert.equal(report.packageVersion, version);
  assert.equal(report.checkoutSha, checkoutSha);
  assert(report.evidence);
  const evidence = report.evidence;
  const actualWork = await realpath(work);
  const actualRoot = await realpath(root);
  assert(actualWork !== actualRoot && !actualWork.startsWith(actualRoot + "/") && !actualWork.startsWith(actualRoot + "\\"));
  const retain = async (name: string, bytes: string | Uint8Array) => {
    await Bun.write(join(evidence, name), bytes);
    report.artifacts[name] = sha(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
  };
  let sequence = 0;
  const run: Run = async (cwd, ...args) => {
    const child = Bun.spawn(args, {
      cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(work, "cache"), CARGO_TARGET_DIR: undefined },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    await retain("consumer-" + (++sequence) + ".log", JSON.stringify({ cwd, args, code, stdout, stderr }, null, 2));
    assert.equal(code, 0, args.join(" ") + ": " + stderr);
    return stdout.trim();
  };
  const step = async (name: string, action: () => Promise<string>) => {
    report.checks[name] = { status: "FAIL" };
    report.checks[name] = { status: "PASS", detail: await action() };
  };
  const cli = join(work, "node_modules/@z2net/bffi-cli/bin/bffi.ts");
  const schema = join(work, "node_modules", base, "src/bffi.api.json");
  const shipped = join(work, "node_modules", base, "src/api.gen.ts");
  const generated = join(work, "cli.gen.ts");
  const config = join(work, ".bffi/bffi.json");
  await step("load", async () => {
    for (const [library, verification] of [[[], "unchecked"], [["--library", installed], "probe-and-contract"]] as const) {
      const output = await run(work, bun, "--no-install", cli, "inspect", schema, "--json", ...library);
      await retain("inspect-" + verification + ".json", output);
      const probe = JSON.parse(output);
      assert(probe.ok);
      assert.equal(probe.verification, verification);
      assert.equal(probe.manifest.profile, "full-1");
      assert.equal(probe.manifest.abiVersion, 2);
      assert.equal(probe.probe.symbol, "bffi_contract_probe_v2");
      assert.match(probe.manifest.contractHash, /^sha256:[a-f0-9]{64}$/);
    }
    await run(work, bun, "--no-install", cli, "codegen", schema, "-o", generated);
    assert.deepEqual(await Bun.file(generated).bytes(), await Bun.file(shipped).bytes());
    return "installed CLI static inspection, native probe and byte-identical codegen";
  });
  await step("execute", async () => {
    const configSource = await Bun.file(join(evidence, "reference/bffi.json")).json();
    assert.equal(configSource.abi, 2);
    assert.equal(configSource.version, version);
    await mkdir(dirname(config));
    await Bun.write(config, JSON.stringify(configSource));
    await Bun.write(join(dirname(config), configSource.files[0]), await Bun.file(schema).bytes());
    const consumer = join(work, "installed-consumer.ts");
    await Bun.write(consumer, installedConsumer);
    const output = await run(work, bun, "--no-install", consumer, installed, config, version, triple);
    await retain("installed-cases.json", output);
    const cases = JSON.parse(output);
    assert.equal(cases.cases.length, 6);
    assert.deepEqual(cases.skipped, []);
    assert.deepEqual(await Bun.file(join(dirname(config), configSource.generate.outFile)).bytes(), await Bun.file(shipped).bytes());
    return "five installed entry points, native callback and owner close, integrity rejection";
  });
  await step("downstream", async () => {
    const cargo = process.env.BFFI_STAGED_CARGO_DIR;
    assert(cargo, "Missing staged Cargo archives");
    const mirror = resolve(root, cargo);
    await checkSource(context, run, retain, cli, mirror);
    if (triple === "linux-x64-gnu" && (version === "0.3.0-rc.1" || version === "0.3.0")) {
      await step("example-matrices", () => checkStagedExamples(context, run, retain, cli, mirror));
      try {
        await step("historical-binary", () => checkHistoricalBinary(context, run, retain));
      } catch (cause) {
        await retain("historical-binary.json", JSON.stringify({
          status: "FAIL", version: "0.2.3", origin: "https://registry.npmjs.org/", detail: String(cause),
        }));
        throw cause;
      }
    } else {
      const detail = "Requires the W17 Linux GNU x64 candidate row";
      report.checks["example-matrices"] = { status: "NOT RUN", detail };
      report.checks["historical-binary"] = { status: "NOT RUN", detail };
    }
    return "exact packaged Rust pair via read-only loopback, CLI scaffold/build, installed plugin";
  });
}

async function checkHistoricalBinary(context: StagedConsumerContext, run: Run,
  retain: (name: string, bytes: string | Uint8Array) => Promise<void>) {
  const version = "0.2.3";
  const platform = base + "-" + context.triple;
  const origin = "https://registry.npmjs.org/";
  const directory = join(context.work, "published-legacy");
  await mkdir(directory);
  const names = ["@z2net/bffi", base, platform];
  await Bun.write(join(directory, "package.json"), JSON.stringify({
    private: true, dependencies: Object.fromEntries(names.map(name => [name, version])),
  }));
  await Bun.write(join(directory, "bunfig.toml"), '[install]\nauto = "disable"\n');
  await run(directory, bun, "install", "--ignore-scripts", "--registry", origin);
  const release = "acc31ae5d6800418c5b421813ec2c4feb60ef902";
  const response = await fetch("https://raw.githubusercontent.com/z2net/bffi-rs/" + release + "/packages/native/src/api.gen.ts",
    { signal: AbortSignal.timeout(60_000) });
  assert(response.ok, "Historical binding release source is unavailable");
  const releaseBinding = await response.text();
  const installedBinding = await Bun.file(join(directory, "node_modules", base, "src/api.gen.ts")).text();
  assert.equal(installedBinding, releaseBinding, "Historical binding differs from its release source");
  await Bun.write(join(context.work, "legacy-023-binding.ts"), installedBinding);
  const resolveBinary = join(directory, "resolve-installed.ts");
  await Bun.write(resolveBinary, "console.log((await import(" + JSON.stringify(platform) + ")).default.path);");
  const legacyPath = await run(directory, bun, "--no-install", resolveBinary);
  const script = join(context.work, "legacy.ts");
  await Bun.write(script, `
import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { load } from "@z2net/bffi";
import { createApiFromJson, moduleJson } from "./legacy-023-binding.ts";
const directory = ${JSON.stringify(directory)};
const packages = ${JSON.stringify(names)};
for (const name of packages) {
  const manifest = await Bun.file(directory + "/node_modules/" + name + "/package.json").json();
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, "0.2.3");
}
const binaryPackage = directory + "/node_modules/" + packages[2];
const manifest = await Bun.file(binaryPackage + "/package.json").json();
const path = await realpath(${JSON.stringify(legacyPath)});
assert(path.startsWith(await realpath(binaryPackage) + "/"));
const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(path).bytes()).digest("hex");
assert.equal(manifest.integrity, "sha256-" + digest);
const bindingDigest = new Bun.CryptoHasher("sha256")
  .update(await Bun.file("./legacy-023-binding.ts").bytes()).digest("hex");
assert.equal(moduleJson.exportsHash, "5615720039364060773");
const fullSource = await Bun.file("./node_modules/@z2net/bffi-native/src/bffi.api.json").text();
assert.throws(() => load(fullSource, path), error => error?.stage === "load");
function checkMethods(api) {
  const result = { add: api.add(20, 22), shout: api.shout("Bun"), version: api.version() };
  assert.deepEqual(result, { add: 42, shout: "HELLO Bun!", version: "0.2.3" });
  return result;
}
// The published 0.2.3 binding exposes only these methods. Its library lives until this child exits.
const generated = checkMethods(createApiFromJson(path));
let explicitV1;
{
  using api = load(JSON.stringify(moduleJson), path, { abi: 1 });
  explicitV1 = checkMethods(api);
}
console.log(JSON.stringify({ version: "0.2.3", release: ${JSON.stringify(release)}, origin: ${JSON.stringify(origin)},
  digest, bindingDigest, generated, explicitV1, cases: ["unchanged published binding on staged runtime",
  "explicit v1 loader", "add", "shout", "version", "explicit v1 dispose", "full-1 symbol rejection"], skipped: [] }));
`);
  await retain("historical-binary.json", await run(context.work, bun, "--no-install", script));
  await retain("historical.bun.lock", await Bun.file(join(directory, "bun.lock")).bytes());
  return "published npm 0.2.3 binding and binary on staged runtime, plus explicit ABI 1 loader";
}
