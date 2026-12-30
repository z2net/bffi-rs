// SPDX-License-Identifier: MIT
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { failure, type Resolved } from "./types.ts";

// The project and local file system are trusted. Never follow a redirected
// cache directory or replace a foreign/ambiguous owner.
export function directory(path: string, create = false) {
  if (create) {
    try {
      mkdirSync(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  if (!lstatSync(path).isDirectory()) throw new Error(`expected a real directory: ${path}`);
}

export function regular(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`expected a private regular file: ${path}`);
  return stat;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const local = hostname();
function marker(item: Resolved, token: string, pid: number, reader?: string) {
  return JSON.stringify({ format: "bffi-build/1", target: item.target, host: local, token, pid, reader });
}

function release(path: string, expected: string) {
  if (regular(path).size !== Buffer.byteLength(expected) || readFileSync(path, "utf8") !== expected) {
    throw new Error(`changed ownership at ${path}`);
  }
  unlinkSync(path);
}

// A reader covers Bun's deferred input reads through onEnd. Only this
// invocation can release its token. Unknown or abandoned readers block pruning.
export function pin(item: Resolved, id: string) {
  const token = crypto.randomUUID();
  const path = join(item.target, ".using-" + id + "-" + token);
  const owner = marker(item, token, process.pid, id);
  writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
  return () => release(path, owner);
}

export function busy(item: Resolved, id: string) {
  return readdirSync(item.target).some((name) => name.startsWith(".using-" + id + "-"));
}

function claim(item: Resolved, lock: string) {
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return;
    throw error;
  }
  const token = crypto.randomUUID();
  const path = join(lock, token);
  const owner = marker(item, token, process.pid);
  try {
    writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
  } catch (cause) {
    // Never remove ambiguous contents, even on a failed write.
    if (!readdirSync(lock).length) rmdirSync(lock);
    throw cause;
  }
  return () => {
    directory(lock);
    release(path, owner);
    rmdirSync(lock);
  };
}

export function checkLayout(item: Resolved, create = false) {
  for (const dir of [join(item.crateDir, "target"), join(item.crateDir, "target/bffi-plugin"), item.target]) {
    directory(dir, create);
  }
}

// Explicit offline recovery only. The caller first verifies that no Cargo
// children, bundlers or external consumers remain. Never infer death from age.
export function recover(item: Resolved, token: string, reader?: string) {
  checkLayout(item);
  if (
    typeof token !== "string" ||
    !uuid.test(token) ||
    (reader !== undefined && (typeof reader !== "string" || !/^[0-9a-f]{64}$/.test(reader)))
  ) {
    throw new Error("invalid bffi owner token or snapshot id");
  }
  const lock = join(item.target, ".building");
  if (!reader) {
    directory(lock);
    const contents = readdirSync(lock);
    if (contents.length !== 1 || contents[0] !== token) throw new Error("unknown or changed .building owner");
  }
  const file = reader ? join(item.target, `.using-${reader}-${token}`) : join(lock, token);
  if (regular(file).size > 8192) throw new Error("unrecognized bffi owner");
  const raw = readFileSync(file, "utf8");
  const { pid } = JSON.parse(raw) as { pid: number };
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff || raw !== marker(item, token, pid, reader)) {
    throw new Error("unrecognized bffi owner or foreign host");
  }
  try {
    process.kill(pid, 0);
    throw new Error(`bffi owner PID ${pid} is still present`);
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) throw cause;
  }
  // A competing recovery cannot unlink a successor's random token. Only
  // the winner of unlink may attempt to remove the now empty directory.
  release(file, raw);
  if (!reader) rmdirSync(lock);
}

export async function guarded<T>(item: Resolved, run: () => Promise<T>) {
  const lock = join(item.target, ".building");
  let unlock;
  try {
    checkLayout(item, true);
    const start = performance.now();
    while (!(unlock = claim(item, lock))) {
      const elapsed = performance.now() - start;
      if (elapsed >= 60000)
        throw new Error("writer still busy after 60s. Check .building before offline recovery");
      try {
        directory(lock);
        const files = readdirSync(lock);
        if (elapsed >= 1000 && (files.length !== 1 || !uuid.test(files[0] ?? ""))) {
          throw new Error("busy or unknown .building owner. Inspect locally before offline recovery");
        }
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
      }
      await Bun.sleep(50);
    }
  } catch (cause) {
    throw failure(item.alias, "cargo build", lock, cause);
  }
  try {
    return await run();
  } finally {
    unlock();
  }
}
