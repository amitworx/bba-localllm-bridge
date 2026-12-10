import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicationState } from '../release/publication';

// Shapes captured from the live Marketplace on 2026-12-10:
// POST https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery (filterType 7, flags 1)
// GET  .../publishers/<p>/vsextensions/<n>/<v>/vspackage
const id = { publisher: 'amitworx', name: 'bba-localllm-bridge', version: '0.1.2' };

function query(versions: string[] | undefined, extra: Record<string, unknown> = {}) {
  const extensions = versions === undefined ? [] : [{
    publisher: { publisherName: 'amitworx' },
    extensionName: 'bba-localllm-bridge',
    versions: versions.map((version) => ({ version })),
    ...extra
  }];
  return {
    results: [{
      extensions,
      pagingToken: null,
      resultMetadata: [{ metadataType: 'ResultCount', metadataItems: [{ name: 'TotalCount', count: extensions.length }] }]
    }]
  };
}
const served = { status: 200, body: '' };
const assetNotFound = {
  status: 404,
  body: JSON.stringify({ message: 'Resource not found', typeKey: 'ExtensionAssetNotFoundException' })
};

test('published: the version is listed and its package is served', () => {
  assert.equal(publicationState(query(['0.1.2', '0.1.0']), served, id), 'published');
});

test('not published: the extension is listed without this version and the package is not found', () => {
  assert.equal(publicationState(query(['0.1.0', '0.0.3']), assetNotFound, id), 'not-published');
});

test('not published: the query explicitly reports zero matching extensions (first release)', () => {
  assert.equal(publicationState(query(undefined), assetNotFound, id), 'not-published');
});

test('publisher and extension names are compared case-insensitively', () => {
  const q = query(['0.1.2']);
  (q.results[0].extensions[0] as { extensionName: string }).extensionName = 'BBA-LocalLLM-Bridge';
  assert.equal(publicationState(q, served, id), 'published');
});

test('fails closed when the query and the package download disagree', () => {
  assert.throws(() => publicationState(query(['0.1.0']), served, id), /disagree/);
  assert.throws(() => publicationState(query(['0.1.2']), assetNotFound, id), /disagree/);
});

test('fails closed on a bare "undefined" or other non-JSON query response', () => {
  assert.throws(() => publicationState('undefined', assetNotFound, id), /query/i);
  assert.throws(() => publicationState(undefined, assetNotFound, id), /query/i);
  assert.throws(() => publicationState('', assetNotFound, id), /query/i);
});

test('fails closed when the query response is missing the result count or has an unexpected shape', () => {
  const noCount = query(['0.1.0']);
  noCount.results[0].resultMetadata = [];
  assert.throws(() => publicationState(noCount, assetNotFound, id), /TotalCount/);
  assert.throws(() => publicationState({ results: [] }, assetNotFound, id), /query/i);
  assert.throws(() => publicationState({ results: [{ extensions: 'x', resultMetadata: [] }] }, assetNotFound, id), /query/i);
  const noVersions = query(['0.1.0']);
  delete (noVersions.results[0].extensions[0] as { versions?: unknown }).versions;
  assert.throws(() => publicationState(noVersions, assetNotFound, id), /versions/);
});

test('fails closed when the count and the extension list disagree', () => {
  const q = query(undefined);
  q.results[0].resultMetadata[0].metadataItems[0].count = 1;
  assert.throws(() => publicationState(q, assetNotFound, id), /TotalCount/);
});

test('fails closed when the query returns a different extension', () => {
  const q = query(['0.1.2']);
  (q.results[0].extensions[0] as { extensionName: string }).extensionName = 'other';
  assert.throws(() => publicationState(q, served, id), /different extension/);
});

test('a truncated version list is only trusted when it contains the version', () => {
  assert.equal(publicationState(query(['0.1.2'], { versionsTruncated: true }), served, id), 'published');
  assert.throws(() => publicationState(query(['0.1.0'], { versionsTruncated: true }), assetNotFound, id), /truncated/);
});

test('fails closed on any other package response (errors, throttling, a 404 that is not "asset not found")', () => {
  for (const probe of [
    { status: 500, body: '' },
    { status: 429, body: '' },
    { status: 403, body: '' },
    { status: 404, body: '' },
    { status: 404, body: '<html>Not Found</html>' },
    { status: 404, body: JSON.stringify({ typeKey: 'ExtensionDoesNotExistException' }) }
  ]) {
    assert.throws(() => publicationState(query(['0.1.0']), probe, id), /package/, `status ${probe.status} ${probe.body}`);
  }
});
