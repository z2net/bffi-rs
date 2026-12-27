import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CString, JSCallback, dlopen, ptr, type Pointer } from "bun:ffi";

const [mode, cycle, repo, library, schema] = process.argv.slice(2);
assert(process.platform === "win32" && (mode === "legacy" || mode === "full-1"));
assert(cycle === "1" || cycle === "2");
assert(repo && library && schema);

const runtime = await import(pathToFileURL(join(repo, "packages/bffi/src/index.ts")).href);
const legacy = await import(pathToFileURL(join(repo, "packages/bffi/src/legacy.ts")).href);
const source = await readFile(schema, "utf8");
const kernel = dlopen("kernel32.dll", { GetCurrentThreadId: { args: [], returns: "u32" } });
const threadId = kernel.symbols.GetCurrentThreadId;
const ownerTid = threadId();
const correlation = "w17-g5-0001";
const expected = `pong:${correlation}`;

function trace(event: string, detail: Record<string, unknown> = {}) {
  process.stdout.write(
    "G5_JS " +
      JSON.stringify({
        event,
        cycle: Number(cycle),
        correlation,
        pid: process.pid,
        tid: threadId(),
        ...detail,
      }) +
      "\n",
  );
}

interface Api extends Disposable {
  webview_open(config: {
    url: string;
    html: null;
    title: string;
    width: number;
    height: number;
    devtools: boolean;
  }): bigint;
  webview_bind_ipc(handle: bigint, ticket: unknown): void;
  webview_ipc_reply(handle: bigint, reply: string): void;
  webview_eval(handle: bigint, script: string): void;
  webview_close(handle: bigint): void;
  webview_poll_exit(): boolean;
  loop_pump(): bigint;
  pump(): number;
  callbacks: { bind(name: string, body: (request: string) => boolean): { revoke(): void } };
}

const observations = new Map<string, { value: string; userAgent: string }>();
const page = await readFile(join(import.meta.dir, "page.html"), "utf8");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/") {
      return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (request.method === "POST" && path === "/observe") {
      const body: unknown = await request.json();
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        !("correlation" in body) ||
        !("phase" in body) ||
        !("value" in body)
      )
        return new Response(null, { status: 400 });
      const { correlation: id, phase, value } = body;
      if (
        id !== correlation ||
        typeof phase !== "string" ||
        !["ready", "active", "revoked"].includes(phase) ||
        typeof value !== "string" ||
        observations.has(phase)
      )
        return new Response(null, { status: 400 });
      observations.set(phase, { value, userAgent: request.headers.get("user-agent") ?? "" });
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  },
});

type LegacySymbols = {
  bffi_callback_bind: (
    ret: number,
    signature: Pointer,
    length: number,
    callback: bigint,
    out: BigUint64Array,
  ) => number;
  bffi_callback_revoke: (ticket: bigint) => number;
};

let api: Api;
let unsetLegacy: (() => void) | undefined;
let keepLegacyImage: unknown;
let handle: bigint | undefined;
let binding: { ticket: unknown; revoke(): void } | undefined;
let callbackError: unknown;
let count = 0;

function onRequest(request: string): boolean {
  count++;
  trace("callback", { count });
  assert.equal(threadId(), ownerTid);
  assert.deepEqual(JSON.parse(request), { method: "echo", args: [correlation, "active"] });
  assert.equal(count, 1);
  assert(handle);
  api.webview_ipc_reply(handle, JSON.stringify({ value: expected }));
  return true;
}

function bindLegacy(raw: LegacySymbols) {
  const trampoline = new JSCallback(
    (pointer: Pointer) => {
      try {
        onRequest(new CString(pointer).toString());
      } catch (error) {
        callbackError = error;
      }
    },
    { args: ["ptr"], returns: "void" },
  );
  const types = new Uint8Array([runtime.TAG_STR]);
  const out = new BigUint64Array(1);
  let ticket: bigint;
  try {
    assert(trampoline.ptr !== null);
    assert.equal(raw.bffi_callback_bind(runtime.TAG_UNIT, ptr(types), 1, BigInt(trampoline.ptr), out), 0);
    const bound = out[0];
    assert(bound);
    ticket = bound;
  } catch (error) {
    trampoline.close();
    throw error;
  }
  return {
    ticket,
    revoke() {
      assert.equal(raw.bffi_callback_revoke(ticket), 0);
      trampoline.close();
    },
  };
}

function pump() {
  if (callbackError) throw callbackError;
  if (mode === "legacy") api.loop_pump();
  else api.pump();
  if (callbackError) throw callbackError;
}

async function waitFor<T>(label: string, read: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  do {
    pump();
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(5);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function closeWindow() {
  if (handle === undefined) return;
  const window = handle;
  handle = undefined;
  api.webview_close(window);
  await waitFor("native window and event loop shutdown", () => (api.webview_poll_exit() ? true : undefined));
}

try {
  trace("start", { mode, library, schema });
  let openBinding: () => NonNullable<typeof binding>;
  if (mode === "legacy") {
    const json = JSON.parse(source);
    const raw = legacy.initializeLib(json, library, { runtime: true, async: false, callbacks: true });
    keepLegacyImage = raw;
    api = legacy.createApiFromLib(json, raw);
    unsetLegacy = () => runtime.unsetJsThread(raw);
    openBinding = () => bindLegacy(raw);
  } else {
    api = runtime.load(source, library, { limit: 8 });
    openBinding = () => {
      const ticket = api.callbacks.bind("wry_ipc", onRequest);
      return { ticket, revoke: () => ticket.revoke() };
    };
  }

  const session = runtime.manageSession(api);
  trace("owner_registered", { mode });
  try {
    binding = session.run(openBinding);
    assert(binding, "Missing IPC binding");
    const activeBinding = binding;
    const activeHandle: bigint = session.run((owner: Api) => {
      handle = owner.webview_open({
        url: server.url.href,
        html: null,
        title: `W17 G5 ${mode} ${cycle}`,
        width: 700,
        height: 420,
        devtools: false,
      });
      assert(typeof handle === "bigint" && handle > 0n, "Invalid webview handle");
      owner.webview_bind_ipc(handle, activeBinding.ticket);
      return handle;
    });

    const ready = await waitFor("page navigation", () => observations.get("ready"));
    assert.equal(ready.value, "waiting");
    assert.match(ready.userAgent, /\bEdg\//);
    trace("page_ready", ready);

    session.run((owner: Api) => owner.webview_eval(activeHandle, 'window.g5Probe("active")'));
    const active = await waitFor("active DOM", () => observations.get("active"));
    assert.equal(active.value, expected);
    assert.equal(count, 1);
    trace("dom_active", active);

    session.run(() => activeBinding.revoke());
    binding = undefined;
    trace("revoked", { count });
    session.run((owner: Api) => owner.webview_eval(activeHandle, 'window.g5Probe("revoked")'));
    const revoked = await waitFor("revoked DOM", () => observations.get("revoked"));
    assert.match(revoked.value, mode === "legacy" ? /callback handle/i : /^full-1 status 4$/);
    assert.equal(count, 1);
    trace("dom_revoked", { ...revoked, count });
  } finally {
    // Leave the isolate and native image alive throughout both retirement steps.
    // Let failed callbacks drain before attempting cleanup.
    callbackError = undefined;
    try {
      binding?.revoke();
    } finally {
      try {
        trace("close_requested");
        await closeWindow();
        trace("window_closed");
      } finally {
        const result = await session.close({ pump, timeoutMs: 15_000 });
        trace("session_close", { result });
        assert.equal(result, "closed");
        if (unsetLegacy) {
          unsetLegacy();
          trace("legacy_owner_unset");
        } else {
          // This repeated close also verifies the sticky retirement acknowledgement.
          assert.equal(await session.close({ pump, timeoutMs: 15_000 }), "closed");
          trace("full_owner_retired");
        }
      }
    }
  }
  trace("complete", { count });
} finally {
  void keepLegacyImage;
  server.stop(true);
  kernel.close();
}
