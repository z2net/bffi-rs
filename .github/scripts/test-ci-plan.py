"""Offline regression fixtures for the change classifier."""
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

    def test_docs(self):
        self.assertEqual(classify(["README.md", "docs/DESIGN.md"]), EMPTY)

    def test_cli_change(self):
        self.assertEqual(classify(["packages/bffi-cli/src/commands/doctor.ts"]),
                         {**EMPTY, "js": True})

    def test_library_probe(self):
        self.assertEqual(classify(["scripts/check-library.ts"]), {**EMPTY, "js": True})

    def test_loader_consumer(self):
        self.assertEqual(classify(["packages/bffi/src/loader/loader.ts"]),
                         {**EMPTY, "js": True, "native": True})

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
                         {**EMPTY, "rust": True, "js": True, "native": True})

    def test_rust_test_only(self):
        self.assertEqual(classify(["crates/bffi/tests/example.rs"]),
                         {**EMPTY, "rust": True})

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
                         {**EMPTY, "rust": True, "js": True})

if __name__ == "__main__":
    unittest.main()
