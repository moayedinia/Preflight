import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  InMemoryVerifiedLoopStore,
  IssueCreationError,
  pickWorkType,
  processPipeReport,
  resolvePrUrl,
  type JiraClientAdapter,
  type PipeFinding,
} from '../engine/verified-loop';
import { buildProjectOverview } from '../engine/overview';
import { handleWebTrigger } from '../index';
import { ForgeJiraClientAdapter, type WorkTypeCache, type WorkTypeChoice } from '../storage/forge-store';

const BUG = { id: '10004', name: 'Bug', subtask: false, hierarchyLevel: 0 };
const TASK = { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 };
const STORY = { id: '10002', name: 'Story', subtask: false, hierarchyLevel: 0 };
const EPIC = { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 };
const SUBTASK = { id: '10003', name: 'Subtask', subtask: true, hierarchyLevel: -1 };

function finding(fingerprint: string, file = 'config.py'): PipeFinding {
  return {
    defect_id: 'RED-01',
    rule: 'Leaked API keys',
    file,
    line: 4,
    snippet: 'KEY = "sk_live_example"',
    fingerprint,
    explanation: 'Hardcoded key',
    repair_prompt: 'Use an environment variable',
  };
}

function json(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

/** A stand-in for Jira that only accepts the work types the project has. */
function fakeJira(issueTypes: Array<{ id: string; name: string }>) {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  let counter = 0;
  const request = async (path: any, init: any = {}) => {
    const url = String(path?.value ?? path);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method ?? 'GET', path: url, body });
    if (url.startsWith('/rest/api/3/project/')) return json(200, { key: 'KAN', issueTypes });
    if (url === '/rest/api/3/issue') {
      const typeId = body.fields.issuetype?.id;
      if (!issueTypes.some((t) => t.id === typeId)) {
        return json(400, { errorMessages: [], errors: { issuetype: 'Specify a valid issue type' } });
      }
      counter += 1;
      return json(201, { key: `KAN-${counter}` });
    }
    return json(404, {});
  };
  return { request, calls, created: () => calls.filter((c) => c.method === 'POST') };
}

function memoryCache(initial: Record<string, WorkTypeChoice> = {}): WorkTypeCache & { data: Map<string, WorkTypeChoice> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => void data.set(key, value),
    delete: async (key) => void data.delete(key),
  };
}

const createInput = { projectKey: 'KAN', fixVersion: '1.0', summary: 's', description: 'd', prUrl: '', finding: finding('fp1') };

/** Jira adapter for the engine tests: fails ticket creation while `failing` is set. */
class FlakyJira implements JiraClientAdapter {
  public created: string[] = [];
  public comments: string[] = [];
  public descriptions: string[] = [];
  public failOn?: (finding: PipeFinding) => boolean;

  async createBlockerIssue(input: { projectKey: string; description: string; finding: PipeFinding }) {
    if (this.failOn?.(input.finding)) {
      throw new IssueCreationError(input.projectKey, 'issuetype: Specify a valid issue type', 400);
    }
    const issueKey = `${input.projectKey}-${this.created.length + 1}`;
    this.created.push(issueKey);
    this.descriptions.push(input.description);
    return { issueKey };
  }

  async transitionIssue() {}

  async addEvidenceComment(issueKey: string, comment: string) {
    this.comments.push(`${issueKey}: ${comment}`);
  }
}

function signed(report: object, secret: string) {
  const body = JSON.stringify(report);
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  return { body, headers: { 'x-preflight-signature': sig } };
}

describe('Work type for blocker tickets', () => {
  it('prefers Bug, then Task, then the first standard type', () => {
    assert.equal(pickWorkType([EPIC, TASK, STORY, BUG, SUBTASK])?.name, 'Bug');
    assert.equal(pickWorkType([EPIC, STORY, TASK, SUBTASK])?.name, 'Task');
    assert.equal(pickWorkType([EPIC, STORY, SUBTASK])?.name, 'Story');
    assert.equal(pickWorkType([EPIC, SUBTASK])?.name, 'Epic');
    assert.equal(pickWorkType([SUBTASK]), null);
    assert.equal(pickWorkType([]), null);
  });

  it('creates a Bug in a project that has the Bug type', async () => {
    const jira = fakeJira([EPIC, TASK, STORY, BUG, SUBTASK]);
    const adapter = new ForgeJiraClientAdapter(jira.request, memoryCache());

    const { issueKey } = await adapter.createBlockerIssue(createInput);

    assert.equal(issueKey, 'KAN-1');
    assert.deepEqual(jira.created()[0].body.fields.issuetype, { id: BUG.id });
    assert.deepEqual(jira.created()[0].body.fields.fixVersions, [{ name: '1.0' }]);
  });

  it('creates a Task in a project without Bug, and remembers the choice', async () => {
    const jira = fakeJira([EPIC, TASK, STORY, SUBTASK]);
    const cache = memoryCache();
    const adapter = new ForgeJiraClientAdapter(jira.request, cache);

    await adapter.createBlockerIssue(createInput);
    await adapter.createBlockerIssue(createInput);

    assert.deepEqual(jira.created().map((c) => c.body.fields.issuetype), [{ id: TASK.id }, { id: TASK.id }]);
    assert.deepEqual(cache.data.get('KAN'), { id: TASK.id, name: 'Task' });
    assert.equal(jira.calls.filter((c) => c.path.startsWith('/rest/api/3/project/')).length, 1);
  });

  it('looks the type up again when the remembered one no longer exists', async () => {
    const jira = fakeJira([TASK, SUBTASK]);
    const cache = memoryCache({ KAN: { id: BUG.id, name: 'Bug' } });
    const adapter = new ForgeJiraClientAdapter(jira.request, cache);

    const { issueKey } = await adapter.createBlockerIssue(createInput);

    assert.equal(issueKey, 'KAN-1');
    assert.deepEqual(cache.data.get('KAN'), { id: TASK.id, name: 'Task' });
  });

  it('reports why Jira refused, in words a person can read', async () => {
    const refusing = async (path: any, init: any = {}) => {
      const url = String(path?.value ?? path);
      if (url.startsWith('/rest/api/3/project/')) return json(200, { issueTypes: [TASK] });
      return json(400, { errorMessages: [], errors: { fixVersions: "Version name '9.9' is not valid" } });
    };
    const adapter = new ForgeJiraClientAdapter(refusing, memoryCache());

    await assert.rejects(adapter.createBlockerIssue(createInput), (err: any) => {
      assert.ok(err instanceof IssueCreationError);
      assert.equal(err.message, "Could not create issue in project KAN: fixVersions: Version name '9.9' is not valid");
      return true;
    });
  });

  it('explains when the project cannot be found', async () => {
    const adapter = new ForgeJiraClientAdapter(async () => json(404, {}), memoryCache());

    await assert.rejects(adapter.createBlockerIssue(createInput), /project KAN: the project was not found, or Preflight cannot access it/);
  });
});

describe('Web trigger when Jira cannot create a ticket', () => {
  const secret = 'work-type-test-secret';
  const report = {
    workspace: 'ws',
    repo_slug: 'shop-api',
    commit_hash: 'c0ffee0000000001',
    pr_id: '12',
    project_key: 'KAN',
    fix_version: '1.0',
    tests_passed: true,
    test_status: 'passed',
    findings: [finding('fp-a')],
  };

  it('returns a readable error, leaves the commit unprocessed, and accepts a retry', async () => {
    process.env.PREFLIGHT_WEBHOOK_SECRET = secret;
    const store = new InMemoryVerifiedLoopStore();
    const jira = new FlakyJira();
    jira.failOn = () => true;

    const failed = await handleWebTrigger(signed(report, secret), store, jira);
    const failedBody = JSON.parse(failed.body);

    assert.equal(failed.statusCode, 422);
    assert.equal(failedBody.error, 'Could not create issue in project KAN: issuetype: Specify a valid issue type');
    assert.deepEqual(failedBody.createdIssues, []);
    assert.equal(await store.getPrRecord('pr:ws:shop-api:12'), null);

    jira.failOn = undefined;
    const retried = await handleWebTrigger(signed(report, secret), store, jira);
    const retriedBody = JSON.parse(retried.body);

    assert.equal(retried.statusCode, 200);
    assert.equal(retriedBody.duplicate, false);
    assert.deepEqual(retriedBody.createdIssues, ['KAN-1']);
    assert.deepEqual((await store.getPrRecord('pr:ws:shop-api:12'))?.processedCommits, [report.commit_hash]);

    const again = JSON.parse((await handleWebTrigger(signed(report, secret), store, jira)).body);
    assert.equal(again.duplicate, true);
    delete process.env.PREFLIGHT_WEBHOOK_SECRET;
  });

  it('does not create a ticket twice when only some tickets failed', async () => {
    const store = new InMemoryVerifiedLoopStore();
    const jira = new FlakyJira();
    const two = { ...report, findings: [finding('fp-a', 'a.py'), finding('fp-b', 'b.py')] };
    jira.failOn = (f) => f.fingerprint === 'fp-b';

    await assert.rejects(processPipeReport(two as any, store, jira), (err: any) => {
      assert.deepEqual(err.createdIssues, ['KAN-1']);
      return true;
    });
    const partial = await store.getPrRecord('pr:ws:shop-api:12');
    assert.deepEqual(partial?.issueKeys, ['KAN-1']);
    assert.deepEqual(partial?.processedCommits, []);

    jira.failOn = undefined;
    const retried = await processPipeReport(two as any, store, jira);

    assert.equal(retried.duplicate, false);
    assert.deepEqual(retried.createdIssues, ['KAN-2']);
    assert.deepEqual(retried.failedIssues, []);
    assert.deepEqual(jira.created, ['KAN-1', 'KAN-2']);
    assert.equal((await store.getIssueRecord('KAN-1'))?.state, 'Detected');
    assert.deepEqual(jira.comments, []);
  });

  it('turns an unexpected failure into a JSON error instead of crashing', async () => {
    process.env.PREFLIGHT_WEBHOOK_SECRET = secret;
    const store = new InMemoryVerifiedLoopStore();
    store.getPrRecord = async () => {
      throw new Error('storage unavailable');
    };

    const res = await handleWebTrigger(signed(report, secret), store, new FlakyJira());

    assert.equal(res.statusCode, 500);
    assert.match(JSON.parse(res.body).error, /storage unavailable/);
    delete process.env.PREFLIGHT_WEBHOOK_SECRET;
  });
});

describe('Pull request link', () => {
  it('links only to pull requests that can exist', () => {
    const base = { workspace: 'ws', repoSlug: 'shop-api' };
    assert.equal(resolvePrUrl({ ...base, prId: '42' }), 'https://bitbucket.org/ws/shop-api/pull-requests/42');
    assert.equal(resolvePrUrl({ ...base, prId: 'demo-mxq8xhf1' }), undefined);
    assert.equal(resolvePrUrl({ ...base, prId: '0' }), undefined);
    assert.equal(resolvePrUrl({ ...base, prId: '' }), undefined);
    assert.equal(resolvePrUrl({ workspace: '', repoSlug: 'shop-api', prId: '42' }), undefined);
    assert.equal(
      resolvePrUrl({ ...base, prId: 'demo-1', prUrl: 'https://github.com/acme/shop/pull/7' }),
      'https://github.com/acme/shop/pull/7'
    );
    assert.equal(resolvePrUrl({ ...base, prId: 'demo-1', prUrl: 'javascript:alert(1)' }), undefined);
  });

  it('writes plain text in the ticket and no link on the page for a sample pull request', async () => {
    const store = new InMemoryVerifiedLoopStore();
    const jira = new FlakyJira();
    const sample = {
      workspace: 'demo-workspace',
      repo_slug: 'demo-shop-api',
      commit_hash: 'abc0000000000001',
      pr_id: 'demo-mxq8xhf1',
      project_key: 'KAN',
      tests_passed: true,
      findings: [finding('fp-s')],
    };

    await processPipeReport(sample as any, store, jira);
    await processPipeReport({ ...sample, pr_id: '42', commit_hash: 'abc0000000000002', findings: [finding('fp-t')] } as any, store, jira);
    await processPipeReport(
      { ...sample, pr_id: 'gh-7', pr_url: 'https://github.com/acme/shop/pull/7', commit_hash: 'abc0000000000003', findings: [finding('fp-u')] } as any,
      store,
      jira
    );

    assert.match(jira.descriptions[0], /Pull Request: demo-shop-api #demo-mxq8xhf1\n/);
    assert.doesNotMatch(jira.descriptions[0], /bitbucket\.org/);
    assert.match(jira.descriptions[1], /Pull Request: https:\/\/bitbucket\.org\/demo-workspace\/demo-shop-api\/pull-requests\/42\n/);
    assert.match(jira.descriptions[2], /Pull Request: https:\/\/github\.com\/acme\/shop\/pull\/7\n/);

    const overview = await buildProjectOverview('KAN', store);
    const links = Object.fromEntries(overview.pullRequests.map((pr) => [pr.prId, pr.prUrl]));
    assert.deepEqual(links, {
      'demo-mxq8xhf1': '',
      '42': 'https://bitbucket.org/demo-workspace/demo-shop-api/pull-requests/42',
      'gh-7': 'https://github.com/acme/shop/pull/7',
    });
  });
});
