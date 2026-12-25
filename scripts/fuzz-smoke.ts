// The detached workspace selects its own nightly. Never change the user's default.
const cwd = Bun.fileURLToPath(new URL("../fuzz/", import.meta.url));
// A prebuilt cargo-fuzz can default to its own musl target on a GNU host.
const host = (await Bun.$`rustc -vV`.cwd(cwd).text()).match(/^host: (\S+)$/m)?.[1];
if (!host) throw new Error("Cannot determine nightly rustc host");
const limit = Bun.argv.includes("--scheduled")
  ? ["-max_total_time=120"]
  : ["-max_total_time=10", "-runs=1000"];
for (const target of ["wire_decode", "utf8_validate", "handle_ops", "callback_args"]) {
  console.info("Fuzz smoke:", target);
  await Bun.$`cargo fuzz run --target ${host} ${target} -- -seed=1 -timeout=10 ${limit}`.cwd(cwd);
}
