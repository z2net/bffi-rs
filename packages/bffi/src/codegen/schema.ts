/**
 * The v1 validator shared by codegen, the inspector and the loader: a full
 * structural pass over the parsed JSON with precise `path: message`
 * diagnostics. WireTypes resolves references and
 * checks transport compatibility before the renderer receives the schema.
 */
import {
  ABI_NAMES,
  expectedOut,
  OUT_NAMES,
  RET_ABI_NAMES,
  SCHEMA_VERSION,
  type AbiName,
  type OutName,
  type RetAbiName,
} from "#bffi/loader/loader.ts";
import { WireTypes } from "./wire-types.ts";

/** One validation failure: the JSON path plus the reason. */
export interface SchemaIssue {
  path: string;
  message: string;
}

/** Raised by `validateModule`: `issues` is never empty. */
export class SchemaValidationError extends Error {
  readonly issues: SchemaIssue[];

  constructor(issues: SchemaIssue[]) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"));
    this.name = "SchemaValidationError";
    this.issues = issues;
  }
}

const STRING = "a string";
const STRING_ARRAY = "an array of strings";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkString(issues: SchemaIssue[], path: string, value: unknown): void {
  if (typeof value !== "string") {
    issues.push({ path, message: `expected ${STRING}` });
  }
}

function checkStringArray(issues: SchemaIssue[], path: string, value: unknown): void {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    issues.push({ path, message: `expected ${STRING_ARRAY}` });
  }
}

function checkEnum(
  issues: SchemaIssue[],
  path: string,
  value: unknown,
  allowed: ReadonlySet<string>,
): value is string {
  if (typeof value !== "string" || !allowed.has(value)) {
    issues.push({
      path,
      message: `unknown name ${typeof value === "string" && /^[A-Za-z0-9_]+$/.test(value) && value.length <= 24 ? JSON.stringify(value) : typeof value} (expected one of ${[...allowed].join(", ")})`,
    });
    return false;
  }
  return true;
}

function checkParams(issues: SchemaIssue[], path: string, value: unknown, types: WireTypes): void {
  if (!Array.isArray(value)) {
    issues.push({ path, message: "expected an array of parameter entries" });
    return;
  }
  for (const [index, param] of value.entries()) {
    const at = `${path}[${index}]`;
    if (!isRecord(param)) {
      issues.push({ path: at, message: "expected an object" });
      continue;
    }
    checkString(issues, `${at}.name`, param.name);
    if (checkEnum(issues, `${at}.abi`, param.abi, ABI_NAMES)) {
      types.check(`${at}.ts`, param.ts, param.abi as AbiName);
    } else checkString(issues, `${at}.ts`, param.ts);
  }
}

function checkRet(
  issues: SchemaIssue[],
  path: string,
  value: unknown,
  types: WireTypes,
): RetAbiName | undefined {
  if (!isRecord(value)) {
    issues.push({ path, message: "expected an object" });
    return;
  }
  if (checkEnum(issues, `${path}.abi`, value.abi, RET_ABI_NAMES)) {
    const abi = value.abi as RetAbiName;
    types.check(`${path}.ts`, value.ts, abi);
    return abi;
  }
  checkString(issues, `${path}.ts`, value.ts);
  return undefined;
}

function checkFunctionLike(
  issues: SchemaIssue[],
  path: string,
  value: unknown,
  types: WireTypes,
  isConstructor = false,
): void {
  if (!isRecord(value)) {
    issues.push({ path, message: "expected an object" });
    return;
  }
  checkString(issues, `${path}.name`, value.name);
  checkString(issues, `${path}.export`, value.export);
  checkStringArray(issues, `${path}.docs`, value.docs);
  checkParams(issues, `${path}.params`, value.params, types);
  const abi = checkRet(issues, `${path}.ret`, value.ret, types);
  if (abi !== undefined) {
    if (isConstructor && abi !== "handle") {
      issues.push({ path: `${path}.ret.abi`, message: "expected a class instance handle" });
    }
    const expected = expectedOut(abi);
    if (value.out !== expected) {
      issues.push({ path: `${path}.out`, message: `expected ${expected ?? "no slot"} for ${abi}` });
    }
  }
  if (value.out !== undefined) {
    checkEnum(issues, `${path}.out`, value.out, OUT_NAMES);
  }
}

function checkClass(issues: SchemaIssue[], path: string, value: unknown, types: WireTypes): void {
  if (!isRecord(value)) {
    issues.push({ path, message: "expected an object" });
    return;
  }
  checkString(issues, `${path}.name`, value.name);
  checkString(issues, `${path}.release`, value.release);
  checkStringArray(issues, `${path}.docs`, value.docs);
  checkFunctionLike(issues, `${path}.constructor`, value.constructor, types, true);
  if (!Array.isArray(value.fields)) {
    issues.push({ path: `${path}.fields`, message: "expected an array of field entries" });
  } else {
    for (const [index, field] of value.fields.entries()) {
      const at = `${path}.fields[${index}]`;
      if (!isRecord(field)) {
        issues.push({ path: at, message: "expected an object" });
        continue;
      }
      checkString(issues, `${at}.name`, field.name);
      checkString(issues, `${at}.export`, field.export);
      checkStringArray(issues, `${at}.docs`, field.docs);
      if (checkEnum(issues, `${at}.out`, field.out, OUT_NAMES)) {
        types.check(`${at}.ts`, field.ts, field.out as OutName);
      } else checkString(issues, `${at}.ts`, field.ts);
    }
  }
  if (!Array.isArray(value.methods)) {
    issues.push({ path: `${path}.methods`, message: "expected an array of method entries" });
  } else {
    for (const [index, method] of value.methods.entries()) {
      checkFunctionLike(issues, `${path}.methods[${index}]`, method, types);
    }
  }
}

/** Record fields and enum payloads share FieldKind. Typed errors additionally
 * require an item encoder. Only a data enum owns the JS discriminant. */
function checkFields(
  issues: SchemaIssue[],
  path: string,
  value: unknown,
  types: WireTypes,
  kind: "record" | "enum" | "error",
  owner: unknown,
): void {
  if (!Array.isArray(value)) {
    issues.push({ path, message: "expected an array of fields" });
    return;
  }
  const names = new Set<string>();
  for (const [index, field] of value.entries()) {
    const at = `${path}[${index}]`;
    if (!isRecord(field)) {
      issues.push({ path: at, message: "expected an object" });
      continue;
    }
    checkString(issues, `${at}.name`, field.name);
    if (typeof field.name === "string") {
      if (kind === "enum" && field.name === "kind") {
        issues.push({ path: `${at}.name`, message: "payload shadows the enum kind discriminant" });
      } else if (names.has(field.name)) {
        issues.push({ path: `${at}.name`, message: "duplicate field name" });
      }
      names.add(field.name);
    }
    checkStringArray(issues, `${at}.docs`, field.docs);
    types.check(`${at}.ts`, field.ts, kind === "error" ? "error" : "field", owner);
  }
}

const HEX_CODE = /^0x[0-9A-F]{4}$/;

function checkTable(
  issues: SchemaIssue[],
  kind: "record" | "enum" | "error",
  value: unknown,
  types: WireTypes,
): void {
  const path = `$.${kind}s`;
  if (!Array.isArray(value)) {
    issues.push({ path, message: `expected an array of ${kind} entries` });
    return;
  }
  for (const [index, entry] of value.entries()) {
    const at = `${path}[${index}]`;
    if (!isRecord(entry)) {
      issues.push({ path: at, message: "expected an object" });
      continue;
    }
    checkString(issues, `${at}.name`, entry.name);
    checkStringArray(issues, `${at}.docs`, entry.docs);
    if (kind === "record") {
      checkFields(issues, `${at}.fields`, entry.fields, types, kind, entry.name);
      continue;
    }
    if (!Array.isArray(entry.variants)) {
      issues.push({ path: `${at}.variants`, message: "expected an array of variant entries" });
      continue;
    }
    const names = new Set<string>();
    for (const [i, variant] of entry.variants.entries()) {
      const variantAt = `${at}.variants[${i}]`;
      if (!isRecord(variant)) {
        issues.push({ path: variantAt, message: "expected an object" });
        continue;
      }
      checkString(issues, `${variantAt}.name`, variant.name);
      if (typeof variant.name === "string") {
        if (names.has(variant.name))
          issues.push({ path: `${variantAt}.name`, message: "duplicate variant name" });
        names.add(variant.name);
      }
      checkStringArray(issues, `${variantAt}.docs`, variant.docs);
      if (
        kind === "error" &&
        (typeof variant.code !== "string" ||
          !HEX_CODE.test(variant.code) ||
          Number.parseInt(variant.code, 16) < 0x1000)
      ) {
        issues.push({
          path: `${variantAt}.code`,
          message: "expected a hex user code in the reserved range (0x1000..=0xFFFF)",
        });
      }
      // Unit enum variants omit fields. Error descriptors always carry an array.
      if (kind === "error" || variant.fields !== undefined) {
        checkFields(issues, `${variantAt}.fields`, variant.fields, types, kind, entry.name);
      }
    }
  }
}

/**
 * Validates the raw parsed JSON against loader schema v1 and returns
 * it typed. Throws [`SchemaValidationError`] with every issue found.
 */
export function validateModule(raw: unknown): ModuleJsonLike {
  const issues: SchemaIssue[] = [];
  if (!isRecord(raw)) {
    throw new SchemaValidationError([{ path: "$", message: "expected a JSON object" }]);
  }
  if (raw.bffi !== SCHEMA_VERSION) {
    issues.push({
      path: "$.bffi",
      message: `unsupported bffi loader schema: ${typeof raw.bffi === "number" ? raw.bffi : typeof raw.bffi} (expected ${SCHEMA_VERSION})`,
    });
  }
  if (raw.abiVersion !== undefined && (!Number.isSafeInteger(raw.abiVersion) || Number(raw.abiVersion) < 1)) {
    issues.push({ path: "$.abiVersion", message: "expected a positive integer ABI version" });
  }
  if (
    raw.exportsHash !== undefined &&
    (typeof raw.exportsHash !== "string" ||
      !/^[0-9]{1,20}$/.test(raw.exportsHash) ||
      BigInt(raw.exportsHash) > 0xffff_ffff_ffff_ffffn)
  ) {
    issues.push({ path: "$.exportsHash", message: "expected a decimal u64 string from emit-json" });
  }
  checkString(issues, "$.module", raw.module);
  const types = new WireTypes(issues);
  for (const table of ["records", "enums"] as const) {
    const entries = raw[table];
    if (!Array.isArray(entries)) continue;
    for (const [index, entry] of entries.entries()) {
      if (isRecord(entry)) types.declare(entry.name, `$.${table}[${index}].name`);
    }
  }
  if (!Array.isArray(raw.functions)) {
    issues.push({ path: "$.functions", message: "expected an array" });
  } else {
    for (const [index, fn] of raw.functions.entries()) {
      checkFunctionLike(issues, `$.functions[${index}]`, fn, types);
    }
  }
  if (!Array.isArray(raw.classes)) {
    issues.push({ path: "$.classes", message: "expected an array" });
  } else {
    for (const [index, cls] of raw.classes.entries()) {
      checkClass(issues, `$.classes[${index}]`, cls, types);
    }
  }
  if (raw.records !== undefined) {
    checkTable(issues, "record", raw.records, types);
  }
  if (raw.enums !== undefined) {
    checkTable(issues, "enum", raw.enums, types);
  }
  if (raw.errors !== undefined) {
    checkTable(issues, "error", raw.errors, types);
  }
  types.checkCycles();
  if (issues.length > 0) {
    throw new SchemaValidationError(issues);
  }
  return {
    ...(raw as Record<string, unknown>),
    records: Array.isArray(raw.records) ? raw.records : [],
    enums: Array.isArray(raw.enums) ? raw.enums : [],
    errors: Array.isArray(raw.errors) ? raw.errors : [],
  } as unknown as ModuleJsonLike;
}

/** The minimal structural type the validator guarantees. */
export interface ModuleJsonLike {
  bffi: number;
  module: string;
  functions: unknown[];
  classes: unknown[];
  records: unknown[];
  enums: unknown[];
  errors: unknown[];
}
