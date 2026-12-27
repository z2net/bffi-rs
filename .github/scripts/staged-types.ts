// SPDX-License-Identifier: MIT
type Check = { status: "PASS" | "FAIL" | "NOT RUN"; detail?: string };

export interface StagedPlatformReport {
  packageVersion: string;
  triple: string;
  mode: "stage-local" | "published";
  checkoutSha: string;
  tree: string;
  evidence?: string;
  host?: { os: string; cpu: string; libc: string | null; bun: string; rust: string };
  artifacts: { [name: string]: string };
  checks: { [name: string]: Check };
}

export interface StagedConsumerContext {
  mode: StagedPlatformReport["mode"];
  work: string;
  triple: string;
  version: string;
  sha: string;
  /** Absolute installed cdylib path, after package and integrity checks. */
  installed: string;
  registry: string;
  /** Record load, execute and downstream outcomes. Persist extra evidence in report.evidence. */
  report: StagedPlatformReport;
}
