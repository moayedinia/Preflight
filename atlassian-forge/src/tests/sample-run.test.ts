import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  InMemoryVerifiedLoopStore,
  type JiraClientAdapter,
  type LoopState,
} from '../engine/verified-loop';
import {
  buildSampleReport,
  NO_RELEASE_MESSAGE,
  pickFixVersion,
  runSampleStep,
  startSampleRunOver,
  type JiraVersion,
  type SampleDeps,
  type SampleRunState,
  type SampleRunStore,
  type SampleStep,
} from '../engine/sample-run';
import { handleWebTrigger } from '../index';
import { ForgeJiraClientAdapter, type WorkTypeCache, type WorkTypeChoice } from '../storage/forge-store';

/** Records everything the loop asks Jira to do. */
class RecordingJira implements JiraClientAdapter {
  created: Array<{ projectKey: string; fixVersion?: string; description: string; prUrl: string }> = [];
  transitions: Array<{ issueKey: string; state: LoopState }> = [];
  comments: string[] = [];

  async createBlockerIssue(input: any) {
    this.created.push(input);
    return { issueKey: `${input.projectKey}-${this.created.length}` };
  }
  async transitionIssue(issueKey: string, state: LoopState) {
    this.transitions.push({ issueKey, state });
  }
  async addEvidenceComment(_issueKey: string, comment: string) {
    this.comments.push(comment);
  }
}

function memoryRuns(): SampleRunStore & { data: Map<string, SampleRunState> } {
  const data = new Map<string, SampleRunState>();
  return {
    data,
    // Copies, like real storage: nothing is shared by reference.
    get: async (key) => (data.has(key) ? structuredClone(data.get(key)!) : undefined),
    set: async (key, run) => void data.set(key, structuredClone(run)),
  };
}

function setup(versions: JiraVersion[] = [{ name: '1.0', released: false }]) {
  const store = new InMemoryVerifiedLoopStore();
  const jira = new RecordingJira();
  const runs = memoryRuns();
  let versionLookups = 0;
  const deps: SampleDeps = {
    store,
    jira,
    runs,
    listVersions: async () => {
      versionLookups += 1;
      return versions;
    },
  };
  return { store, jira, runs, deps, lookups: () => versionLookups };
}

const step = (deps: SampleDeps, n: number, projectKey = 'KAN') => runSampleStep({ projectKey, step: n }, deps);

describe('Try with sample data', () => {
  it('picks the first unreleased version: by release date, otherwise by order', () => {
    assert.equal(
      pickFixVersion([
        { name: '0.9', released: true, releaseDate: '2026-01-01' },
        { name: 'Later', releaseDate: '2027-03-01' },
        { name: 'Undated' },
        { name: 'Sooner', releaseDate: '2027-01-15' },
        { name: 'Old', archived: true, releaseDate: '2025-01-01' },
      ]),
      'Sooner'
    );
    assert.equal(pickFixVersion([{ name: 'A', released: true }, { name: 'B' }, { name: 'C' }]), 'B');
    assert.equal(pickFixVersion([{ name: 'A', released: true }]), undefined);
    assert.equal(pickFixVersion([]), undefined);
  });

  it('steps 1, 2, 3 give Detected, Failed, Verified', async () => {
    const { store, jira, deps } = setup();

    const one = await step(deps, 1);
    assert.ok(one.ok);
    assert.equal(one.state, 'Detected');
    assert.equal(one.issueKey, 'KAN-1');
    assert.equal(one.duplicate, false);

    const two = await step(deps, 2);
    assert.ok(two.ok);
    assert.equal(two.state, 'Failed');
    assert.equal(two.issueKey, 'KAN-1');

    const three = await step(deps, 3);
    assert.ok(three.ok);
    assert.equal(three.state, 'Verified');
    assert.equal(three.issueKey, 'KAN-1');
    assert.deepEqual(three.run.doneSteps, [1, 2, 3]);

    const issue = await store.getIssueRecord('KAN-1');
    assert.deepEqual(issue?.history.map((h) => h.state), ['Detected', 'Failed', 'Verified']);
    assert.equal(issue?.fixVersion, '1.0');
    assert.equal(jira.created.length, 1);
    assert.deepEqual(jira.transitions.map((t) => t.state), ['Failed', 'Verified']);
  });

  it('labels the ticket as sample data and adds no pull request link', async () => {
    const { jira, deps } = setup();
    await step(deps, 1);
    const ticket = jira.created[0];
    assert.ok(ticket.description.startsWith("Sample data from Preflight 'Try with sample data'"));
    assert.equal(ticket.prUrl, '');
    assert.ok(!/https?:\/\//.test(ticket.description));
    assert.equal(ticket.projectKey, 'KAN');
    assert.equal(ticket.fixVersion, '1.0');
  });

  it('runs the same loop as signed web trigger reports', async () => {
    const { store, deps, runs } = setup();
    for (const n of [1, 2, 3]) await step(deps, n);
    const runId = runs.data.get('KAN')!.runId;

    const secret = 'test-secret';
    process.env.PREFLIGHT_WEBHOOK_SECRET = secret;
    const viaTrigger = new InMemoryVerifiedLoopStore();
    const triggerJira = new RecordingJira();
    try {
      for (const n of [1, 2, 3] as SampleStep[]) {
        const body = JSON.stringify(buildSampleReport({ runId, step: n, projectKey: 'KAN', fixVersion: '1.0' }));
        const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
        const res = await handleWebTrigger({ body, headers: { 'x-preflight-signature': signature } }, viaTrigger, triggerJira);
        assert.equal(res.statusCode, 200);
      }
      // Without a signature the web trigger still refuses the same report.
      const body = JSON.stringify(buildSampleReport({ runId, step: 1, projectKey: 'KAN', fixVersion: '1.0' }));
      assert.equal((await handleWebTrigger({ body, headers: {} }, viaTrigger, triggerJira)).statusCode, 401);
    } finally {
      delete process.env.PREFLIGHT_WEBHOOK_SECRET;
    }

    const strip = (r: any) => ({ ...r, history: r.history.map((h: any) => ({ ...h, timestamp: '' })) });
    assert.deepEqual(strip(await store.getIssueRecord('KAN-1')), strip(await viaTrigger.getIssueRecord('KAN-1')));
  });

  it('with no unreleased version, gives a friendly message and never calls the loop', async () => {
    const { store, jira, runs, deps } = setup([{ name: '0.9', released: true }]);
    const res = await step(deps, 1);
    assert.equal(res.ok, false);
    assert.ok(!res.ok && res.reason === 'no_release');
    assert.equal(res.message, NO_RELEASE_MESSAGE);
    assert.equal(jira.created.length, 0);
    assert.equal((await store.listPrRecords()).length, 0);
    assert.equal(runs.data.size, 0);
  });

  it('repeating a step changes nothing and returns the earlier result', async () => {
    const { store, jira, deps } = setup();
    const first = await step(deps, 1);
    const again = await step(deps, 1);
    assert.ok(first.ok && again.ok);
    assert.equal(again.duplicate, true);
    assert.equal(again.issueKey, first.issueKey);
    assert.equal(again.state, 'Detected');
    assert.equal(jira.created.length, 1);

    await step(deps, 2);
    const comments = jira.comments.length;
    const twoAgain = await step(deps, 2);
    assert.ok(twoAgain.ok && twoAgain.duplicate);
    assert.equal(twoAgain.state, 'Failed');
    assert.equal(jira.comments.length, comments);
    assert.equal((await store.getIssueRecord('KAN-1'))?.history.length, 2);
  });

  it('asks for step 1 first, and closes step 2 once the run is finished', async () => {
    const { jira, deps } = setup();
    const early = await step(deps, 3);
    assert.ok(!early.ok && early.reason === 'out_of_order');
    assert.equal(jira.created.length, 0);

    await step(deps, 1);
    await step(deps, 3);
    const late = await step(deps, 2);
    assert.ok(!late.ok && late.reason === 'out_of_order');
    assert.equal(jira.transitions.length, 1);
  });

  it('"Start over" begins a new run with its own ticket', async () => {
    const { jira, runs, deps } = setup();
    await step(deps, 1);
    const firstRun = runs.data.get('KAN')!.runId;

    const fresh = await startSampleRunOver('KAN', runs);
    assert.notEqual(fresh.runId, firstRun);
    assert.deepEqual(fresh.doneSteps, []);

    const one = await step(deps, 1);
    assert.ok(one.ok);
    assert.equal(one.duplicate, false);
    assert.equal(one.issueKey, 'KAN-2');
    assert.equal(jira.created.length, 2);
  });

  it('keeps one run per project', async () => {
    const { runs, deps } = setup();
    const a = await step(deps, 1, 'KAN');
    const b = await step(deps, 1, 'PLAT');
    assert.ok(a.ok && b.ok);
    assert.equal(b.issueKey, 'PLAT-2');
    assert.notEqual(runs.data.get('KAN')!.runId, runs.data.get('PLAT')!.runId);
  });

  it('reports a Jira refusal as a message and lets the step be tried again', async () => {
    const { jira, deps } = setup();
    const create = jira.createBlockerIssue.bind(jira);
    let failing = true;
    jira.createBlockerIssue = async (input: any) => {
      if (failing) throw new Error('Field "priority" is required');
      return create(input);
    };

    const refused = await step(deps, 1);
    assert.ok(!refused.ok && refused.reason === 'error');
    assert.match(refused.message, /Could not create issue in project KAN: Field "priority" is required/);

    failing = false;
    const retried = await step(deps, 1);
    assert.ok(retried.ok);
    assert.equal(retried.duplicate, false);
    assert.equal(retried.state, 'Detected');
  });

  it('creates a Task in a project without a Bug work type', async () => {
    const posts: any[] = [];
    const types = [
      { id: '10000', name: 'Epic', subtask: false, hierarchyLevel: 1 },
      { id: '10001', name: 'Task', subtask: false, hierarchyLevel: 0 },
      { id: '10002', name: 'Story', subtask: false, hierarchyLevel: 0 },
      { id: '10003', name: 'Subtask', subtask: true, hierarchyLevel: -1 },
    ];
    const respond = (status: number, body: unknown) => ({
      ok: status < 300,
      status,
      text: async () => JSON.stringify(body),
      json: async () => body,
    });
    const request = async (path: any, init: any = {}) => {
      const url = String(path?.value ?? path);
      if (url.startsWith('/rest/api/3/project/')) return respond(200, { key: 'KAN', issueTypes: types });
      if (url === '/rest/api/3/issue') {
        posts.push(JSON.parse(init.body));
        return respond(201, { key: 'KAN-7' });
      }
      return respond(404, {});
    };
    const cache = new Map<string, WorkTypeChoice>();
    const workTypes: WorkTypeCache = {
      get: async (k) => cache.get(k),
      set: async (k, v) => void cache.set(k, v),
      delete: async (k) => void cache.delete(k),
    };

    const { deps } = setup();
    const res = await step({ ...deps, jira: new ForgeJiraClientAdapter(request, workTypes) }, 1);
    assert.ok(res.ok);
    assert.equal(res.issueKey, 'KAN-7');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].fields.issuetype.id, '10001');
    assert.deepEqual(posts[0].fields.fixVersions, [{ name: '1.0' }]);
  });
});
