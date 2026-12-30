/**
 * Tests for the full-pipeline trust gate: `bffi()` only dlopens a
 * raw `libraryPath` when the call passes `trust: "explicit"` -
 * platform-package resolution is the default. The gate runs before
 * ANY pipeline work (config discovery included), so the tests need
 * no mocks beyond a config path that must not be reached.
 *
 * Run with `bun test packages/bffi`.
 */
import { describe, expect, test } from "bun:test";

import { bffi, type DynamicFullApi } from "#bffi";

const MISSING = "Z:/bffi-pipeline-test-missing/.bffi/bffi.json";

describe("bffi() trust gate", () => {
  test("libraryPath without trust: 'explicit' throws before any pipeline work", async () => {
    await expect(
      bffi({ libraryPath: "Z:/bffi-pipeline-test-missing/fake.dll", config: MISSING }),
    ).rejects.toThrow(
      'libraryPath is an explicit trust decision - pass trust: "explicit" to load ' +
        "a specific binary path (default: platform-package resolution)",
    );
  });

  test("trust: 'explicit' passes the gate and proceeds to the pipeline", async () => {
    // The gate passes; the pipeline then fails on the missing config -
    // a DIFFERENT error, proving the gate is not what threw.
    await expect(
      bffi({
        libraryPath: "Z:/bffi-pipeline-test-missing/fake.dll",
        trust: "explicit",
        config: MISSING,
      }),
    ).rejects.toThrow(/bffi config not found/);
  });

  test("no libraryPath: the gate does not apply", async () => {
    await expect(bffi({ config: MISSING })).rejects.toThrow(/bffi config not found/);
  });
});

test("installed full-1 artifact uses the configured output without Cargo", async () => {
  const { spyOn } = await import("bun:test");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { manageSession } = await import("#bffi");
  const ffi = await import("bun:ffi");
  const { fullSource, mockFullImage } = await import("./testdata/full-open.mock.ts");
  const root = await mkdtemp(join(tmpdir(), "bffi-installed-"));
  const config = join(root, ".bffi", "bffi.json");
  const mock = mockFullImage();
  const open = spyOn(ffi, "dlopen").mockImplementation(mock.dlopen as never);
  const spawn = spyOn(Bun, "spawn");
  try {
    await Bun.write(
      config,
      JSON.stringify({
        bffi: 1,
        version: "test",
        module: "mixed",
        rust: "must-not-be-spawned",
        crate: { dir: "nested", name: "mixed", binary: "mixed", emitJsonBin: "generate" },
        libraryPath: "installed.so",
        files: ["contract.json"],
        generate: { outFile: "bindings/api.ts", runtime: "installed-runtime" },
      }),
    );
    await Bun.write(join(root, "installed.so"), "");
    await Bun.write(join(root, ".bffi", "contract.json"), fullSource);
    const api = await bffi<DynamicFullApi>({ config });
    expect((api.add as (a: number, b: number) => number)(3, 4)).toBe(7);
    expect(await Bun.file(join(root, ".bffi", "bindings", "api.ts")).text()).toContain(
      'from "installed-runtime"',
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(mock.counters.dlopen).toBe(1);
    await manageSession(api).close({ timeoutMs: 0 });
  } finally {
    open.mockRestore();
    spawn.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
