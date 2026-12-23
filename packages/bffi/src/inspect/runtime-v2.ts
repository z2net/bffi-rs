import { metadataLimit, runtimeContract, CompatibilityError } from "#bffi/codegen/runtime-v2.ts";
import { negotiate } from "#bffi/loader/runtime-v2.ts";

import { classify, evidence, legacyProjection } from "./evidence.ts";
import { compareV2 } from "./v2.ts";

async function read(path: string) {
  if (!path || path.includes("\0") || /^[a-z][a-z0-9+.-]*:\/\//i.test(path))
    throw new CompatibilityError("shape", "LOCAL_FILE_REQUIRED");
  const file = Bun.file(Bun.fileURLToPath(Bun.pathToFileURL(path)));
  const info = await file.stat();
  if (!info.isFile() || info.size > metadataLimit)
    throw new CompatibilityError("shape", "METADATA_LIMIT_OR_FILE");
  return runtimeContract(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await file.slice(0, metadataLimit + 1).bytes(),
    ),
  );
}

async function metadata(path: string, input: string) {
  try {
    return await read(path);
  } catch (cause) {
    if (cause instanceof CompatibilityError) throw Object.assign(cause, { input });
    throw Object.assign(new CompatibilityError("shape", "METADATA_READ_OR_ENCODING", "$", { cause }), {
      input,
    });
  }
}

/** Validate all local artifacts before any optional trusted probe. */
export async function inspectRuntimeV2(
  path: string,
  options: {
    library?: string;
    compare?: string;
    compareV1?: string;
    typed?: boolean;
  } = {},
) {
  if (options.compare !== undefined && options.compareV1 !== undefined)
    throw new CompatibilityError("shape", "MULTIPLE_COMPARISONS");
  const manifest = await metadata(path, "manifest");
  const metadataEvidence = evidence(manifest);
  if (options.typed && metadataEvidence.surface !== "typed")
    throw new CompatibilityError("semantics", "PROFILE_MISMATCH", "$.functions");
  let comparison = null;
  if (options.compare !== undefined) {
    const other = await metadata(options.compare, "compare");
    if (other.moduleId !== manifest.moduleId)
      throw Object.assign(new CompatibilityError("semantics", "MODULE_FAMILY_MISMATCH", "$.moduleId"), {
        input: "compare",
      });
    const diff = compareV2(manifest, other);
    comparison = {
      ...diff,
      changes: diff.changes.map((change) => ({ ...change, classification: classify(change) })),
    };
  }
  const legacyComparison =
    options.compareV1 === undefined ? null : await legacyProjection(manifest, options.compareV1);
  const result = Object.hasOwn(options, "library") ? negotiate(manifest, options.library ?? "") : null;
  const verification = result ? "abi-capabilities-and-hash" : "unchecked";
  return {
    version: 2,
    manifest,
    metadataEvidence,
    comparison,
    legacyComparison,
    verification,
    libraryCheck: verification,
    supportedProfile: result ? manifest.profile : null,
    negotiatedCapabilities: result?.capabilities ?? null,
    transportFidelity: result ? "E1 negotiated" : "unchecked",
    rustSignatures: null,
  } as const;
}
