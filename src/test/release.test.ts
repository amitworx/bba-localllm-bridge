import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseReleaseTag,
  assertTagMatchesVersion,
  extractChangelogSection,
  checkVsixContents,
  publishedState
} from '../release/releaseCheck';

test('parseReleaseTag accepts stable vX.Y.Z tags and full tag refs', () => {
  assert.equal(parseReleaseTag('v0.1.2'), '0.1.2');
  assert.equal(parseReleaseTag('refs/tags/v1.20.300'), '1.20.300');
  assert.equal(parseReleaseTag('v0.0.0'), '0.0.0');
});

test('parseReleaseTag rejects anything that is not a stable semver release tag', () => {
  const bad = [
    '', 'v', '0.1.2', 'v0.1', 'v0.1.2.3', 'v01.2.3', 'v1.02.3', 'v1.2.03',
    'v1.2.3-beta.1', 'v1.2.3-rc1', 'v1.2.3+build', 'V1.2.3', 'v1.2.3 ', ' v1.2.3',
    'refs/heads/v1.2.3', 'refs/heads/main', 'refs/tags/release-1.2.3', 'refs/tags/v1.2.3/x',
    'vX.Y.Z', 'v1.2.3\n'
  ];
  for (const ref of bad) {
    assert.throws(() => parseReleaseTag(ref), /release tag/i, `should reject ${JSON.stringify(ref)}`);
  }
});

test('assertTagMatchesVersion requires the tag to equal the package.json version exactly', () => {
  assert.equal(assertTagMatchesVersion('refs/tags/v0.1.2', '0.1.2'), '0.1.2');
  assert.throws(() => assertTagMatchesVersion('v0.1.3', '0.1.2'), /does not match package\.json version 0\.1\.2/);
  assert.throws(() => assertTagMatchesVersion('v0.1.2', '0.1.2-beta.1'), /package\.json version/);
  assert.throws(() => assertTagMatchesVersion('v0.1.2', ''), /package\.json version/);
});

const changelog = [
  '# Changelog',
  '',
  '## 0.1.2',
  '',
  'Security fixes.',
  '',
  '- One',
  '- Two',
  '',
  '## 0.1.1',
  '',
  '- Older',
  '',
  '## 0.1.10',
  '',
  '- Not 0.1.1',
  ''
].join('\n');

test('extractChangelogSection returns only the body of the matching version heading', () => {
  assert.equal(extractChangelogSection(changelog, '0.1.2'), 'Security fixes.\n\n- One\n- Two');
  assert.equal(extractChangelogSection(changelog, '0.1.1'), '- Older');
  assert.equal(extractChangelogSection(changelog, '0.1.10'), '- Not 0.1.1');
});

test('extractChangelogSection accepts v-prefixed, bracketed and dated headings and CRLF', () => {
  const text = '# Changelog\r\n\r\n## [v2.0.0] - 2026-12-01\r\n\r\n- Big\r\n\r\n## 1.9.0\r\n- Old\r\n';
  assert.equal(extractChangelogSection(text, '2.0.0'), '- Big');
});

test('extractChangelogSection fails when the version is missing or has no notes', () => {
  assert.throws(() => extractChangelogSection(changelog, '0.2.0'), /no "## 0\.2\.0" section/);
  assert.throws(() => extractChangelogSection('## 1.0.0\n\n## 0.9.0\n- x', '1.0.0'), /empty/);
  // A version that is only a prefix of another heading must not match it.
  assert.throws(() => extractChangelogSection('## 0.1.10\n- x', '0.1.1'), /no "## 0\.1\.1" section/);
});

const expected = { publisher: 'amitworx', name: 'bba-localllm-bridge', version: '0.1.2' };
const goodFiles = [
  '[Content_Types].xml',
  'extension.vsixmanifest',
  'extension/package.json',
  'extension/readme.md',
  'extension/changelog.md',
  'extension/LICENSE.txt',
  'extension/images/icon.png',
  'extension/out/extension.js',
  'extension/out/backends/chat.js'
];

test('checkVsixContents accepts a package with the expected identity and runtime files', () => {
  assert.deepEqual(checkVsixContents(goodFiles, { ...expected }, expected), []);
});

test('checkVsixContents reports identity mismatches', () => {
  const problems = checkVsixContents(goodFiles, { publisher: 'someone', name: 'bba-localllm-bridge', version: '0.1.1' }, expected);
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /publisher/);
  assert.match(problems.join('\n'), /version/);
});

test('checkVsixContents reports missing required files', () => {
  const problems = checkVsixContents(goodFiles.filter((f) => f !== 'extension/out/extension.js'), { ...expected }, expected);
  assert.deepEqual(problems, ['VSIX is missing extension/out/extension.js']);
});

test('checkVsixContents rejects sources, tests, docs, CI config, secrets and nested packages', () => {
  const leaked = [
    'extension/src/extension.ts',
    'extension/out/test/release.test.js',
    'extension/out/e2e/runE2E.js',
    'extension/out/release/cli.js',
    'extension/docs/RELEASING.md',
    'extension/.github/workflows/publish.yml',
    'extension/.vscode-test/x',
    'extension/.env',
    'extension/config/.env.local',
    'extension/bba-localllm-bridge-0.1.1.vsix',
    'extension/AGENTS.md',
    'extension/.npmrc'
  ];
  const problems = checkVsixContents([...goodFiles, ...leaked], { ...expected }, expected);
  assert.equal(problems.length, leaked.length);
  for (const file of leaked) {
    assert.ok(problems.some((p) => p.includes(file)), `should flag ${file}`);
  }
});

test('checkVsixContents accepts README and CHANGELOG in either case', () => {
  const upper = goodFiles.map((f) => f.replace('readme.md', 'README.md').replace('changelog.md', 'CHANGELOG.md'));
  assert.deepEqual(checkVsixContents(upper, { ...expected }, expected), []);
});

test('checkVsixContents rejects any file outside the allowlist (seen: build scratch files leaking into the VSIX)', () => {
  const extra = ['extension/gh_out', 'extension/rt/release/release-notes.md', 'extension/out/extension.ts', 'extension/images/screenshot.gif'];
  const problems = checkVsixContents([...goodFiles, ...extra], { ...expected }, expected);
  assert.deepEqual(problems, extra.map((f) => `VSIX must not contain ${f} (unexpected file)`));
});

test('publishedState reads vsce show --json output', () => {
  const show = JSON.stringify({ versions: [{ version: '0.1.0' }, { version: '0.0.3' }], versionsTruncated: false });
  assert.equal(publishedState(show, '0.1.0'), 'published');
  assert.equal(publishedState(show, '0.1.2'), 'not-published');
});

test('publishedState treats a missing extension as not published', () => {
  // `vsce show <unknown id> --json` prints "undefined" and exits 0.
  assert.equal(publishedState('undefined\n', '0.1.2'), 'not-published');
});

test('publishedState is unknown when the version list is truncated', () => {
  const show = JSON.stringify({ versions: [{ version: '0.1.0' }], versionsTruncated: true });
  assert.equal(publishedState(show, '0.0.1'), 'unknown');
  assert.equal(publishedState(show, '0.1.0'), 'published');
});

test('publishedState fails closed on unexpected output', () => {
  assert.throws(() => publishedState('', '0.1.2'), /vsce show/);
  assert.throws(() => publishedState('Error: network', '0.1.2'), /vsce show/);
  assert.throws(() => publishedState('{"name":"x"}', '0.1.2'), /vsce show/);
});
