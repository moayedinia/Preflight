/**
 * Builds the Jira page's view from stored pipeline reports only.
 * With no reports it says so; it never substitutes sample data.
 */

import { resolvePrUrl } from './verified-loop';
import type { PrScanRecord, TrackedIssueRecord, VerifiedLoopStore } from './verified-loop';

export type OverviewStatus = 'no_scans' | 'blocked' | 'clear';

function belongsToProject(pr: PrScanRecord, projectKey: string): boolean {
  if (pr.projectKey) return pr.projectKey === projectKey;
  return pr.issueKeys.some((k) => k.startsWith(`${projectKey}-`));
}

export async function buildProjectOverview(projectKey: string, store: VerifiedLoopStore) {
  const prs = projectKey
    ? (await store.listPrRecords())
        .filter((pr) => belongsToProject(pr, projectKey))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    : [];

  const issues: TrackedIssueRecord[] = [];
  for (const key of new Set(prs.flatMap((pr) => pr.issueKeys))) {
    const issue = await store.getIssueRecord(key);
    if (issue) issues.push(issue);
  }

  const open = issues.filter((i) => i.state !== 'Verified');
  const failingTests = prs.filter((pr) => pr.testStatus === 'failed' || !pr.testsPassed);
  const withOpenFindings = prs.filter((pr) => pr.openBlockerCount > 0);

  let status: OverviewStatus = 'clear';
  if (prs.length === 0) status = 'no_scans';
  else if (open.length || failingTests.length || withOpenFindings.length) status = 'blocked';

  return {
    projectKey,
    status,
    openBlockers: open.length,
    verifiedBlockers: issues.length - open.length,
    failingTestRuns: failingTests.length,
    pullRequests: prs.map((pr) => ({
      workspace: pr.workspace,
      repoSlug: pr.repoSlug,
      prId: pr.prId,
      prUrl: resolvePrUrl(pr) ?? '',
      fixVersion: pr.fixVersion ?? '',
      commit: pr.latestCommitHash.slice(0, 8),
      testStatus: pr.testStatus,
      openBlockers: pr.openBlockerCount,
      updatedAt: pr.updatedAt,
    })),
    blockers: issues.map((i) => ({
      issueKey: i.issueKey,
      rule: i.rule,
      file: i.file,
      line: i.line,
      state: i.state,
      reason: i.stateReason,
      repairPrompt: i.repairPrompt,
    })),
  };
}
