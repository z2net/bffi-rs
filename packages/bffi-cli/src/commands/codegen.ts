/** `bffi codegen <input.json> -o <out.ts> [--runtime <module>] [--abi 1|2]`:
 * renders a typed TS module from a loader JSON. Deterministic - the
 * same input yields a byte-identical file (safe to commit). */
import { generate, readFullSource, SchemaValidationError } from "@z2net/bffi";
import { flagString, parseArgs } from "#cli/args.ts";
import { abiFlag, projectAbi } from "./abi.ts";
import { EXIT, writeErr, describeError } from "#cli/output.ts";

export const usage = `bffi codegen <input.json> -o <out.ts> [--runtime <module>] [--abi 1|2]`;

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

  try {
    const { abi, config } = await projectAbi(input, abiFlag(args));
    const runtime = flagString(args, "runtime") ?? config?.generate.runtime;
    const source = abi === 1 ? await Bun.file(input).text() : await readFullSource(input);
    await Bun.write(out, generate(source, { abi, runtime, features: config?.features }));
    return EXIT.ok;
  } catch (error) {
    if (isSchemaError(error)) {
      for (const issue of error.issues.slice(0, 8)) {
        writeErr(`codegen ${input} ${issue.path}: ${describeError(issue.message)}`);
      }
      writeErr("codegen: fix the Rust descriptors and regenerate loader JSON");
      return EXIT.fail;
    }
    writeErr(`codegen: ${input} -> ${out}: ${describeError(error)}. Check output permissions and ABI slots`);
    return EXIT.fail;
  }
}
