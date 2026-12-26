# W16 evidence for W17 GP

Follow ADR-W16-push-evidence-r1 §§3.2–3.5 and ADR-W17-r2 §9.1.
Collection, acceptance and permission to run GP are separate decisions.
No acceptance data or authorization ships with this verifier.

## Coordinator procedure

Use Python 3.10+ and an existing read-only GitHub CLI connection with
contents and Actions read access. Use a full checkout containing S and W15.
Keep the evidence directory private and outside the checkout. Start with a fresh
directory name and retain failed collections for diagnosis.

```sh
python3 -B scripts/profiling/w17_evidence.py collect ../w16-original \
  --route push --run-id 51867542963 --attempt 1
sha256sum ../w16-original/{original.zip,origin.json}
```

The isolated route checks the unique push at T, job 160356687471, the exact
single-file change and parent, and the output of the trigger checks. For a
separately authorized manual run use `--route workflow_dispatch` and the actual
run ID. Require the frozen dev/bun-1-5-review workflow at S. Its successful
w16-paired job proves the mode via the frozen condition. Only unrelated bench
and owner-soak may be skipped. Both routes require DotBlood, attempt 1,
GitHub-hosted Ubuntu 24.04, S checkout and all required steps. The precise
actor, merge, workflow and job restrictions are in w17_evidence.py.

Preserve the original ZIP, response bytes and logs together. The collector
writes origin.json only after verification. It records the route, workflow,
Git and toolchain identities, attempt, job, runner, UTC times, artifact metadata,
snapshot digests, sorted member paths, lengths, SHA-256 values and the digest
of the original comparisons.json. Hash the finished UTF-8 file externally.
Never reserialize, repair, recompress or edit original evidence. Keep expiring
redirect URLs and credentials out of records. An unavailable or expired artifact
blocks GP even if an old copy exists.

The source digest in w17_raw.py comes from running the frozen w16.py
`--prepare-only` on S in an independent clean clone with W15 ancestry. Reproduce
with the command in w16.md and hash sources.json. It covers all ten source
and measurement trees, patch and overlay digests, paths and fixtures.

The verifier reconstructs the 190 ordered gate records, including the exact
four external reasons, 186 PASS and zero FAIL. It checks 13 JIT mechanism
processes, 13 timing series, 4 alternating rounds, 3 loaders, 2 warmups,
7 batches, both transports where required, 20 handles and 16 wire runs
with 16 and 8 rows respectively, plus 64 owner results. It replays the
frozen summary outside the original directory, including every observation,
noise, direction, scaling and all 20 groups. Keep regressions and inconclusive
rows visible when reviewing A/B/C/D. Batch statistics cannot establish GP tails.

## Decision format

**Synthetic schema illustration only. These placeholders cannot pass.**
Create decisions.json only after reviewing real results, recording A/B/C/D
outcomes separately and obtaining explicit owner acceptance of C. Provide four
records in the following format, one for each row below. Use UTC ISO 8601
timestamps ending in Z and lowercase hex SHA-256 of exact source bytes.

```json
{
  "schema": 1,
  "originSha256": "<inventory hash>",
  "records": [
    {
      "name": "<gate>",
      "status": "<decision>",
      "source": "<job URL or owner decision reference>",
      "sourceSha256": "<job log or owner.json hash>",
      "sha": "<actual checkout>",
      "tree": "<S tree>",
      "responsible": "<reviewer or owner>",
      "at": "<UTC decision time>",
      "basis": "<specific evidence and reasoning>",
      "originSha256": "<inventory hash>"
    }
  ]
}
```

| Gate | Required source |
| --- | --- |
| ordinary-pr-ci | CI 51829618876 attempt 1, all ten jobs and gate 160239535293 |
| windows-native | Same run, job 160235227408 |
| macos-native | Same run, job 160235227428 |
| C-acceptance | Explicit owner receipt for the measured S and this archive |

Only PASS is accepted. Use the exact GitHub job URL and SHA-256 of the
corresponding saved job log for each CI record. Only those three records use
merge 7a09e02b32f86bc05e6ac3ae80e6e37678068e0e with proven parents and
tree equal to S. The gate itself has no checkout. Verify all nine checkout
logs. Platform-specific optional steps are enumerated in the verifier.

For C retain the authenticated decision source and its owner-approved UTF-8
receipt owner.json. Review the identity and actual decision against the
original source before pinning. Hash binding preserves that review and does
not authenticate an author by itself. Never infer acceptance from counters.

```json
{
  "owner": "<verified identity>",
  "decision": "<explicit decision>",
  "source": "<durable decision reference>",
  "at": "<UTC decision time>",
  "originSha256": "<inventory hash>",
  "comparisonsSha256": "<original comparison hash>",
  "artifactDigest": "sha256:<original ZIP hash>",
  "sha": "<S>",
  "tree": "<S tree>",
  "review": {
    "W15/C": "<under load>",
    "B/BC": "<under load>",
    "registry/direct": "<control comparison>",
    "catalogReads": "<counter evidence>",
    "ABD/ABCD": "<control>",
    "regressions": "<findings and decision>",
    "memory": "<findings and decision>"
  }
}
```

Only an actual `ACCEPT C` receipt with matching attribution is valid.
In the separately reviewed candidate include origin.json, decisions.json and
owner.json in scripts/profiling/w17-evidence/. Pin ORIGIN_SHA256,
DECISIONS_SHA256 and OWNER in w17_evidence.py from independent review.
Without the pins all GP inputs fail closed. Verify the original collection
before any GP push.

```sh
python3 -B scripts/profiling/w17_evidence.py verify ../w16-original \
  --run-id 51867542963 --attempt 1 --comparisons-sha256 "$COMPARISONS_SHA256" \
  > ../w16-verification.json
```

Verify checks every original snapshot digest. The runner's download command
rechecks live GitHub metadata, all immutable log hashes, upload receipt and ZIP
against the pins. Mutable API envelopes can change, so their new hashes are
recorded alongside independently verified fields. The driver repeats checks
locally before any measurement. The three existing W17_W16_* variables
must match the pins. The comparisons argument always covers comparisons.json
alone. Keep the W17 GP plan and lengths frozen and obtain separate owner
permission before the exact review/w17-rc1 push. No other event starts GP.

Run `python3 -B scripts/profiling/test_w17_evidence.py -v` for synthetic
nonmeasurement tests. They use temporary data and never grant approval.
