// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { StagedConsumerContext } from "./staged-types.ts";
import { checkNativeJUnit, nativeJUnitCases } from "../../scripts/test-native-v2.ts";

const commit = "b85cb214d787a5a5f322cfa4106092e23727870f";
const archiveSha = "d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6";
const tests = { sqlite: 5, async: 13, "event-loop": 6, callbacks: 5, workers: 3, records: 12, streams: 15, errors: 8 };
type RustPackage = { name: string; version: string; source: string; manifest_path: string };

async function fetchExamples() {
  const reply = await fetch("https://codeload.github.com/z2net/bffi-examples/tar.gz/" + commit, {
    signal: AbortSignal.timeout(60_000),
  });
  assert(reply.ok, "Could not fetch the pinned downstream archive");
  const archive = await reply.bytes();
  assert.equal(new Bun.CryptoHasher("sha256").update(archive).digest("hex"), archiveSha);
  return archive;
}

export async function checkPublishedExamples(
  app: string,
  run: (cwd: string, ...args: string[]) => Promise<string>,
  checkout: string,
  cli: string,
  version: string,
) {
  const archive = await fetchExamples();
  const tarball = join(app, "examples.tar.gz");
  const examples = join(app, "examples");
  const target = join(app, "target");
  await Bun.write(tarball, archive);
  await mkdir(examples);
  await run(examples, "tar", "-xzf", tarball, "--strip-components=1");
  await exactExamplePins(examples, version);
  const abi = 1;
  await configureExamples(examples, target, abi);
  await run(examples, "cargo", "update", "-p", "bffi", "--precise", version);
  await run(examples, "cargo", "update", "-p", "bffi-macros", "--precise", version);
  await exampleResolution(examples, run, version, checkout);
  const lock = await Bun.file(join(examples, "Cargo.lock")).bytes();
  await run(examples, "cargo", "build", "--locked", "--release", "--workspace", "--target-dir", target);
  const bun = process.execPath;
  for (const [name, minimum] of Object.entries(tests)) {
    const bindings = join(examples, name, ".bffi");
    const junit = join(app, name + ".xml");
    await run(examples, join(target, "release", "emit-json-" + name));
    await generateExample(run, examples, cli, bindings, abi);
    await run(examples, bun, "--no-install", "test", "./" + name + "/test/" + name + ".test.ts",
      "--reporter=junit", "--reporter-outfile=" + junit);
    assert.equal(await checkNativeJUnit(junit, name, minimum), minimum);
    assert.deepEqual(await Bun.file(join(examples, "Cargo.lock")).bytes(), lock);
  }
  return commit + " / 67 tests / exact crates.io and npm " + version + "; Windows Wry NOT RUN";
}

type Run = (cwd: string, ...args: string[]) => Promise<string>;
type Retain = (name: string, bytes: string | Uint8Array) => Promise<void>;

// The pinned assertions also explicitly exercise raw v1 entry points. Preserve
// those probes in the full-1 projection of the same application.
const nativeTypes: Record<string, string[]> = {
  async: ["Report"], records: ["Sample", "Profile", "Axis"], streams: ["Sample", "Axis"],
  errors: ["User", "UsersError"],
};
const rawTests = new Set(["async", "callbacks", "workers"]);

async function projectFullExamples(examples: string) {
  for (const name of Object.keys(tests)) {
    const directory = join(examples, name);
    const libraryPath = join(directory, "src/lib.rs");
    const modulePath = join(directory, "src/module_def.rs");
    const emitterPath = join(directory, "src/bin/emit_json.rs");
    const moduleSource = await Bun.file(modulePath).text();
    const names = [...moduleSource.matchAll(/crate::bffi_meta_(\w+)::FUNCTION/g)].map(([, registration]) => {
      assert(registration, "Missing function registration in " + name);
      return registration;
    });
    assert(names.length > 0, name + " has no original function registrations");
    const label = name === "event-loop" ? "eventLoop" : name;
    const original = await Bun.file(libraryPath).text();
    let projected = original
      .replace("pub mod module_def;", '#[path = "module_def.rs"]\npub mod legacy_module_def;')
      .replace("module = crate::module_def::MODULE", "module = crate::legacy_module_def::MODULE");
    assert(projected !== original && projected.includes("pub mod legacy_module_def;"));
    // Records containing named fields need explicit full-1 support alongside v1.
    const nestedRecords = name === "records" ? ["Sample", "Profile"] : name === "streams" ? ["Sample"] : [];
    for (const record of nestedRecords) {
      const derive = "#[derive(BffiRecord, Debug, PartialEq)]";
      const declaration = "pub struct " + record + " {";
      const originalRecord = derive + "\n" + declaration;
      assert.equal(projected.split(originalRecord).length, 2, "Expected one record " + name + "/" + record);
      projected = projected.replace(originalRecord, derive + "\n#[bffi_full(compat)]\n" + declaration);
    }
    // The async push body is shared by extracting its original statements.
    // Its v1 and full-1 context types have distinct ownership protocols.
    if (name === "streams") {
      for (const fn of ["readings", "checked_readings"]) {
        const declaration = new RegExp("#\\[bffi::bffi_stream\\]\\nasync fn " + fn + "\\([\\s\\S]*?^}", "m");
        const source = projected.match(declaration)?.[0];
        assert(source, "Missing original push producer " + fn);
        projected += "\n" + source
          .replace("#[bffi::bffi_stream]", '#[bffi::bffi_export(stream, name = "' + fn + '")]')
          .replace("async fn " + fn, "async fn full_" + fn)
          .replace("ctx: Ctx<", "mut ctx: bffi::full::delivery::Ctx<")
          .replace("Result<(), bffi::StreamError>", "Result<(), bffi::BffiError>") + "\n";
      }
    }
    const functions = names.map(fn => {
      if (name === "streams" && ["readings", "checked_readings"].includes(fn)) return "full_" + fn + ' => "' + fn + '"';
      const declaration = new RegExp("^#\\[(?:bffi::)?(bffi(?:_async|_stream)?)\\]\\n(?=(?:#\\[[^\\n]+\\]\\n)*(?:pub )?(?:async )?fn " + fn + "\\()", "m");
      assert(declaration.test(projected), "Missing export " + name + "/" + fn);
      // Full-1 reserves close for the session. Keep the database operation's stable ID.
      if (name === "sqlite" && fn === "close") {
        projected = projected.replace(declaration, '#[bffi::bffi_export(name = "sqlite_close", id = "close")]\n$&');
        return fn;
      }
      projected = projected.replace(declaration, (old, kind: string) =>
        "#[bffi::bffi_export" + (kind === "bffi_stream" ? "(stream)" : "") + "]\n" + old);
      return fn;
    });
    projected += '\nfn staged_sha256(bytes: &[u8]) -> [u8; 32] {\n' +
      '    use sha2::Digest;\n    sha2::Sha256::digest(bytes).into()\n}\n' +
      'bffi::bffi_module!(module = "' + label + '", id = "examples.' + name +
      '", sha256 = staged_sha256,\n    functions = [' + functions.join(", ") +
      '],\n    types = [' + (nativeTypes[name] ?? []).join(", ") + '],\n    classes = [], callbacks = []\n);\n';
    await Bun.write(libraryPath, projected);
    const emitter = await Bun.file(emitterPath).text();
    assert(emitter.includes("::module_def::MODULE"));
    await Bun.write(emitterPath, emitter.replace(
      /bffi::build::loader_json::write_to_file\(&([\w]+)::module_def::MODULE, &path\)/,
      (_match, crate: string) => crate + "::module_def::emit(&path)",
    ));
    if (rawTests.has(name)) {
      const output = '.join(".bffi/bffi.api.json")';
      assert.equal(emitter.split(output).length, 2, "Expected one emitter output in " + name);
      await Bun.write(join(directory, "src/bin/emit_legacy.rs"), emitter
        .replace("::module_def::MODULE", "::legacy_module_def::MODULE")
        .replace(output, '.join(".bffi/legacy.api.json")'));
    }
    const cargoPath = join(directory, "Cargo.toml");
    const cargo = await Bun.file(cargoPath).text();
    assert(cargo.includes("[dependencies]"));
    await Bun.write(cargoPath, cargo.replace("[dependencies]", '[dependencies]\nsha2 = "0.10"') +
      (rawTests.has(name) ? '\n[[bin]]\nname = "emit-legacy-' + name + '"\npath = "src/bin/emit_legacy.rs"\n' : ""));
    for (const entry of new Bun.Glob("test/*.ts").scanSync({ cwd: directory })) {
      const file = join(directory, entry);
      let source = await Bun.file(file).text();
      source = source.replace(/import \{ (?:createApiFromJson, )?moduleJson(, type Api)? \} from "\.\.\/\.bffi\/api.gen.ts";/g,
        (_match, api: string | undefined) => 'import { moduleJson } from "../.bffi/legacy.gen.ts";\n' +
          (api ? 'import { load, type Api } from "../.bffi/api.gen.ts";' : ''));
      source = source.replace(/\bcreateApiFromJson\b/g, "load");
      if (name === "sqlite" && entry.endsWith(".test.ts")) {
        assert.equal(source.match(/api\.close\(handle\)/g)?.length, 3);
        source = source.replaceAll("api.close(handle)", "api.sqlite_close(handle)");
      } else if (name === "async") {
        source = source.replace('import { load, type Api }', 'import type { Api }');
        source = source.replace("() => api.loop_pump()", "() => { api.pump(); return api.loop_pump(); }");
        source = source.replaceAll("api.loop_pump();", "api.pump(); api.loop_pump();")
          .replace("api.pump(); return api.pump(); api.loop_pump();", "api.pump(); return api.loop_pump();");
      } else if (name === "callbacks" && entry.endsWith(".test.ts")) {
        source = source.replace('import { load, type Api }', 'import type { Api }');
      } else if (name === "streams" && entry === "test/streams.test.ts") {
        // A single owner drives both push streams in the concurrent case.
        source = 'import { pumpUntil } from "@z2net/bffi";\n' + source;
        for (const call of [
          "collect(api.readings(4))",
          "collect(api.checked_readings(4))",
          "Promise.all([\n      collect(api.readings(8)),\n      collect(api.checked_readings(6)),\n    ])",
        ]) {
          assert.equal(source.split(call).length, 2);
          source = source.replace(call, `pumpUntil(${call}, api.pump)`);
        }
        // Full-1 releases through return(). Keep the original survivor assertions.
        const dispose = /  test\("Symbol\.dispose releases the native stream early"[\s\S]*?(?=    const survivor =)/g;
        assert.equal(source.match(dispose)?.length, 1);
        source = source.replace(dispose, `  test("return() releases the native stream early", async () => {
    const stream = api.numbers(1000);
    expect(typeof stream.return).toBe("function");
    expect((await stream.return!()).done).toBe(true);
    expect((await stream.next()).done).toBe(true);
`);
      } else if (name === "errors" && entry === "test/errors.test.ts") {
        // E2 exposes the typed variant separately from Error.name and decodes fields by name.
        for (const variant of ["NotFound", "InvalidAge"]) {
          const legacy = `expect((error as Error).name).toBe("${variant}");`;
          assert.equal(source.split(legacy).length, 2);
          source = source.replace(legacy, `expect(error).toMatchObject({
        category: "typed", moduleId: "examples.errors", errorId: "UsersError",
        variant: "${variant}", message: "${variant}",
      });`);
        }
        for (const [tuple, fields] of [["[77n]", "{ id: 77n }"], ["[-5, 0]", "{ age: -5, min: 0 }"]] as const) {
          const legacy = `expect(payload).toEqual(${tuple});`;
          assert.equal(source.split(legacy).length, 2);
          source = source.replace(legacy, `expect(payload).toStrictEqual(${fields});`);
        }
      } else if (name === "records" && entry === "test/records.test.ts") {
        // Full-1 reports the argument path and reason before calling native code.
        const call = '() => api.make_sample(1, 10, "alpha", "Diagonal")';
        const legacy = `expect(${call}).toThrow(/unknown Axis variant/);`;
        assert.equal(source.split(legacy).length, 2);
        source = 'import { throws } from "node:assert/strict";\n' + source.replace(legacy, `throws(${call}, (error: unknown) =>
      error instanceof TypeError &&
      "path" in error && error.path === "$.args[3]" &&
      "reason" in error && error.reason === "unknown enum variant" &&
      error.message === "$.args[3] unknown enum variant");`);
      }
      await Bun.write(file, source);
    }
  }
}

export async function checkStagedExamples(
  context: StagedConsumerContext, run: Run, retain: Retain, cli: string, cargoMirror: string,
) {
  assert.equal(context.mode, "stage-local");
  assert.equal(context.triple, "linux-x64-gnu");
  const { work, version, sha, report } = context;
  const archive = await fetchExamples();
  await retain("examples.tar.gz", archive);
  const tarball = join(work, "downstream.tar.gz");
  await Bun.write(tarball, archive);
  const stages: Record<string, unknown> = {};
  for (const abi of [1, 2] as const) {
    const variant = abi === 1 ? "legacy" : "full";
    const matrix = join(work, "examples-" + variant);
    await mkdir(matrix);
    await run(matrix, "tar", "-xzf", tarball, "--strip-components=1");
    const python = "python3";
    const script = join(import.meta.dir, "staged_cargo.py");
    await run(matrix, python, script, "extend", cargoMirror, join(matrix, "Cargo.lock"));
    await exactExamplePins(matrix, version);
    if (abi === 2) {
      const original = join(work, "examples-source");
      await mkdir(original);
      await run(original, "tar", "-xzf", tarball, "--strip-components=1");
      await exactExamplePins(original, version);
      await projectFullExamples(matrix);
      const diff = Bun.spawn(["git", "diff", "--no-index", "--", original, matrix], {
        cwd: work, stdout: "pipe", stderr: "pipe",
      });
      const [patch, stderr, code] = await Promise.all([
        new Response(diff.stdout).text(), new Response(diff.stderr).text(), diff.exited,
      ]);
      assert.equal(code, 1, stderr);
      assert(patch.includes("diff --git "));
      await retain("full-examples-projection.patch", patch);
    }
    await configureExamples(matrix, join(matrix, "target"), abi);
    const child = join(matrix, "staged-examples-runner.ts");
    const evidence = join(matrix, "evidence");
    await mkdir(evidence);
    // Run the same exact resolver and assertions with Cargo replacement active.
    await Bun.write(child, `
import { runStagedExampleMatrix } from ${JSON.stringify(import.meta.filename)};
await runStagedExampleMatrix(${JSON.stringify({ matrix, evidence, cli, version, sha, abi })});
`);
    const runner = Bun.spawn([python, script, "run", cargoMirror, process.execPath, "--no-install", child], {
      cwd: matrix, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [output, stderr, code] = await Promise.all([
      new Response(runner.stdout).text(), new Response(runner.stderr).text(), runner.exited,
    ]);
    for (const file of new Bun.Glob("*").scanSync({ cwd: evidence, onlyFiles: true })) {
      await retain(variant + "-" + file, await Bun.file(join(evidence, file)).bytes());
    }
    await retain(variant + "-examples-run.log", stderr);
    await retain(variant + "-examples-cargo-requests.json", output);
    assert.equal(code, 0, stderr);
    const provenance = JSON.parse(output);
    assert.equal(provenance.mode, "stage-local");
    for (const name of ["bffi", "bffi-macros"]) {
      assert(provenance.cargoRequests.includes("/archives/" + name + "-" + version + ".crate"));
    }
    stages[variant] = await Bun.file(join(evidence, "cases.json")).json();
  }
  await retain("examples-report.json", JSON.stringify({
    mode: context.mode, npm: context.registry, cargo: "loopback-sparse", archiveSha, commit,
    sha, tree: report.tree, version, variants: stages, casesPerVariant: 67,
  }, null, 2));
  return "67 legacy and 67 full-1 cases, no skips, exact staged package pins";
}

const runMatrixCommand: Run = async (cwd, ...args) => {
  const child = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "inherit", stdin: "ignore" });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(code, 0, args.join(" "));
  return output.trim();
};

export async function runStagedExampleMatrix(options: {
  matrix: string; evidence: string; cli: string; version: string; sha: string; abi: 1 | 2;
}) {
  const { matrix, evidence, cli, version, sha, abi } = options;
  const run = runMatrixCommand;
  const target = join(matrix, "target");
  await run(matrix, "cargo", "update", "-p", "bffi", "--precise", version);
  await run(matrix, "cargo", "update", "-p", "bffi-macros", "--precise", version);
  const metadata = await exampleResolution(matrix, run, version, sha);
  await Bun.write(join(evidence, "metadata.json"), JSON.stringify(metadata));
  const lockFile = Bun.file(join(matrix, "Cargo.lock"));
  const lock = await lockFile.bytes();
  await Bun.write(join(evidence, "Cargo.lock"), lock);
  await run(matrix, "cargo", "build", "--locked", "--release", "--workspace", "--target-dir", target);
  const cases: Record<string, ReturnType<typeof nativeJUnitCases>> = {};
  for (const [name, count] of Object.entries(tests)) {
    const directory = join(matrix, name);
    const bindings = join(directory, ".bffi");
    await run(matrix, join(target, "release/emit-json-" + name));
    await generateExample(run, directory, cli, bindings, abi);
    if (abi === 2 && rawTests.has(name)) {
      await run(matrix, join(target, "release/emit-legacy-" + name));
      // projectAbi walks up from the input. Give the raw probe its own ABI 1
      // project so it cannot inherit the full-1 config or change the test build.
      const probe = join(matrix, "raw-" + name, ".bffi");
      await mkdir(probe, { recursive: true });
      const config = await Bun.file(join(bindings, "bffi.json")).json();
      await Bun.write(join(probe, "bffi.json"), JSON.stringify({ ...config, abi: 1 }));
      await Bun.write(join(probe, "bffi.api.json"), await Bun.file(join(bindings, "legacy.api.json")).bytes());
      await generateExample(run, directory, cli, probe, 1, join(bindings, "legacy.gen.ts"));
    }
    const junit = join(evidence, name + ".xml");
    const test = "./test/" + name + ".test.ts";
    const path = join(directory, test);
    const source = await Bun.file(path).text();
    assert(source.includes("await bffi({ config:"));
    await Bun.write(path, source.replace("await bffi({ config:", "await bffi({ skipBuild: true, config:"));
    await run(directory, process.execPath, "--no-install", "test", test,
      "--reporter=junit", "--reporter-outfile=" + junit);
    assert.equal(await checkNativeJUnit(junit, name, count), count);
    cases[name] = nativeJUnitCases(await Bun.file(junit).text(), test);
    await Bun.write(join(evidence, "cases.json"), JSON.stringify(cases, null, 2));
    assert.deepEqual(await lockFile.bytes(), lock);
  }
}

async function configureExamples(examples: string, target: string, abi: 1 | 2) {
  for (const name of Object.keys(tests)) {
    const directory = join(examples, name);
    const path = join(directory, ".bffi/bffi.json");
    const config = await Bun.file(path).json();
    assert.equal(config.profile, undefined, "Unexpected profile in pinned example " + name);
    config.abi = abi;
    config.crate.targetDir = relative(directory, target);
    if (abi === 2 && name === "event-loop") config.module = "eventLoop";
    await Bun.write(path, JSON.stringify(config, null, 2) + "\n");
  }
}

async function generateExample(
  run: Run, cwd: string, cli: string, bindings: string, abi: 1 | 2, output = join(bindings, "api.gen.ts"),
) {
  await run(cwd, process.execPath, "--no-install", cli, "codegen", join(bindings, "bffi.api.json"),
    "--abi", String(abi), "-o", output);
}

async function exactExamplePins(examples: string, version: string) {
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
}

async function exampleResolution(examples: string, run: Run, version: string, checkout: string) {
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
  return graph;
}
