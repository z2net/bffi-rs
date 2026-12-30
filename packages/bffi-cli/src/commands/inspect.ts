import { inspectContract, type Inspection, type FullInspection, type FunctionJson } from "@z2net/bffi";
import { EXIT, describeError, writeErr, writeOut } from "#cli/output.ts";

import { parseAbi, projectAbi } from "./abi.ts";

import { failV2, inspectV2Cmd } from "./inspect-v2.ts";

export const usage =
  "bffi inspect <manifest.json> [--compare <other.json>] [--library <trusted-cdylib>] [--json] [--abi 1|2] [--profile full-1|fast-1]";

const fields = (items: { name: string; ts: string }[]) => items.map((f) => `${f.name}: ${f.ts}`).join(", ");

function render(report: Inspection): string {
  const { manifest: m, features, expected, libraryCheck, comparison, declarations } = report;
  const lines = [
    `${m.module} | schema ${m.bffi} | expected ABI ${expected.abiVersion} (runtime ${report.runtimeAbiVersion}) | exportsHash ${expected.exportsHash ?? "absent"}`,
    `Library: ${libraryCheck} | Rust signatures unavailable in schema v1`,
    `Loader features: ${Object.entries(features)
      .filter(([, on]) => on)
      .map(([name]) => name)
      .join(", ")}`,
    "TypeScript | C ABI (bun:ffi) | Parameter transports -> return | Out",
  ];
  function signature(symbol: string) {
    const c = declarations[symbol];
    if (!c) throw new Error(`missing declaration: ${symbol}`);
    return `${symbol}(${c.args.join(", ")}) -> ${c.returns}`;
  }
  function row(fn: FunctionJson, prefix = "", receiver = false) {
    const params = fn.params.map((p) => `${p.name}: ${p.ts}`);
    const abi = fn.params.map((p) => String(p.abi));
    if (receiver) abi.unshift("self");
    lines.push(
      `${prefix}${fn.name}(${params.join(", ")}): ${fn.ret.ts} | ${signature(fn.export)} | (${abi.join(", ")}) -> ${fn.ret.abi} | ${fn.out ?? "-"}`,
    );
  }
  for (const fn of m.functions) row(fn);
  for (const cls of m.classes) {
    lines.push(`class ${cls.name} (release ${signature(cls.release)})`);
    row(cls.constructor, cls.name + ".");
    for (const field of cls.fields) {
      lines.push(`${cls.name}.${field.name}: ${field.ts} | ${signature(field.export)} | self | ${field.out}`);
    }
    for (const method of cls.methods) row(method, cls.name + ".", true);
  }
  for (const record of m.records) lines.push(`record ${record.name} { ${fields(record.fields)} }`);
  for (const item of m.enums) {
    lines.push(
      `enum ${item.name}: ${item.variants.map((v) => (v.fields ? `${v.name}(${fields(v.fields)})` : v.name)).join(", ")}`,
    );
  }
  for (const item of m.errors) {
    lines.push(
      `error ${item.name}: ${item.variants.map((v) => `${v.name}(${fields(v.fields)})=${v.code}`).join(", ")}`,
    );
  }
  if (comparison) {
    lines.push(comparison.equal ? "Identical manifests" : "Manifest changes:");
    for (const [i, change] of comparison.structuredChanges.entries()) {
      lines.push(`${change.kind} [${change.classification}] ${comparison.changes[i]}`);
    }
  }
  const output = Bun.stripANSI(lines.join("\n"));
  const limit = 64 * 1024;
  return output.length > limit
    ? output.slice(0, limit) +
        "\nWarning: display truncated at 64 Ki characters. Use --json for full metadata."
    : output;
}

function renderFull({
  manifest: m,
  rows,
  callbacks,
  operations,
  limits,
  verification,
  comparison,
}: FullInspection | import("@z2net/bffi").FastInspection) {
  const lines = [
    `${m.module} | ${m.profile} | ABI ${m.abiVersion} | schema ${m.bffi} | Wire ${m.wireVersion} | E${m.errorVersion}`,
    `Contract ${m.contractHash} | verification ${verification}`,
    `Capabilities: ${m.required.join(", ")}`,
    `Limits: ${JSON.stringify(limits)}`,
    ...m.types.map((type) => `${type.kind} ${type.id} ${JSON.stringify(type)}`),
    ...m.classes.map(
      (klass) =>
        `class ${klass.id} ${klass.ownership}/${klass.flavor} clone=${klass.clone} pool=${JSON.stringify(klass.pool)}`,
    ),
    ...rows.map((item) => {
      const { index, classIndex, row, entry } = item;
      const klass = classIndex === null ? undefined : m.classes[classIndex];
      if (classIndex !== null && !klass) throw new TypeError("invalid projected class index");
      return `[${index}] ${klass ? klass.id + "." : ""}${row.id} ${row.mode}/${row.receiver}/${row.resource} ${row.route} via ${"symbol" in item ? item.symbol : entry} batch=${row.batch} ${JSON.stringify(row.params)} -> ${JSON.stringify(row.result)}`;
    }),
    ...callbacks.map(
      ({ callback }) =>
        `callback ${callback.id} ${callback.direction}/${callback.callKind} ${JSON.stringify(callback.params)} -> ${JSON.stringify(callback.result)}`,
    ),
    ...operations.map((op) => `${op.symbol} ${JSON.stringify(op.bun)}`),
    ...(comparison?.changes.map((change) => `${change.classification} ${change.kind} ${change.path}`) ?? []),
  ];
  const output = Bun.stripANSI(lines.join("\n"));
  const limit = 64 * 1024;
  return output.length <= limit
    ? output
    : output.slice(0, limit) +
        "\nWarning: display truncated at 64 Ki characters. Use --json for full metadata.";
}

// Parse strictly: a misspelled or repeated flag must never opt into dlopen.
export async function inspectCmd(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const v2 = argv.includes("--v2");
  const fail = (code: number, error: string, stage = "usage") => {
    if (v2) return failV2(json);
    const verification =
      stage === "mismatch" || stage === "negotiate"
        ? "mismatch"
        : ["library", "load", "probe"].includes(stage)
          ? "error"
          : "unchecked";
    if (json)
      writeOut(JSON.stringify({ version: 1, command: "inspect", ok: false, error, stage, verification }));
    else writeErr(error);
    return code;
  };
  let sawV2 = false,
    typed = false;
  let profile: "full-1" | "fast-1" | undefined;
  let requestedAbi: string | undefined;
  let compareV1: string | undefined;
  let sawJson = false;
  let path: string | undefined;
  let compare: string | undefined;
  let library: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) return fail(EXIT.usage, usage);
    if (arg === "--v2" && !sawV2) {
      sawV2 = true;
      continue;
    }
    if (v2 && arg === "--typed" && !typed) {
      typed = true;
      continue;
    }
    if (arg === "--json") {
      if (sawJson) return fail(EXIT.usage, usage);
      sawJson = true;
      continue;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const p = arg === "--profile" ? argv[++i] : arg.slice(10);
      if (v2 || profile !== undefined || (p !== "fast-1" && p !== "full-1")) return fail(EXIT.usage, usage);
      profile = p;
      continue;
    }
    if (arg === "--abi" || arg.startsWith("--abi=")) {
      if (v2 || requestedAbi !== undefined) return fail(EXIT.usage, usage);
      requestedAbi = arg === "--abi" ? argv[++i] : arg.slice(6);
      if (requestedAbi !== "1" && requestedAbi !== "2") return fail(EXIT.usage, usage);
      continue;
    }
    if (arg === "--library" || arg === "--compare" || (v2 && arg === "--compare-v1")) {
      const value = argv[++i];
      if (!value || value.startsWith("-")) return fail(EXIT.usage, usage);
      if (arg === "--library" && !library) library = value;
      else if (arg === "--compare" && !compare && !compareV1) compare = value;
      else if (arg === "--compare-v1" && !compare && !compareV1) compareV1 = value;
      else return fail(EXIT.usage, usage);
    } else if (arg.startsWith("-") || path !== undefined) return fail(EXIT.usage, usage);
    else path = arg;
  }
  if (!path) return fail(EXIT.usage, usage);
  if (v2) return inspectV2Cmd(path, { typed, compare, compareV1, ...(library ? { library } : {}) }, json);
  try {
    const { abi, profile: selected } = await projectAbi(path, parseAbi(requestedAbi), profile);
    const report = await inspectContract(path, { abi, profile: selected, compare, library });
    const ok = report.comparison?.equal ?? true;
    const verification = report.version === 1 ? report.libraryCheck : report.verification;
    writeOut(
      json
        ? JSON.stringify({ command: "inspect", ok, ...report, verification })
        : report.version === 1
          ? render(report)
          : renderFull(report),
    );
    return ok ? EXIT.ok : EXIT.fail;
  } catch (error) {
    const stage =
      error instanceof Error && "stage" in error && typeof error.stage === "string" ? error.stage : "inspect";
    return fail(EXIT.fail, describeError(error), stage);
  }
}
