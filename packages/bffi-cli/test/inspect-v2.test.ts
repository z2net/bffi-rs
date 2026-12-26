// SPDX-License-Identifier: MIT
import { afterAll, expect, spyOn, test } from "bun:test";
import * as ffi from "bun:ffi";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectRuntimeV2 } from "@z2net/bffi";

const dir = mkdtempSync(join(tmpdir(), "bffi-cli-v2-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const entry = join(import.meta.dir, "../bin/bffi.ts");
// Exact canonical output of the classes feature, checked against Rust below.
const path = join(import.meta.dir, "testdata/classes-v2.json");
const source = await Bun.file(path).text();
const param = (name: string) => ({ name, ts: "number", abi: "u32" });
function run(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, entry, "inspect", "--v2", path, ...args], { cwd: dir });
  return { code: proc.exitCode, text: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

test("static bounded report has no runtime claims or native side effects", async () => {
  const invalid = join(dir, "invalid.json");
  await Bun.write(invalid, source.replace('"abiVersion":2', '"abiVersion":3'));
  const open = spyOn(ffi, "dlopen");
  try {
    const api = await inspectRuntimeV2(path, { typed: true });
    const result = run("--typed", "--json", "--compare", path);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.text)).toMatchObject({
      version: 2,
      metadataEvidence: api.metadataEvidence,
      verification: "unchecked",
      negotiatedCapabilities: null,
      supportedProfile: null,
      transportFidelity: "unchecked",
      rustSignatures: null,
      comparison: { equal: true },
    });
    await expect(inspectRuntimeV2(path, { library: "missing.so", compare: invalid })).rejects.toMatchObject({
      reason: "UNSUPPORTED_VERSION",
    });
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
  expect(run("--typed").text).toContain("class counter");
  const other = run("--library", "missing.so", "--compare", invalid, "--json");
  expect(other.code).toBe(2);
  expect(JSON.parse(other.text)).toMatchObject({
    input: "compare",
    stage: "semantics",
    reason: "UNSUPPORTED_VERSION",
    support: "unsupported",
  });
});

test("v2 failures keep stages and omit source values and private paths", async () => {
  for (const args of [
    ["--v2"],
    ["--typed", "--typed"],
    ["--library"],
    ["--compare", path, "--compare-v1", path],
    ["--library", "a", "--library", "b"],
  ]) {
    expect(run("--json", ...args).code).toBe(1);
  }
  const bad = join(dir, "bad.json");
  await Bun.write(bad, '{"message":"private-value",');
  const malformed = run("--compare", bad, "--json");
  expect(JSON.parse(malformed.text)).toMatchObject({ stage: "shape", reason: "INVALID_JSON" });
  expect(malformed.text).not.toContain("private-value");
  const missing = run("--library", "private-value.so", "--json");
  expect(JSON.parse(missing.text)).toMatchObject({ verification: "error", stage: "load", path: "--library" });
  expect(missing.text).not.toContain("private-value");
  expect(missing.stderr).toBe("");
  await Bun.write(bad, source.replace(/sha256:[a-f0-9]{64}/, "sha256:" + "0".repeat(64)));
  expect(JSON.parse(run("--compare", bad, "--json").text)).toMatchObject({
    stage: "canonical-hash",
    path: "$.contractHash",
  });
});

test("cross-schema diff is a limited projection and never compares unrelated hashes", async () => {
  const legacy = join(dir, "legacy.json");
  await Bun.write(
    legacy,
    JSON.stringify({ bffi: 1, module: "lookup", exportsHash: "42", functions: [], classes: [] }),
  );
  const result = run("--compare-v1", legacy, "--json");
  expect(result.code).toBe(2);
  expect(JSON.parse(result.text).comparison).toEqual({
    scope: "v2-to-v1-function-transports",
    projectionEqual: false,
    compatibility: "unknown",
    transportFidelity: "unknown",
    changes: [{ path: "$.functions[add]", kind: "removed", classification: "unknown" }],
  });
  await Bun.write(
    legacy,
    JSON.stringify({
      bffi: 1,
      module: "lookup",
      exportsHash: "42",
      functions: [
        {
          name: "add",
          export: "bffi_add",
          docs: ["private-doc"],
          params: [param("a"), param("b")],
          ret: { ts: "number", abi: "u32" },
          out: "u32",
        },
      ],
      classes: [],
    }),
  );
  const projected = run("--compare-v1", legacy, "--json");
  expect(projected.code).toBe(0);
  expect(JSON.parse(projected.text).comparison).toMatchObject({
    projectionEqual: true,
    compatibility: "unknown",
  });
  expect(projected.text).not.toContain("private-doc");
});

test.skipIf(process.env.BFFI_CLASSES_E2E !== "1")("real typed class probe agrees with the CLI", async () => {
  const root = join(import.meta.dir, "../../../target/classes/release");
  const binary = join(root, ffi.suffix === "dll" ? "runtime_v2.dll" : "libruntime_v2." + ffi.suffix);
  const emit = Bun.spawnSync([join(root, process.platform === "win32" ? "runtime-v2.exe" : "runtime-v2")]);
  expect(emit.exitCode).toBe(0);
  expect(emit.stdout.toString()).toBe(source);
  const api = await inspectRuntimeV2(path, { library: binary });
  const result = run("--typed", "--library", binary, "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.text)).toMatchObject({
    metadataEvidence: { surface: "typed", requiresOwner: true },
    supportedProfile: "bounded-1",
    verification: "abi-capabilities-and-hash",
    negotiatedCapabilities: api.negotiatedCapabilities,
    transportFidelity: "E1 negotiated",
  });
  expect(api.negotiatedCapabilities).toContain("classes");
});

test.skipIf(process.env.BFFI_TYPED_E2E !== "1")(
  "contract changes are classified separately from verification",
  async () => {
    const emit = Bun.spawnSync([
      join(
        import.meta.dir,
        "../../../target/typed/release",
        process.platform === "win32" ? "runtime-v2.exe" : "runtime-v2",
      ),
    ]);
    expect(emit.exitCode).toBe(0);
    const other = join(dir, "typed.json");
    await Bun.write(other, emit.stdout);
    const result = run("--compare", other, "--json");
    expect(result.code).toBe(2);
    const report = JSON.parse(result.text);
    expect(report.verification).toBe("unchecked");
    expect(report.comparison.changes).toContainEqual({
      path: "$.classes[counter]",
      kind: "removed",
      classification: "potentially-breaking",
    });
    expect(report.comparison.changes).toContainEqual({
      path: "$.functions[bytes]",
      kind: "added",
      classification: "added",
    });
    expect(result.text).not.toContain('"before":');
  },
);
