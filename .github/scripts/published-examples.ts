// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkNativeJUnit } from "../../scripts/test-native-v2.ts";

const commit = "b85cb214d787a5a5f322cfa4106092e23727870f";
const archiveSha = "d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6";
const tests = { sqlite: 5, async: 13, "event-loop": 6, callbacks: 5, workers: 3, records: 12, streams: 15, errors: 8 };
type RustPackage = { name: string; version: string; source: string; manifest_path: string };

export async function checkPublishedExamples(
  app: string,
  run: (cwd: string, ...args: string[]) => Promise<string>,
  checkout: string,
  cli: string,
  version: string,
) {
  const reply = await fetch("https://codeload.github.com/z2net/bffi-examples/tar.gz/" + commit, {
    signal: AbortSignal.timeout(60_000),
  });
  assert(reply.ok, "Could not fetch the pinned downstream archive");
  const archive = await reply.bytes();
  assert.equal(new Bun.CryptoHasher("sha256").update(archive).digest("hex"), archiveSha);
  const tarball = join(app, "examples.tar.gz");
  const examples = join(app, "examples");
  const target = join(app, "target");
  await Bun.write(tarball, archive);
  await mkdir(examples);
  await run(examples, "tar", "-xzf", tarball, "--strip-components=1");
  const workspace = join(examples, "Cargo.toml");
  const members = await Bun.file(workspace).text();
  assert(members.includes('"wry",'));
  await Bun.write(workspace, members.replace(/^\s*"wry",/m, ""));
  for (const name of Object.keys(tests)) {
    const file = join(examples, name, "Cargo.toml");
    const content = await Bun.file(file).text();
    const exactPin = /^(bffi\s*=\s*(?:\{\s*version\s*=\s*)?)"[^"]+"/m;
    assert(exactPin.test(content), "Missing bffi dependency in " + name);
    await Bun.write(file, content.replace(exactPin, (_old, prefix: string) => prefix + '"=' + version + '"'));
  }
  await run(examples, "cargo", "update", "-p", "bffi", "--precise", version);
  await run(examples, "cargo", "update", "-p", "bffi-macros", "--precise", version);
  const graph = JSON.parse(await run(examples, "cargo", "metadata", "--locked", "--format-version", "1",
    "--filter-platform", "x86_64-unknown-linux-gnu")) as { packages: RustPackage[] };
  for (const name of ["bffi", "bffi-macros"]) {
    const found = graph.packages.filter((pkg) => pkg.name === name);
    assert(found.length === 1 && found[0], "Expected one resolved Cargo package for " + name);
    assert.equal(found[0].version, version);
    assert.equal(found[0].source, "registry+https://github.com/rust-lang/crates.io-index");
    const vcs = await Bun.file(join(dirname(found[0].manifest_path), ".cargo_vcs_info.json")).json();
    assert.equal(vcs.git.sha1, checkout, name + " was published from a different checkout");
    assert(!vcs.git.dirty, name + " was published from a dirty checkout");
  }
  const lock = await Bun.file(join(examples, "Cargo.lock")).bytes();
  await run(examples, "cargo", "build", "--locked", "--release", "--workspace", "--target-dir", target);
  const bun = process.execPath;
  for (const [name, minimum] of Object.entries(tests)) {
    const bindings = join(examples, name, ".bffi");
    const junit = join(app, name + ".xml");
    await run(examples, join(target, "release", "emit-json-" + name));
    await run(examples, bun, "--no-install", cli, "codegen", join(bindings, "bffi.api.json"),
      "-o", join(bindings, "api.gen.ts"));
    await run(examples, bun, "--no-install", "test", "./" + name + "/test/" + name + ".test.ts",
      "--reporter=junit", "--reporter-outfile=" + junit);
    assert.equal(await checkNativeJUnit(junit, name, minimum), minimum);
    assert.deepEqual(await Bun.file(join(examples, "Cargo.lock")).bytes(), lock);
  }
  return commit + " / 67 tests / exact crates.io and npm " + version + "; Windows Wry NOT RUN";
}
