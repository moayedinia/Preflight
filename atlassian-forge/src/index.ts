/**
 * Preflight for Atlassian (Forge App Entrypoint)
 * Verified Fix Loop + Release Check + Rovo Agent & Remote MCP.
 */

import { webTrigger } from '@forge/api';
import ResolverModule from '@forge/resolver';
import {
  assessReleaseActionHandler,
  scanPrActionHandler,
  explainRuleActionHandler,
  getRepairPromptActionHandler,
  verifyIssueActionHandler,
  explainUncheckedScopeActionHandler,
} from './actions/rovo-actions';
import {
  buildPrKey,
  evaluateMergeCheck,
  IssueCreationError,
  processPipeReport,
  verifyWebhookSignature,
  type JiraClientAdapter,
  type PipeReportPayload,
  type VerifiedLoopStore,
} from './engine/verified-loop';
import { buildProjectOverview } from './engine/overview';
import { getSampleRun, runSampleStep, startSampleRunOver } from './engine/sample-run';
import { listProjectVersions, sharedForgeJira, sharedForgeStore, sharedSampleRuns } from './storage/forge-store';

// 1. Forge UI Resolver for Jira Project Page, Jira Issue Panel & Setup Page
const ResolverCtor = (ResolverModule as any).default ?? ResolverModule;
const resolver = new ResolverCtor();

resolver.define('getReleaseAssessment', async (req: any) => {
  const context = req.context as any;
  const versionId = context?.extension?.version?.id || context?.extension?.version?.name || '';
  return await assessReleaseActionHandler({ versionId });
});

resolver.define('getProjectOverview', async (req: any) => {
  // The project comes from Jira's own context, never from the page.
  const projectKey = (req.context as any)?.extension?.project?.key || '';
  return await buildProjectOverview(projectKey, sharedForgeStore);
});

// "Try with sample data". These run only from the Jira page: the project comes from
// Jira's context, and the web trigger (with its signature check) is not involved.
const projectOf = (req: any): string => (req.context as any)?.extension?.project?.key || '';

resolver.define('getSampleRun', async (req: any) => getSampleRun(projectOf(req), sharedSampleRuns));

resolver.define('resetSampleRun', async (req: any) => startSampleRunOver(projectOf(req), sharedSampleRuns));

resolver.define('runSampleStep', async (req: any) => {
  return await runSampleStep(
    { projectKey: projectOf(req), step: Number((req.payload as any)?.step) },
    { store: sharedForgeStore, jira: sharedForgeJira, runs: sharedSampleRuns, listVersions: listProjectVersions }
  );
});

// Each Jira site has its own webhook address, so the page asks Forge for it.
resolver.define('getWebhookUrl', async () => {
  return { url: await webTrigger.getUrl('preflight-pipe-intake') };
});

resolver.define('getIssueLoopStatus', async (req: any) => {
  const context = req.context as any;
  const issueKey = (req.payload as any)?.issueKey || context?.extension?.issue?.key || '';
  if (!issueKey) {
    return { found: false, issueKey: '', state: 'Unknown', summary: 'No Jira issue key in context.' };
  }
  return await verifyIssueActionHandler({ issueKey });
});

resolver.define('getSetupInfo', async () => {
  const pipelinesSnippet = `image: python:3.11-slim

pipelines:
  pull-requests:
    '**':
      - step:
          name: Preflight Verified Fix Loop
          script:
            # Install your project's dependencies first, so its tests can run
            - pip install --quiet requests pytest
            - python -c "from urllib.request import urlretrieve; urlretrieve('https://raw.githubusercontent.com/moayedinia/Preflight/ba7ffcb22489e7c7554493534e21f1f87f3e88a7/bitbucket-pipe/pipe.py', '/tmp/preflight_pipe.py')"
            - export JIRA_PROJECT_KEY="SHOP"
            - export FIX_VERSION="2.4"
            - python /tmp/preflight_pipe.py`;

  return {
    pipelinesSnippet,
    requiredVariables: [
      { name: 'PREFLIGHT_WEBTRIGGER_URL', description: 'Forge Web Trigger URL generated for this installation' },
      { name: 'PREFLIGHT_WEBHOOK_SECRET', description: 'Shared HMAC-SHA256 secret (set as secured variable in Bitbucket Pipelines)' },
    ],
    humanApprovalBoundaries: [
      'Overriding the required Bitbucket merge check',
      'Creating Jira tickets for non-Red (Orange/Yellow) findings',
      'Reopening a Verified Jira ticket',
      'Publishing any Confluence resolution record',
    ],
  };
});

resolver.define('scanPullRequest', async (req: any) => {
  const { pullRequestId, repositorySlug, workspace, diffText } = req.payload as any;
  return await scanPrActionHandler({ pullRequestId, repositorySlug, workspace, diffText });
});

resolver.define('explainRule', async (req: any) => {
  const { ruleId } = req.payload as any;
  return await explainRuleActionHandler({ ruleId });
});

resolver.define('getRepairPrompt', async (req: any) => {
  const { defectId, fileSnippet, filePath } = req.payload as any;
  return await getRepairPromptActionHandler({ defectId, fileSnippet, filePath });
});

export const releasePanelResolver = resolver.getDefinitions();

// 2. Forge Web Trigger: receives signed scan reports from the Bitbucket Pipe
export async function handleWebTrigger(
  request: {
    body?: string;
    headers?: Record<string, string | string[]>;
  },
  store: VerifiedLoopStore = sharedForgeStore,
  jira: JiraClientAdapter = sharedForgeJira
) {
  const rawBody = typeof request?.body === 'string' ? request.body : JSON.stringify(request?.body ?? {});
  const headers = request?.headers || {};
  const sigRaw = headers['x-preflight-signature'] ?? headers['X-Preflight-Signature'];
  const signatureHeader = Array.isArray(sigRaw) ? sigRaw[0] : sigRaw;
  const secret = (process.env.PREFLIGHT_WEBHOOK_SECRET || '').trim();

  // Fail closed: reject every request if the webhook secret is missing or invalid
  if (!secret) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ error: 'PREFLIGHT_WEBHOOK_SECRET is not configured' }),
    };
  }

  if (!verifyWebhookSignature(rawBody, signatureHeader, secret)) {
    return {
      statusCode: 401,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ error: 'Invalid X-Preflight-Signature' }),
    };
  }

  let payload: PipeReportPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return {
      statusCode: 400,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ error: 'Invalid JSON payload' }),
    };
  }

  try {
    const result = await processPipeReport(payload, store, jira);
    return {
      statusCode: 200,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ status: 'ok', ...result }),
    };
  } catch (err) {
    const commit = String(payload?.commit_hash ?? '').slice(0, 8);
    if (err instanceof IssueCreationError) {
      console.error(`[preflight] ${err.message} (commit ${commit}, Jira status ${err.jiraStatus ?? 'n/a'})`);
      return {
        statusCode: 422,
        headers: { 'Content-Type': ['application/json'] },
        body: JSON.stringify({
          status: 'error',
          error: err.message,
          projectKey: err.projectKey,
          createdIssues: err.createdIssues,
          retry: 'Fix the cause, then send the same report again. It will not be treated as a duplicate.',
        }),
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[preflight] Could not process the report for commit ${commit}: ${detail}`);
    return {
      statusCode: 500,
      headers: { 'Content-Type': ['application/json'] },
      body: JSON.stringify({ status: 'error', error: `Preflight could not process the report: ${detail}` }),
    };
  }
}

export async function webTriggerHandler(request: {
  body?: string;
  headers?: Record<string, string | string[]>;
}) {
  return await handleWebTrigger(request, sharedForgeStore, sharedForgeJira);
}

// 3. Bitbucket Custom Merge Check (on-code-pushed & on-merge, fail-closed)
export async function handleMergeCheck(
  event: any,
  store: VerifiedLoopStore = sharedForgeStore
) {
  const workspace = event?.workspace?.slug || event?.workspace?.uuid || '';
  const repoSlug = event?.repository?.slug || event?.repository?.name || '';
  const prId = String(event?.pullrequest?.id || '');
  const latestCommit =
    event?.pullrequest?.source?.commit?.hash ||
    event?.commit?.hash ||
    '';

  const prKey = buildPrKey(workspace, repoSlug, prId);
  const verdict = await evaluateMergeCheck(prKey, latestCommit, store);

  return {
    success: verdict.pass,
    message: verdict.message,
  };
}

export async function mergeCheckHandler(event: any) {
  return await handleMergeCheck(event, sharedForgeStore);
}

// 4. Rovo Agent & MCP Action Handlers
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

export async function verifyIssueAction(payload: any) {
  return await verifyIssueActionHandler(payload || {});
}

export async function explainUncheckedScopeAction() {
  return await explainUncheckedScopeActionHandler();
}
