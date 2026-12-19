/**
 * Forge KVS Storage & Jira REST Adapter for the Verified Fix Loop.
 * Uses @forge/kvs (replacing deprecated @forge/api storage) and @forge/api requestJira.
 */

import api, { route } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { IssueCreationError, pickWorkType } from '../engine/verified-loop';
import type { JiraVersion, SampleRunState, SampleRunStore } from '../engine/sample-run';
import type {
  JiraClientAdapter,
  LoopState,
  PipeFinding,
  PrScanRecord,
  TrackedIssueRecord,
  VerifiedLoopStore,
} from '../engine/verified-loop';

export class ForgeVerifiedLoopStore implements VerifiedLoopStore {
  async getPrRecord(prKey: string): Promise<PrScanRecord | null> {
    return (await kvs.get<PrScanRecord>(prKey)) ?? null;
  }

  async savePrRecord(record: PrScanRecord): Promise<void> {
    await kvs.set(record.prKey, record);
  }

  async listPrRecords(): Promise<PrScanRecord[]> {
    const records: PrScanRecord[] = [];
    let cursor: string | undefined;
    do {
      let query = kvs.query().where('key', WhereConditions.beginsWith('pr:')).limit(100);
      if (cursor) query = query.cursor(cursor);
      const page = await query.getMany<PrScanRecord>();
      records.push(...page.results.map((r) => r.value));
      cursor = page.nextCursor;
    } while (cursor);
    return records;
  }

  async getIssueRecord(issueKey: string): Promise<TrackedIssueRecord | null> {
    return (await kvs.get<TrackedIssueRecord>(`issue:${issueKey}`)) ?? null;
  }

  async saveIssueRecord(record: TrackedIssueRecord): Promise<void> {
    await kvs.set(`issue:${record.issueKey}`, record);
    if (record.fixVersion) {
      const idxKey = `fv:${record.fixVersion}`;
      const existing: string[] = (await kvs.get<string[]>(idxKey)) ?? [];
      if (!existing.includes(record.issueKey)) {
        await kvs.set(idxKey, [...existing, record.issueKey]);
      }
    }
  }

  async getIssuesByFixVersion(fixVersion: string): Promise<TrackedIssueRecord[]> {
    const keys: string[] = (await kvs.get<string[]>(`fv:${fixVersion}`)) ?? [];
    const results: TrackedIssueRecord[] = [];
    for (const k of keys) {
      const rec = await this.getIssueRecord(k);
      if (rec) results.push(rec);
    }
    return results;
  }
}

export interface WorkTypeChoice {
  id: string;
  name: string;
}

type JiraResponse = { ok: boolean; status: number; text(): Promise<string>; json(): Promise<any> };
export type JiraRequest = (path: any, init?: any) => Promise<JiraResponse>;

export interface WorkTypeCache {
  get(projectKey: string): Promise<WorkTypeChoice | undefined>;
  set(projectKey: string, choice: WorkTypeChoice): Promise<void>;
  delete(projectKey: string): Promise<void>;
}

const kvsWorkTypeCache: WorkTypeCache = {
  get: (projectKey) => kvs.get<WorkTypeChoice>(`worktype:${projectKey}`),
  set: (projectKey, choice) => kvs.set(`worktype:${projectKey}`, choice),
  delete: (projectKey) => kvs.delete(`worktype:${projectKey}`),
};

/** Turns Jira's error body into one readable line. */
async function readJiraError(resp: JiraResponse): Promise<string> {
  const raw = await resp.text().catch(() => '');
  try {
    const data = JSON.parse(raw);
    const parts = [
      ...(Array.isArray(data?.errorMessages) ? data.errorMessages : []),
      ...Object.entries(data?.errors ?? {}).map(([field, message]) => `${field}: ${message}`),
    ].filter(Boolean);
    if (parts.length) return parts.join('; ');
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return raw.trim().slice(0, 300) || `Jira returned status ${resp.status}`;
}

/** All versions (releases) of a project, in Jira's own order. */
export async function listProjectVersions(
  projectKey: string,
  request: JiraRequest = (path, init) => api.asApp().requestJira(path, init)
): Promise<JiraVersion[]> {
  const resp = await request(route`/rest/api/3/project/${projectKey}/versions`, {
    headers: { Accept: 'application/json' },
  });
  if (!resp.ok) throw new Error(`could not read the project's releases (${await readJiraError(resp)})`);
  const versions = await resp.json();
  return Array.isArray(versions) ? versions : [];
}

/** One "Try with sample data" run per project. */
export const sharedSampleRuns: SampleRunStore = {
  get: (projectKey) => kvs.get<SampleRunState>(`sample:${projectKey}`),
  set: (projectKey, run) => kvs.set(`sample:${projectKey}`, run),
};

export class ForgeJiraClientAdapter implements JiraClientAdapter {
  constructor(
    private readonly request: JiraRequest = (path, init) => api.asApp().requestJira(path, init),
    private readonly workTypes: WorkTypeCache = kvsWorkTypeCache
  ) {}

  /** Reads the project's work types from Jira and picks one for blocker tickets. */
  private async lookupWorkType(projectKey: string): Promise<WorkTypeChoice> {
    const resp = await this.request(route`/rest/api/3/project/${projectKey}`, {
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) {
      const reason =
        resp.status === 404
          ? 'the project was not found, or Preflight cannot access it'
          : await readJiraError(resp);
      throw new IssueCreationError(projectKey, reason, resp.status);
    }
    const project = await resp.json();
    const choice = pickWorkType(project?.issueTypes ?? []);
    if (!choice) {
      throw new IssueCreationError(projectKey, 'the project has no work type that Preflight can use');
    }
    // The cache only saves a lookup, so a storage failure must not stop the ticket.
    await this.workTypes.set(projectKey, choice).catch(() => undefined);
    return choice;
  }

  async createBlockerIssue(input: {
    projectKey: string;
    fixVersion?: string;
    summary: string;
    description: string;
    prUrl: string;
    finding: PipeFinding;
  }): Promise<{ issueKey: string }> {
    const fields: Record<string, any> = {
      project: { key: input.projectKey },
      summary: input.summary,
      labels: ['preflight-blocker', input.finding.defect_id.toLowerCase()],
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: input.description }],
          },
        ],
      },
    };

    if (input.fixVersion) {
      fields.fixVersions = [{ name: input.fixVersion }];
    }

    const post = (workType: WorkTypeChoice) =>
      this.request(route`/rest/api/3/issue`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { ...fields, issuetype: { id: workType.id } } }),
      });

    const remembered = await this.workTypes.get(input.projectKey).catch(() => undefined);
    let resp = await post(remembered ?? (await this.lookupWorkType(input.projectKey)));

    // The remembered type may have been removed from the project: look again once.
    if (!resp.ok && remembered && (resp.status === 400 || resp.status === 404)) {
      await this.workTypes.delete(input.projectKey).catch(() => undefined);
      resp = await post(await this.lookupWorkType(input.projectKey));
    }

    if (!resp.ok) {
      throw new IssueCreationError(input.projectKey, await readJiraError(resp), resp.status);
    }
    const created = await resp.json();
    return { issueKey: created.key };
  }

  async transitionIssue(issueKey: string, _targetState: LoopState, doneIfVerified: boolean): Promise<void> {
    const desiredNames = doneIfVerified ? ['Done', 'Verified'] : ['In Progress', 'To Do', 'Reopened'];
    const transResp = await api.asApp().requestJira(
      route`/rest/api/3/issue/${issueKey}/transitions`,
      { headers: { Accept: 'application/json' } }
    );
    if (!transResp.ok) return;
    const { transitions = [] } = await transResp.json();
    const match = transitions.find((t: any) =>
      desiredNames.some((n) => String(t.name).toLowerCase() === n.toLowerCase())
    );
    if (!match) return;

    await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: match.id } }),
    });
  }

  async addEvidenceComment(issueKey: string, comment: string): Promise<void> {
    await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: comment }],
            },
          ],
        },
      }),
    });
  }
}

export const sharedForgeStore = new ForgeVerifiedLoopStore();
export const sharedForgeJira = new ForgeJiraClientAdapter();
