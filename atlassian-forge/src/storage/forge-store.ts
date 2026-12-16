/**
 * Forge KVS Storage & Jira REST Adapter for the Verified Fix Loop.
 * Uses @forge/kvs (replacing deprecated @forge/api storage) and @forge/api requestJira.
 */

import api, { route } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import type {
  JiraClientAdapter,
  LoopState,
  PipeFinding,
  PrScanRecord,
  TrackedIssueRecord,
  VerifiedLoopStore,
} from '../engine/verified-loop.js';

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

export class ForgeJiraClientAdapter implements JiraClientAdapter {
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
      issuetype: { name: 'Bug' },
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

    const resp = await api.asApp().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Jira issue creation failed (${resp.status}): ${errText}`);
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
