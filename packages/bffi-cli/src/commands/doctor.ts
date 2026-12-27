import { diagnose } from "#cli/commands/check.ts";

export const usage =
  "bffi doctor [--config <p>] [--root <d>] [--json] [--diff] [--abi 1|2] [--profile full-1|fast-1]";

export function doctor(argv: string[]): Promise<number> {
  return diagnose("doctor", argv);
}
