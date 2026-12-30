import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "bffi-inspect-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const entry = join(import.meta.dir, "../bin/bffi.ts");

function run(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, entry, "inspect", "--abi", "1", ...args], { cwd: dir });
  return { code: proc.exitCode, text: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

test("inspect process: human output, JSON drift, missing files, bad input and usage", async () => {
  const schema = { bffi: 1, module: "tiny", functions: [], classes: [], exportsHash: "42" };
  await Bun.write(join(dir, "a.json"), JSON.stringify(schema));
  await Bun.write(join(dir, "b.json"), JSON.stringify({ ...schema, exportsHash: "0" }));
  await Bun.write(join(dir, "broken.json"), '{"password":"private",');
  expect(run("a.json").text).toContain("exportsHash 42");
  const same = run("--json", "a.json", "--compare", "a.json");
  expect(same.code).toBe(0);
  expect(JSON.parse(same.text)).toMatchObject({
    version: 1,
    command: "inspect",
    ok: true,
    libraryCheck: "unchecked",
  });
  const drift = run("a.json", "--compare", "b.json", "--json");
  expect(drift.code).toBe(2);
  expect(JSON.parse(drift.text).comparison.changes[0]).toContain("$.exportsHash");
  const human = run("a.json", "--compare", "b.json");
  expect(human.code).toBe(2);
  expect(human.text).toContain(JSON.parse(drift.text).comparison.changes[0]);
  expect(human.text).toContain("modified [unknown]");
  for (const [stage, args] of [
    ["parse", ["broken.json"]],
    ["read", ["missing.json"]],
    ["library", ["a.json", "--library", "missing.so"]],
  ] as const) {
    const result = run(...args, "--json");
    expect(result.code).toBe(2);
    expect(JSON.parse(result.text)).toMatchObject({ version: 1, ok: false });
    expect(JSON.parse(result.text).stage).toBe(stage);
    expect(result.stderr).toBe("");
    expect(result.text).not.toContain("private");
  }
  expect(run("broken.json").stderr).toContain("[parse] broken.json");
  expect(run("a.json", "--library").code).toBe(1);
  expect(run("a.json", "--library", "a", "--library", "b").code).toBe(1);
});

// Same opt-in build and path as e2e-async.test.ts. Never build from the inspector.
test.skipIf(process.env.BFFI_E2E !== "1")("trusted mixed cdylib handshake and stale metadata", async () => {
  const release = join(import.meta.dir, "../../../target/async-fixture/release");
  const binary = join(
    release,
    process.platform === "win32"
      ? "async_fixture.dll"
      : process.platform === "darwin"
        ? "libasync_fixture.dylib"
        : "libasync_fixture.so",
  );
  const emit = Bun.spawnSync([
    join(release, process.platform === "win32" ? "async-fixture.exe" : "async-fixture"),
  ]);
  expect(emit.exitCode).toBe(0);
  const schema = JSON.parse(emit.stdout.toString());
  const path = join(dir, "mixed.json");
  await Bun.write(path, emit.stdout);
  const result = run(path, "--library", binary, "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.text)).toMatchObject({
    ok: true,
    libraryCheck: "abi-and-hash",
    features: { async: true, stream: true },
    expected: { exportsHash: schema.exportsHash },
  });
  expect(run(path).text).toContain("counter.doubled");
  await Bun.write(path, JSON.stringify({ ...schema, exportsHash: "0" }));
  expect(run(path).code).toBe(0);
  const stale = run(path, "--library", binary, "--json");
  expect(stale.code).toBe(2);
  expect(JSON.parse(stale.text).verification).toBe("mismatch");
  expect(JSON.parse(stale.text).error).toContain("exports hash mismatch");
  expect(JSON.parse(stale.text).error).toContain(`manifest 0, binary ${schema.exportsHash}`);
  await Bun.write(path, JSON.stringify({ ...schema, abiVersion: 2 }));
  expect(run(path, "--library", binary).stderr).toContain("ABI version mismatch");
  await Bun.write(path, JSON.stringify({ ...schema, exportsHash: undefined }));
  expect(JSON.parse(run(path, "--library", binary, "--json").text).libraryCheck).toBe("abi-only");
});
