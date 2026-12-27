// Run on the interactive Windows host from an authorized, clean final checkout.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const archiveCommit = "b85cb214d787a5a5f322cfa4106092e23727870f";
const archiveDigest = "d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6";
const archiveRoot = "bffi-examples-" + archiveCommit;
const legacyDescriptor = "3053047c7564a2eb30d2386b2bce7dcd9fcba8ef6fb98ef078c6cb17117dbfdf";
const archiveLock = "5388a840eb923a0e6f11ed999c86223c5397024fdb0e20861d323abb8e0f2a89";
const archivedPackages = [
  ["wry", "0.57.0", "a819957a01b3119af85e638a38d242af76dbc87d130dca67bfd0441072e21ff0"],
  ["winit", "0.30.13", "a6755fa58a9f8350bd1e472d4c3fcc25f824ec358933bba33306d0b63df5978d"],
  ["webview2-com", "0.39.1", "3f89fca7a704cee10dcb3654c1dbb8941d1783132f1917358af75bec37a7d7e6"],
  ["webview2-com-sys", "0.39.1", "b3a07132775117d6065853d9d1178157b8c90e228de47129d6bce2c7edebedfb"],
];
const historicalPackages = [
  ["bffi", "0.2.0", "22a4c3ec49a57d3b02f20fb9f87a779964a4253a3d0e59514e7f0b3bd5029c18"],
  ["bffi-macros", "0.2.0", "728ee63252c406d7f88ca84c2bd5a4fe64afddd1b61b8493b410e42db9e595ef"],
];
const script = import.meta.dir;
const repo = realpathSync(join(script, "../.."));
const [sha, archivePath, outputPath] = process.argv.slice(2);

assert.equal(process.platform, "win32", "G5 NOT RUN: Windows WebView2 desktop required");
assert.equal(
  process.env.W17_GUI_INTERACTIVE,
  "1",
  "G5 NOT RUN: authorize and attest the interactive desktop",
);
assert.equal(Bun.version, "1.5.0");
assert(
  sha && /^[0-9a-f]{40}$/.test(sha) && archivePath && outputPath,
  "Usage: bun run.ts <candidate-sha> <examples.tar.gz> <new-output-directory>",
);
const archive = realpathSync(archivePath);
const destination = resolve(outputPath);
assert(basename(destination), "Expected a new output directory");
const out = join(realpathSync(dirname(destination)), basename(destination));
const insideRepo = relative(repo, out);
assert(
  insideRepo === ".." || insideRepo.startsWith(".." + sep) || isAbsolute(insideRepo),
  "Use an output directory outside the checkout",
);

function hash(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function execute(program: string, args: string[], cwd: string, timeout = 60_000) {
  return spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  });
}

function requireSuccess(result: ReturnType<typeof execute>, label: string) {
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed: ${result.error ?? result.signal ?? result.status}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function command(program: string, args: string[], cwd = repo) {
  return requireSuccess(execute(program, args, cwd), [program, ...args].join(" "));
}

function git(...args: string[]) {
  return command("git", args);
}

function verifyCheckout() {
  assert.equal(git("rev-parse", "HEAD"), sha);
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
}

verifyCheckout();
assert.equal(hash(archive), archiveDigest);
const tree = git("rev-parse", "HEAD^{tree}");
const rust = command("rustc", ["-vV"]);
const cargo = command("cargo", ["-V"]);
assert.match(rust, /^release: 1\.98\.0$/m);
const targets = new Map([
  ["x64", "x86_64-pc-windows-msvc"],
  ["arm64", "aarch64-pc-windows-msvc"],
]);
const target = targets.get(process.arch);
assert(
  target && rust.split(/\r?\n/).includes(`host: ${target}`),
  "Use native Bun and MSVC Rust on the same architecture",
);
mkdirSync(out); // Fail if an earlier run exists here.
const extraction = join(out, "archive");
mkdirSync(extraction);
requireSuccess(
  execute("tar", ["-xzf", archive, `${archiveRoot}/wry`, `${archiveRoot}/Cargo.lock`], extraction),
  "Extract pinned Wry",
);
const original = join(extraction, archiveRoot, "wry");
const lock = join(extraction, archiveRoot, "Cargo.lock");
assert.equal(hash(lock), archiveLock);
assert.equal(hash(join(original, ".bffi/bffi.api.json")), legacyDescriptor);

const metadata = {
  sha,
  tree,
  bun: Bun.version,
  rust,
  cargo,
  target,
  os: release(),
  arch: process.arch,
  archiveCommit,
  archiveDigest,
  archiveLock,
  legacyDescriptor,
  source: {
    lib: hash(join(original, "src/lib.rs")),
    manifest: hash(join(original, "Cargo.toml")),
    generated: hash(join(original, ".bffi/api.gen.ts")),
  },
  harness: Object.fromEntries(
    ["run.ts", "cycle.ts", "page.html", "windows-observation.patch", "full-1-registration.patch"].map(
      (name) => [name, hash(join(script, name))],
    ),
  ),
  correlation: "w17-g5-0001",
};

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

type ResolvedPackage = { name: string; version: string; source: string | null; manifest_path: string };

function isResolvedPackage(pkg: unknown): pkg is ResolvedPackage {
  return (
    typeof pkg === "object" &&
    pkg !== null &&
    "name" in pkg &&
    typeof pkg.name === "string" &&
    "version" in pkg &&
    typeof pkg.version === "string" &&
    "source" in pkg &&
    (pkg.source === null || typeof pkg.source === "string") &&
    "manifest_path" in pkg &&
    typeof pkg.manifest_path === "string"
  );
}

function verifyLock(path: string, mode: string) {
  const packages = readFileSync(path, "utf8").split("[[package]]");
  const pins = mode === "legacy" ? [...archivedPackages, ...historicalPackages] : archivedPackages;
  for (const [name, version, checksum] of pins) {
    const matches = packages.filter((entry) => entry.includes(`\nname = "${name}"\n`));
    assert.equal(matches.length, 1, "Cargo lock entry for " + name);
    const [entry] = matches;
    assert(
      entry && entry.includes(`\nversion = "${version}"\n`) && entry.includes(`\nchecksum = "${checksum}"\n`),
      "Cargo pin for " + name,
    );
  }
}

const common = join(script, "windows-observation.patch");
const registration = join(script, "full-1-registration.patch");
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Event {
  event: string;
  tid: number;
  pid: number;
  correlation?: string;
  cycle?: number;
  detail?: string;
  count?: number;
  result?: string;
  value?: string;
}

function checkCycle(stdout: string, pid: number, mode: string, cycle: number) {
  const events: Event[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("G5_JS ")) {
      const record: Event = JSON.parse(line.slice(6));
      assert.equal(record.correlation, metadata.correlation);
      assert.equal(record.cycle, cycle);
      assert(Number.isSafeInteger(record.tid) && record.tid > 0);
      events.push(record);
    }
    if (line.startsWith("G5_NATIVE ")) {
      const match = /^G5_NATIVE (\w+) (\d+) (\d+) (.*)$/.exec(line);
      assert(match, "Malformed native trace");
      const [, event, nativePid, tid, detail] = match;
      assert(event && detail !== undefined);
      events.push({ event, pid: Number(nativePid), tid: Number(tid), detail });
    }
  }
  const one = (name: string) => {
    const matches = events.filter((event) => event.event === name);
    assert.equal(matches.length, 1, name);
    const [record] = matches;
    assert(record, name);
    return record;
  };
  const owner = one("owner_registered").tid;
  const native = one("webview2_opened");
  assert(owner > 0 && native.tid > 0 && owner !== native.tid);
  assert(typeof native.detail === "string");
  assert.match(native.detail, /^[1-9]\d* \d+(?:\.\d+){3}(?: .*)?$/);
  for (const event of events) assert.equal(event.pid, pid);
  for (const record of events) {
    if (record.correlation !== undefined) assert.equal(record.tid, owner);
  }
  const fromNative = (name: string) =>
    events
      .filter((event) => event.event === name)
      .map((event) => {
        assert.equal(event.tid, native.tid);
        assert(typeof event.detail === "string");
        return event.detail;
      });
  assert.deepEqual(fromNative("ipc_result"), ["0", "4"]);
  const entries = fromNative("ipc_enter");
  const [first, second] = entries;
  assert(entries.length === 2 && first !== undefined && first === second && /^[1-9]\d*$/.test(first));
  assert.equal(one("callback").count, 1);
  assert.equal(one("complete").count, 1);
  assert.equal(one("dom_active").value, "pong:" + metadata.correlation);
  assert.equal(one("dom_revoked").count, 1);
  assert.equal(one("session_close").result, "closed");
  assert.equal(one("window_dropped").tid, native.tid);
  assert.equal(one("loop_exited").tid, native.tid);
  assert(!events.some((event) => ["eval_failed", "loop_failed"].includes(event.event)));
  if (mode === "full-1") {
    const bound = one("owner_bound");
    const reply = one("owner_replied");
    assert.equal(bound.tid, owner);
    assert.equal(reply.tid, owner);
    assert(typeof bound.detail === "string");
    assert.match(bound.detail, /^[1-9]\d*$/);
    assert.equal(reply.detail, bound.detail);
  }
  // File order across both Rust threads and Bun is checked for the milestones
  // on which the driver synchronizes.
  const negativeResult = events.find((event) => event.event === "ipc_result" && event.detail === "4");
  assert(negativeResult, "Missing revoked IPC result");
  const order = [
    one("start"),
    one("owner_registered"),
    native,
    one("page_ready"),
    one("callback"),
    one("dom_active"),
    one("revoked"),
    negativeResult,
    one("dom_revoked"),
    one("close_requested"),
    one("window_dropped"),
    one("loop_exited"),
    one("window_closed"),
    one("session_close"),
    one(mode === "legacy" ? "legacy_owner_unset" : "full_owner_retired"),
    one("complete"),
  ];
  let previous = -1;
  for (const milestone of order) {
    const position = events.indexOf(milestone);
    assert(position > previous, milestone.event);
    previous = position;
  }
  return { pid, ownerTid: owner, uiTid: native.tid, events };
}

for (const mode of ["legacy", "full-1"] as const) {
  const evidence = { ...metadata, mode, status: "FAIL", cycles: [] as unknown[] } as Record<
    string,
    unknown
  > & {
    cycles: unknown[];
  };
  const root = join(out, mode);
  mkdirSync(root);
  try {
    const fixture = join(root, "wry");
    cpSync(original, fixture, { recursive: true });
    cpSync(lock, join(fixture, "Cargo.lock"));
    command("git", ["apply", "--whitespace=nowarn", common], fixture);
    if (mode === "full-1") {
      command("git", ["apply", "--whitespace=nowarn", registration], fixture);
      const manifest = join(fixture, "Cargo.toml");
      const source = readFileSync(manifest, "utf8");
      const crate = join(repo, "crates/bffi").replaceAll("\\", "/");
      assert(source.includes('"BFFI_CANDIDATE_CRATE"'));
      writeFileSync(manifest, source.replace('"BFFI_CANDIDATE_CRATE"', JSON.stringify(crate)));
    }

    // Seed resolution from the verified examples lock and keep the derived
    // lock with this run. The actual build and emitter use --locked.
    const resolved: unknown = JSON.parse(
      command("cargo", ["metadata", "--format-version", "1", "--filter-platform", target], fixture),
    );
    assert(resolved && typeof resolved === "object" && "packages" in resolved);
    const packages: unknown = resolved.packages;
    assert(Array.isArray(packages) && packages.every(isResolvedPackage));
    const bffi: ResolvedPackage[] = packages.filter(
      (pkg) => pkg.name === "bffi" || pkg.name === "bffi-macros",
    );
    assert.equal(bffi.length, 2);
    for (const pkg of bffi) {
      if (mode === "legacy") {
        assert.equal(pkg.version, "0.2.0");
        assert.equal(pkg.source, "registry+https://github.com/rust-lang/crates.io-index");
      } else {
        assert.equal(pkg.source, null);
        assert.equal(
          realpathSync(pkg.manifest_path),
          realpathSync(join(repo, "crates", pkg.name, "Cargo.toml")),
        );
      }
    }
    const lockFile = join(fixture, "Cargo.lock");
    verifyLock(lockFile, mode);
    const targetDir = join(root, "target");
    const cargoArgs = ["--locked", "--release", "--target", target, "--target-dir", targetDir];
    const build = execute(
      "cargo",
      ["build", ...cargoArgs, "--lib", ...(mode === "full-1" ? ["--bin", "emit-json-wry"] : [])],
      fixture,
      900_000,
    );
    writeFileSync(join(root, "build.log"), (build.stdout ?? "") + (build.stderr ?? ""));
    requireSuccess(build, mode + " build");
    const bin = join(targetDir, target, "release");
    const dll = join(bin, "bffi_example_wry.dll");
    const schema = join(fixture, ".bffi", "bffi.api.json");
    if (mode === "full-1") command(join(bin, "emit-json-wry.exe"), [], fixture);
    else assert.equal(hash(schema), legacyDescriptor);

    evidence.artifacts = {
      lock: hash(lockFile),
      dll: hash(dll),
      descriptor: hash(schema),
      resolvedBffi: bffi,
      manifest: hash(join(fixture, "Cargo.toml")),
      lib: hash(join(fixture, "src/lib.rs")),
    };

    for (const cycle of [1, 2]) {
      // winit 0.30.13 rejects a second EventLoop in the same process.
      // The child is the actual measured Bun, Wry DLL and owner process.
      const run = execute(
        process.execPath,
        [join(script, "cycle.ts"), mode, String(cycle), repo, dll, schema],
        repo,
        115_000,
      );
      writeFileSync(join(root, `cycle-${cycle}.stdout.log`), run.stdout ?? "");
      writeFileSync(join(root, `cycle-${cycle}.stderr.log`), run.stderr ?? "");
      requireSuccess(run, mode + " cycle " + cycle);
      evidence.cycles.push(checkCycle(run.stdout, run.pid, mode, cycle));
    }
    assert.notEqual((evidence.cycles[0] as { pid: number }).pid, (evidence.cycles[1] as { pid: number }).pid);
    verifyCheckout();
    evidence.status = "PASS";
  } catch (error) {
    evidence.error = errorText(error);
    process.exitCode = 1;
  } finally {
    writeJson(join(out, `${mode}.json`), evidence);
    process.stdout.write(`${mode} ${evidence.status}\n`);
  }
}
