/**
 * Preflight Verified Fix Loop Engine
 *
 * Implements the 3-state blocker lifecycle:
 *   Detected -> Verified | Failed
 *
 * Enforces fail-closed Bitbucket merge checks and fingerprint-based verification
 * so Jira tickets only close when a subsequent Pipelines run proves the fix worked
 * without introducing a new blocker in the same file.
 */

import crypto from 'node:crypto';

export type LoopState = 'Detected' | 'Verified' | 'Failed';
export type TestStatus = 'passed' | 'failed' | 'not_tested';

export interface PipeFinding {
  defect_id: string;
  rule: string;
  tier?: string;
  severity?: string;
  file: string;
  line: number;
  snippet: string;
  fingerprint: string;
  explanation: string;
  repair_prompt: string;
}

export interface PipeReportPayload {
  workspace: string;
  repo_slug: string;
  commit_hash: string;
  pr_id: string;
  /** Optional link to the pull request. Used as is when it is an http(s) address. */
  pr_url?: string;
  branch?: string;
  project_key?: string;
  fix_version?: string;
  /** Optional first line of the ticket description, saying where the report came from. */
  source_note?: string;
  tests_passed: boolean;
  test_status?: TestStatus;
  test_summary?: string;
  findings: PipeFinding[];
}

export interface TrackedIssueRecord {
  issueKey: string;
  prKey: string;
  workspace: string;
  repoSlug: string;
  prId: string;
  fixVersion?: string;
  defectId: string;
  rule: string;
  file: string;
  line: number;
  fingerprint: string;
  repairPrompt: string;
  state: LoopState;
  stateReason: string;
  detectedCommit: string;
  lastCheckedCommit: string;
  verifiedCommit?: string;
  history: Array<{
    commitHash: string;
    state: LoopState;
    reason: string;
    timestamp: string;
  }>;
}

export interface PrScanRecord {
  prKey: string;
  workspace: string;
  repoSlug: string;
  prId: string;
  prUrl?: string;
  projectKey?: string;
  fixVersion?: string;
  latestCommitHash: string;
  testsPassed: boolean;
  testStatus: TestStatus;
  testSummary?: string;
  openBlockers: PipeFinding[];
  openBlockerCount: number;
  processedCommits: string[];
  issueKeys: string[];
  updatedAt: string;
}

export interface VerifiedLoopStore {
  getPrRecord(prKey: string): Promise<PrScanRecord | null>;
  savePrRecord(record: PrScanRecord): Promise<void>;
  listPrRecords(): Promise<PrScanRecord[]>;
  getIssueRecord(issueKey: string): Promise<TrackedIssueRecord | null>;
  saveIssueRecord(record: TrackedIssueRecord): Promise<void>;
  getIssuesByFixVersion(fixVersion: string): Promise<TrackedIssueRecord[]>;
}

export interface JiraClientAdapter {
  createBlockerIssue(input: {
    projectKey: string;
    fixVersion?: string;
    summary: string;
    description: string;
    prUrl: string;
    finding: PipeFinding;
  }): Promise<{ issueKey: string }>;
  transitionIssue(issueKey: string, targetState: LoopState, doneIfVerified: boolean): Promise<void>;
  addEvidenceComment(issueKey: string, comment: string): Promise<void>;
}

/** Jira refused to create a ticket. The report was not completed and can be sent again. */
export class IssueCreationError extends Error {
  createdIssues: string[] = [];

  constructor(
    public readonly projectKey: string,
    public readonly jiraMessage: string,
    public readonly jiraStatus?: number
  ) {
    super(`Could not create issue in project ${projectKey}: ${jiraMessage}`);
    this.name = 'IssueCreationError';
  }
}

export interface JiraWorkType {
  id: string;
  name: string;
  subtask?: boolean;
  hierarchyLevel?: number;
}

/** Picks the work type for a blocker: Bug, else Task, else the project's first standard type. */
export function pickWorkType(types: JiraWorkType[]): { id: string; name: string } | null {
  const usable = (types ?? []).filter((t) => t && t.id && !t.subtask && (t.hierarchyLevel ?? 0) >= 0);
  const named = (name: string) => usable.find((t) => String(t.name).trim().toLowerCase() === name);
  const chosen =
    named('bug') ?? named('task') ?? usable.find((t) => (t.hierarchyLevel ?? 0) === 0) ?? usable[0];
  return chosen ? { id: String(chosen.id), name: String(chosen.name) } : null;
}

/** Link to the pull request, or none when the report does not describe a real one. */
export function resolvePrUrl(pr: {
  workspace?: string;
  repoSlug?: string;
  prId?: string;
  prUrl?: string;
}): string | undefined {
  const given = String(pr.prUrl ?? '').trim();
  if (/^https?:\/\/[^\s]+$/i.test(given)) return given;
  if (!pr.workspace || !pr.repoSlug || !/^[1-9]\d*$/.test(String(pr.prId ?? ''))) return undefined;
  return `https://bitbucket.org/${encodeURIComponent(pr.workspace)}/${encodeURIComponent(pr.repoSlug)}/pull-requests/${pr.prId}`;
}

export class InMemoryVerifiedLoopStore implements VerifiedLoopStore {
  private prRecords = new Map<string, PrScanRecord>();
  private issueRecords = new Map<string, TrackedIssueRecord>();

  async getPrRecord(prKey: string): Promise<PrScanRecord | null> {
    return this.prRecords.get(prKey) ?? null;
  }

  async savePrRecord(record: PrScanRecord): Promise<void> {
    this.prRecords.set(record.prKey, record);
  }

  async listPrRecords(): Promise<PrScanRecord[]> {
    return [...this.prRecords.values()];
  }

  async getIssueRecord(issueKey: string): Promise<TrackedIssueRecord | null> {
    return this.issueRecords.get(issueKey) ?? null;
  }

  async saveIssueRecord(record: TrackedIssueRecord): Promise<void> {
    this.issueRecords.set(record.issueKey, record);
  }

  async getIssuesByFixVersion(fixVersion: string): Promise<TrackedIssueRecord[]> {
    const out: TrackedIssueRecord[] = [];
    for (const item of this.issueRecords.values()) {
      if (item.fixVersion === fixVersion) {
        out.push(item);
      }
    }
    return out;
  }
}

export function buildPrKey(workspace: string, repoSlug: string, prId: string): string {
  return `pr:${workspace || 'default'}:${repoSlug}:${prId}`;
}

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  const a = Buffer.from(signatureHeader, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function processPipeReport(
  report: PipeReportPayload,
  store: VerifiedLoopStore,
  jira: JiraClientAdapter
): Promise<{
  duplicate: boolean;
  prKey: string;
  commitHash: string;
  openBlockers: number;
  createdIssues: string[];
  verifiedIssues: string[];
  failedIssues: string[];
}> {
  const prKey = buildPrKey(report.workspace, report.repo_slug, report.pr_id || report.branch || 'main');
  const existingPr = await store.getPrRecord(prKey);

  // Idempotency: ignore re-sent report for the same commit hash
  if (existingPr && existingPr.processedCommits.includes(report.commit_hash)) {
    return {
      duplicate: true,
      prKey,
      commitHash: report.commit_hash,
      openBlockers: existingPr.openBlockerCount,
      createdIssues: [],
      verifiedIssues: [],
      failedIssues: [],
    };
  }

  const now = new Date().toISOString();
  const projectKey = report.project_key || 'SHOP';
  const prUrl = resolvePrUrl({
    workspace: report.workspace,
    repoSlug: report.repo_slug,
    prId: report.pr_id,
    prUrl: report.pr_url,
  });
  const prLabel = prUrl ?? (report.pr_id ? `${report.repo_slug} #${report.pr_id}` : `${report.repo_slug} (no pull request)`);
  const currentFingerprints = new Set(report.findings.map((f) => f.fingerprint));
  const previousOpenFingerprints = new Set((existingPr?.openBlockers ?? []).map((b) => b.fingerprint));
  // Only blockers newly introduced in THIS run should fail a fixed issue in the same file
  const filesWithNewBlockers = new Set(
    report.findings.filter((f) => !previousOpenFingerprints.has(f.fingerprint)).map((f) => f.file)
  );

  const testStatus: TestStatus = report.test_status ?? (report.tests_passed ? 'passed' : 'failed');
  const testsFailed = testStatus === 'failed' || !report.tests_passed;

  const createdIssues: string[] = [];
  const verifiedIssues: string[] = [];
  const failedIssues: string[] = [];
  const activeIssueKeys = new Set<string>(existingPr?.issueKeys ?? []);
  const trackedFingerprints = new Set<string>();

  const buildPrRecord = (processedCommits: string[]): PrScanRecord => ({
    prKey,
    workspace: report.workspace,
    repoSlug: report.repo_slug,
    prId: report.pr_id,
    prUrl: prUrl ?? existingPr?.prUrl,
    projectKey,
    fixVersion: report.fix_version ?? existingPr?.fixVersion,
    latestCommitHash: report.commit_hash,
    testsPassed: !testsFailed,
    testStatus,
    testSummary: report.test_summary,
    openBlockers: report.findings,
    openBlockerCount: report.findings.length,
    processedCommits,
    issueKeys: Array.from(activeIssueKeys),
    updatedAt: now,
  });

  // 1. Evaluate all previously tracked issues on this PR
  for (const issueKey of activeIssueKeys) {
    const issue = await store.getIssueRecord(issueKey);
    if (!issue) continue;
    trackedFingerprints.add(issue.fingerprint);

    // Already handled for this commit by an earlier attempt that did not finish
    if (issue.lastCheckedCommit === report.commit_hash) {
      continue;
    }

    // Already verified and still absent in this commit -> keep Verified
    if (issue.state === 'Verified' && !currentFingerprints.has(issue.fingerprint)) {
      continue;
    }

    let nextState: LoopState;
    let reason: string;

    if (currentFingerprints.has(issue.fingerprint)) {
      nextState = 'Failed';
      reason = `Finding [${issue.defectId}] is still present in ${issue.file} on commit ${report.commit_hash.slice(0, 8)}.`;
    } else if (filesWithNewBlockers.has(issue.file)) {
      nextState = 'Failed';
      reason = `Failed: new blocker in the same file (${issue.file}) on commit ${report.commit_hash.slice(0, 8)}.`;
    } else if (testsFailed) {
      nextState = 'Failed';
      reason = `Failed: repository tests did not pass on commit ${report.commit_hash.slice(0, 8)}.`;
    } else {
      nextState = 'Verified';
      const testNote = testStatus === 'not_tested' ? 'repository has no automated tests (not tested)' : 'repository tests passed';
      reason = `Verified fixed on commit ${report.commit_hash.slice(0, 8)}: fingerprint ${issue.fingerprint} removed and ${testNote}.`;
      issue.verifiedCommit = report.commit_hash;
    }

    issue.state = nextState;
    issue.stateReason = reason;
    issue.lastCheckedCommit = report.commit_hash;
    issue.history.push({
      commitHash: report.commit_hash,
      state: nextState,
      reason,
      timestamp: now,
    });

    await store.saveIssueRecord(issue);
    await jira.transitionIssue(issue.issueKey, nextState, nextState === 'Verified');
    await jira.addEvidenceComment(
      issue.issueKey,
      `[Preflight Verified Fix Loop]\nCommit: ${report.commit_hash.slice(0, 8)}\nState: ${nextState}\nEvidence: ${reason}`
    );

    if (nextState === 'Verified') {
      verifiedIssues.push(issue.issueKey);
    } else {
      failedIssues.push(issue.issueKey);
    }
  }

  // 2. Create Jira work items for newly detected Red blockers
  for (const finding of report.findings) {
    if (trackedFingerprints.has(finding.fingerprint)) {
      continue;
    }

    const summary = `[Preflight ${finding.defect_id}] ${finding.rule} in ${finding.file}:${finding.line}`;
    const description = [
      ...(report.source_note ? [String(report.source_note)] : []),
      `Detected by Preflight Verified Fix Loop on commit ${report.commit_hash.slice(0, 8)}.`,
      `Pull Request: ${prLabel}`,
      `File: ${finding.file}:${finding.line}`,
      `Fingerprint: ${finding.fingerprint}`,
      `Explanation: ${finding.explanation}`,
      `Repair Prompt:\n${finding.repair_prompt}`,
    ].join('\n\n');

    let issueKey: string;
    try {
      ({ issueKey } = await jira.createBlockerIssue({
        projectKey,
        fixVersion: report.fix_version,
        summary,
        description,
        prUrl: prUrl ?? '',
        finding,
      }));
    } catch (err) {
      const failure =
        err instanceof IssueCreationError
          ? err
          : new IssueCreationError(projectKey, err instanceof Error ? err.message : String(err));
      failure.createdIssues = createdIssues;
      // Remember tickets already created so a retry does not create them twice.
      // The commit is not added to processedCommits, so the retry is not a duplicate.
      if (createdIssues.length > 0) {
        await store.savePrRecord(buildPrRecord(existingPr?.processedCommits ?? []));
      }
      throw failure;
    }

    const newRecord: TrackedIssueRecord = {
      issueKey,
      prKey,
      workspace: report.workspace,
      repoSlug: report.repo_slug,
      prId: report.pr_id,
      fixVersion: report.fix_version,
      defectId: finding.defect_id,
      rule: finding.rule,
      file: finding.file,
      line: finding.line,
      fingerprint: finding.fingerprint,
      repairPrompt: finding.repair_prompt,
      state: 'Detected',
      stateReason: `Detected on commit ${report.commit_hash.slice(0, 8)} in ${finding.file}:${finding.line}.`,
      detectedCommit: report.commit_hash,
      lastCheckedCommit: report.commit_hash,
      history: [
        {
          commitHash: report.commit_hash,
          state: 'Detected',
          reason: `Detected on commit ${report.commit_hash.slice(0, 8)}.`,
          timestamp: now,
        },
      ],
    };

    await store.saveIssueRecord(newRecord);
    activeIssueKeys.add(issueKey);
    createdIssues.push(issueKey);
  }

  await store.savePrRecord(buildPrRecord([...(existingPr?.processedCommits ?? []), report.commit_hash]));

  return {
    duplicate: false,
    prKey,
    commitHash: report.commit_hash,
    openBlockers: report.findings.length,
    createdIssues,
    verifiedIssues,
    failedIssues,
  };
}

export async function evaluateMergeCheck(
  prKey: string,
  latestCommitHash: string,
  store: VerifiedLoopStore
): Promise<{
  pass: boolean;
  status: 'PASSED' | 'BLOCKED' | 'NOT_ASSESSED';
  message: string;
}> {
  const record = await store.getPrRecord(prKey);

  // Fail closed when no run exists for the latest commit
  if (!record || record.latestCommitHash !== latestCommitHash) {
    return {
      pass: false,
      status: 'NOT_ASSESSED',
      message: 'Preflight: Not assessed for the latest commit. Waiting for Bitbucket Pipeline scan.',
    };
  }

  if (record.openBlockerCount > 0) {
    return {
      pass: false,
      status: 'BLOCKED',
      message: `Preflight: ${record.openBlockerCount} open Red blocker(s) must be verified fixed before merging.`,
    };
  }

  if (record.testStatus === 'failed' || !record.testsPassed) {
    return {
      pass: false,
      status: 'BLOCKED',
      message: 'Preflight: Repository tests failed on the latest commit.',
    };
  }

  const testNote = record.testStatus === 'not_tested' ? 'no test suite detected (not tested)' : 'tests passed';
  return {
    pass: true,
    status: 'PASSED',
    message: `Preflight: All blockers verified fixed (${testNote}) on commit ${latestCommitHash.slice(0, 8)}.`,
  };
}

export async function answerShipReadiness(
  fixVersion: string,
  store: VerifiedLoopStore
): Promise<{
  canShip: boolean;
  fixVersion: string;
  totalBlockers: number;
  verifiedCount: number;
  openOrFailedCount: number;
  summary: string;
  notChecked: string[];
}> {
  const issues = await store.getIssuesByFixVersion(fixVersion);
  const verified = issues.filter((i) => i.state === 'Verified');
  const openOrFailed = issues.filter((i) => i.state !== 'Verified');
  const canShip = openOrFailed.length === 0;
  const latestCommit = verified[0]?.verifiedCommit?.slice(0, 8) || 'HEAD';

  const summary = canShip
    ? `Yes. ${issues.length} blocker(s) found, all ${verified.length} verified fixed on commit ${latestCommit}. Not checked: runtime behaviour, Orange/Yellow advisory findings.`
    : `No. ${openOrFailed.length} of ${issues.length} blocker(s) remain unverified or failed (${openOrFailed.map((i) => `${i.issueKey}: ${i.state}`).join(', ')}).`;

  return {
    canShip,
    fixVersion,
    totalBlockers: issues.length,
    verifiedCount: verified.length,
    openOrFailedCount: openOrFailed.length,
    summary,
    notChecked: [
      'Runtime behaviour (Playwright probes excluded from MVP pipe)',
      'Orange/Yellow LLM advisory findings',
    ],
  };
}

export async function answerIssueVerification(
  issueKey: string,
  store: VerifiedLoopStore
): Promise<{
  found: boolean;
  issueKey: string;
  state: LoopState | 'Unknown';
  verified: boolean;
  summary: string;
  record?: TrackedIssueRecord;
}> {
  const record = await store.getIssueRecord(issueKey);
  if (!record) {
    return {
      found: false,
      issueKey,
      state: 'Unknown',
      verified: false,
      summary: `No Preflight verification record found for ${issueKey}.`,
    };
  }

  const verified = record.state === 'Verified';
  return {
    found: true,
    issueKey,
    state: record.state,
    verified,
    summary: verified
      ? `${issueKey} is Verified fixed on commit ${record.verifiedCommit?.slice(0, 8) || record.lastCheckedCommit.slice(0, 8)} (${record.stateReason}).`
      : `${issueKey} is currently ${record.state}: ${record.stateReason}`,
    record,
  };
}

export function answerUncheckedScope() {
  return {
    checked: [
      'Canonical Red (P0) security & blocker defects with deterministic fingerprinting',
      'Repository unit/integration test suite inside Bitbucket Pipelines',
      'Cross-commit regression check (new blockers in the same file)',
    ],
    notChecked: [
      'Runtime behaviour / live browser Playwright probes (deferred to post-MVP)',
      'Orange (P1) and Yellow (P2/P3) LLM-evaluated findings (excluded from pipe)',
      'Production environment infrastructure or external third-party webhooks',
    ],
  };
}
