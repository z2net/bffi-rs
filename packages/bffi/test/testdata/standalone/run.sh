#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
umask 077
if [[ $(uname -sm) != "Linux x86_64" || $(bun -v) != 1.5.0 ]]; then
  echo "Requires Linux x64 and Bun 1.5.0" >&2
  exit 1
fi
lab=$(cd "$(dirname "$0")" && pwd -P)
package=$(cd "$lab/../../.." && pwd -P)
fixture="$lab/../plugin-fixture"
root=$(mktemp -d /tmp/bffi-013.XXXXXXXX)
echo "Private lab retained for offline inspection: $root"
mkdir "$root"/{source,empty,embedded}
cd "$package"
bun pm pack --filename "$root/bffi.tgz" --quiet
cd "$root/source"
echo '{"private":true,"dependencies":{"@z2net/bffi":"file:../bffi.tgz"}}' > package.json
bun install --offline --ignore-scripts
# Use only declarations from the already locked repository install.
mkdir -p node_modules/@types
for dep in @types/bun @types/node bun-types undici-types; do
  cp -rL "$package/../../node_modules/.bun/node_modules/$dep" "node_modules/$dep"
done
cp "$package/tsconfig.json" base.json
cp "$lab/main.ts.in" main.ts
cp "$lab/embedded.ts.in" embedded.ts
cp "$lab/build.ts.in" build.ts
mkdir mixed
cp -r "$fixture"/{Cargo.lock,src} mixed/
cp "$fixture/mixed.rs" mixed/src/lib.rs
cp "$fixture/emit-legacy.rs" mixed/src/bin/emit.rs
rust=$(realpath "$package/../../crates/bffi")
bun -e 'const input=await Bun.file(Bun.argv[1]).text(); await Bun.write("mixed/Cargo.toml",input.replace(JSON.stringify("../../../../../crates/bffi"),JSON.stringify(Bun.argv[2])))' "$fixture/Cargo.toml" "$rust"
bun build.ts
for mode in module executable; do
  echo "$(cat "$mode.sha256")  $(echo "$mode"/*.so)" | sha256sum -c -
done

cd executable
bun build --compile main.js --outfile=standalone
bun build --compile --aot main.js --outfile=aot
asset=$(basename ./*.so)
cd ..
bun build --compile --aot embedded/embedded.js --outfile=packed
sed -i 's/wrapping_add(2)/wrapping_add(3)/' mixed/src/lib.rs
bun build.ts next
bun build --compile --aot next/embedded.js --outfile=updated

cd "$root"
mv source/module "js app"
for mode in standalone aot; do
  mkdir "$mode app"
  mv "source/executable/$mode" "$mode app/app"
  cp "source/executable/$asset" "$mode app/"
done
mv source/packed embedded/app
mv source/updated embedded/update
mv source retired
cd empty
expected='main 24 42 42 42 1 true 1,2,3 42
worker 25 42 42 43 1 true 1,2,3 42'
check_run() {
  local output
  echo "Running $*"
  output=$(timeout 20 "$@")
  printf '%s\n' "$output"
  [[ $output == "$expected" ]]
}
check_run bun "$root/js app/main.js"
check_run "$root/standalone app/app"
mv "$root/aot app/$asset" "$root/held.so"
if timeout 20 "$root/aot app/app" >../missing.log 2>&1; then exit 1; else [[ $? == 1 ]]; fi
grep -Fq 'bffi:mixed [load library]' ../missing.log
mv "$root/held.so" "$root/aot app/$asset"
check_run "$root/aot app/app"
app="$root/embedded/app"
update="$root/embedded/update"
reject() {
  if timeout 20 "$@" >../refused.log 2>&1; then exit 1; else [[ $? == 1 ]]; fi
}
reject "$app"
[[ $(find ../embedded -mindepth 1 -type d | wc -l) == 0 ]]
timeout 20 "$app" install >../receipt
reject "$app" install
grep -Fq EEXIST ../refused.log
id=$(timeout 20 "$app" id)
dir="../embedded/.bffi-$id"
echo "$(cat ../retired/embedded.sha256)  $dir/native.so" | sha256sum -c -
timeout 20 "$update" install >../next-receipt
next=$(timeout 20 "$update" id)
[[ "$next" != "$id" ]]
echo "$(cat ../retired/next.sha256)  ../embedded/.bffi-$next/native.so" | sha256sum -c -
# Check the digest without opening a changed library. Restore the exact fixture.
mv "$dir/native.so" ../original.so
cp ../original.so "$dir/native.so"
chmod 600 "$dir/native.so"
printf 'X' | dd of="$dir/native.so" bs=1 count=1 conv=notrunc status=none
chmod 400 "$dir/native.so"
reject "$app" retire <../receipt
grep -Fq 'embedded digest mismatch' ../refused.log
mv -f ../original.so "$dir/native.so"
check_run "$app" &
reader=$!
check_run "$app"
wait "$reader"
expected='main 25 42 42 42 1 true 1,2,3 42
worker 26 42 42 43 1 true 1,2,3 42'
check_run "$update"
reject "$app" retire <../next-receipt
grep -Fq 'wrong installation receipt' ../refused.log
touch "$dir/keep"
reject "$app" retire <../receipt
[[ -f "$dir/keep" && -f "$dir/native.so" ]]
unlink "$dir/keep"
timeout 20 "$app" retire <../receipt
[[ ! -e "$dir" ]]
check_run "$update"
timeout 20 "$update" retire <../next-receipt
echo "PASS: JS, standalone, AOT sidecar and versioned offline embedded AOT"
