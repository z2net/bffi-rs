// SPDX-License-Identifier: MIT
// Generate a closed module over one plugin snapshot. No runtime path, bytes,
// program, command line, environment variable or loader option is accepted.
export function embedded(asset: string, id: string, digest: string, size: number) {
  return `import encoded from "./${asset}" with { type: "base64" };
import { dirname, join } from "node:path";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";

export const embeddedId: string = "${id}";
const digest = "${digest}";
const size = ${size};
let opened = false;

function checkFolder(path: string) {
  const file = lstatSync(path);
  if (!file.isDirectory() || file.uid !== process.getuid?.() || (file.mode & 0o7777) !== 0o700)
    throw new Error("expected private owner directory");
}

function location() {
  if (!Bun.isStandaloneExecutable || process.platform !== "linux" || process.arch !== "x64" ||
      Bun.version !== "${Bun.version}")
    throw new Error("expected matching Linux x64 Bun standalone");
  const root = dirname(process.execPath);
  if (realpathSync(root) !== root) throw new Error("expected canonical installation path");
  checkFolder(root);
  const dir = join(root, ".bffi-" + embeddedId);
  return { dir, path: join(dir, "native.so"), receipt: join(dir, "owner") };
}

function verify(bytes: Uint8Array) {
  if (bytes.length !== size || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("embedded digest mismatch");
}

function readOwned(path: string, length: number) {
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() ||
      (file.mode & 0o7777) !== 0o400 || file.size !== length)
    throw new Error("unexpected embedded file");
  return readFileSync(path);
}

function verified() {
  const placement = location();
  checkFolder(placement.dir);
  if (readdirSync(placement.dir).length !== 2) throw new Error("unexpected embedded inventory");
  const token = readOwned(placement.receipt, 36).toString();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token))
    throw new Error("invalid installation receipt");
  verify(readOwned(placement.path, size));
  return { ...placement, token };
}

function offline(options: { offline: true }) {
  if (!Bun.isMainThread || options?.offline !== true || opened)
    throw new Error("use a fresh offline maintenance process");
}

export function installEmbedded(options: { offline: true }): string {
  offline(options);
  const { dir, path, receipt } = location();
  const bytes = Buffer.from(encoded, "base64");
  verify(bytes);
  const token = crypto.randomUUID();
  // Exclusive generation. A failed installation is left for offline review.
  mkdirSync(dir, { mode: 0o700 });
  checkFolder(dir);
  writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
  writeFileSync(receipt, token, { flag: "wx", mode: 0o400 });
  if (verified().token !== token) throw new Error("installation changed");
  return token;
}

export function retireEmbedded(options: { offline: true; token: string }): void {
  offline(options);
  const { dir, path, receipt, token } = verified();
  if (options.token !== token) throw new Error("wrong installation receipt");
  unlinkSync(path);
  unlinkSync(receipt);
  rmdirSync(dir);
}

function installedPath() {
  const { path } = verified();
  opened = true;
  return path;
}
`;
}
