/**
 * The public surface of `@z2net/bffi`: schema types, declaration
 * builder, wire codec, and the runtime primitives the generated
 * modules (and hand-rolled loaders) compose.
 *
 * Domain APIs are re-exported from the domain barrels
 * (runtime / loader / pipeline / codegen); see package.json
 * `exports` for the subpath entries.
 */
export { runtimeSnapshot, type RuntimeSnapshot, type SnapshotOptions } from "#bffi/diagnostics.ts";
export {
  ErrorCode,
  makeTakeError,
  sym,
  type FfiLib,
  type BffiNativeError,
  type FfiSymbol,
} from "#bffi/runtime/index.ts";
export { makeReadBuffer, decodeUtf8 } from "#bffi/runtime/index.ts";
export {
  TAG_UNIT,
  TAG_I32,
  TAG_I64,
  TAG_F64,
  TAG_BOOL,
  TAG_STR,
  TAG_BYTES,
  TAG_U64,
  MAX_WIRE_DEPTH,
  MAX_WIRE_PAYLOAD,
  setMaxWirePayload,
  decodeAt,
  decodeValue,
  encodeArgs,
  encodeValue,
  type WireValue,
} from "#bffi/runtime/index.ts";
export {
  SCHEMA_VERSION,
  BFFI_ABI_VERSION,
  assertSchema,
  buildDeclarations,
  type AbiName,
  type ClassJson,
  type FieldJson,
  type FunctionJson,
  type ModuleJson,
  type OutName,
  type ParamJson,
  type RetAbiName,
  type RetJson,
  type TsName,
} from "#bffi/loader/index.ts";
export { pumpUntil, wrapTask, wrapStream, streamItemTs, openStreamLib } from "#bffi/runtime/index.ts";
export {
  disposeLib,
  installMemoryPressureGC,
  makeLibDisposer,
  manageSession,
  type SessionCloseOptions,
  type SessionCloseResult,
} from "#bffi/runtime/index.ts";
export {
  createApi,
  createApiFromLib,
  initializeLib,
  resolveFeatures,
  encodeNativeArgs,
  makeRelease,
  isCompositeTs,
  jsToWire,
  tablesOf,
  wireToJs,
  type ApiOf,
  type ClassOf,
  type FnOf,
  type ParamsOf,
  type TsOf,
} from "#bffi/loader/index.ts";
export {
  bindJsCallback,
  invokeCallback,
  revokeCallback,
  setJsThread,
  unsetJsThread,
  type CallbackSig,
  type CbType,
  type CbValue,
} from "#bffi/runtime/index.ts";
import { assertBunVersion } from "#bffi/runtime/index.ts";
export {
  assertBunVersion,
  bunVersionProblem,
  bunVersionSatisfies,
  MIN_BUN_VERSION,
} from "#bffi/runtime/index.ts";
export {
  platformTriple,
  resolvePlatformBinary,
  tripleWithLibc,
  type ResolveOptions,
} from "#bffi/loader/index.ts";
export { joinOut, rootFromConfigPath, BFFI_DIR, CONFIG_FILE } from "#bffi/pipeline/index.ts";
export { DEFAULT_RUNTIME, renderModule } from "#bffi/codegen/index.ts";
export {
  validateModule,
  SchemaValidationError,
  type ModuleJsonLike,
  type SchemaIssue,
} from "#bffi/codegen/index.ts";
export {
  defineConfig,
  loadConfigFile,
  validateConfig,
  findProjectRoot,
  CONFIG_VERSION,
  ConfigValidationError,
  type BffiConfig,
  type CrateConfig,
  type ConfigIssue,
} from "#bffi/pipeline/index.ts";
export { applyDebug, debugLog, isDebug } from "#bffi/pipeline/index.ts";
export { buildCrate, type BuildOptions } from "#bffi/pipeline/index.ts";
export {
  bffi,
  bffiBuild,
  bffiGenerate,
  localArtifactPath,
  type BffiOptions,
  type GenerateOptions,
} from "#bffi/pipeline/index.ts";

// Fail fast on unsupported runtimes: every public consumer (the
// generated modules included) imports this entry.
assertBunVersion();
export { inspect, type Inspection, type InspectOptions } from "#bffi/inspect/index.ts";

// The experimental profile remains static-only.
export {
  parseContractV2,
  sealContractV2,
  validateContractV2,
  type ContractV2,
  type WireV2,
} from "#bffi/codegen/schema-v2.ts";
export { inspectV2, type InspectV2Options } from "#bffi/inspect/v2.ts";

export {
  CompatibilityError,
  renderRuntimeV2,
  runtimeContract,
  type RuntimeContract,
} from "#bffi/codegen/runtime-v2.ts";
export { loadRuntimeV2, type TaskV2 } from "#bffi/loader/runtime-v2.ts";
export { NativeErrorV2 } from "#bffi/runtime/error-v2.ts";
export { inspectRuntimeV2 } from "#bffi/inspect/runtime-v2.ts";

export { load, prepareFullBinding, prepareFastBinding } from "./loader/full.ts";
export {
  selectAbi,
  selectProfile,
  type Profile,
  type FastLoadOptions,
  checkFullFeatures,
  type Abi,
  type LoadOptions,
  type FullLoadOptions,
  type LegacyLoadOptions,
} from "./loader/full-options.ts";
export type * from "./loader/full-types.ts";
export { generate, type ContractGenerateOptions } from "./codegen/generate.ts";
export {
  parseFullContract,
  parseFastContract,
  type FastContract,
  type FastProjection,
  validateFullModuleName,
  type FullContract,
  type FullProjection,
} from "./codegen/full.ts";
export {
  inspectContract,
  readFullSource,
  type FullInspection,
  type FastInspection,
  type InspectContractOptions,
} from "./inspect/full.ts";
