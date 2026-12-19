// Source for static/app.js. Rebuild with: npm run build:ui
import { invoke, router, view } from '@forge/bridge';

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function link(text, url) {
  const a = el('a', '', text);
  a.href = url;
  a.addEventListener('click', (e) => {
    e.preventDefault();
    router.open(url);
  });
  return a;
}

function setBanner(kind, title, detail) {
  $('banner').className = `banner ${kind}`;
  $('banner-title').textContent = title;
  $('banner-detail').textContent = detail;
}

function row(cells) {
  const tr = el('tr');
  for (const c of cells) {
    const td = el('td');
    td.append(c instanceof Node ? c : document.createTextNode(String(c ?? '')));
    tr.append(td);
  }
  return tr;
}

const TESTS = { passed: ['ok', 'Passed'], failed: ['bad', 'Failed'], not_tested: ['neutral', 'No tests'] };
const STATES = { Verified: 'ok', Failed: 'bad', Detected: 'warn' };

function copyWithSelection(text) {
  const area = el('textarea', 'offscreen');
  area.value = text;
  area.readOnly = true;
  document.body.append(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

async function copyText(text, button) {
  const label = button.textContent;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    copied = copyWithSelection(text); // Jira's frame can refuse the clipboard API.
    button.focus();
  }
  button.textContent = copied ? 'Copied' : 'Select the text and copy it';
  setTimeout(() => { button.textContent = label; }, 2500);
}

function repairCell(prompt) {
  if (!prompt) return '';
  const details = el('details');
  details.append(el('summary', '', 'Show'), el('pre', '', prompt));
  const button = el('button', '', 'Copy');
  button.addEventListener('click', () => copyText(prompt, button));
  details.append(button);
  return details;
}

function renderOverview(data) {
  const hasScans = data.status !== 'no_scans';
  if (!hasScans) {
    setBanner('neutral', 'No scans yet',
      `No Bitbucket Pipelines report has been received for ${data.projectKey || 'this project'}. Try the sample data below, or use the setup to send the first one.`);
  } else if (data.status === 'blocked') {
    setBanner('bad', 'Not ready',
      `${data.openBlockers} open blocker(s), ${data.failingTestRuns} pull request(s) with failing tests.`);
  } else {
    setBanner('ok', 'No open blockers',
      `${data.verifiedBlockers} blocker(s) verified fixed across ${data.pullRequests.length} scanned pull request(s).`);
  }

  $('prs-card').hidden = !hasScans;
  $('blockers-card').hidden = data.blockers.length === 0;
  $('prs').replaceChildren(...data.pullRequests.map((pr) => {
    const [cls, label] = TESTS[pr.testStatus] || ['neutral', pr.testStatus];
    const name = `${pr.repoSlug} #${pr.prId}`;
    return row([
      pr.prUrl ? link(name, pr.prUrl) : (pr.prId ? name : pr.repoSlug),
      pr.fixVersion || '-', pr.commit, el('span', `tag ${cls}`, label), pr.openBlockers,
      new Date(pr.updatedAt).toLocaleString(),
    ]);
  }));
  $('blockers').replaceChildren(...data.blockers.map((b) => row([
    link(b.issueKey, `/browse/${encodeURIComponent(b.issueKey)}`),
    b.rule, `${b.file}:${b.line}`, el('span', `tag ${STATES[b.state] || 'neutral'}`, b.state),
    b.reason, repairCell(b.repairPrompt),
  ])));
}

function renderSnippet(projectKey) {
  $('snippet').textContent = `image: python:3.11-slim

pipelines:
  pull-requests:
    '**':
      - step:
          name: Preflight Verified Fix Loop
          script:
            # Install your project's dependencies first, so its tests can run
            - pip install --quiet requests pytest
            - python -c "from urllib.request import urlretrieve; urlretrieve('https://raw.githubusercontent.com/moayedinia/Preflight/ba7ffcb22489e7c7554493534e21f1f87f3e88a7/bitbucket-pipe/pipe.py', '/tmp/preflight_pipe.py')"
            - export JIRA_PROJECT_KEY="${projectKey || 'YOUR_PROJECT_KEY'}"
            - export FIX_VERSION="YOUR_FIX_VERSION"
            - python /tmp/preflight_pipe.py`;
}

async function loadWebhookUrl() {
  $('copy-webhook').disabled = true;
  $('webhook-url').textContent = 'Loading…';
  try {
    const { url } = await invoke('getWebhookUrl');
    if (!url) throw new Error('Forge returned no address');
    $('webhook-url').textContent = url;
    $('copy-webhook').disabled = false;
  } catch (e) {
    console.error('Preflight could not load the webhook address', e);
    $('webhook-url').textContent = 'Could not load the address. Select Refresh to try again.';
  }
}

const sampleButtons = () => [...document.querySelectorAll('.sample-step')];

// Step 1 is always available; 2 and 3 need a ticket from step 1; 2 closes once 3 has run.
function applySampleRun(run) {
  const done = new Set(run?.doneSteps || []);
  for (const button of sampleButtons()) {
    const step = Number(button.dataset.step);
    button.disabled = step > 1 && (!done.has(1) || (step === 2 && done.has(3) && !done.has(2)));
  }
  $('sample-reset').disabled = false;
}

function showSampleResult(res) {
  const box = $('sample-result');
  const parts = [];
  if (res.ok) {
    if (res.state && res.state !== 'None') parts.push(el('span', `tag ${STATES[res.state] || 'neutral'}`, res.state));
    parts.push((res.duplicate ? 'Already done in this run. ' : '') + res.message + ' ');
    if (res.issueKey) parts.push(link(`Open ${res.issueKey}`, `/browse/${encodeURIComponent(res.issueKey)}`));
  } else {
    parts.push(res.message);
  }
  box.replaceChildren(...parts);
  box.hidden = false;
}

async function loadSampleRun() {
  try {
    applySampleRun(await invoke('getSampleRun'));
  } catch (e) {
    console.error('Preflight could not load the sample run', e);
  }
}

async function sampleAction(name, payload, working) {
  for (const button of [...sampleButtons(), $('sample-reset')]) button.disabled = true;
  $('sample-result').textContent = working;
  $('sample-result').hidden = false;
  try {
    return await invoke(name, payload);
  } catch (e) {
    console.error('Preflight could not run the sample action', e);
    showSampleResult({ ok: false, message: 'Something went wrong. Try again in a moment.' });
    return null;
  }
}

async function runSample(step) {
  const res = await sampleAction('runSampleStep', { step }, 'Running the sample scan…');
  if (res) showSampleResult(res);
  await load(); // Refreshes the tables and the buttons.
}

async function resetSample() {
  const run = await sampleAction('resetSampleRun', {}, 'Starting a new run…');
  if (run) showSampleResult({ ok: false, message: 'New run ready. Tickets from earlier runs stay as they are.' });
  await loadSampleRun();
}

async function load() {
  $('refresh').disabled = true;
  setBanner('neutral', 'Loading…', '');
  try {
    const context = await view.getContext();
    const issueKey = context?.extension?.issue?.key;
    if (issueKey) {
      $('setup-card').hidden = true;
      $('sample-card').hidden = true;
      const res = await invoke('getIssueLoopStatus', { issueKey });
      if (res?.found) setBanner(STATES[res.state] || 'neutral', `${issueKey}: ${res.state}`, res.summary);
      else setBanner('neutral', 'Not tracked by Preflight', `No scan has reported a blocker for ${issueKey}.`);
    } else {
      loadWebhookUrl(); // Runs on its own, so a failure here never hides the results.
      loadSampleRun();
      const data = await invoke('getProjectOverview');
      renderOverview(data);
      renderSnippet(data.projectKey);
    }
  } catch (e) {
    console.error('Preflight could not load its data', e);
    $('prs-card').hidden = true;
    $('blockers-card').hidden = true;
    setBanner('bad', 'Could not load results', 'Select Refresh to try again. If it keeps failing, run "forge logs" for the app.');
  } finally {
    $('refresh').disabled = false;
  }
}

$('refresh').addEventListener('click', load);
for (const button of sampleButtons()) button.addEventListener('click', () => runSample(Number(button.dataset.step)));
$('sample-reset').addEventListener('click', resetSample);
$('copy-webhook').addEventListener('click', () => copyText($('webhook-url').textContent, $('copy-webhook')));
$('copy-snippet').addEventListener('click', () => copyText($('snippet').textContent, $('copy-snippet')));
renderSnippet('');
load();
