/** `bffi build [--config <p>] [--skip-build] [--debug] [--abi 1|2] [--profile full-1|fast-1]`: runs the
 * FULL pipeline (cargo build -> loader JSON -> api.gen -> binary
 * resolution -> dlopen probe) and prints the resolved artifact path. */
import {
  bffi,
  findProjectRoot,
  joinOut,
  localArtifactPath,
  loadConfigFile,
  manageSession,
  rootFromConfigPath,
} from "@z2net/bffi";
import { flagBool, flagString, parseArgs } from "#cli/args.ts";
import { profileFlag, abiFlag } from "./abi.ts";
import { EXIT, writeErr, writeOut, describeError } from "#cli/output.ts";

export const usage = `bffi build [--config <p>] [--skip-build] [--debug] [--abi 1|2] [--profile full-1|fast-1]`;

export async function build(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const config = flagString(args, "config");
  const skipBuild = flagBool(args, "skip-build");
  const debug = flagBool(args, "debug");

  let stage = "config";
  try {
    if ("config" in args.flags && (!config || !/(?:^|[\\/])\.bffi[\\/]bffi\.json$/.test(config))) {
      throw new Error("expected --config <project>/.bffi/bffi.json");
    }
    const root = config === undefined ? await findProjectRoot() : rootFromConfigPath(config);
    if (root === undefined) {
      throw new Error(
        "bffi config not found: no ancestor directory contains .bffi/bffi.json. Run bffi init or pass --config",
      );
    }
    stage = `config ${root}/.bffi/bffi.json`;
    const cfg = await loadConfigFile(root);
    stage = `project ${root}`;
    const api = await bffi<Disposable & { pump?: () => unknown }>({
      abi: abiFlag(args),
      profile: profileFlag(args),
      config,
      skipBuild: skipBuild || undefined,
      debug: debug || cfg.debug,
    });
    if (api === undefined) {
      writeErr("build: the pipeline returned no API object");
      return EXIT.fail;
    }
    const close = await manageSession(api).close({ pump: api.pump, timeoutMs: 500 });
    if (close !== "closed") throw new Error(`owner shutdown: ${close}`);
    writeOut(
      `ok: artifact ${cfg.libraryPath === null ? localArtifactPath(cfg, root) : joinOut(root, cfg.libraryPath)}`,
    );
    return EXIT.ok;
  } catch (error) {
    writeErr(`build failed: ${stage} - ${describeError(error)}. Run bffi doctor`);
    return EXIT.fail;
  }
}
