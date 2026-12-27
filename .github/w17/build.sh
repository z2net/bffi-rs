set -euxo pipefail
cd /workspace
source ./env
export RUSTUP_TOOLCHAIN=stable
for spec in "$@";do
case $spec in
Sadd|Sscalar) root=S;;
C2) root=C2;;
*) root=fast;;
esac
dir=$PWD/build/$spec
src=$PWD/$root
mkdir -p "$dir"
cd "$src"
bun install --frozen-lockfile --ignore-scripts
manifest=$src/scripts/profiling/fixture/Cargo.toml
flags=()
cli=()
case $spec in
*add|*scalar)
 flags=(--features comparison)
 if [[ $root = fast ]];then cli=(--abi 1);fi
 if [[ $spec = *scalar ]];then
 mkdir -p "$dir/adapter/src"
 sed "s|../../../crates/bffi|$src/crates/bffi|" "$manifest" >"$dir/adapter/Cargo.toml"
 cp scripts/profiling/fixture/{Cargo.lock,src/main.rs} "$dir/adapter"
 mv "$dir/adapter/main.rs" "$dir/adapter/src/"
 cp /workspace/C2/scripts/profiling/w17-legacy.rs "$dir/adapter/src/lib.rs"
 manifest=$dir/adapter/Cargo.toml
 fi;;
*)
 manifest=$src/packages/bffi/test/testdata/runtime-v2/Cargo.toml
 name=full_resources
 if [[ $spec = F ]];then name=fast_resources; cli=(--profile fast-1);fi
 flags=(--example "$name" --example "${name}_metadata");;
esac
cargo +stable build --locked --release --target x86_64-unknown-linux-gnu --manifest-path "$manifest" --target-dir "$dir" "${flags[@]}"
release=$dir/x86_64-unknown-linux-gnu/release
if [[ $spec = *add || $spec = *scalar ]]; then
 "$release/profile-fixture" >"$dir/module.json"
else
 "$release/examples/${name}_metadata" "$dir/module.json"
fi
bun --no-install packages/bffi-cli/bin/bffi.ts codegen "$dir/module.json" -o "$dir/binding.ts" --runtime "$src/packages/bffi/src/index.ts" "${cli[@]}"
cd /workspace
done
