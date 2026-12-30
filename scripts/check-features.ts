import { mkdir } from "node:fs/promises";
import { join } from "node:path";

// The optional directory also enables the workspace checks used by the Linux job.
const [, , ...args] = Bun.argv;
if (args.length > 1 || (args.length === 1 && !args[0])) {
  throw new Error("Usage: bun scripts/check-features.ts [source-evidence-directory]");
}

const evidence = args[0];
const features = [
  "",
  "core",
  "types",
  "error",
  "dts",
  "object",
  "build",
  "callback",
  "event-loop",
  "stream",
  "macros",
  "async",
  "class",
  "macros,async",
  "tokio",
];
const profiles = ["default", "all"];
const verdicts = Object.fromEntries(
  [
    ...profiles.flatMap((profile) =>
      ["metadata", "host-normal-build", "all-targets-with-dev", "workspace"].map(
        (step) => `${profile}-${step}`,
      ),
    ),
    "release-workspace",
    ...features.map((slice) => `slice-${slice || "none"}`),
  ].map((name) => [name, "NOT RUN"]),
);

async function check(name: string, command: string[], output?: string) {
  if (!evidence) {
    await Bun.$`cargo ${command}`;
    return;
  }
  console.info(name, "cargo", ...command);
  const result = await Bun.$`cargo ${command}`.quiet().nothrow();
  if (output) {
    await Bun.write(join(evidence, output), result.stdout);
  } else {
    process.stdout.write(result.stdout);
  }
  process.stderr.write(result.stderr);
  verdicts[name] = result.exitCode === 0 ? "PASS" : "FAIL";
  await Bun.write(join(evidence, "source-slices.json"), JSON.stringify(verdicts, null, 2) + "\n");
  if (result.exitCode !== 0) {
    throw new Error(`${name} exited ${result.exitCode}`);
  }
}

if (evidence) {
  if (!process.env.RUSTUP_TOOLCHAIN) {
    throw new Error("Set RUSTUP_TOOLCHAIN explicitly before collecting source evidence");
  }
  await mkdir(evidence, { recursive: true });
  await Bun.write(join(evidence, "source-slices.json"), JSON.stringify(verdicts, null, 2) + "\n");

  for (const profile of profiles) {
    const opts = profile === "all" ? ["--all-features"] : [];
    await check(
      `${profile}-metadata`,
      ["metadata", "--locked", "--format-version", "1", ...opts],
      `${profile}-workspace-metadata.json`,
    );
    await check(
      `${profile}-host-normal-build`,
      ["tree", "--locked", "--workspace", "-e", "normal,build,features", ...opts],
      `${profile}-host-normal-build.txt`,
    );
    await check(
      `${profile}-all-targets-with-dev`,
      ["tree", "--locked", "--workspace", "--target", "all", "-e", "normal,build,dev,features", ...opts],
      `${profile}-all-targets-with-dev.txt`,
    );
    await check(`${profile}-workspace`, ["check", "--locked", "--workspace", "--all-targets", ...opts]);
  }
  await check("release-workspace", ["check", "--locked", "--workspace", "--release", "--all-features"]);
}

// Keep the facade usable without pulling in unrelated default features.
for (const slice of features) {
  console.info("bffi features:", slice || "(none)");
  const opts = slice ? ["--features", slice] : [];
  await check(`slice-${slice || "none"}`, [
    "check",
    "--locked",
    "-p",
    "bffi",
    "--no-default-features",
    ...opts,
  ]);
}
