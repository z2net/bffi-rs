import type { Inspection } from "./index.ts";

type Contract = Pick<Inspection, "manifest" | "features" | "declarations">;
type Impact = "added" | "potentially-breaking" | "metadata-only" | "unknown";

export interface Change {
  /** Path in the comparison view. Exports are keyed by C symbol across all owners. */
  path: string;
  kind: "added" | "removed" | "modified";
  /** A review hint, never a compatibility guarantee. */
  classification: Impact;
  /** Canonical values. Null denotes a missing side (schema v1 has no JSON null). */
  before: unknown;
  after: unknown;
}

// A symbol moving between a function and a method keeps its identity.
// Keep the implicit receiver separate from declared parameters.
function symbols({ manifest, declarations }: Contract) {
  const entries = new Map<string, object>();
  function add(role: string, item: { export: string }, owner?: string) {
    const receiver = role === "method" || role === "field" || role === "release";
    entries.set(item.export, {
      role,
      ...(owner === undefined ? {} : { owner }),
      receiver,
      ...item,
      c: declarations[item.export],
    });
  }
  for (const fn of manifest.functions) add("function", fn);
  for (const cls of manifest.classes) {
    add("constructor", cls.constructor, cls.name);
    for (const field of cls.fields) add("field", field, cls.name);
    for (const method of cls.methods) add("method", method, cls.name);
    add("release", { export: cls.release }, cls.name);
  }
  return entries;
}

function named(table: string, items: readonly { name: string }[]) {
  const map = new Map<string, object>();
  for (const item of items) {
    if (map.has(item.name)) throw new Error(`ambiguous identity in ${table}: ${item.name}`);
    map.set(item.name, item);
  }
  return map;
}

function show(value: unknown): string {
  if (value === null) return "absent";
  return JSON.stringify(value);
}

export function compareContracts(left: Contract, right: Contract) {
  const structuredChanges: Change[] = [];
  function change(path: string, a: unknown, b: unknown, classification: Impact) {
    const kind = a === undefined ? "added" : b === undefined ? "removed" : "modified";
    structuredChanges.push({ path, kind, classification, before: a ?? null, after: b ?? null });
  }

  // Only traverse canonical objects. Fields, payloads and parameters are positional.
  function visit(path: string, a: unknown, b: unknown, impact: Impact = "unknown") {
    if (a === b) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) visit(`${path}[${i}]`, a[i], b[i], impact);
      return;
    }
    if (a && b && typeof a === "object" && typeof b === "object") {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        let field = impact;
        if (key === "docs") field = "metadata-only";
        if (key === "abi" || key === "out" || key === "c" || key === "receiver")
          field = "potentially-breaking";
        visit(`${path}.${key}`, Reflect.get(a, key), Reflect.get(b, key), field);
      }
      return;
    }
    change(path, a, b, impact);
  }

  function table(name: string, a: Map<string, object>, b: Map<string, object>) {
    for (const id of new Set([...a.keys(), ...b.keys()])) {
      const path = `$.${name}[${JSON.stringify(id)}]`;
      if (name === "exports" && (!a.has(id) || !b.has(id))) {
        change(path, a.get(id), b.get(id), a.has(id) ? "potentially-breaking" : "added");
      } else visit(path, a.get(id), b.get(id));
    }
    // Compare relative order only for surviving identities. A single insertion
    // must not look like a change to every subsequent declaration.
    const before = [...a.keys()].filter((id) => b.has(id));
    const after = [...b.keys()].filter((id) => a.has(id));
    if (before.some((id, i) => id !== after[i])) {
      change(`$.order.${name}`, before, after, "unknown");
    }
  }

  const a = left.manifest;
  const b = right.manifest;
  for (const key of ["module", "abiVersion", "exportsHash"] as const) visit(`$.${key}`, a[key], b[key]);
  visit("$.features", left.features, right.features);
  table("exports", symbols(left), symbols(right));
  const classes = (m: Contract["manifest"]) => m.classes.map(({ name, docs }) => ({ name, docs }));
  table("classes", named("classes", classes(a)), named("classes", classes(b)));
  for (const key of ["records", "enums", "errors"] as const) {
    table(key, named(key, a[key]), named(key, b[key]));
  }
  structuredChanges.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  const changes = structuredChanges.map(
    (item) => `${item.path}: ${show(item.before)} -> ${show(item.after)}`,
  );
  return { equal: changes.length === 0, changes, structuredChanges };
}
