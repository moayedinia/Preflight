/**
 * Preflight for Atlassian (Forge App Entrypoint)
 * Merges Route A (Release Check Jira Panel + Rovo Agent) and Route B (Rovo MCP for Claude Code / Cursor).
 */

import Resolver from '@forge/resolver';
import {
  assessReleaseActionHandler,
  scanPrActionHandler,
  explainRuleActionHandler,
  getRepairPromptActionHandler
} from './actions/rovo-actions.js';

// 1. Forge UI Resolver for the Jira Release Panel
const resolver = new Resolver();

resolver.define('getReleaseAssessment', async (req) => {
  const context = req.context as any;
  const versionId = context?.extension?.version?.id || "Release 2.4";
  const versionName = context?.extension?.version?.name || "Release 2.4";
  return await assessReleaseActionHandler({ versionId });
});

resolver.define('scanPullRequest', async (req) => {
  const { pullRequestId, repositorySlug, diffText } = req.payload as any;
  return await scanPrActionHandler({ pullRequestId, repositorySlug, diffText });
});

resolver.define('explainRule', async (req) => {
  const { ruleId } = req.payload as any;
  return await explainRuleActionHandler({ ruleId });
});

resolver.define('getRepairPrompt', async (req) => {
  const { defectId, fileSnippet, filePath } = req.payload as any;
  return await getRepairPromptActionHandler({ defectId, fileSnippet, filePath });
});

export const releasePanelResolver = resolver.getDefinitions();

// 2. Export direct handlers for Rovo Agent & Atlassian Remote MCP modules
export async function assessReleaseAction(payload: any) {
  return await assessReleaseActionHandler(payload || {});
}

export async function scanPrAction(payload: any) {
  return await scanPrActionHandler(payload || {});
}

export async function explainRuleAction(payload: any) {
  return await explainRuleActionHandler(payload || {});
}

export async function getRepairPromptAction(payload: any) {
  return await getRepairPromptActionHandler(payload || {});
}
