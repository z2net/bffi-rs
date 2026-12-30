"""Offline release policy fixtures, including cancellation with a populated started_at."""
import json
import unittest
from importlib import import_module

gate = import_module("release-gate")
planner = import_module("ci-plan")


class ReleaseGate(unittest.TestCase):
    def setUp(self):
        self.env = dict(GITHUB_REPOSITORY=gate.REPO, GITHUB_REF_TYPE="tag", GITHUB_REF_NAME="v0.3.0",
                        GITHUB_EVENT_NAME="release", GITHUB_SHA="a"*40, GITHUB_RUN_ID="123",
                        GITHUB_RUN_ATTEMPT="1", AGGREGATE="cancelled")
        self.run = dict(id=123, run_attempt=1, event="release", head_sha="a"*40, head_branch="v0.3.0",
                        path=".github/workflows/release.yml", status="in_progress", conclusion=None,
                        repository={"full_name": gate.REPO})
        self.jobs = {}
        for i, name in enumerate(sorted(gate.CHILDREN | {"eligibility"}), 1):
            self.jobs[name] = dict(name=name, run_id=123, run_attempt=1, head_sha="a"*40, id=i,
                                   head_branch="v0.3.0", status="completed", conclusion="success",
                                   html_url=f"https://github.com/{gate.REPO}/actions/runs/123/job/{i}")
        self.jobs["eligibility"].update(status="in_progress", conclusion=None)
        for job, step in [(gate.MSRV, "Compile source and prove both fresh packaged consumers"),
                          (gate.GATE, "Verify full release plan and MSRV proof")]:
            self.jobs[job]["steps"] = [dict(name=step, status="completed", conclusion="success")]
        self.mac = self.jobs[gate.MAC]
        path = f"check-runs/{self.mac['id']}"
        self.mac.update(labels=["macos-latest"], conclusion="cancelled", steps=[], runner_id=0,
                        runner_name="", runner_group_id=0, runner_group_name="", started_at="2026-12-30",
                        check_run_url=f"{gate.API}/{path}")
        self.check = dict(id=self.mac["id"], name=gate.MAC, head_sha="a"*40, status="completed",
                          conclusion="cancelled", details_url=self.mac["html_url"],
                          app=dict(slug="github-actions", id=15368),
                          output=dict(annotations_url=f"{gate.API}/{path}/annotations", annotations_count=2))
        self.notes = [dict(path=".github", title="", raw_details="", annotation_level=level, message=msg)
                      for level, msg in [("failure", gate.NO_HOST), ("notice", gate.CAPACITY)]]
        self.api = {"actions/runs/123/attempts/1": self.run, path: self.check,
                    path + "/annotations?per_page=100": self.notes}

    def evaluate(self):
        self.api["actions/runs/123/attempts/1/jobs?per_page=100"] = dict(
            jobs=list(self.jobs.values()), total_count=len(self.jobs))
        return gate.evaluate(self.env, True, self.api.__getitem__)

    def test_classification(self):
        self.assertEqual(self.evaluate(), "SKIP_INFRA")
        self.env["AGGREGATE"] = "success"
        self.assertEqual(self.evaluate(), "SKIP_INFRA")
        self.mac["conclusion"] = "success"
        self.assertEqual(self.evaluate(), "PASS")

    def test_block(self):
        for record, key, value in [
            (self.env, "AGGREGATE", "failure"), (self.run, "status", "completed"),
            (self.run, "conclusion", "cancelled"), (self.run, "path", "other"),
            (self.run, "event", "push"), (self.run, "id", 124), (self.run, "run_attempt", 2),
            (self.mac, "head_sha", "b"*40), (self.mac, "name", "other"), (self.mac, "run_id", 124),
            (self.mac, "run_attempt", 2), (self.mac, "check_run_url", "https://example.com"),
            (self.mac, "conclusion", "failure"), (self.mac, "runner_id", 123),
            (self.mac, "steps", [{"name": "checkout"}]), (self.check, "id", 12345),
            (self.check, "details_url", "other"), (self.check["app"], "id", 99),
            (self.notes[0], "message", "failed tests"), (self.notes[1], "annotation_level", "failure"),
            (self.check["output"], "annotations_count", 3), (self.jobs[gate.GATE], "conclusion", "failure"),
            (self.jobs[gate.MSRV]["steps"][0], "conclusion", "skipped"),
            (self.jobs["gate / verify"], "conclusion", "failure"),
        ]:
            with self.subTest(key=key, value=value):
                old, record[key] = record[key], value
                with self.assertRaises(ValueError):
                    self.evaluate()
                record[key] = old

    def test_job_set_and_extra_annotations(self):
        current = self.jobs.pop("gate / verify")
        with self.assertRaises(ValueError):
            self.evaluate()
        self.jobs["gate / verify"] = current
        self.jobs["extra"] = dict(current, name="extra", id=999)
        with self.assertRaises(ValueError):
            self.evaluate()
        del self.jobs["extra"]
        self.notes.append(dict(self.notes[0], message="Internal server error. Correlation ID: "
                               "12345678-abcd-1234-abcd-123456789abc"))
        self.check["output"]["annotations_count"] = 3
        self.assertEqual(self.evaluate(), "SKIP_INFRA")
        self.notes[-1]["message"] = "The operation was canceled."
        with self.assertRaises(ValueError):
            self.evaluate()

    def test_missing(self):
        for key in ("steps", "runner_name", "runner_id", "runner_group_id", "runner_group_name"):
            old = self.mac.pop(key)
            with self.assertRaises(ValueError):
                self.evaluate()
            self.mac[key] = old
        self.notes.pop()
        self.check["output"]["annotations_count"] = 1
        with self.assertRaises(ValueError):
            self.evaluate()
        self.api.clear()
        with self.assertRaises(KeyError):
            self.evaluate()

    def test_plan(self):
        needs = {name: dict(result="success") for name in
                 ("plan", "rust", "native-e2e", "msrv", "js", "supply-chain", "macos")}
        flags = planner.workflow_outputs(planner.FULL, True)
        needs["plan"]["outputs"] = flags
        needs["msrv"]["outputs"] = {"proof": "PASS"}
        self.assertEqual(gate.plan(needs), "success")
        for key in flags:
            old, flags[key] = flags[key], "false" if "matrix" not in key else json.dumps({"include": []})
            with self.assertRaises(ValueError):
                gate.plan(needs)
            flags[key] = old
        needs["msrv"]["outputs"]["proof"] = "NOT RUN"
        with self.assertRaises(ValueError):
            gate.plan(needs)


if __name__ == "__main__":
    unittest.main()
