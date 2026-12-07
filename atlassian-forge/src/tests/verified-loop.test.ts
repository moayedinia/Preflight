import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  answerIssueVerification,
  answerShipReadiness,
  answerUncheckedScope,
  buildPrKey,
  evaluateMergeCheck,
  InMemoryVerifiedLoopStore,
  processPipeReport,
  verifyWebhookSignature,
  type JiraClientAdapter,
  type LoopState,
  type PipeFinding,
} from '../engine/verified-loop.js';
import { mergeCheckHandler, handleMergeCheck, handleWebTrigger } from '../index.js';

class MockJiraAdapter implements JiraClientAdapter {
  private counter = 30;
  public transitions: Array<{ issueKey: string; state: LoopState; done: boolean }> = [];
  public comments: Array<{ issueKey: string; comment: string }> = [];

  async createBlockerIssue(input: { projectKey: string; finding: PipeFinding }) {
    this.counter += 1;
    return { issueKey: `${input.projectKey}-${this.counter}` };
  }

  async transitionIssue(issueKey: string, targetState: LoopState, doneIfVerified: boolean) {
    this.transitions.push({ issueKey, state: targetState, done: doneIfVerified });
  }

  async addEvidenceComment(issueKey: string, comment: string) {
    this.comments.push({ issueKey, comment });
  }
}

describe('Preflight Verified Fix Loop (Integration Strategy)', () => {
  it('verifies HMAC-SHA256 webhook signatures securely', () => {
    const body = JSON.stringify({ commit_hash: 'abc123' });
    const secret = 'judge-demo-secret';
    const validSig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

    assert.equal(verifyWebhookSignature(body, validSig, secret), true);
    assert.equal(verifyWebhookSignature(body, 'sha256=deadbeef', secret), false);
    assert.equal(verifyWebhookSignature(body, undefined, secret), false);
  });

  it('executes the full 3-minute demo scenario: Detected -> Good Fix (Verified) -> Bad Fix (Failed) -> Correct Fix (Verified)', async () => {
    const store = new InMemoryVerifiedLoopStore();
    const jira = new MockJiraAdapter();
    const prKey = buildPrKey('shop-ws', 'shop-api', '1');

    // Step 0: Unassessed PR fails closed
    const initialGate = await evaluateMergeCheck(prKey, 'commit-1', store);
    assert.equal(initialGate.pass, false);
    assert.equal(initialGate.status, 'NOT_ASSESSED');

    const stripeFinding: PipeFinding = {
      defect_id: 'RED-01',
      rule: 'Leaked API keys',
      file: 'config.py',
      line: 3,
      snippet: 'STRIPE_KEY = "sk_live_1234567890abcdef"',
      fingerprint: 'fp_stripe_001',
      explanation: 'Hardcoded Stripe key',
      repair_prompt: 'Move STRIPE_KEY to environment variables.',
    };

    const adminFinding: PipeFinding = {
      defect_id: 'RED-02',
      rule: 'Unprotected admin route',
      file: 'routes.py',
      line: 12,
      snippet: '@app.post("/admin/refund")',
      fingerprint: 'fp_admin_002',
      explanation: 'Admin refund route has no auth check',
      repair_prompt: 'Add Depends(require_admin).',
    };

    // Step 1: Initial push detects 2 blockers -> SHOP-31 & SHOP-32 created in Detected, Merge BLOCKED
    const run1 = await processPipeReport(
      {
        workspace: 'shop-ws',
        repo_slug: 'shop-api',
        commit_hash: 'commit-1',
        pr_id: '1',
        project_key: 'SHOP',
        fix_version: '2.4',
        tests_passed: true,
        findings: [stripeFinding, adminFinding],
      },
      store,
      jira
    );
    assert.deepEqual(run1.createdIssues, ['SHOP-31', 'SHOP-32']);
    const gate1 = await evaluateMergeCheck(prKey, 'commit-1', store);
    assert.equal(gate1.pass, false);
    assert.equal(gate1.status, 'BLOCKED');

    // Idempotency: re-sending commit-1 is ignored
    const dupRun = await processPipeReport(
      {
        workspace: 'shop-ws',
        repo_slug: 'shop-api',
        commit_hash: 'commit-1',
        pr_id: '1',
        project_key: 'SHOP',
        fix_version: '2.4',
        tests_passed: true,
        findings: [stripeFinding, adminFinding],
      },
      store,
      jira
    );
    assert.equal(dupRun.duplicate, true);

    // Step 2: Good fix for config.py -> SHOP-31 turns Verified; SHOP-32 still present -> Failed
    const run2 = await processPipeReport(
      {
        workspace: 'shop-ws',
        repo_slug: 'shop-api',
        commit_hash: 'commit-2',
        pr_id: '1',
        project_key: 'SHOP',
        fix_version: '2.4',
        tests_passed: true,
        findings: [adminFinding],
      },
      store,
      jira
    );
    assert.deepEqual(run2.verifiedIssues, ['SHOP-31']);
    assert.deepEqual(run2.failedIssues, ['SHOP-32']);
    assert.equal((await store.getIssueRecord('SHOP-31'))?.state, 'Verified');

    // Step 3 (Wow moment): Bad fix on routes.py removes RED-02 but adds SQL injection RED-03 in routes.py!
    const sqliFinding: PipeFinding = {
      defect_id: 'RED-03',
      rule: 'Database injection',
      file: 'routes.py',
      line: 18,
      snippet: 'cursor.execute(f"SELECT * FROM refunds WHERE id={order_id}")',
      fingerprint: 'fp_sqli_003',
      explanation: 'SQL injection in routes.py',
      repair_prompt: 'Use parameterized query.',
    };

    const run3 = await processPipeReport(
      {
        workspace: 'shop-ws',
        repo_slug: 'shop-api',
        commit_hash: 'commit-3',
        pr_id: '1',
        project_key: 'SHOP',
        fix_version: '2.4',
        tests_passed: true,
        findings: [sqliFinding],
      },
      store,
      jira
    );
    // SHOP-32 must turn Failed ("new blocker in the same file") and SHOP-33 is created
    assert.ok(run3.failedIssues.includes('SHOP-32'));
    assert.deepEqual(run3.createdIssues, ['SHOP-33']);
    const shop32 = await store.getIssueRecord('SHOP-32');
    assert.equal(shop32?.state, 'Failed');
    assert.match(shop32?.stateReason || '', /new blocker in the same file/i);

    // Merge remains BLOCKED!
    const gate3 = await evaluateMergeCheck(prKey, 'commit-3', store);
    assert.equal(gate3.pass, false);
    assert.equal(gate3.status, 'BLOCKED');

    // Rovo check before fix: Can we ship 2.4? -> No!
    const rovoBefore = await answerShipReadiness('2.4', store);
    assert.equal(rovoBefore.canShip, false);

    // Step 4: Correct fix removes all blockers and tests pass -> Everything Verified, Merge PASSES
    const run4 = await processPipeReport(
      {
        workspace: 'shop-ws',
        repo_slug: 'shop-api',
        commit_hash: 'commit-4',
        pr_id: '1',
        project_key: 'SHOP',
        fix_version: '2.4',
        tests_passed: true,
        findings: [],
      },
      store,
      jira
    );
    assert.ok(run4.verifiedIssues.includes('SHOP-32'));
    assert.ok(run4.verifiedIssues.includes('SHOP-33'));

    const gate4 = await evaluateMergeCheck(prKey, 'commit-4', store);
    assert.equal(gate4.pass, true);
    assert.equal(gate4.status, 'PASSED');

    // Rovo queries after fix
    const rovoAfter = await answerShipReadiness('2.4', store);
    assert.equal(rovoAfter.canShip, true);
    assert.match(rovoAfter.summary, /Yes\./);

    const issueAnswer = await answerIssueVerification('SHOP-32', store);
    assert.equal(issueAnswer.verified, true);
    assert.equal(issueAnswer.state, 'Verified');

    const scope = answerUncheckedScope();
    assert.ok(scope.notChecked.some((s) => s.includes('Runtime behaviour')));
  });

  it('does not fail a fixed issue when an older pre-existing blocker sits in the same file', async () => {
    const store = new InMemoryVerifiedLoopStore();
    const jira = new MockJiraAdapter();

    const oldBlocker1: PipeFinding = {
      defect_id: 'RED-01',
      rule: 'Leaked API keys',
      file: 'routes.py',
      line: 3,
      snippet: 'STRIPE_KEY = "sk_live_old123"',
      fingerprint: 'fp_old_1',
      explanation: 'Hardcoded key',
      repair_prompt: 'Use env var',
    };
    const oldBlocker2: PipeFinding = {
      defect_id: 'RED-02',
      rule: 'Unprotected admin route',
      file: 'routes.py',
      line: 10,
      snippet: '@app.post("/admin/refund")',
      fingerprint: 'fp_old_2',
      explanation: 'Missing auth',
      repair_prompt: 'Add auth',
    };

    await processPipeReport(
      {
        workspace: 'ws',
        repo_slug: 'repo',
        commit_hash: 'c1',
        pr_id: '9',
        project_key: 'SHOP',
        tests_passed: true,
        test_status: 'not_tested',
        findings: [oldBlocker1, oldBlocker2],
      },
      store,
      jira
    );

    // Fix oldBlocker1 in routes.py while oldBlocker2 (older) still remains in routes.py
    const res2 = await processPipeReport(
      {
        workspace: 'ws',
        repo_slug: 'repo',
        commit_hash: 'c2',
        pr_id: '9',
        project_key: 'SHOP',
        tests_passed: true,
        test_status: 'not_tested',
        findings: [oldBlocker2],
      },
      store,
      jira
    );

    assert.deepEqual(res2.verifiedIssues, ['SHOP-31']);
    const shop31 = await store.getIssueRecord('SHOP-31');
    assert.equal(shop31?.state, 'Verified');
    assert.match(shop31?.stateReason || '', /not tested/i);
  });

  it('validates Forge handleWebTrigger (fail-closed secret) and handleMergeCheck end-to-end', async () => {
    const store = new InMemoryVerifiedLoopStore();
    const jira = new MockJiraAdapter();

    // 0. Reject when PREFLIGHT_WEBHOOK_SECRET is missing
    delete process.env.PREFLIGHT_WEBHOOK_SECRET;
    const missingSecretRes = await handleWebTrigger(
      { body: JSON.stringify({ commit_hash: 'c0' }), headers: {} },
      store,
      jira
    );
    assert.equal(missingSecretRes.statusCode, 500);

    process.env.PREFLIGHT_WEBHOOK_SECRET = 'forge-test-secret';

    // 1. Reject invalid signature
    const badRes = await handleWebTrigger(
      {
        body: JSON.stringify({ commit_hash: 'c1' }),
        headers: { 'x-preflight-signature': 'sha256=invalid' },
      },
      store,
      jira
    );
    assert.equal(badRes.statusCode, 401);

    // 2. Accept valid signed report with 1 blocker -> handleMergeCheck blocks
    const body1 = JSON.stringify({
      workspace: 'priflight-ws',
      repo_slug: 'shop-api',
      commit_hash: 'c1000001',
      pr_id: '7',
      project_key: 'SHOP',
      fix_version: '2.4',
      tests_passed: true,
      test_status: 'passed',
      findings: [
        {
          defect_id: 'RED-01',
          rule: 'Leaked API keys',
          file: 'config.py',
          line: 1,
          snippet: 'STRIPE_KEY = "sk_live_test"',
          fingerprint: 'fp_forge_001',
          explanation: 'Hardcoded key',
          repair_prompt: 'Use env var',
        },
      ],
    });
    const sig1 = 'sha256=' + crypto.createHmac('sha256', 'forge-test-secret').update(body1).digest('hex');
    const okRes1 = await handleWebTrigger(
      { body: body1, headers: { 'x-preflight-signature': sig1 } },
      store,
      jira
    );
    assert.equal(okRes1.statusCode, 200);

    const mergeBlocked = await handleMergeCheck(
      {
        workspace: { slug: 'priflight-ws' },
        repository: { slug: 'shop-api' },
        pullrequest: { id: 7, source: { commit: { hash: 'c1000001' } } },
      },
      store
    );
    assert.equal(mergeBlocked.success, false);

    // 3. Clean commit -> handleMergeCheck passes
    const body2 = JSON.stringify({
      workspace: 'priflight-ws',
      repo_slug: 'shop-api',
      commit_hash: 'c1000002',
      pr_id: '7',
      project_key: 'SHOP',
      fix_version: '2.4',
      tests_passed: true,
      test_status: 'passed',
      findings: [],
    });
    const sig2 = 'sha256=' + crypto.createHmac('sha256', 'forge-test-secret').update(body2).digest('hex');
    const okRes2 = await handleWebTrigger(
      { body: body2, headers: { 'x-preflight-signature': sig2 } },
      store,
      jira
    );
    assert.equal(okRes2.statusCode, 200);

    const mergePassed = await handleMergeCheck(
      {
        workspace: { slug: 'priflight-ws' },
        repository: { slug: 'shop-api' },
        pullrequest: { id: 7, source: { commit: { hash: 'c1000002' } } },
      },
      store
    );
    assert.equal(mergePassed.success, true);

    delete process.env.PREFLIGHT_WEBHOOK_SECRET;
  });
});
