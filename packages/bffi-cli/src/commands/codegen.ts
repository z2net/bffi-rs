/** `bffi codegen <input.json> -o <out.ts> [--runtime <module>] [--abi 1|2] [--profile full-1|fast-1]`:
 * renders a typed TS module from a loader JSON. Deterministic - the
 * same input yields a byte-identical file (safe to commit). */
import { generate, readFullSource, SchemaValidationError } from "@z2net/bffi";
import { flagString, parseArgs } from "#cli/args.ts";
import { profileFlag, abiFlag, projectAbi } from "./abi.ts";
import { EXIT, writeErr, describeError } from "#cli/output.ts";

export const usage = `bffi codegen <input.json> -o <out.ts> [--runtime <module>] [--abi 1|2] [--profile full-1|fast-1]`;

// Preserve narrowing when the runtime package is external in a library build.
function isSchemaError(error: unknown): error is SchemaValidationError {
  return error instanceof SchemaValidationError;
}

export async function codegen(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const input = args.positionals[0];
  const out = flagString(args, "out", "o");
  if (input === undefined || out === undefined) {
    writeErr(usage);
    return EXIT.usage;
  }

  let stage: "config" | "read" | "generate" | "write" = "config";
  try {
    const { abi, profile, config } = await projectAbi(input, abiFlag(args), profileFlag(args));
    const runtime = flagString(args, "runtime") ?? config?.generate.runtime;
    stage = "read";
    const source = abi === 1 ? await Bun.file(input).text() : await readFullSource(input);
    stage = "generate";
    const output = generate(source, { abi, profile, runtime, features: config?.features });
    stage = "write";
    await Bun.write(out, output);
    return EXIT.ok;
  } catch (error) {
    const parseError = error instanceof Error && "stage" in error && error.stage === "parse";
    if (stage === "read" || (stage === "generate" && (error instanceof SyntaxError || parseError))) {
      const detail =
        parseError && "reason" in error && typeof error.reason === "string"
          ? error.reason
          : describeError(error);
      writeErr(`codegen: cannot read or parse JSON: ${detail}`);
      return EXIT.fail;
    }
    if (isSchemaError(error)) {
      for (const issue of error.issues.slice(0, 8)) {
        writeErr(`codegen ${input} ${issue.path}: ${describeError(issue.message)}`);
      }
      writeErr("codegen: fix the Rust descriptors and regenerate loader JSON");
      return EXIT.fail;
    }
    if (stage === "write") {
      writeErr(`codegen: ${input} -> ${out}: ${describeError(error)}. Check output permissions`);
    } else {
      writeErr(`codegen: ${describeError(error)}`);
    }
    return EXIT.fail;
  }
}
