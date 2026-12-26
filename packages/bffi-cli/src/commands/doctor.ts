import { diagnose } from "#cli/commands/check.ts";

export const usage = "bffi doctor [--config <p>] [--root <d>] [--json] [--diff]";

export function doctor(argv: string[]): Promise<number> {
  return diagnose("doctor", argv);
}
