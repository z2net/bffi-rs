/**
 * The codegen domain: the loader-schema validator, the canonical
 * schema model, and the deterministic TS renderer behind
 * `bun bffi codegen`.
 */
export * from "#bffi/codegen/schema.ts";
export * from "#bffi/codegen/canonical.ts";
export * from "#bffi/codegen/generate.ts";
export {
  parseFullContract,
  parseFastContract,
  type FastContract,
  type FastProjection,
  type FullContract,
  type FullProjection,
} from "./full.ts";
