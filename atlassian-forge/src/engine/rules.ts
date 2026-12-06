/**
 * Preflight Release Rules Engine
 * Enforces company release policies for AI-written code on Jira Fix Versions and Pull Requests.
 */

import { type ScoreReport } from './scoring.js';
import { type DefectFinding } from './defect-registry.js';

export interface PullRequestMetadata {
  id: string;
  title: string;
  author: string;
  isBotAuthor: boolean;
  labels: string[];
  commitMessages: string[];
  approvers: string[];
  buildStatus: 'SUCCESSFUL' | 'FAILED' | 'IN_PROGRESS' | 'UNKNOWN';
  diffText: string;
  branchName?: string;
}

export interface RuleEvaluationResult {
  ruleId: string;
  ruleName: string;
  category: 'AI_GOVERNANCE' | 'QUALITY_GATE' | 'SECURITY';
  passed: boolean;
  severity: 'BLOCKER' | 'WARNING' | 'INFO';
  description: string;
  evidence: string[];
  recommendation: string;
}

export interface ReleaseAssessmentResult {
  versionId: string;
  versionName: string;
  overallVerdict: 'APPROVED' | 'BLOCKED' | 'REQUIRES_APPROVAL';
  headline: string;
  scoreReport: ScoreReport;
  aiCodeDetected: boolean;
  aiEvidenceSummary: string[];
  ruleResults: RuleEvaluationResult[];
  unassessedItems: string[];
  pullRequestsEvaluated: number;
}

/**
 * Spots AI-assisted contributions using commit trailers, bot authors, and labels.
 */
export function detectAiAssistedPr(pr: PullRequestMetadata): { isAi: boolean; evidence: string[] } {
  const evidence: string[] = [];

  // 1. Commit Trailers
  const aiTrailerPatterns = [
    /Co-authored-by:\s*(?:Claude|Cursor|Copilot|ChatGPT|v0|Lovable|Windsurf)/i,
    /Generated[- ]by:\s*(?:Cursor|Claude|Lovable|Bolt\.new|v0|Windsurf|AI)/i,
    /AI[- ]Assisted:\s*true/i,
    /Assisted[- ]by:\s*(?:Cursor|Claude|Lovable|Bolt\.new|v0)/i,
    /Prompted[- ]by:/i
  ];

  for (const msg of pr.commitMessages) {
    const msgLines = msg.split('\n');
    for (const line of msgLines) {
      for (const pat of aiTrailerPatterns) {
        if (pat.test(line)) {
          evidence.push(`Commit trailer matched: "${line.trim().slice(0, 80)}"`);
          break;
        }
      }
    }
  }

  // 2. Bot Author Check
  const botAuthorPatterns = [
    /bot/i,
    /claude/i,
    /cursor/i,
    /github-actions/i,
    /bitbucket-pipelines/i,
    /ai[-_]assistant/i
  ];
  if (pr.isBotAuthor || botAuthorPatterns.some(p => p.test(pr.author))) {
    evidence.push(`Author identified as AI/automation: ${pr.author}`);
  }

  // 3. PR Labels & Title
  const aiLabels = ['ai-generated', 'ai-assisted', 'cursor', 'claude', 'lovable', 'v0', 'bolt'];
  for (const label of pr.labels) {
    if (aiLabels.includes(label.toLowerCase())) {
      evidence.push(`PR carries AI label: "${label}"`);
    }
  }
  if (/(?:\[AI\]|\bAI-assisted\b|\bcursor-generated\b)/i.test(pr.title)) {
    evidence.push(`PR title indicates AI contribution: "${pr.title}"`);
  }

  return {
    isAi: evidence.length > 0,
    evidence
  };
}

/**
 * Enforces release rules across all pull requests attached to a Jira release.
 */
export function evaluateReleaseRules(
  versionId: string,
  versionName: string,
  pullRequests: PullRequestMetadata[],
  scoreReport: ScoreReport
): ReleaseAssessmentResult {
  const ruleResults: RuleEvaluationResult[] = [];
  const unassessedItems: string[] = [];
  const allAiEvidence: string[] = [];
  let totalAiPrs = 0;

  // Track AI presence
  for (const pr of pullRequests) {
    const aiCheck = detectAiAssistedPr(pr);
    if (aiCheck.isAi) {
      totalAiPrs++;
      allAiEvidence.push(`PR #${pr.id} (${pr.title}): ${aiCheck.evidence.join('; ')}`);
    }
  }

  const aiCodeDetected = totalAiPrs > 0;

  // -------------------------------------------------------------
  // Rule 1: Two-Person Rule for AI-Assisted PRs
  // "AI PRs need at least one human approver other than the author"
  // -------------------------------------------------------------
  const unapprovedAiPrs = pullRequests.filter(pr => {
    const aiCheck = detectAiAssistedPr(pr);
    if (!aiCheck.isAi) return false;
    const humanApprovers = pr.approvers.filter(a => a.toLowerCase() !== pr.author.toLowerCase());
    return humanApprovers.length === 0;
  });

  const rule1Passed = unapprovedAiPrs.length === 0;
  ruleResults.push({
    ruleId: 'RULE-TWO-APPROVERS',
    ruleName: 'Human Dual-Control for AI-Written Code',
    category: 'AI_GOVERNANCE',
    passed: rule1Passed,
    severity: 'BLOCKER',
    description: 'All pull requests containing AI-generated code must have a separate human peer review and approval before merging.',
    evidence: rule1Passed
      ? (aiCodeDetected ? ['All AI-assisted PRs have verified human secondary approvals.'] : ['No AI code detected in release diffs.'])
      : unapprovedAiPrs.map(p => `PR #${p.id} (${p.title}) has 0 peer approvals.`),
    recommendation: rule1Passed
      ? 'Requirement fulfilled.'
      : 'Obtain an explicit peer review from a senior human engineer before completing release.'
  });

  // -------------------------------------------------------------
  // Rule 2: Passing CI/CD Build Status
  // "Builds must pass on all PRs in the release"
  // -------------------------------------------------------------
  const failedBuildPrs = pullRequests.filter(pr => pr.buildStatus === 'FAILED');
  const unknownBuildPrs = pullRequests.filter(pr => pr.buildStatus === 'UNKNOWN');
  
  if (unknownBuildPrs.length > 0) {
    unassessedItems.push(`${unknownBuildPrs.length} PR(s) have unrecorded CI build status.`);
  }

  const rule2Passed = failedBuildPrs.length === 0;
  ruleResults.push({
    ruleId: 'RULE-PASSING-CI',
    ruleName: 'Green Pipeline Verification',
    category: 'QUALITY_GATE',
    passed: rule2Passed,
    severity: 'BLOCKER',
    description: 'All linked PR branches must pass automated test suites and continuous integration builds.',
    evidence: rule2Passed
      ? ['All available CI pipelines completed successfully.']
      : failedBuildPrs.map(p => `PR #${p.id} failed CI pipeline status.`),
    recommendation: rule2Passed
      ? 'Requirement fulfilled.'
      : 'Resolve failing test suites before shipping.'
  });

  // -------------------------------------------------------------
  // Rule 3: Zero Red (P0 Blocker) Defects
  // "No leaked keys, SQLi, or crash-inducing bugs"
  // -------------------------------------------------------------
  const rule3Passed = scoreReport.counts.red === 0;
  ruleResults.push({
    ruleId: 'RULE-ZERO-RED-DEFECTS',
    ruleName: 'Zero Critical Blockers (P0 Gate)',
    category: 'SECURITY',
    passed: rule3Passed,
    severity: 'BLOCKER',
    description: 'Releases must contain zero critical security leaks or primary flow failures from the Preflight canonical registry.',
    evidence: rule3Passed
      ? ['Zero P0 defects identified across all inspected diffs.']
      : scoreReport.confirmedFindings
          .filter(f => f.tier === 'red')
          .map(f => `[${f.id}] ${f.rule} in ${f.file || 'code'}: ${f.snippet || f.explanation}`),
    recommendation: rule3Passed
      ? 'Requirement fulfilled.'
      : 'Apply 1-click Preflight remediation prompts for all reported Red defects.'
  });

  // -------------------------------------------------------------
  // Rule 4: Orange Hazard Threshold
  // "Impatient user double submission or unbounded inputs"
  // -------------------------------------------------------------
  const rule4Passed = scoreReport.counts.orange <= 1;
  ruleResults.push({
    ruleId: 'RULE-ORANGE-HAZARDS',
    ruleName: 'UX & Operational Hazard Boundary',
    category: 'QUALITY_GATE',
    passed: rule4Passed,
    severity: 'WARNING',
    description: 'Releases should not ship with unhandled double-submission or unconstrained input buffers.',
    evidence: rule4Passed
      ? [`${scoreReport.counts.orange} Orange hazard(s) detected (within acceptable limit).`]
      : scoreReport.confirmedFindings
          .filter(f => f.tier === 'orange')
          .map(f => `[${f.id}] ${f.rule} in ${f.file || 'code'}: ${f.explanation}`),
    recommendation: rule4Passed
      ? 'Acceptable risk level.'
      : 'Add debouncing and button loading state locks.'
  });

  // Check if any PR lacked diff evidence
  const emptyDiffPrs = pullRequests.filter(pr => !pr.diffText || pr.diffText.trim().length === 0);
  if (emptyDiffPrs.length > 0) {
    unassessedItems.push(`${emptyDiffPrs.length} PR(s) had empty diffs or unlinked repositories.`);
  }

  // Overall Decision
  let overallVerdict: 'APPROVED' | 'BLOCKED' | 'REQUIRES_APPROVAL' = 'APPROVED';
  let headline = `🟢 Release '${versionName}' is Approved for Production Deployment.`;

  const hasBlockerFailure = ruleResults.some(r => !r.passed && r.severity === 'BLOCKER');
  const hasWarningFailure = ruleResults.some(r => !r.passed && r.severity === 'WARNING');

  if (hasBlockerFailure) {
    overallVerdict = 'BLOCKED';
    headline = `🔴 Release '${versionName}' is BLOCKED by Preflight Release Rules.`;
  } else if (!rule1Passed || hasWarningFailure || scoreReport.verdict === 'launch_with_care') {
    overallVerdict = 'REQUIRES_APPROVAL';
    headline = `🟡 Release '${versionName}' Requires Senior Sign-off (Hazards Present).`;
  }

  return {
    versionId,
    versionName,
    overallVerdict,
    headline,
    scoreReport,
    aiCodeDetected,
    aiEvidenceSummary: allAiEvidence,
    ruleResults,
    unassessedItems,
    pullRequestsEvaluated: pullRequests.length
  };
}
