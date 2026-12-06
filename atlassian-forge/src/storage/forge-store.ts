/**
 * Forge Storage & Jira REST Adapter for the Verified Fix Loop.
 * Uses @forge/api when running inside the Atlassian Forge runtime,
 * and falls back to an in-memory adapter during local Node test runs.
 */

import {
  InMemoryVerifiedLoopStore,
  type JiraClientAdapter,
  type LoopState,
  type PipeFinding,
  type PrScanRecord,
  type TrackedIssueRecord,
  type VerifiedLoopStore,
} from '../engine/verified-loop.js';

let _forgeApi: any = null;
async function getForgeApi() {
  if (!(globalThis as any).__forge_runtime__) {
    return false;
  }
  if (_forgeApi !== null) return _forgeApi;
  try {
    const mod = await import('@forge/api');
    _forgeApi = mod;
    return _forgeApi;
  } catch {
    _forgeApi = false;
    return false;
  }
}

const _fallbackStore = new InMemoryVerifiedLoopStore();

export class ForgeVerifiedLoopStore implements VerifiedLoopStore {
  async getPrRecord(prKey: string): Promise<PrScanRecord | null> {
    const api = await getForgeApi();
    if (!api || !api.storage) return _fallbackStore.getPrRecord(prKey);
    return (await api.storage.get(prKey)) ?? null;
  }

  async savePrRecord(record: PrScanRecord): Promise<void> {
    const api = await getForgeApi();
    if (!api || !api.storage) {
      await _fallbackStore.savePrRecord(record);
      return;
    }
    await api.storage.set(record.prKey, record);
  }

  async getIssueRecord(issueKey: string): Promise<TrackedIssueRecord | null> {
    const api = await getForgeApi();
    if (!api || !api.storage) return _fallbackStore.getIssueRecord(issueKey);
    return (await api.storage.get(`issue:${issueKey}`)) ?? null;
  }

  async saveIssueRecord(record: TrackedIssueRecord): Promise<void> {
    const api = await getForgeApi();
    if (!api || !api.storage) {
      await _fallbackStore.saveIssueRecord(record);
      return;
    }
    await api.storage.set(`issue:${record.issueKey}`, record);
    if (record.fixVersion) {
      const idxKey = `fv:${record.fixVersion}`;
      const existing: string[] = (await api.storage.get(idxKey)) ?? [];
      if (!existing.includes(record.issueKey)) {
        await api.storage.set(idxKey, [...existing, record.issueKey]);
      }
    }
  }

  async getIssuesByFixVersion(fixVersion: string): Promise<TrackedIssueRecord[]> {
    const api = await getForgeApi();
    if (!api || !api.storage) return _fallbackStore.getIssuesByFixVersion(fixVersion);
    const keys: string[] = (await api.storage.get(`fv:${fixVersion}`)) ?? [];
    const results: TrackedIssueRecord[] = [];
    for (const k of keys) {
      const rec = await this.getIssueRecord(k);
      if (rec) results.push(rec);
    }
    return results;
  }
}

export class ForgeJiraClientAdapter implements JiraClientAdapter {
  private seq = 30;

  async createBlockerIssue(input: {
    projectKey: string;
    fixVersion?: string;
    summary: string;
    description: string;
    prUrl: string;
    finding: PipeFinding;
  }): Promise<{ issueKey: string }> {
    const api = await getForgeApi();
    if (!api || !api.default?.asApp) {
      this.seq += 1;
      return { issueKey: `${input.projectKey}-${this.seq}` };
    }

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

    const resp = await api.default.asApp().requestJira(api.route`/rest/api/3/issue`, {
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

  async transitionIssue(issueKey: string, targetState: LoopState, doneIfVerified: boolean): Promise<void> {
    const api = await getForgeApi();
    if (!api || !api.default?.asApp) return;

    const desiredNames = doneIfVerified ? ['Done', 'Verified'] : ['In Progress', 'To Do', 'Reopened'];
    try {
      const transResp = await api.default.asApp().requestJira(
        api.route`/rest/api/3/issue/${issueKey}/transitions`,
        { headers: { Accept: 'application/json' } }
      );
      if (!transResp.ok) return;
      const { transitions = [] } = await transResp.json();
      const match = transitions.find((t: any) =>
        desiredNames.some((n) => String(t.name).toLowerCase() === n.toLowerCase())
      );
      if (!match) return;

      await api.default.asApp().requestJira(api.route`/rest/api/3/issue/${issueKey}/transitions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transition: { id: match.id } }),
      });
    } catch {
      // Non-fatal if workflow transition names differ on custom Jira projects
    }
  }

  async addEvidenceComment(issueKey: string, comment: string): Promise<void> {
    const api = await getForgeApi();
    if (!api || !api.default?.asApp) return;

    await api.default.asApp().requestJira(api.route`/rest/api/3/issue/${issueKey}/comment`, {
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
