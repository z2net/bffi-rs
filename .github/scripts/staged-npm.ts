// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { version } from "../../package.json";

export const root = resolve(import.meta.dir, "../..");
export const bun = process.execPath;
export const base = "@z2net/bffi-native";
export const packages = {
  "packages/bffi": "@z2net/bffi",
  "packages/bffi-cli": "@z2net/bffi-cli",
  "packages/native": base,
};

type PackageManifest = {
  name: string;
  version: string;
  dependencies?: { [name: string]: string };
  optionalDependencies?: { [name: string]: string };
};
type Packed = { manifest: PackageManifest; data: Uint8Array<ArrayBuffer> };
type Record = { name: string; file: string; sha256: string };

export function sha(bytes: Uint8Array, algorithm: "sha256" | "sha512" = "sha256") {
  return new Bun.CryptoHasher(algorithm).update(bytes).digest(algorithm === "sha256" ? "hex" : "base64");
}

export async function packNpm(source: string, name: string, output: string): Promise<Record> {
  const manifest: PackageManifest = await Bun.file(join(source, "package.json")).json();
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  await mkdir(output, { recursive: true });
  const work = await mkdtemp(join(output, ".pack-"));
  try {
    const child = Bun.spawn([bun, "pm", "pack", "--ignore-scripts", "--destination", work], {
      cwd: source, stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0, "npm pack failed for " + name);
    const [file, ...extra] = await readdir(work);
    assert(file !== undefined && file.endsWith(".tgz") && extra.length === 0, "Expected one packed tarball");
    const bytes = await Bun.file(join(work, file)).bytes();
    await Bun.write(join(output, file), bytes);
    return { name, file, sha256: sha(bytes) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function loadTarballs(
  directories: readonly string[],
  sources: ReadonlyMap<string, string>,
  checkoutSha: string,
  tree: string,
) {
  const byName = new Map<string, Packed>();
  const hashes: { [name: string]: string } = {};
  for (const directory of directories) {
    const manifest: { version: string; checkoutSha: string; tree: string; archives: Record[] } =
      await Bun.file(join(directory, "packages.json")).json();
    assert.equal(manifest.version, version);
    assert.equal(manifest.checkoutSha, checkoutSha);
    assert.equal(manifest.tree, tree);
    for (const record of manifest.archives) {
      assert(!byName.has(record.name), "Duplicate retained package: " + record.name);
      const source = sources.get(record.name);
      assert(source && basename(record.file) === record.file && record.file.endsWith(".tgz"));
      const data = new Uint8Array(await Bun.file(join(directory, record.file)).arrayBuffer());
      assert.equal(sha(data), record.sha256, "Retained tarball differs from manifest: " + record.name);
      const entry = (await new Bun.Archive(data).files("package/package.json")).get("package/package.json");
      assert(entry, "Packed package.json missing: " + record.name);
      const metadata: PackageManifest = JSON.parse(await entry.text());
      assert.equal(metadata.version, version);
      assert.equal(metadata.name, record.name);
      const sourceManifest: PackageManifest = await Bun.file(join(source, "package.json")).json();
      for (const key of ["dependencies", "optionalDependencies"] as const) {
        assert.deepEqual(metadata[key], sourceManifest[key]);
        for (const [name, pin] of Object.entries(metadata[key] ?? {})) {
          assert(name.startsWith("@z2net/") && pin === version, "Staging requires exact local pins: " + name);
        }
      }
      hashes[record.name] = record.sha256;
      byName.set(record.name, { manifest: metadata, data });
    }
  }
  assert.deepEqual([...byName.keys()].toSorted(), [...sources.keys()].toSorted());
  return { packed: byName, hashes };
}

export function serveTarballs(packed: ReadonlyMap<string, Packed>, packageVersion: string) {
  const requested = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const path = decodeURIComponent(new URL(request.url).pathname.slice(1));
      for (const [name, pkg] of packed) {
        const archive = name + "/-/" + name.split("/").at(-1) + "-" + packageVersion + ".tgz";
        if (path === archive) {
          requested.add(name);
          return new Response(pkg.data);
        }
        if (path !== name && path !== name + "/" + packageVersion) continue;
        const metadata = {
          ...pkg.manifest,
          dist: {
            tarball: new URL("/" + archive, request.url).href,
            integrity: "sha512-" + sha(pkg.data, "sha512"),
          },
        };
        if (path === name + "/" + packageVersion) return Response.json(metadata);
        if (path === name) return Response.json({ name, versions: { [packageVersion]: metadata } });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { server, requested };
}

if (import.meta.main) {
  const [kind, outputArg, platform, payload] = Bun.argv.slice(2);
  assert(outputArg);
  const output = resolve(outputArg);
  assert(kind === "common" || kind === "platform");
  const checkoutSha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root }).stdout.toString().trim();
  const tree = Bun.spawnSync(["git", "rev-parse", "HEAD^{tree}"], { cwd: root }).stdout.toString().trim();
  assert.match(tree, /^[0-9a-f]{40}$/);
  assert.match(checkoutSha, /^[0-9a-f]{40}$/);
  assert.equal(checkoutSha, process.env.GITHUB_SHA);
  let archives: Record[];
  if (kind === "common") {
    archives = await Promise.all(Object.entries(packages).map(([dir, name]) => packNpm(join(root, dir), name, output)));
  } else {
    assert(platform && platform.startsWith(base + "-") && payload && payload.trim(), "Expected platform package and payload");
    const native: PackageManifest = await Bun.file(join(root, "packages/native/package.json")).json();
    assert.equal(native.optionalDependencies?.[platform], version, "Platform must be pinned by the native package");
    archives = [await packNpm(resolve(payload), platform, output)];
  }
  await Bun.write(join(output, "packages.json"), JSON.stringify({ version, checkoutSha, tree, archives }, null, 2) + "\n");
}
