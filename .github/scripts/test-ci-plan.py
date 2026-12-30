"""Offline regression fixtures for the change classifier."""
import json
import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

m = runpy.run_path(str(Path(__file__).with_name("ci-plan.py")), run_name="ci_plan")
classify = m["classify"]
FULL, EMPTY = m["FULL"], m["EMPTY"]

class ClassifierTests(unittest.TestCase):
    def test_events(self):
        plan = m["plan"]
        with patch.dict(plan.__globals__, {"changed_paths": lambda *_: ["README.md"]}):
            self.assertEqual(plan("push", {}), (EMPTY, False))
            self.assertEqual(plan("release", {}, True), (FULL, True))
        with patch.dict(plan.__globals__, {"changed_paths": lambda *_: ["packages/bffi/test/wire.test.ts"]}):
            self.assertEqual(plan("push", {}), (FULL, True))
            self.assertEqual(plan("pull_request", {}), ({**EMPTY, "js": True}, False))

    def test_inspector(self):
        for f in ["packages/bffi/src/inspect/comparison.ts", "packages/bffi/test/inspect.test.ts",
                  "packages/bffi-cli/test/inspect.test.ts", "packages/bffi/src/inspect/v2.ts"]:
            self.assertEqual(classify([f]), {**EMPTY, "js": True})
        self.assertEqual(classify(["docs/ABI-INSPECTOR.md"]), EMPTY)

    def test_native_v2_inputs(self):
        for path in [
            "scripts/test-native-v2.ts", "packages/bffi/src/diagnostics.ts",
            "packages/bffi/src/inspect/runtime-v2.ts", "packages/bffi/src/inspect/evidence.ts",
            "packages/bffi/test/testdata/owner-scale.ts", "packages/bffi/test/testdata/owner-worker.ts",
            "packages/bffi/test/testdata/owner-churn.ts", "packages/bffi/test/testdata/session-worker.ts",
            "packages/bffi-cli/src/commands/inspect-v2.ts",
            "packages/bffi-cli/test/inspect-v2.test.ts", "packages/bffi-cli/test/testdata/classes-v2.json",
            "packages/bffi/test/testdata/runtime-v2/Cargo.toml",
            "packages/bffi/test/testdata/runtime-v2/Cargo.lock",
            "packages/bffi/test/testdata/runtime-v2/src/typed.rs",
            *[f"packages/bffi/test/{name}.test.ts" for name in
              ("runtime-v2", "typed-v2", "mixed-v2", "streams-v2", "classes-v2", "diagnostics", "registry-v1")],
        ]:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), {**EMPTY, "js": True, "v2": True})

    def test_native_gate_and_matrix(self):
        linux, windows = "ubuntu-latest", "windows-latest"
        v2 = "packages/bffi/test/registry-v1.test.ts"
        v1 = "packages/bffi/src/plugin/index.ts"
        plan = m["plan"]
        for paths, suites, mode in [
            (["docs/TYPE-SUPPORT.md"], (), "partial"),
            (["docs/TYPE-SUPPORT.md"], ("v1", "v2"), "forced"),
            (["packages/bffi/test/wire.test.ts"], (), "partial"),
            (["crates/bffi/tests/example.rs"], (), "partial"),
            ([v2], ("v2",), "partial"),
            ([v1], ("v1",), "partial"),
            ([v1, v2], ("v1", "v2"), "partial"),
            (["crates/bffi/src/v2/owner.rs"], ("v1", "v2"), "partial"),
            (["crates/bffi-macros/src/lib.rs"], ("v1", "v2"), "partial"),
            (["packages/bffi/src/loader/runtime-v2.ts"], ("v1", "v2"), "partial"),
            (["packages/bffi/src/codegen/runtime-v2.ts"], ("v1", "v2"), "partial"),
            (["packages/bffi-cli/bin/bffi.ts"], ("v1", "v2"), "partial"),
            (["packages/bffi-cli/src/commands/inspect.ts"], ("v1", "v2"), "partial"),
            ([".github/workflows/ci.yml"], ("v1", "v2"), "full"),
        ]:
            with self.subTest(paths=paths, mode=mode):
                full = mode in ("full", "forced")
                want_v2 = "v2" in suites
                with patch.dict(plan.__globals__, {"changed_paths": lambda *_: paths}):
                    out = m["workflow_outputs"](*plan("pull_request", {}, force_full=mode == "forced"))
                expected = [{"os": os, "v1": "v1" in suites, "v2": want_v2}
                            for os in (linux, windows) if suites]
                self.assertEqual(json.loads(out["rust-os"]), [linux, windows] if full else [linux])
                self.assertEqual(out["full"], str(full).lower())
                self.assertEqual(out["macos"], str(full or want_v2).lower())
                self.assertEqual(out["v2"], str(want_v2).lower())
                self.assertEqual(out["native"], str(bool(expected)).lower())
                self.assertEqual(json.loads(out["native-matrix"]), {"include": expected})

    def test_profile(self):
        for f in ["scripts/profiling/fixture/build.rs", "scripts/profiling/fixture/src/lib.rs",
                  "scripts/profiling/profile.ts", "scripts/profiling/metrics.ts"]:
            self.assertEqual(classify([f]), {**EMPTY, "js": True, "profile": True,
                                            "rust": f.startswith("scripts/profiling/fixture/")})
        self.assertEqual(classify(["scripts/profiling/README.md"]), EMPTY)
        self.assertEqual(classify(["scripts/profiling/unknown.sh"]), FULL)

    def test_plugin_registry(self):
        for f in ["packages/bffi/src/plugin/index.ts", "packages/bffi/src/plugin/resolver.ts",
                  "packages/bffi/test/testdata/plugin-fixture/mixed.rs",
                  "packages/bffi/test/e2e-plugin-registry.test.ts"]:
            self.assertEqual(classify([f]), {**EMPTY, "js": True, "native": True})

    def test_docs(self):
        self.assertEqual(classify(["README.md", "docs/DESIGN.md"]), EMPTY)
        self.assertEqual(classify(["llm.txt", "llm.md"]), EMPTY)
        self.assertEqual(classify(["unknown.txt"]), FULL)
        self.assertEqual(classify(["nested/llm.txt"]), FULL)

    def test_cli_change(self):
        self.assertEqual(classify(["packages/bffi-cli/src/commands/doctor.ts"]),
                         {**EMPTY, "js": True})

    def test_bun_runners(self):
        self.assertEqual(classify(["scripts/distribution/accept.ts"]), {**EMPTY, "js": True})
        self.assertEqual(classify(["fuzz/README.md"]), EMPTY)
        self.assertEqual(classify(["scripts/fuzz-smoke.ts"]), {**EMPTY, "js": True})
        self.assertEqual(classify(["scripts/check-features.ts"]),
                         {**EMPTY, "js": True, "rust": True, "msrv": True})
        self.assertEqual(classify(["scripts/bench/bench.ts"]), {**EMPTY, "js": True, "native": True})
        self.assertEqual(classify(["scripts/test-native.ts"]), {**EMPTY, "js": True, "native": True, "v2": True})

    def test_library_probe(self):
        self.assertEqual(classify(["scripts/check-library.ts"]), {**EMPTY, "js": True})

    def test_loader_consumer(self):
        for f in ["loader/loader.ts", "runtime/async.ts", "codegen/schema.ts", "index.ts"]:
            self.assertEqual(classify(["packages/bffi/src/" + f]),
                             {**EMPTY, "js": True, "native": True, "profile": True, "v2": True})

    def test_native_fixtures(self):
        for f in [
            "packages/bffi/test/testdata/async-fixture/src/lib.rs",
            "packages/bffi/test/testdata/stream-fixture/src/lib.rs",
            "packages/bffi/test/e2e-stream.test.ts",
            "packages/bffi-cli/src/commands/init.ts",
            "packages/bffi-cli/src/commands/build.ts",
            "packages/bffi-cli/test/e2e-native.test.ts",
            "packages/bffi-cli/test/scaffold-e2e.test.ts",
            "packages/bffi-cli/test/testdata/fixture/src/lib.rs",
        ]:
            self.assertEqual(classify([f]), {**EMPTY, "js": True, "native": True})

    def test_macros_transitive_impact(self):
        self.assertEqual(classify(["crates/bffi-macros/src/lib.rs"]),
                         {**EMPTY, "rust": True, "msrv": True, "js": True, "native": True, "profile": True,
                          "v2": True})

    def test_rust_test_only(self):
        self.assertEqual(classify(["crates/bffi/tests/example.rs"]),
                         {**EMPTY, "rust": True, "msrv": True})

    def test_msrv_path_plan(self):
        plan = m["plan"]
        for event in ["pull_request", "push"]:
            for paths, expected in [
                (["crates/bffi/tests/example.rs"], "true"),
                (["docs/DESIGN.md"], "false"),
                (["Cargo.lock"], "true"),
                (["scripts/check-features.ts"], "true"),
            ]:
                with self.subTest(event=event, paths=paths):
                    with patch.dict(plan.__globals__, {"changed_paths": lambda *_: paths}):
                        result, full_matrix = plan(event, {})
                    self.assertEqual(m["workflow_outputs"](result, full_matrix)["msrv"], expected)

    def test_msrv_consumer_changes(self):
        for path in [".github/scripts/msrv.py", ".github/scripts/msrv-consumer/lib.rs",
                     ".github/scripts/msrv-consumer/check.mjs"]:
            with self.subTest(path=path):
                self.assertEqual(classify([path, "docs/DESIGN.md"]), {**EMPTY, "msrv": True})

    def test_dependency_changes(self):
        for f in ["Cargo.lock", "bun.lock", "packages/bffi/package.json"]:
            self.assertEqual(classify([f]), FULL)

    def test_unknown_full(self):
        for f in [".github/workflows/ci.yml", "unclassified", "packages/new/src/index.ts"]:
            self.assertEqual(classify([f]), FULL)
        self.assertEqual(classify(None), FULL)

    def test_combined_diff(self):
        self.assertEqual(classify(["docs/DESIGN.md", "crates/bffi/tests/example.rs",
                                   "packages/bffi-cli/src/index.ts"]),
                         {**EMPTY, "rust": True, "msrv": True, "js": True})

if __name__ == "__main__":
    unittest.main()
