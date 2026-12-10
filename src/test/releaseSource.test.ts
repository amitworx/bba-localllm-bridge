import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkReleaseSource } from '../release/releaseSource';

// Release policy: a release tag must point at a commit on the first-parent history of `main`
// (what was merged or committed to main itself, not a commit inside a merged feature branch),
// or of `release/MAJOR.MINOR` for maintenance releases of that line. Versions only move forward.
const main = { branch: 'main', firstParent: ['m3', 'm2', 'm1'] };
const maint = { branch: 'release/0.1', firstParent: ['r2', 'r1', 'm1'] };
const other = { branch: 'feature/x', firstParent: ['f1', 'm2', 'm1'] };

test('accepts the head of main and older first-parent commits of main', () => {
  assert.deepEqual(checkReleaseSource('0.2.0', 'm3', [main], ['v0.1.2']), { line: 'main' });
  assert.deepEqual(checkReleaseSource('0.2.0', 'm2', [main], []), { line: 'main' });
});

test('rejects a commit that is only reachable through a merged feature branch (not first-parent)', () => {
  assert.throws(() => checkReleaseSource('0.2.0', 'f-inner', [main, other], []), /first-parent history of main or release\/0\.2/);
});

test('rejects a commit that is only on another branch', () => {
  assert.throws(() => checkReleaseSource('0.2.0', 'f1', [main, other], []), /first-parent history/);
});

test('accepts a maintenance release from the matching release/MAJOR.MINOR branch', () => {
  assert.deepEqual(checkReleaseSource('0.1.3', 'r2', [main, maint], ['v0.1.2', 'v0.2.0']), { line: 'release/0.1' });
});

test('rejects a maintenance release from a release branch of another line', () => {
  assert.throws(() => checkReleaseSource('0.2.1', 'r2', [main, maint], ['v0.2.0']), /release\/0\.2/);
});

test('versions released from main must be greater than every existing release tag', () => {
  assert.throws(() => checkReleaseSource('0.1.3', 'm3', [main], ['v0.2.0', 'v0.1.2']), /greater than v0\.2\.0/);
  assert.throws(() => checkReleaseSource('0.1.2', 'm3', [main], ['v0.1.2', 'v0.1.10']), /greater than v0\.1\.10/);
});

test('maintenance versions must be greater than existing tags of the same line only', () => {
  assert.throws(() => checkReleaseSource('0.1.2', 'r2', [maint], ['v0.1.3', 'v0.2.0']), /greater than v0\.1\.3/);
});

test('the tag being released and non-release tags are ignored when ordering', () => {
  assert.deepEqual(checkReleaseSource('0.1.2', 'm3', [main], ['v0.1.2', 'v0.1.1', 'v1.0.0-beta', 'nightly']), { line: 'main' });
});

test('prefers main when the commit is on both main and a release branch', () => {
  assert.deepEqual(checkReleaseSource('0.1.3', 'm1', [main, maint], []), { line: 'main' });
});
