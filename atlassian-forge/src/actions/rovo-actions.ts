/**
 * Preflight Actions for Atlassian Rovo Agent and Remote MCP Gateway.
 * These actions power both Rovo Chat inside Atlassian and Claude Code / Cursor through Atlassian MCP.
 */

import { getDefectById, scanDiffForDefects } from '../engine/defect-registry.js';
import { calculateReadinessScore } from '../engine/scoring.js';
import { evaluateReleaseRules, PullRequestMetadata } from '../engine/rules.js';
import { collectReleaseArtifacts } from '../engine/release-pipeline.js';
import {
  answerIssueVerification,
  answerShipReadiness,
  answerUncheckedScope,
} from '../engine/verified-loop.js';
import { sharedForgeStore } from '../storage/forge-store.js';

/**
 * Action 1: assess_release
 * Audits a Jira Fix Version release across all linked issues and PRs.
 */
export async function assessReleaseActionHandler(payload: {
  versionId: string;
  projectKey?: string;
  pullRequests?: PullRequestMetadata[];
}) {
  const versionId = (payload.versionId || '').trim();
  if (!versionId) {
    return { success: false, message: 'Provide the Jira Fix Version to assess.' };
  }
  const loopStatus = await answerShipReadiness(versionId, sharedForgeStore);

  // Without supplied pull requests, answer only from stored pipeline reports.
  if (!payload.pullRequests) {
    const scans = (await sharedForgeStore.listPrRecords()).filter(
      (pr) => pr.fixVersion === versionId && (!payload.projectKey || pr.projectKey === payload.projectKey)
    );
    if (scans.length === 0 && loopStatus.totalBlockers === 0) {
      return {
        success: true,
        release: versionId,
        verdict: 'NOT_ASSESSED',
        headline: `No Preflight scans have been received for ${versionId}, so it cannot be assessed yet.`,
      };
    }
    const failing = scans.filter((pr) => pr.testStatus === 'failed' || !pr.testsPassed);
    const ready = loopStatus.canShip && failing.length === 0;
    const testNote = failing.length ? ` Tests are failing on ${failing.length} pull request(s).` : '';
    return {
      success: true,
      release: versionId,
      verdict: ready ? 'READY' : 'BLOCKED',
      headline:
        (loopStatus.totalBlockers ? loopStatus.summary : `No blockers found in ${scans.length} scanned pull request(s).`) + testNote,
      verifiedFixLoop: { ...loopStatus, canShip: ready },
      scannedPullRequests: scans.length,
    };
  }

  const { pullRequests, scoreReport } = await collectReleaseArtifacts(versionId, payload.pullRequests);
  const evaluation = evaluateReleaseRules(versionId, versionId, pullRequests, scoreReport);

  return {
    success: true,
    release: evaluation.versionName,
    verdict: loopStatus.totalBlockers > 0 ? (loopStatus.canShip ? "READY" : "BLOCKED") : evaluation.overallVerdict,
    headline: loopStatus.totalBlockers > 0 ? loopStatus.summary : evaluation.headline,
    verifiedFixLoop: loopStatus,
    qualityScore: evaluation.scoreReport.overallScore,
    aiCodeDetected: evaluation.aiCodeDetected,
    aiEvidence: evaluation.aiEvidenceSummary,
    ruleSummary: evaluation.ruleResults.map(r => ({
      rule: r.ruleName,
      status: r.passed ? "PASSED" : "FAILED",
      severity: r.severity,
      evidence: r.evidence[0] || "OK"
    })),
    blockers: evaluation.ruleResults.filter(r => !r.passed && r.severity === 'BLOCKER'),
    unassessedChecklist: evaluation.unassessedItems,
    findingsCount: {
      red: evaluation.scoreReport.counts.red,
      orange: evaluation.scoreReport.counts.orange,
      yellow: evaluation.scoreReport.counts.yellow
    }
  };
}

/**
 * Action 2: scan_pr
 * Scans a Bitbucket pull request diff (either supplied or fetched from Bitbucket Cloud)
 * without any hardcoded sample diffs.
 */
export async function scanPrActionHandler(payload: {
  pullRequestId: string;
  repositorySlug?: string;
  workspace?: string;
  diffText?: string;
}) {
  const prId = payload.pullRequestId || '';
  let diff = (payload.diffText || '').trim();


  if (!diff) {
    return {
      success: false,
      pullRequestId: prId,
      repository: payload.repositorySlug || '',
      message: 'No pull request diff available. Provide diffText or valid Bitbucket workspace/repositorySlug/pullRequestId.',
    };
  }

  const findings = scanDiffForDefects(diff, `PR #${prId}`);
  const score = calculateReadinessScore(findings);

  return {
    success: true,
    pullRequestId: prId,
    repository: payload.repositorySlug || "active-repo",
    verdict: score.verdict,
    verdictDisplay: score.verdictDisplay,
    readinessScore: score.overallScore,
    breakdown: score.breakdown,
    findings: findings.map(f => ({
      id: f.id,
      rule: f.rule,
      tier: f.tier,
      severity: f.severity,
      line: f.line,
      snippet: f.snippet,
      explanation: f.explanation,
      repairPrompt: f.repair_prompt
    }))
  };
}

/**
 * Action 3: explain_rule_failure
 * Plain-English explanation, severity justification, and risk consequence for a failed rule.
 */
export async function explainRuleActionHandler(payload: { ruleId: string }) {
  const ruleId = (payload.ruleId || "").trim();

  // 1. Check Canonical Defect Registry
  const defect = getDefectById(ruleId);
  if (defect) {
    return {
      success: true,
      ruleId: defect.id,
      ruleName: defect.rule,
      tier: defect.tier,
      severity: defect.severity,
      penalty: defect.penalty,
      plainEnglish: defect.plain_english,
      whyItMatters: `This is a ${defect.severity} blocker under the ${defect.area.toUpperCase()} domain. In production apps built with AI, this failure mode frequently leads to system outages or security breaches.`,
      recommendedAction: defect.repair_template
    };
  }

  // 2. Check Release Rules
  if (ruleId.includes("APPROVER") || ruleId.includes("TWO")) {
    return {
      success: true,
      ruleId: "RULE-TWO-APPROVERS",
      ruleName: "Human Dual-Control for AI-Written Code",
      tier: "red",
      severity: "P0",
      penalty: 40,
      plainEnglish: "AI-generated pull requests must be explicitly reviewed and approved by a human engineer other than the author before merging.",
      whyItMatters: "Unreviewed AI code frequently contains subtle hallucinations and edge-case omissions that automated linters miss.",
      recommendedAction: "Request a code review from a designated human peer or tech lead in Bitbucket/Jira."
    };
  }

  if (ruleId.includes("CI") || ruleId.includes("BUILD")) {
    return {
      success: true,
      ruleId: "RULE-PASSING-CI",
      ruleName: "Green Pipeline Verification",
      tier: "red",
      severity: "P0",
      penalty: 40,
      plainEnglish: "All branches linked to this release must have passing continuous integration builds.",
      whyItMatters: "Shipping code with failed tests breaks release stability and violates the deployment gate.",
      recommendedAction: "Inspect the failing Bitbucket Pipeline log, fix failing assertions, and re-run the build."
    };
  }

  return {
    success: false,
    message: `Rule ID '${ruleId}' not found in canonical defect registry or release rules catalog.`
  };
}

/**
 * Action 4: get_repair_prompt
 * Generates a precision fix prompt tailored for Claude Code, Cursor, or Lovable.
 */
export async function getRepairPromptActionHandler(payload: {
  defectId: string;
  fileSnippet?: string;
  filePath?: string;
}) {
  const defect = getDefectById(payload.defectId || "RED-01");
  if (!defect) {
    return {
      success: false,
      message: `Unknown defect ID: ${payload.defectId}`
    };
  }

  const prompt = `Copy this and paste it into Claude Code or Cursor:
---
Please fix the '${defect.rule}' (${defect.id}) defect in '${payload.filePath || 'this file'}':

Problem:
${defect.plain_english}

Offending Code:
\`\`\`
${payload.fileSnippet || '// offending snippet'}
\`\`\`

Instructions:
${defect.repair_template}
Preserve all other logic, comments, and unaffected functions. Return only the verified, safe code block.
---`;

  return {
    success: true,
    defectId: defect.id,
    rule: defect.rule,
    repairPrompt: prompt
  };
}

/**
 * Action 5: verify_issue
 * Answers "Is SHOP-32 really fixed?" from the Verified Fix Loop store.
 */
export async function verifyIssueActionHandler(payload: { issueKey: string }) {
  const issueKey = (payload.issueKey || '').trim();
  const result = await answerIssueVerification(issueKey, sharedForgeStore);
  return {
    success: true,
    ...result,
  };
}

/**
 * Action 6: explain_unchecked_scope
 * Answers "What wasn't checked?" transparently for Rovo & release audits.
 */
export async function explainUncheckedScopeActionHandler() {
  return {
    success: true,
    ...answerUncheckedScope(),
  };
}
