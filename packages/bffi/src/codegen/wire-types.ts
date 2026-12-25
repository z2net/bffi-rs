import { TS_NAMES, type AbiName, type RetAbiName } from "#bffi/loader/schema-types.ts";

/** One validation failure: the JSON path plus the reason. */
export interface SchemaIssue {
  path: string;
  message: string;
}

type Edge = { target: string; path: string };
type Transport = AbiName | RetAbiName;
const NULL = " | null";
const ERROR = " | Error";

// TsType is flat. Peel each permitted layer once, in emission order.
// This deliberately cannot recurse on arbitrary strings of nested wrappers.
function leaf(name: string): boolean {
  return name.length > 0 && !/[\s<>|[\],]/u.test(name);
}

function scalar(name: string): boolean {
  return leaf(name) && TS_NAMES.has(name);
}

export class WireTypes {
  // All declarations enter the table before checking uses, so forward
  // references and repeated uses do not depend on declaration order.
  private readonly inline = new Map<string, Edge[]>();
  constructor(private readonly issues: SchemaIssue[]) {}

  declare(name: unknown, path: string): void {
    if (typeof name !== "string") return;
    if (!leaf(name) || scalar(name)) {
      this.issues.push({ path, message: "expected an unambiguous wire type name" });
    } else if (this.inline.has(name)) {
      this.issues.push({ path, message: "duplicate record or enum name" });
    } else this.inline.set(name, []);
  }

  check(path: string, value: unknown, context: Transport | "field" | "error", owner?: unknown): void {
    const fail = (message: string) => this.issues.push({ path, message });
    if (typeof value !== "string") {
      fail("expected a TS type string");
      return;
    }
    let inner = value;
    const wrapper = context === "task" ? "Promise<" : context === "stream" ? "AsyncIterableIterator<" : "";
    if (wrapper) {
      if (!inner.startsWith(wrapper) || !inner.endsWith(">")) {
        fail(`expected ${wrapper}T> for ABI ${context}`);
        return;
      }
      inner = inner.slice(wrapper.length, -1);
      if (context === "stream" && inner.endsWith(ERROR)) inner = inner.slice(0, -ERROR.length);
    }
    const nullable = inner.endsWith(NULL);
    const base = nullable ? inner.slice(0, -NULL.length) : inner;
    const sequence = base.endsWith("[]");
    const item = sequence ? base.slice(0, -2) : base;
    if (!leaf(item)) {
      fail("unsupported nested type or malformed schema v1 container");
      return;
    }
    const named = this.inline.has(item);
    if (!named && !scalar(item)) {
      fail("unknown wire type (expected a scalar or declared record/enum)");
      return;
    }
    if (item === "void") {
      if (inner !== "void" || (context !== "void" && context !== "task")) {
        fail("void is only supported as a unit result or Promise<void>");
      }
      return;
    }
    if (context === "field") {
      // Vec breaks inline layout recursion. Option alone does not.
      if (named && !sequence && typeof owner === "string")
        this.inline.get(owner)?.push({ target: item, path });
      return;
    }
    if (context === "stream" || context === "error") {
      if (sequence || nullable)
        fail(`unsupported ${context} item: expected a non-null scalar, bytes or named value`);
      return;
    }
    const composite = named || sequence;
    const buffer = composite || item === "string" || item === "Uint8Array";
    const expected: Record<typeof context, boolean> = {
      bool: inner === "boolean",
      void: false,
      i64: inner === "bigint",
      u64: inner === "bigint",
      handle: inner === "bigint",
      cstring: base === "string",
      opt_ptr_len: inner === "Uint8Array | null",
      opt_i64: inner === "bigint | null",
      opt_u64: inner === "bigint | null",
      opt_number: inner === "number | null" || inner === "boolean | null",
      task: !nullable || buffer,
      buffer,
      ptr_len: composite || inner === "Uint8Array",
      i8: inner === "number",
      i16: inner === "number",
      i32: inner === "number",
      u8: inner === "number",
      u16: inner === "number",
      u32: inner === "number",
      f32: inner === "number",
      f64: inner === "number",
    };
    if (!expected[context]) fail("incompatible TS type for ABI " + context);
  }

  // Iterative DFS over inline edges only. A back edge closes an invalid
  // cycle. A previously completed target is a shared subgraph, not a cycle.
  checkCycles(): void {
    const active = new Set<string>();
    const done = new Set<string>();
    for (const name of this.inline.keys()) {
      if (done.has(name)) continue;
      const stack = [{ name, next: 0 }];
      active.add(name);
      while (stack.length) {
        const frame = stack.at(-1);
        if (!frame) break;
        const edge = this.inline.get(frame.name)?.[frame.next++];
        if (!edge) {
          active.delete(frame.name);
          done.add(frame.name);
          stack.pop();
        } else if (active.has(edge.target)) {
          this.issues.push({
            path: edge.path,
            message: "recursive inline wire type requires sequence indirection",
          });
        } else if (!done.has(edge.target)) {
          active.add(edge.target);
          stack.push({ name: edge.target, next: 0 });
        }
      }
    }
  }
}
