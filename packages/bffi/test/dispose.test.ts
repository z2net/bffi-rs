/**
 * Tests for the per-library disposal registry and the Bun 1.4
 * memory-pressure hook.
 *
 * Run with `bun test packages/bffi`.
 */
import { describe, expect, test } from "bun:test";

import {
  disposeLib,
  installMemoryPressureGC,
  makeLibDisposer,
  manageSession,
  registerDisposer,
} from "#bffi/runtime/dispose.ts";
import type { FfiLib } from "#bffi/runtime/error.ts";

function fakeLib(): FfiLib {
  return {} as FfiLib;
}

describe("dispose registry", () => {
  test("disposeLib runs every registered closer exactly once", () => {
    const lib = fakeLib();
    const ran: string[] = [];
    const set = (() => {
      // The registry is exercised through bindJsCallback in e2e; the
      // unit pins the set contract directly.
      const s1 = registerDisposer(lib, () => ran.push("a"));
      registerDisposer(lib, () => ran.push("b"));
      return s1;
    })();
    expect(set.size).toBe(2);

    makeLibDisposer(lib)[Symbol.dispose]();
    expect(ran.toSorted()).toEqual(["a", "b"]);

    // Idempotent: the set was cleared.
    makeLibDisposer(lib)[Symbol.dispose]();
    expect(ran).toHaveLength(2);
    disposeLib(lib);
    expect(ran).toHaveLength(2);
  });

  test("a closer removed from the set is not run", () => {
    const lib = fakeLib();
    let ran = 0;
    const closer = (): void => {
      ran += 1;
    };
    const set = registerDisposer(lib, closer);
    set.delete(closer);
    disposeLib(lib);
    expect(ran).toBe(0);
  });

  test("a failed closer does not prevent the rest; failed closures can be retried", () => {
    const lib = fakeLib();
    let fail = true;
    let closed = 0;
    registerDisposer(lib, () => {
      if (fail) throw new Error("temporary failure");
    });
    registerDisposer(lib, () => {
      closed++;
      disposeLib(lib);
    });
    expect(() => disposeLib(lib)).toThrow(AggregateError);
    expect(closed).toBe(1);
    fail = false;
    expect(() => disposeLib(lib)).not.toThrow();
    expect(closed).toBe(1);
  });

  test("disposeLib on an unknown lib is a no-op", () => {
    expect(() => disposeLib(fakeLib())).not.toThrow();
  });
});

describe("installMemoryPressureGC", () => {
  test("installs once, uninstalls, installs again", () => {
    const uninstall = installMemoryPressureGC();
    const second = installMemoryPressureGC();
    expect(typeof uninstall).toBe("function");
    // The second install is a no-op stub.
    expect(second()).toBeUndefined();

    uninstall();
    // After uninstall a fresh install works again.
    const reinstall = installMemoryPressureGC();
    expect(typeof reinstall).toBe("function");
    reinstall();
  });
});

describe("managed admission and completion", () => {
  test("invalid budgets preserve admission, concurrent drains and aborted waits report pending", async () => {
    const lib = fakeLib();
    const session = manageSession(makeLibDisposer(lib));
    const alias = manageSession(makeLibDisposer(lib));
    await expect(session.close({ timeoutMs: Infinity })).rejects.toThrow(RangeError);
    expect(session.state).toBe("open");
    const closer = () => expect(session.state).toBe("closing");
    const set = registerDisposer(lib, closer, true);
    const controller = new AbortController();
    const draining = session.close({
      timeoutMs: 1000,
      signal: controller.signal,
      pump: () => controller.abort(),
    });
    expect(alias.state).toBe("closing");
    expect(await alias.close({ timeoutMs: 0 })).toBe("pending");
    expect(await draining).toBe("pending");
    expect(() => alias.run(() => 1)).toThrow(/closing/);
    await expect(
      session.close({
        timeoutMs: 1000,
        pump: () => {
          throw new Error("pump failed");
        },
      }),
    ).rejects.toThrow("pump failed");
    expect(await alias.close({ timeoutMs: 1000, pump: () => set.delete(closer) })).toBe("closed");
    expect(session.state).toBe("closed");
    expect(await session.close({ timeoutMs: 0 })).toBe("closed");
  });

  test("reentrant close includes registrations made before the export returns", async () => {
    const lib = fakeLib();
    const session = manageSession(makeLibDisposer(lib));
    let released = 0;
    const result = session.run(() => {
      const close = session.close({ timeoutMs: 100 });
      registerDisposer(lib, () => released++);
      return close;
    });
    expect(await result).toBe("closed");
    expect(released).toBe(1);
  });
});
