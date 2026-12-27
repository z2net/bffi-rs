/** Explicit ABI 1 entry points. Released bindings can continue importing root helpers. */
export { createApi, createApiFromLib, initializeLib } from "./loader/api.ts";
export { buildDeclarations } from "./loader/loader.ts";
export { renderModule } from "./codegen/generate.ts";
export { validateModule } from "./codegen/schema.ts";
export { inspect } from "./inspect/index.ts";
