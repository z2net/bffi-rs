// SPDX-License-Identifier: MIT
// Local release rehearsal. No registry writes, remote actions or edits to examples.
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { suffix } from "bun:ffi";
import { platformTriple, tripleWithLibc } from "@z2net/bffi";
import { version } from "../../package.json";

const commit = "b85cb214d787a5a5f322cfa4106092e23727870f";
const archiveHash = "d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6";
const [archive, flag, ...extra] = Bun.argv.slice(2);
if (!archive || (flag && flag !== "--wry") || extra.length)
  throw Error("Usage: bun scripts/distribution/accept.ts examples.tar.gz [--wry]");
const root = resolve(import.meta.dir, "../..");
const bun = process.execPath;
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
    "standalone",
    "workspace",
    ...jobs,
  ].map((name) => [name, { status: "NOT RUN" }]),
);
const report = {
  version,
  commit,
  archiveHash,
  bun: Bun.version,
  tree: "",
  target: "",
  rust: "",
  packages: {} as Record<string, string>,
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
      BUN_INSTALL_CACHE_DIR: cmd[1] === "install" ? join(cwd, ".accept-cache") : join(work, "cache"),
    },
  });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  if (code !== 0) throw Error(`${step}: ${cmd[1] ?? cmd[0]} exited ${code}`);
  return out.trim();
}
const base = "@z2net/bffi-native";
const binary = (suffix === "dll" ? "" : "lib") + "bffi_native." + suffix;
const platform = join(root, "target", "release", binary);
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
  report.packages[manifest.name] = sha(data);
  packs.set(manifest.name, { manifest, data });
}

// Serve only the packed bytes. Separate projects and caches keep the failed
// optional resolution out of the clean retry's lockfile.
async function install(app: string, partial: boolean) {
  await mkdir(app);
  const native = base + "-" + report.target;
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
    for (const name of packs.keys()) {
      if (partial && name === native) continue;
      assert(served.has(name), name + " did not come from the temporary registry");
      assert.equal((await Bun.file(join(app, "node_modules", name, "package.json")).json()).version, version);
    }
  } finally {
    server.stop(true);
  }
  const actual = join(app, "node_modules", native, binary);
  if (!partial) {
    assert.equal(sha(await bytes(actual)), sha(await bytes(platform)));
    return;
  }
  assert(!(await Bun.file(actual).exists()));
  const lock = await bytes(join(app, "bun.lock"));
  await Bun.write(
    join(app, "missing.ts"),
    `
 import {resolvePlatformBinary} from "@z2net/bffi";
 import {strict as assert} from "node:assert";
 await assert.rejects(resolvePlatformBinary("${base}",{binary:"bffi_native",triple:"${report.target}",from:import.meta.dir}), e=>String(e).includes("${native} is not installed"));
 `,
  );
  await run(work, bun, "--no-install", join(app, "missing.ts"));
  assert.deepEqual(await bytes(join(app, "bun.lock")), lock);
}

async function check() {
  assert(archive);
  const input = await bytes(resolve(archive));
  assert.equal(sha(input), archiveHash, "unexpected examples archive");
  const verified = join(work, "examples.tar.gz");
  await Bun.write(verified, input);
  await run(root, "git", "diff", "--exit-code", "--quiet");
  assert.equal(
    await run(root, "git", "ls-files", "--others", "--exclude-standard"),
    "",
    "untracked candidate files",
  );
  report.tree = await run(root, "git", "write-tree");
  report.rust = await run(root, "rustc", "-vV");
  const host = report.rust.match(/^host: (\S+)/m)?.[1];
  assert(host && host.startsWith((process.arch === "arm64" ? "aarch64" : "x86_64") + "-"));
  const musl = host.endsWith("-linux-musl");
  report.target = tripleWithLibc(platformTriple(), musl ? "musl" : "glibc");
  if (process.platform === "linux") {
    const maps = await Bun.file("/proc/self/maps").text();
    assert(maps.includes("ld-musl") || maps.includes("libc.so.6"), "cannot identify Bun libc");
    assert.equal(maps.includes("ld-musl"), musl, "Bun and Rust must target the same libc");
  }
  assert(!process.env.CARGO_BUILD_TARGET, "Use the native Rust host without CARGO_BUILD_TARGET");
  pass(report.target);
  step = "build";
  await run(root, bun, "run", "build:native");
  assert(Bun.file(platform).size > 0);
  pass(sha(await bytes(platform)));
  step = "pack";
  const out = join(work, "platform");
  await run(
    root,
    bun,
    "run",
    "bffi",
    "pack",
    "--src",
    platform,
    "--triple",
    report.target,
    "--binary",
    "bffi_native",
    "--out",
    out,
  );
  for (const dir of ["bffi", "bffi-cli", "native"]) await pack(join(root, "packages", dir));
  await pack(join(out, "bffi-native-" + report.target));
  assert.equal(packs.size, 4);
  pass();
  step = "partial";
  await install(join(work, "incomplete"), true);
  pass("missing optional package, unchanged lock");
  step = "install";
  const app = join(work, "consumer");
  await install(app, false);
  pass("fresh cache and project");
  const cli = join(app, "node_modules/@z2net/bffi-cli/bin/bffi.ts");
  const module = join(root, "crates/bffi-native/.bffi/bffi.api.json");
  const path = join(app, "node_modules", base + "-" + report.target, binary);
  step = "inspect";
  const inspection = JSON.parse(
    await run(app, bun, "--no-install", cli, "inspect", module, "--json", "--library", path),
  );
  assert(inspection.ok && inspection.verification === "abi-and-hash");
  pass();
  step = "loaders";
  const entry = join(app, "consumer.ts");
  await Bun.write(
    entry,
    `
 import {createApi,resolvePlatformBinary} from "@z2net/bffi";
 import {createNative} from "@z2net/bffi-native";
 import {strict as assert} from "node:assert";
 async function main(){
 const path=process.argv[2]??await resolvePlatformBinary("${base}",{binary:"bffi_native",from:import.meta.dir,libc:"${musl ? "musl" : "glibc"}"});
 using generated=await createNative(process.argv[2]??${musl ? "path" : "undefined"});
 using generic=createApi(${await Bun.file(module).text()},path);
 for(const api of [generated,generic]){assert.equal(api.add(20,22),42);assert.equal(api.version(),"${version}")}
 console.log("ok");
 }
 main().catch(e=>{console.error(e);process.exitCode=1});
 `,
  );
  assert.equal(await run(work, bun, "--no-install", entry), "ok");
  pass();
  step = "standalone";
  try {
    const moved = join(work, "relocated");
    await mkdir(moved);
    const file = "candidate" + exe;
    await run(app, bun, "build", "--compile", "--bytecode", entry, "--outfile", file);
    await Bun.write(join(moved, binary), Bun.file(path));
    await rename(join(app, file), join(moved, file));
    assert.equal(await run(work, join(moved, file), join(moved, binary)), "ok");
    pass("relocated sidecar");
  } catch (e) {
    fail(e);
  }
  step = "workspace";
  const gui = flag === "--wry" && process.platform === "win32";
  if (!gui)
    results.wry = { status: "NOT RUN", detail: "requires --wry on interactive Windows with WebView2" };
  const src = join(app, "examples");
  await mkdir(src);
  await run(src, "tar", "-xzf", verified, "--strip-components=1");
  const manifest = join(src, "Cargo.toml");
  const original = await Bun.file(manifest).text();
  const members = gui ? original : original.replace(/^\s*"wry",/m, "");
  await Bun.write(
    manifest,
    members + "\n[patch.crates-io]\nbffi = { path = " + JSON.stringify(join(root, "crates/bffi")) + " }\n",
  );
  await run(src, "cargo", "update", "-p", "bffi", "--quiet");
  const graph = JSON.parse(
    await run(src, "cargo", "metadata", "--locked", "--format-version", "1", "--filter-platform", host),
  );
  for (const name of ["bffi", "bffi-macros"]) {
    const matches = graph.packages.filter((p: { name: string }) => p.name === name);
    assert.equal(matches.length, 1);
    assert.equal(resolve(matches[0].manifest_path), join(root, "crates", name, "Cargo.toml"));
  }
  // The examples all resolve ../../target from their own crate root.
  const target = join(app, "target");
  await run(src, "cargo", "build", "--locked", "--release", "--workspace", "--target-dir", target);
  const lock = await bytes(join(src, "Cargo.lock"));
  pass(sha(lock));
  for (const [name, minimum] of Object.entries(expected)) {
    if (name === "wry" && !gui) continue;
    step = name;
    try {
      const dir = join(src, name, ".bffi");
      await run(src, join(target, "release", "emit-json-" + name + exe));
      await run(
        src,
        bun,
        "--no-install",
        cli,
        "codegen",
        join(dir, "bffi.api.json"),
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
      const summary = (await Bun.file(xml).text()).match(/<testsuites\b[^>]*>/)?.[0] ?? "";
      const count = Number(summary.match(/\btests="(\d+)"/)?.[1]);
      assert(
        count === minimum && summary.includes('skipped="0"') && summary.includes('failures="0"'),
        summary,
      );
      pass(count + " tests");
    } catch (e) {
      fail(e);
    }
  }
}
if (flag === "--wry") process.env.BFFI_WRY_E2E = "1";
try {
  await check();
} catch (e) {
  fail(e);
} finally {
  console.info(JSON.stringify(report, null, 2));
  await rm(work, { recursive: true, force: true });
}
