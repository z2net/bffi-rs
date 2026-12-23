// SPDX-License-Identifier: MIT
import { CompatibilityError, inspectRuntimeV2 } from "@z2net/bffi";
import { EXIT, writeErr, writeOut } from "#cli/output.ts";

export const usageV2 =
  "bffi inspect --v2 [--typed] <bounded-1.json> [--compare <v2.json> | --compare-v1 <v1.json>] [--library <trusted-cdylib>] [--json]";

export function failV2(json: boolean, cause?: unknown) {
  const usage = cause === undefined;
  const error = cause instanceof CompatibilityError ? cause : null;
  const stage = usage ? "usage" : (error?.stage ?? "inspect");
  const reason = usage ? "INVALID_ARGUMENTS" : (error?.reason ?? "INSPECTION_FAILED");
  const path = stage === "load" ? "--library" : (error?.path ?? "$");
  const unsupported =
    reason.startsWith("UNSUPPORTED") || reason === "PROFILE_MISMATCH" || reason === "CAPABILITY_REQUIRED";
  const input =
    stage === "load" || stage === "probe" || stage === "negotiate"
      ? "library"
      : path === "--compare-v1"
        ? "compare-v1"
        : error && "input" in error && error.input === "compare"
          ? "compare"
          : "manifest";
  const verification =
    stage === "negotiate" ? "mismatch" : stage === "load" || stage === "probe" ? "error" : "unchecked";
  const message = usage ? usageV2 : `[${stage}] ${input} ${path} ${reason}`;
  if (json)
    writeOut(
      JSON.stringify({
        version: 2,
        command: "inspect",
        experimental: true,
        ok: false,
        error: message,
        stage,
        reason,
        path,
        input,
        support: unsupported ? "unsupported" : "unknown",
        verification,
        metadataEvidence: null,
        supportedProfile: null,
        negotiatedCapabilities: null,
        transportFidelity: "unknown",
        rustSignatures: null,
      }),
    );
  else writeErr(message);
  return usage ? EXIT.usage : EXIT.fail;
}

type Options = NonNullable<Parameters<typeof inspectRuntimeV2>[1]>;

export async function inspectV2Cmd(file: string, options: Options, json: boolean) {
  try {
    const {
      metadataEvidence: m,
      verification,
      supportedProfile,
      negotiatedCapabilities,
      transportFidelity,
      comparison,
      legacyComparison,
    } = await inspectRuntimeV2(file, options);
    const diff = comparison
      ? {
          scope: "v2-contract",
          equal: comparison.equal,
          otherHash: comparison.otherHash,
          changes: comparison.changes.map(({ path, kind, classification }) => ({
            path,
            kind,
            classification,
          })),
        }
      : legacyComparison;
    const ok = comparison?.equal ?? legacyComparison?.projectionEqual ?? true;
    if (json)
      writeOut(
        JSON.stringify({
          version: 2,
          command: "inspect",
          experimental: true,
          ok,
          metadataEvidence: m,
          negotiatedCapabilities,
          verification,
          supportedProfile,
          support: supportedProfile ? "verified" : "unknown",
          transportFidelity,
          rustSignatures: null,
          comparison: diff,
        }),
      );
    else {
      const lines = [
        `Experimental v2 | ${m.moduleId} | ${m.profile} | ${m.surface} | owner-v1 required: ${m.requiresOwner}`,
        `Metadata: ABI ${m.abiVersion}, wire ${m.wireVersion}, errors ${m.errorVersion} | ${m.contractHash}`,
        `Required: ${m.required.join(", ")}`,
        `Verification: ${verification} | supported profile: ${supportedProfile ?? "unknown"} | transport: ${transportFidelity}`,
        `Negotiated: ${negotiatedCapabilities?.join(", ") ?? "unknown"} | Rust signatures unavailable`,
      ];
      for (const f of m.functions)
        lines.push(
          `${f.id} ${f.mode}${f.push ? " push" : ""} ${f.symbol}(${f.params.map((p) => p.abi + " " + p.access).join(", ")}) -> ${f.result} out=${f.out ?? "-"}`,
        );
      for (const c of m.classes)
        lines.push(
          `class ${c.id} | methods ${c.methods.map((f) => f.id).join(", ")} | getters ${c.getters.join(", ")} | release ${c.release}`,
        );
      for (const t of m.types) lines.push(`${t.kind} ${t.id}`);
      if (diff) {
        lines.push(`${diff.scope} | ${ok ? "unchanged" : "changed"} | compatibility unknown`);
        for (const change of diff.changes)
          lines.push(`${change.kind} [${change.classification}] ${change.path}`);
      }
      const text = lines.join("\n");
      writeOut(text.length > 65536 ? text.slice(0, 65536) + "\nTruncated. Use --json." : text);
    }
    return ok ? EXIT.ok : EXIT.fail;
  } catch (cause) {
    return failV2(json, cause);
  }
}
