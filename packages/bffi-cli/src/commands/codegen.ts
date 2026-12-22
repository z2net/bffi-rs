/** `bffi codegen <input.json> -o <out.ts> [--runtime <module>]`:
 * renders a typed TS module from a loader JSON. Deterministic - the
 * same input yields a byte-identical file (safe to commit). */
import { renderModule, SchemaValidationError } from "@z2net/bffi";
import { flagString, parseArgs } from "#cli/args.ts";
import { EXIT, writeErr, describeError } from "#cli/output.ts";

export const usage = `bffi codegen <input.json> -o <out.ts> [--runtime <module>]`;

// Preserve narrowing when the runtime package is external in a library build.
function isSchemaError(error: unknown): error is SchemaValidationError {
  return error instanceof SchemaValidationError;
}

export async function codegen(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const input = args.positionals[0];
  const out = flagString(args, "out", "o");
  const runtime = flagString(args, "runtime") ?? "@z2net/bffi";
  if (input === undefined || out === undefined) {
    writeErr(usage);
    return EXIT.usage;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await Bun.file(input).text());
  } catch (error) {
    writeErr(
      `${input}: cannot read or parse JSON: ${describeError(error)}. Check the input path and JSON syntax`,
    );
    return EXIT.fail;
  }

  try {
    await Bun.write(out, renderModule(raw, runtime));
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
