import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planGitHubRelease, parseChecksumFile, ReleaseFacts } from '../release/releasePlan';

// The VSIX attached to the GitHub release is always the file downloaded from the Marketplace for
// this version (verified live: the Marketplace serves the uploaded VSIX byte for byte). The run's
// own artifact is only a cross-check, so a rebuilt or unverified file can never be attached.
const NAME = 'bba-localllm-bridge-0.1.2.vsix';
const PUBLISHED = 'a'.repeat(64);
const REBUILT = 'b'.repeat(64);
const LINE = `${PUBLISHED}  ${NAME}\n`;

function facts(overrides: Partial<ReleaseFacts>): ReleaseFacts {
  return { vsixName: NAME, marketplaceSha256: PUBLISHED, artifactSha256: PUBLISHED, publishedByThisRun: true, release: undefined, ...overrides };
}

test('publish succeeded, no release yet: create it from the Marketplace copy', () => {
  assert.deepEqual(planGitHubRelease(facts({})), { action: 'create', checksum: LINE, notices: [] });
});

test('Marketplace publication succeeded but the release step failed, then only that job is re-run: create the release', () => {
  // "Re-run failed jobs" keeps publish = success and the original artifact; the release does not exist.
  assert.equal(planGitHubRelease(facts({ publishedByThisRun: true, release: undefined })).action, 'create');
});

test('re-run after the release was created but the checksum upload failed: upload only the checksum', () => {
  const plan = planGitHubRelease(facts({ release: { vsixSha256: PUBLISHED, checksumContent: undefined } }));
  assert.deepEqual(plan, { action: 'upload', files: ['checksum'], checksum: LINE, notices: [] });
});

test('re-run after the release was created without the VSIX: upload the Marketplace copy', () => {
  const plan = planGitHubRelease(facts({ release: { vsixSha256: undefined, checksumContent: LINE } }));
  assert.deepEqual(plan, { action: 'upload', files: ['vsix'], checksum: LINE, notices: [] });
});

test('the original artifact is unavailable: the Marketplace copy is still attached, with a notice', () => {
  const plan = planGitHubRelease(facts({ artifactSha256: undefined, publishedByThisRun: false }));
  assert.equal(plan.action, 'create');
  assert.match((plan as { notices: string[] }).notices.join('\n'), /artifact is not available/);
});

test('a full re-run built a different VSIX: it is never attached; the Marketplace copy is', () => {
  const plan = planGitHubRelease(facts({ artifactSha256: REBUILT, publishedByThisRun: false }));
  assert.equal(plan.action, 'create');
  assert.equal((plan as { checksum: string }).checksum, LINE);
  assert.match((plan as { notices: string[] }).notices.join('\n'), /differs from the published VSIX/);
});

test('this run published, but the Marketplace serves different bytes: fail', () => {
  const plan = planGitHubRelease(facts({ artifactSha256: REBUILT, publishedByThisRun: true }));
  assert.equal(plan.action, 'fail');
  assert.match((plan as { reasons: string[] }).reasons.join('\n'), /Marketplace serves/);
});

test('the Marketplace copy cannot be downloaded: fail and never fall back to the artifact', () => {
  for (const publishedByThisRun of [true, false]) {
    const plan = planGitHubRelease(facts({ marketplaceSha256: undefined, publishedByThisRun }));
    assert.equal(plan.action, 'fail');
    assert.match((plan as { reasons: string[] }).reasons.join('\n'), /could not be downloaded/);
  }
});

test('an existing release with a mismatched VSIX: fail without touching it', () => {
  const plan = planGitHubRelease(facts({ release: { vsixSha256: REBUILT, checksumContent: LINE } }));
  assert.equal(plan.action, 'fail');
  assert.match((plan as { reasons: string[] }).reasons.join('\n'), /does not match the published VSIX/);
});

test('an existing release with an incomplete or wrong checksum file: fail without touching it', () => {
  for (const checksumContent of [
    '',
    PUBLISHED,
    `${PUBLISHED.slice(0, 40)}  ${NAME}\n`,
    `${REBUILT}  ${NAME}\n`,
    `${PUBLISHED}  other.vsix\n`,
    `${PUBLISHED}  ${NAME}\n${PUBLISHED}  ${NAME}\n`
  ]) {
    const plan = planGitHubRelease(facts({ release: { vsixSha256: PUBLISHED, checksumContent } }));
    assert.equal(plan.action, 'fail', JSON.stringify(checksumContent));
    assert.match((plan as { reasons: string[] }).reasons.join('\n'), /checksum/);
  }
});

test('an existing, complete and matching release: nothing to do', () => {
  const plan = planGitHubRelease(facts({ publishedByThisRun: false, artifactSha256: REBUILT, release: { vsixSha256: PUBLISHED, checksumContent: LINE } }));
  assert.equal(plan.action, 'none');
});

test('parseChecksumFile accepts sha256sum text and binary mode, one entry only', () => {
  assert.deepEqual(parseChecksumFile(`${PUBLISHED}  ${NAME}\n`), { sha256: PUBLISHED, name: NAME });
  assert.deepEqual(parseChecksumFile(`${PUBLISHED} *${NAME}`), { sha256: PUBLISHED, name: NAME });
  assert.equal(parseChecksumFile(`${PUBLISHED.toUpperCase()}  ${NAME}`), undefined);
  assert.equal(parseChecksumFile(`${PUBLISHED}  ${NAME}\nextra`), undefined);
  assert.equal(parseChecksumFile(''), undefined);
});
