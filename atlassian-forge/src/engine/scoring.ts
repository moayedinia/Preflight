/**
 * Preflight Readiness & Scoring Engine (TypeScript Port)
 * Strictly matches eval/run.mjs and defects/registry.json.
 */

import { type DefectFinding, CANONICAL_DEFECTS } from './defect-registry.js';

export type ReleaseVerdict = 'ready' | 'launch_with_care' | 'not_ready';

export interface ScoreReport {
  overallScore: number;
  verdict: ReleaseVerdict;
  verdictDisplay: string;
  badgeColor: 'emerald' | 'amber' | 'red';
  breakdown: {
    security: number;
    reliability: number;
    correctness: number;
    maintainability: number;
  };
  counts: {
    red: number;
    orange: number;
    yellow: number;
    unconfirmed: number;
    total: number;
  };
  confirmedFindings: DefectFinding[];
  unconfirmedFindings: DefectFinding[];
}

export function calculateReadinessScore(findings: DefectFinding[]): ScoreReport {
  let sec = 100;
  let rel = 100;
  let cor = 100;
  let main = 100;

  let redCount = 0;
  let orangeCount = 0;
  let yellowCount = 0;
  let unconfirmedCount = 0;

  const confirmed: DefectFinding[] = [];
  const unconfirmed: DefectFinding[] = [];

  for (const f of findings) {
    if (f.unconfirmed) {
      unconfirmedCount++;
      unconfirmed.push(f);
      continue;
    }

    confirmed.push(f);
    const reg = CANONICAL_DEFECTS.find(d => d.id === f.id);
    const penalty = reg?.penalty ?? (f.tier === 'red' ? 40 : f.tier === 'orange' ? 25 : 4);
    const tier = reg?.tier ?? f.tier;
    const area = reg?.area ?? f.area;

    if (tier === 'red') {
      redCount++;
      if (area === 'security') sec = Math.max(0, sec - penalty);
      else rel = Math.max(0, rel - penalty);
    } else if (tier === 'orange') {
      orangeCount++;
      if (area === 'correctness') cor = Math.max(0, cor - penalty);
      else rel = Math.max(0, rel - penalty);
    } else {
      yellowCount++;
      main = Math.max(0, main - penalty);
    }
  }

  // Base score is the average across all 4 areas
  const overall = Math.round((sec + rel + cor + main) / 4);

  // Verdict decision tree:
  // 1. Any confirmed RED defect -> strictly "not_ready" (🔴 BLOCKED)
  // 2. Score < 90 or confirmed ORANGE defect -> "launch_with_care" (🟡)
  // 3. Otherwise -> "ready" (🟢 APPROVED)
  let verdict: ReleaseVerdict = 'ready';
  let verdictDisplay = '🟢 Ready to Ship';
  let badgeColor: 'emerald' | 'amber' | 'red' = 'emerald';

  if (redCount > 0) {
    verdict = 'not_ready';
    verdictDisplay = '🔴 Release Blocked (Critical Defects Found)';
    badgeColor = 'red';
  } else if (overall < 90 || orangeCount > 0) {
    verdict = 'launch_with_care';
    verdictDisplay = '🟡 Launch with Care (Hazards Identified)';
    badgeColor = 'amber';
  }

  return {
    overallScore: overall,
    verdict,
    verdictDisplay,
    badgeColor,
    breakdown: {
      security: sec,
      reliability: rel,
      correctness: cor,
      maintainability: main
    },
    counts: {
      red: redCount,
      orange: orangeCount,
      yellow: yellowCount,
      unconfirmed: unconfirmedCount,
      total: findings.length
    },
    confirmedFindings: confirmed,
    unconfirmedFindings: unconfirmed
  };
}
