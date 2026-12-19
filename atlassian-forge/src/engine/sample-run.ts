/**
 * "Try with sample data": runs the Verified Fix Loop from the Jira page.
 *
 * Each step builds a scan report and hands it to processPipeReport, the same
 * function the web trigger calls after it has checked the signature. Nothing
 * about the loop itself is repeated here.
 */

import crypto from 'node:crypto';
import {
  IssueCreationError,
  processPipeReport,
  type JiraClientAdapter,
  type LoopState,
  type PipeReportPayload,
  type VerifiedLoopStore,
} from './verified-loop';

export const NO_RELEASE_MESSAGE = 'Create a release first (Project → Releases), then try again.';
export const SAMPLE_NOTE = "Sample data from Preflight 'Try with sample data'.";

export type SampleStep = 1 | 2 | 3;

export interface JiraVersion {
  name: string;
  released?: boolean;
  archived?: boolean;
  releaseDate?: string;
}

export interface SampleStepRecord {
  state: LoopState | 'None';
  issueKey: string;
  message: string;
}

export interface SampleRunState {
  runId: string;
  fixVersion?: string;
  steps: Record<string, SampleStepRecord>;
}

export interface SampleRunStore {
  get(projectKey: string): Promise<SampleRunState | undefined>;
  set(projectKey: string, run: SampleRunState): Promise<void>;
}

export interface SampleDeps {
  store: VerifiedLoopStore;
  jira: JiraClientAdapter;
  runs: SampleRunStore;
  listVersions(projectKey: string): Promise<JiraVersion[]>;
}

export interface SampleRunView {
  runId: string;
  fixVersion: string;
  issueKey: string;
  doneSteps: number[];
}

export type SampleStepResult =
  | ({ ok: true; step: SampleStep; duplicate: boolean; run: SampleRunView } & SampleStepRecord)
  | { ok: false; reason: 'no_release' | 'out_of_order' | 'error'; message: string; run: SampleRunView };

/** The project's first unreleased version: earliest release date, otherwise Jira's order. */
export function pickFixVersion(versions: JiraVersion[]): string | undefined {
  const open = (versions ?? []).filter((v) => v && v.name && !v.released && !v.archived);
  const dated = open
    .filter((v) => v.releaseDate)
    .sort((a, b) => String(a.releaseDate).localeCompare(String(b.releaseDate)));
  return (dated[0] ?? open[0])?.name;
}

export function buildSampleReport(input: {
  runId: string;
  step: SampleStep;
  projectKey: string;
  fixVersion: string;
}): PipeReportPayload {
  const present = input.step !== 3;
  return {
    workspace: 'preflight-sample',
    repo_slug: 'sample-api',
    pr_id: `sample-${input.runId}`,
    branch: 'sample/fix',
    // One hash per run and step, so each step is processed exactly once.
    commit_hash: crypto.createHash('sha1').update(`${input.runId}:${input.step}`).digest('hex'),
    project_key: input.projectKey,
    fix_version: input.fixVersion,
    source_note: SAMPLE_NOTE,
    tests_passed: true,
    test_status: 'passed',
    findings: present
      ? [
          {
            defect_id: 'RED-01',
            rule: 'Hardcoded secret',
            file: 'app/config.py',
            line: 12,
            snippet: 'API_KEY = "sample-not-a-real-key"',
            fingerprint: `sample-${input.runId}`,
            explanation: 'Sample finding: a secret is written directly in the source file.',
            repair_prompt: 'Read the key from an environment variable instead of writing it in app/config.py.',
          },
        ]
      : [],
  };
}

function newRun(): SampleRunState {
  return { runId: crypto.randomBytes(4).toString('hex'), steps: {} };
}

function viewOf(run: SampleRunState | undefined): SampleRunView {
  const steps = run?.steps ?? {};
  return {
    runId: run?.runId ?? '',
    fixVersion: run?.fixVersion ?? '',
    issueKey: Object.values(steps).find((s) => s.issueKey)?.issueKey ?? '',
    doneSteps: Object.keys(steps).map(Number).sort(),
  };
}

function describe(state: LoopState | 'None', issueKey: string, fixVersion: string): string {
  if (state === 'Detected') return `Created sample ticket ${issueKey} in release ${fixVersion}. State: Detected.`;
  if (state === 'Failed') return `${issueKey} is now Failed: the problem is still in the code.`;
  if (state === 'Verified') return `${issueKey} is now Verified: the problem is gone and the tests passed.`;
  return 'The sample report was processed, but it changed no ticket.';
}

export async function getSampleRun(projectKey: string, runs: SampleRunStore): Promise<SampleRunView> {
  return viewOf(projectKey ? await runs.get(projectKey) : undefined);
}

/** Starts a new run. Tickets from earlier runs are left as they are. */
export async function startSampleRunOver(projectKey: string, runs: SampleRunStore): Promise<SampleRunView> {
  if (!projectKey) return viewOf(undefined);
  const run = newRun();
  await runs.set(projectKey, run);
  return viewOf(run);
}

export async function runSampleStep(
  input: { projectKey: string; step: number },
  deps: SampleDeps
): Promise<SampleStepResult> {
  const projectKey = String(input.projectKey ?? '');
  const step = Number(input.step) as SampleStep;
  let run: SampleRunState | undefined;
  const fail = (reason: 'no_release' | 'out_of_order' | 'error', message: string): SampleStepResult => ({
    ok: false,
    reason,
    message,
    run: viewOf(run),
  });

  if (!projectKey) return fail('error', 'Preflight could not tell which project this page belongs to.');
  if (![1, 2, 3].includes(step)) return fail('error', 'Unknown sample step.');

  try {
    run = (await deps.runs.get(projectKey)) ?? newRun();

    const done = run.steps[step];
    if (done) return { ok: true, step, duplicate: true, run: viewOf(run), ...done };
    if (step > 1 && !run.steps[1]) return fail('out_of_order', 'Run step 1 first.');
    if (step === 2 && run.steps[3]) {
      return fail('out_of_order', 'This run is finished. Select "Start over" to run it again.');
    }

    if (!run.fixVersion) {
      run.fixVersion = pickFixVersion(await deps.listVersions(projectKey));
      if (!run.fixVersion) return fail('no_release', NO_RELEASE_MESSAGE);
    }
    // Saved before the loop runs, so a retry after a failure reuses this run and its ticket.
    await deps.runs.set(projectKey, run);

    const report = buildSampleReport({ runId: run.runId, step, projectKey, fixVersion: run.fixVersion });
    const result = await processPipeReport(report, deps.store, deps.jira);

    const issueKey =
      result.createdIssues[0] ??
      result.verifiedIssues[0] ??
      result.failedIssues[0] ??
      (await deps.store.getPrRecord(result.prKey))?.issueKeys[0] ??
      '';
    const state = (issueKey && (await deps.store.getIssueRecord(issueKey))?.state) || 'None';
    const record: SampleStepRecord = { state, issueKey, message: describe(state, issueKey, run.fixVersion) };

    run.steps[step] = record;
    await deps.runs.set(projectKey, run);
    return { ok: true, step, duplicate: false, run: viewOf(run), ...record };
  } catch (err) {
    if (err instanceof IssueCreationError) return fail('error', err.message);
    const detail = err instanceof Error ? err.message : String(err);
    return fail('error', `Preflight could not run the sample step: ${detail}`);
  }
}
