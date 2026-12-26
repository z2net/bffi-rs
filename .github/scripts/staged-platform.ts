// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { platformTriple } from "@z2net/bffi";
import { version } from "../../package.json";
import { checkPublishedExamples } from "./published-examples.ts";

type Run = (cwd: string, ...args: string[]) => Promise<string>;
type Check = { status: "PASS" | "FAIL" | "NOT RUN"; detail?: string };
type Package = { manifest: { name: string; version: string }; data: Uint8Array };
const root = resolve(import.meta.dir, "../..");
const bun = process.execPath;
const base = "@z2net/bffi-native";
const packages = {
  "packages/bffi": "@z2net/bffi",
  "packages/bffi-cli": "@z2net/bffi-cli",
  "packages/native": base,
};

function sha(bytes: Uint8Array, algorithm: "sha256" | "sha512" = "sha256") {
  return new Bun.CryptoHasher(algorithm).update(bytes).digest(algorithm === "sha256" ? "hex" : "base64");
}

async function pack(run: Run, work: string, dir: string, index: number): Promise<Package> {
  const target = join(work, "pack-" + index);
  await mkdir(target);
  await run(dir, bun, "pm", "pack", "--ignore-scripts", "--destination", target);
  const [file, ...extra] = await readdir(target);
  assert(file?.endsWith(".tgz") && extra.length === 0, "Expected one packed tarball");
  const manifest = await Bun.file(join(dir, "package.json")).json();
  assert.equal(manifest.version, version);
  return { manifest, data: await Bun.file(join(target, file)).bytes() };
}

function serve(packed: Package[]) {
  const byName = new Map(packed.map((pkg) => [pkg.manifest.name, pkg]));
  const requested = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname.slice(1));
      const name = path.replace(/\.tgz$/, "");
      const pkg = byName.get(name);
      if (!pkg || request.method !== "GET") return new Response(null, { status: 404 });
      if (name !== path) {
        requested.add(name);
        return new Response(pkg.data);
      }
      return Response.json({
        name,
        "dist-tags": { latest: version },
        versions: {
          [version]: {
            ...pkg.manifest,
            dist: {
              tarball: new URL("/" + name + ".tgz", request.url).href,
              integrity: "sha512-" + sha(pkg.data, "sha512"),
            },
          },
        },
      });
    },
  });
  return { server, requested };
}

async function checkPublishedSources(app: string) {
  for (const [dir, name] of Object.entries(packages)) {
    const source = join(root, dir);
    const files = [...new Bun.Glob("src/**/*").scanSync({ cwd: source })];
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

const [mode, triple, binary, payloadArg] = Bun.argv.slice(2);
assert((mode === "stage" || mode === "published") && triple && binary && payloadArg);
const payload = resolve(payloadArg);
const work = await mkdtemp(join(tmpdir(), "bffi-platform-"));
const checks: Record<string, Check> = Object.fromEntries(
  ["build", "pack", "install", "load", "execute", "downstream"].map((name) => [name, { status: "NOT RUN" }]),
);
const report = {
  packageVersion: version,
  triple,
  mode,
  checkoutSha: "",
  tree: "",
  artifacts: {} as Record<string, string>,
  checks,
};
let step = "build";
function pass(detail?: string) {
  checks[step] = { status: "PASS", detail };
}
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

try {
  report.checkoutSha = await run(root, "git", "rev-parse", "HEAD");
  report.tree = await run(root, "git", "rev-parse", "HEAD^{tree}");
  assert.equal(report.checkoutSha, process.env.GITHUB_SHA);
  const platform = base + "-" + triple;
  const library = await Bun.file(join(payload, binary)).bytes();
  assert(library.length > 0, "Missing built platform binary");
  report.artifacts.library = sha(library);
  pass();
  let packed: Package[] = [];
  if (mode === "stage") {
    step = "pack";
    const dirs = [...Object.keys(packages).map((dir) => join(root, dir)), payload];
    packed = await Promise.all(dirs.map((dir, index) => pack(run, work, dir, index)));
    assert.deepEqual(packed.map(({ manifest }) => manifest.name), [...Object.values(packages), platform]);
    for (const { manifest, data } of packed) report.artifacts[manifest.name] = sha(data);
    pass("four local tarballs");
  }

  if (triple.endsWith("-musl")) {
    for (const name of ["install", "load", "execute"]) {
      checks[name] = { status: "NOT RUN", detail: "Requires native musl Bun and Rust; this row builds on GNU" };
    }
  } else {
    step = "install";
    assert.equal(platformTriple(), triple, "Bun architecture and OS must match the platform package");
    if (process.platform === "linux") {
      const maps = await Bun.file("/proc/self/maps").text();
      assert(maps.includes("libc.so.6") && !maps.includes("ld-musl"), "GNU package requires glibc Bun");
    }
    const local = mode === "stage" ? serve(packed) : undefined;
    const registry = local?.server.url.href ?? "https://registry.npmjs.org/";
    const names = [...Object.values(packages), platform];
    try {
      await Bun.write(join(work, "bunfig.toml"),
        `[install]\nregistry = "${registry}"\n[install.scopes]\n"@z2net" = "${registry}"\n`);
      await Bun.write(join(work, "package.json"), JSON.stringify({
        private: true,
        dependencies: Object.fromEntries(Object.values(packages).map((name) => [name, version])),
      }));
      await run(work, bun, "install", "--ignore-scripts", "--registry", registry);
      if (local) assert.deepEqual([...local.requested].toSorted(), names.toSorted());
      for (const name of names) {
        const manifest = await Bun.file(join(work, "node_modules", name, "package.json")).json();
        assert.equal(manifest.name, name);
        assert.equal(manifest.version, version);
      }
    } finally {
      local?.server.stop(true);
    }
    const installed = join(work, "node_modules", platform, binary);
    assert.equal(sha(await Bun.file(installed).bytes()), report.artifacts.library);
    if (mode === "published") await checkPublishedSources(work);
    pass("exact installed versions and platform bytes");

    step = "load";
    const cli = join(work, "node_modules/@z2net/bffi-cli/bin/bffi.ts");
    const manifest = join(root, "crates/bffi-native/.bffi/bffi.api.json");
    const result = JSON.parse(await run(work, bun, "--no-install", cli, "inspect",
      manifest, "--json", "--library", installed));
    assert(result.ok && result.verification === "abi-and-hash");
    pass();

    step = "execute";
    const consumer = join(work, "consumer.ts");
    await Bun.write(consumer, `
import assert from "node:assert/strict";
import { createApi } from "@z2net/bffi";
import { createNative } from "@z2net/bffi-native";
using generated = await createNative();
using generic = createApi(await Bun.file(${JSON.stringify(manifest)}).json(), ${JSON.stringify(installed)});
for (const api of [generated, generic]) {
  assert.equal(api.add(20, 22), 42);
  assert.equal(api.version(), ${JSON.stringify(version)});
}
console.log("ok");
`);
    assert.equal(await run(work, bun, "--no-install", consumer), "ok");
    pass();
    if (mode === "published") {
      step = "downstream";
      pass(await checkPublishedExamples(work, run, report.checkoutSha, cli, version));
    }
  }
} catch (error) {
  checks[step] = { status: "FAIL", detail: String(error) };
  process.stderr.write(String(error) + "\n");
  process.exitCode = 1;
} finally {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  await rm(work, { recursive: true, force: true });
}
