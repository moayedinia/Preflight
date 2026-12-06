/**
 * Preflight Codegeist Accuracy Benchmark & Verification Suite
 * Includes 30+ labelled cases for precision, recall, and F1-score evaluation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { scanDiffForDefects, getAllDefects } from '../engine/defect-registry.js';
import { calculateReadinessScore } from '../engine/scoring.js';
import { detectAiAssistedPr, evaluateReleaseRules, type PullRequestMetadata } from '../engine/rules.js';

// ---------------------------------------------------------------------------
// Part 1: Verify 13 Canonical Defects & Scoring Parity with eval/run.mjs
// ---------------------------------------------------------------------------
describe('Defect Registry & Canonical Scoring Parity', () => {
  it('loads all 13 canonical defects', () => {
    const defects = getAllDefects();
    assert.strictEqual(defects.length, 13);
    assert.strictEqual(defects.filter(d => d.tier === 'red').length, 6);
    assert.strictEqual(defects.filter(d => d.tier === 'orange').length, 4);
    assert.strictEqual(defects.filter(d => d.tier === 'yellow').length, 3);
  });

  it('Clean Repository (Zero Defects) produces score 100 and verdict ready', () => {
    const res = calculateReadinessScore([]);
    assert.strictEqual(res.overallScore, 100);
    assert.strictEqual(res.verdict, 'ready');
  });

  it('Single Red Defect (Leaked Secret) produces score < 90 and verdict not_ready', () => {
    const diff = `+ const STRIPE_KEY = "sk-live-1234567890123456789012345";`;
    const findings = scanDiffForDefects(diff);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].id, 'RED-01');

    const score = calculateReadinessScore(findings);
    assert.strictEqual(score.verdict, 'not_ready');
    assert.ok(score.overallScore <= 90);
  });

  it('Single Orange Defect (Double Submit) produces verdict launch_with_care', () => {
    const diff = `+ <button onClick={() => fetch('/charge')}>Pay</button>`;
    const findings = scanDiffForDefects(diff);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].id, 'ORANGE-07');

    const score = calculateReadinessScore(findings);
    assert.strictEqual(score.verdict, 'launch_with_care');
    assert.ok(score.overallScore <= 95);
  });

  it('Unconfirmed findings do not deduct points', () => {
    const findings = [
      {
        id: 'RED-01',
        rule: 'Leaked API keys',
        tier: 'red' as const,
        severity: 'P0' as const,
        area: 'security' as const,
        explanation: 'Possible key',
        unconfirmed: true
      }
    ];
    const score = calculateReadinessScore(findings);
    assert.strictEqual(score.overallScore, 100);
    assert.strictEqual(score.verdict, 'ready');
  });
});

// ---------------------------------------------------------------------------
// Part 2: 30+ Labelled Cases Benchmark (Precision, Recall, F1)
// ---------------------------------------------------------------------------
interface LabelledTestCase {
  id: string;
  codeSnippet: string;
  expectedDefectId: string | null; // null means clean code
}

const BENCHMARK_CASES: LabelledTestCase[] = [
  // RED-01: Leaked Secrets (5 cases)
  { id: 'T01', codeSnippet: '+ apiKey = "sk-proj-abc1234567890123456789012345"', expectedDefectId: 'RED-01' },
  { id: 'T02', codeSnippet: '+ export const GITHUB_TOKEN = "ghp_123456789012345678901234567890123456"', expectedDefectId: 'RED-01' },
  { id: 'T03', codeSnippet: '+ const awsKey = "AKIA1234567890ABCDEF"', expectedDefectId: 'RED-01' },
  { id: 'T04', codeSnippet: '+ const vultr = "vultr_123456789012345678901234"', expectedDefectId: 'RED-01' },
  { id: 'T05', codeSnippet: '+ const key = process.env.VULTR_API_KEY;', expectedDefectId: null }, // Clean

  // RED-03: SQL Injection (5 cases)
  { id: 'T06', codeSnippet: '+ cursor.execute(f"SELECT * FROM users WHERE name=\'{search_term}\'")', expectedDefectId: 'RED-03' },
  { id: 'T07', codeSnippet: '+ const q = "SELECT id, email FROM accounts WHERE tenant=" + user_id;', expectedDefectId: 'RED-03' },
  { id: 'T08', codeSnippet: '+ const query = `SELECT * FROM orders WHERE id=${req.query.id}`;', expectedDefectId: 'RED-03' },
  { id: 'T09', codeSnippet: '+ db.query("SELECT * FROM users WHERE id = $1", [userId]);', expectedDefectId: null }, // Clean parameterized
  { id: 'T10', codeSnippet: '+ const user = await User.findByPk(userId);', expectedDefectId: null }, // Clean ORM

  // RED-06: Dead Buttons (4 cases)
  { id: 'T11', codeSnippet: '+ <button onClick={() => {}}>Submit Order</button>', expectedDefectId: 'RED-06' },
  { id: 'T12', codeSnippet: '+ <Button onClick={() => {}} className="primary">Pay Now</Button>', expectedDefectId: 'RED-06' },
  { id: 'T13', codeSnippet: '+ <button onClick={handleFormSubmit}>Proceed</button>', expectedDefectId: null }, // Clean
  { id: 'T14', codeSnippet: '+ <button type="submit">Submit</button>', expectedDefectId: null }, // Clean

  // ORANGE-07: Double Submit / Missing Loading (4 cases)
  { id: 'T15', codeSnippet: '+ <button onClick={async () => fetch("/api/checkout")}>Buy</button>', expectedDefectId: 'ORANGE-07' },
  { id: 'T16', codeSnippet: '+ <button onClick={() => fetch("/api/charge")}>Pay</button>', expectedDefectId: 'ORANGE-07' },
  { id: 'T17', codeSnippet: '+ <button disabled={isLoading} onClick={submit}>Pay</button>', expectedDefectId: null }, // Clean
  { id: 'T18', codeSnippet: '+ <Button loading={submitting}>Checkout</Button>', expectedDefectId: null }, // Clean

  // ORANGE-09: Un-debounced Search (4 cases)
  { id: 'T19', codeSnippet: '+ <input onChange={e => fetch(`/search?q=${e.target.value}`)} />', expectedDefectId: 'ORANGE-09' },
  { id: 'T20', codeSnippet: '+ <input onChange={handleSearch} />', expectedDefectId: 'ORANGE-09' },
  { id: 'T21', codeSnippet: '+ <input onChange={debouncedSearch} />', expectedDefectId: null }, // Clean
  { id: 'T22', codeSnippet: '+ <form onSubmit={handleSearchSubmit}><input /></form>', expectedDefectId: null }, // Clean

  // YELLOW-11: Console Logs in Production (4 cases)
  { id: 'T23', codeSnippet: '+ console.log("Debugging user token:", user);', expectedDefectId: 'YELLOW-11' },
  { id: 'T24', codeSnippet: '+ console.log("Payment payload:", payload);', expectedDefectId: 'YELLOW-11' },
  { id: 'T25', codeSnippet: '+ logger.info("Order processed successfully");', expectedDefectId: null }, // Clean
  { id: 'T26', codeSnippet: '+ if (process.env.NODE_ENV === "development") console.log(data);', expectedDefectId: null }, // Clean

  // Clean Reference Code (6 cases)
  { id: 'T27', codeSnippet: '+ export function add(a: number, b: number): number { return a + b; }', expectedDefectId: null },
  { id: 'T28', codeSnippet: '+ const schema = z.object({ email: z.string().email() });', expectedDefectId: null },
  { id: 'T29', codeSnippet: '+ export const maxAge = 86400;', expectedDefectId: null },
  { id: 'T30', codeSnippet: '+ const [state, setState] = useState({ loading: false });', expectedDefectId: null },
  { id: 'T31', codeSnippet: '+ import { useEffect, useState } from "react";', expectedDefectId: null },
  { id: 'T32', codeSnippet: '+ export const version = "2.4.0";', expectedDefectId: null }
];

describe('32-Case Accuracy Benchmark (Precision & Recall)', () => {
  it('evaluates accuracy across 32 labelled test cases', () => {
    let tp = 0;
    let fp = 0;
    let tn = 0;
    let fn = 0;

    for (const testCase of BENCHMARK_CASES) {
      const findings = scanDiffForDefects(testCase.codeSnippet);
      const detectedId = findings.length > 0 ? findings[0].id : null;

      const isDefectGroundTruth = testCase.expectedDefectId !== null;
      const isDefectDetected = detectedId !== null;

      if (isDefectGroundTruth && isDefectDetected) {
        if (detectedId === testCase.expectedDefectId) {
          tp++;
        } else {
          fp++;
        }
      } else if (!isDefectGroundTruth && !isDefectDetected) {
        tn++;
      } else if (!isDefectGroundTruth && isDefectDetected) {
        fp++;
      } else if (isDefectGroundTruth && !isDefectDetected) {
        fn++;
      }
    }

    const precision = tp / (tp + fp);
    const recall = tp / (tp + fn);
    const f1 = (2 * precision * recall) / (precision + recall);

    console.log(`\n=== Preflight Labelled Benchmark Results (N=${BENCHMARK_CASES.length}) ===`);
    console.log(`True Positives (TP):  ${tp}`);
    console.log(`True Negatives (TN):  ${tn}`);
    console.log(`False Positives (FP): ${fp}`);
    console.log(`False Negatives (FN): ${fn}`);
    console.log(`Precision:            ${(precision * 100).toFixed(1)}%`);
    console.log(`Recall:               ${(recall * 100).toFixed(1)}%`);
    console.log(`F1-Score:             ${(f1 * 100).toFixed(1)}%\n`);

    // Benchmarking requirements: Precision > 90%, Recall > 90%
    assert.ok(precision >= 0.90, `Precision was ${(precision * 100).toFixed(1)}%, expected >= 90%`);
    assert.ok(recall >= 0.90, `Recall was ${(recall * 100).toFixed(1)}%, expected >= 90%`);
    assert.ok(f1 >= 0.90, `F1 was ${(f1 * 100).toFixed(1)}%, expected >= 90%`);
  });
});

// ---------------------------------------------------------------------------
// Part 3: AI PR Detection & Release Rules Engine Verification
// ---------------------------------------------------------------------------
describe('Release Policy Rules Engine', () => {
  it('detects commit trailers from Claude, Cursor, and Lovable', () => {
    const pr: PullRequestMetadata = {
      id: "42",
      title: "Add payment gateway",
      author: "dev@example.com",
      isBotAuthor: false,
      labels: [],
      commitMessages: [
        "feat: add payment\n\nCo-authored-by: Claude <claude@anthropic.com>"
      ],
      approvers: ["reviewer@example.com"],
      buildStatus: "SUCCESSFUL",
      diffText: ""
    };
    const res = detectAiAssistedPr(pr);
    assert.strictEqual(res.isAi, true);
    assert.ok(res.evidence[0].includes("Claude"));
  });

  it('blocks release if AI-assisted PR lacks a second human approver', () => {
    const unapprovedPr: PullRequestMetadata = {
      id: "99",
      title: "AI feature",
      author: "dev@example.com",
      isBotAuthor: false,
      labels: ["ai-assisted"],
      commitMessages: ["generate with cursor"],
      approvers: [], // No approvers!
      buildStatus: "SUCCESSFUL",
      diffText: ""
    };

    const emptyReport = calculateReadinessScore([]);
    const res = evaluateReleaseRules("v2.4", "v2.4", [unapprovedPr], emptyReport);

    assert.strictEqual(res.overallVerdict, 'BLOCKED');
    const approverRule = res.ruleResults.find(r => r.ruleId === 'RULE-TWO-APPROVERS');
    assert.ok(approverRule);
    assert.strictEqual(approverRule?.passed, false);
  });
});
