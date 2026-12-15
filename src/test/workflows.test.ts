import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { extractRunScripts } from '../release/workflowScripts';

// Static security checks on the GitHub workflows. Tests run from out/test, so the repo root is two up.
const root = join(__dirname, '..', '..');
const read = (name: string) => readFileSync(join(root, '.github', 'workflows', name), 'utf8');
const publishText = read('publish.yml');
const checkText = read('check.yml');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const publish: any = parse(publishText);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const check: any = parse(checkText);
const jobs = publish.jobs as Record<string, { permissions?: Record<string, string>; needs?: string | string[]; if?: string; environment?: { name: string } | string }>;

test('publish.yml runs only on pushed tags', () => {
  assert.deepEqual(Object.keys(publish.on), ['push']);
  assert.deepEqual(Object.keys(publish.on.push), ['tags']);
  assert.deepEqual(publish.on.push.tags, ['v*']);
});

test('check.yml does not run on tag pushes and never has write or token permissions', () => {
  assert.deepEqual(check.on.push, { branches: ['**'] });
  assert.ok(!('tags' in check.on.push) && !('tags-ignore' in check.on.push));
  assert.doesNotMatch(checkText, /id-token|write/);
});

test('publish.yml grants nothing by default', () => {
  assert.deepEqual(publish.permissions, {});
});

test('only the publish job can request an OIDC token', () => {
  const withToken = Object.entries(jobs).filter(([, job]) => job.permissions && 'id-token' in job.permissions);
  assert.deepEqual(withToken.map(([name]) => name), ['publish']);
  assert.deepEqual(jobs.publish.permissions, { contents: 'read', 'id-token': 'write' });
});

test('the verify job is read-only', () => {
  assert.deepEqual(jobs.verify.permissions, { contents: 'read' });
});

test('the release job can write contents only', () => {
  assert.deepEqual(jobs['github-release'].permissions, { contents: 'write' });
});

test('publish needs verify, uses the marketplace environment and runs only for a version proven unpublished', () => {
  assert.equal(jobs.publish.needs, 'verify');
  assert.equal((jobs.publish.environment as { name: string }).name, 'marketplace');
  assert.equal(jobs.publish.if, "needs.verify.outputs.published_state == 'not-published'");
});

test('the GitHub release runs only after verification and a successful or skipped publish', () => {
  const job = jobs['github-release'];
  assert.deepEqual(job.needs, ['verify', 'publish']);
  const condition = String(job.if).replace(/\s+/g, ' ').trim();
  assert.equal(condition,
    "!cancelled() && needs.verify.result == 'success' && (needs.publish.result == 'success' || needs.publish.result == 'skipped')");
});

test('no secrets, PATs or alternative credentials are referenced', () => {
  for (const text of [publishText, checkText]) {
    assert.doesNotMatch(text, /secrets\./);
    assert.doesNotMatch(text, /azure-credential|AZURE_|NODE_AUTH_TOKEN|NPM_TOKEN/);
  }
  const scripts = extractRunScripts(publishText);
  for (const { script } of scripts) {
    assert.doesNotMatch(script, /VSCE_PAT|--pat\b|--azure-credential/);
    for (const line of script.split('\n').filter((l) => /\bvsce\b/.test(l))) {
      assert.doesNotMatch(line, /\s-p(\s|$)/, line);
    }
  }
  const publishes = scripts.filter(({ script }) => /vsce\s+publish/.test(script));
  assert.equal(publishes.length, 1);
  assert.match(publishes[0].script, /vsce publish --oidc --packagePath /);
  assert.equal(publishes[0].job, 'publish');
});

test('the old PAT-based workflow is gone and nothing passes env secrets to vsce', () => {
  assert.throws(() => read('release.yml'));
  assert.doesNotMatch(publishText, /VSCE_PAT\s*:/);
});

test('every action is pinned to a full commit SHA', () => {
  for (const text of [publishText, checkText]) {
    const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
    assert.ok(uses.length > 0);
    for (const ref of uses) {
      assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, ref);
    }
  }
});

test('run scripts never interpolate ${{ }} expressions directly (values go through env)', () => {
  for (const text of [publishText, checkText]) {
    for (const { job, name, script } of extractRunScripts(text)) {
      assert.doesNotMatch(script, /\$\{\{/, `${job} / ${name}`);
    }
  }
});

test('run steps use bash with pipefail, and publishing runs are never cancelled or run concurrently', () => {
  assert.equal(publish.defaults?.run?.shell, 'bash');
  assert.deepEqual(publish.concurrency, { group: 'marketplace-publish', 'cancel-in-progress': false });
});

test('checkouts never persist credentials in the release workflow', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const job of Object.values(publish.jobs) as any[]) {
    for (const step of job.steps) {
      if (String(step.uses ?? '').startsWith('actions/checkout@')) {
        assert.equal(step.with?.['persist-credentials'], false);
      }
    }
  }
});

test('check.yml keeps the required "check" job and runs the fake-server e2e on Linux, Windows and macOS', () => {
  const checkJobs = check.jobs as Record<string, { 'runs-on': string; strategy?: { matrix?: { os?: string[] } }; steps: Array<{ run?: string; uses?: string; with?: Record<string, unknown> }> }>;
  // The branch ruleset requires a status check named exactly "check".
  assert.equal(checkJobs.check['runs-on'], 'ubuntu-latest');
  const runs = (job: string) => checkJobs[job].steps.map((step) => step.run ?? '').join('\n');
  assert.match(runs('check'), /npm run check/);
  assert.match(runs('check'), /xvfb-run -a npm run e2e:fake/);
  assert.deepEqual(checkJobs['cross-platform'].strategy?.matrix?.os, ['windows-latest', 'macos-latest']);
  assert.match(runs('cross-platform'), /npm run check/);
  assert.match(runs('cross-platform'), /npm run e2e:fake/);
  // The oldest VS Code the manifest accepts must also pass.
  const engine = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { engines: { vscode: string } }).engines.vscode.replace(/^\^/, '');
  assert.match(checkText, new RegExp(`E2E_VSCODE_VERSION: '?${engine.replace(/\./g, '\\.')}'?`));
  assert.match(runs('minimum-vscode'), /xvfb-run -a npm run e2e:fake/);
  for (const job of Object.values(checkJobs)) {
    for (const step of job.steps) {
      if (String(step.uses ?? '').startsWith('actions/checkout@')) {
        assert.equal(step.with?.['persist-credentials'], false);
      }
    }
  }
});
