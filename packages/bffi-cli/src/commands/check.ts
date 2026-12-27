/** Shared check and doctor UI. Config objects must never enter a report. */
import { findProjectRoot, rootFromConfigPath } from "@z2net/bffi";
import { flagBool, flagString, parseArgs } from "#cli/args.ts";
import { runProjectChecks, runDoctorChecks, type CheckResult } from "#cli/checks.ts";
import { profileFlag, abiFlag } from "./abi.ts";
import { EXIT, writeOut, describeError } from "#cli/output.ts";

export const usage =
  "bffi check [--config <p>] [--root <d>] [--json] [--diff] [--abi 1|2] [--profile full-1|fast-1]";

export function printResults(results: CheckResult[]): void {
  for (const r of results) {
    const mark = r.ok ? "ok  " : "FAIL";
    const detail = r.detail.length > 0 ? ` - ${r.detail}` : "";
    writeOut(`${mark}  ${r.name}${detail}`);
  }
}

export async function diagnose(command: "check" | "doctor", argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const config = flagString(args, "config");
  const start = flagString(args, "root") ?? process.cwd();
  const diff = flagBool(args, "diff");
  let results: CheckResult[];
  try {
    const root = config ? rootFromConfigPath(config) : await findProjectRoot(start);
    if ("config" in args.flags && (!config || !/(?:^|[\\/])\.bffi[\\/]bffi\.json$/.test(config))) {
      results = [
        { id: "config", name: "config", ok: false, detail: "expected --config <project>/.bffi/bffi.json" },
      ];
    } else if (!root) {
      results = [
        {
          id: "config",
          name: "config (.bffi/bffi.json)",
          ok: false,
          detail: `not found from ${start}. Run bffi init or pass --root <project>`,
        },
      ];
    } else {
      const run = command === "doctor" ? runDoctorChecks : runProjectChecks;
      results = (await run(root, diff, abiFlag(args), profileFlag(args))).results;
    }
  } catch (error) {
    results = [{ id: "project", name: "project", ok: false, detail: describeError(error) }];
  }
  const checks = results.map(({ id, name, ok, detail }) => ({
    id,
    name: describeError(name),
    ok,
    detail: describeError(detail),
  }));
  const ok = checks.every((item) => item.ok);
  if (flagBool(args, "json")) writeOut(JSON.stringify({ version: 1, command, ok, checks }));
  else printResults(checks);
  return ok ? EXIT.ok : EXIT.fail;
}

export function check(argv: string[]): Promise<number> {
  return diagnose("check", argv);
}
