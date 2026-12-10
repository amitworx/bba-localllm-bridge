// Decides whether a version is already on the VS Code Marketplace, from two independent public
// signals, and fails closed whenever they are missing, malformed or disagree:
//  1. The gallery query API (POST /_apis/public/gallery/extensionquery, filterType 7 = extension
//     name, flags 1 = include versions), which reports an explicit TotalCount.
//  2. The package download for that exact version (GET .../<version>/vspackage): 200 when it exists,
//     404 with typeKey ExtensionAssetNotFoundException when it does not.
// Both were verified against the live Marketplace on 2026-12-10. `vsce show --json` is not used:
// it prints a bare "undefined" for a missing extension, which is not evidence of absence.

export interface ExtensionVersionId {
  publisher: string;
  name: string;
  version: string;
}

export interface PackageProbe {
  status: number;
  body: string;
}

export type PublicationState = 'published' | 'not-published';

function fail(message: string): never {
  throw new Error(`Cannot tell whether the version is on the Marketplace: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when the query proves the version is listed, false when it proves it is not. */
function listedInQuery(response: unknown, id: ExtensionVersionId): boolean {
  if (!isRecord(response) || !Array.isArray(response.results) || response.results.length !== 1) {
    fail('the gallery query response has an unexpected shape');
  }
  const result = response.results[0];
  if (!isRecord(result) || !Array.isArray(result.extensions) || !Array.isArray(result.resultMetadata)) {
    fail('the gallery query result has an unexpected shape');
  }
  const counts = result.resultMetadata
    .filter((m): m is Record<string, unknown> => isRecord(m) && m.metadataType === 'ResultCount')
    .flatMap((m) => (Array.isArray(m.metadataItems) ? m.metadataItems : []))
    .filter((item): item is Record<string, unknown> => isRecord(item) && item.name === 'TotalCount');
  const total = counts.length === 1 ? counts[0].count : undefined;
  if (typeof total !== 'number') {
    fail('the gallery query did not report TotalCount');
  }
  if (total !== result.extensions.length || total > 1) {
    fail(`the gallery query reported TotalCount ${total} with ${result.extensions.length} extensions`);
  }
  if (total === 0) {
    return false;
  }
  const extension = result.extensions[0];
  if (!isRecord(extension)) {
    fail('the gallery query returned an invalid extension');
  }
  const publisher = isRecord(extension.publisher) ? extension.publisher.publisherName : undefined;
  if (typeof publisher !== 'string' || typeof extension.extensionName !== 'string'
    || publisher.toLowerCase() !== id.publisher.toLowerCase()
    || extension.extensionName.toLowerCase() !== id.name.toLowerCase()) {
    fail('the gallery query returned a different extension');
  }
  if (!Array.isArray(extension.versions) || !extension.versions.every((v) => isRecord(v) && typeof v.version === 'string')) {
    fail('the gallery query returned no versions list');
  }
  const listed = extension.versions.some((v) => (v as { version: string }).version === id.version);
  if (!listed && extension.versionsTruncated === true) {
    fail('the versions list is truncated and does not contain the version');
  }
  return listed;
}

/** True when the package is served, false when the Marketplace says the asset does not exist. */
function servedPackage(probe: PackageProbe): boolean {
  if (probe.status === 200) {
    return true;
  }
  if (probe.status === 404) {
    let typeKey: unknown;
    try {
      typeKey = (JSON.parse(probe.body) as { typeKey?: unknown }).typeKey;
    } catch {
      typeKey = undefined;
    }
    if (typeKey === 'ExtensionAssetNotFoundException') {
      return false;
    }
  }
  fail(`the package download returned HTTP ${probe.status}`);
}

export function publicationState(query: unknown, probe: PackageProbe, id: ExtensionVersionId): PublicationState {
  if (typeof query === 'string' || query === undefined) {
    fail('the gallery query response is not JSON');
  }
  const listed = listedInQuery(query, id);
  const served = servedPackage(probe);
  if (listed !== served) {
    fail(`the gallery query (${listed ? 'listed' : 'not listed'}) and the package download (${served ? 'found' : 'not found'}) disagree; retry later`);
  }
  return listed ? 'published' : 'not-published';
}
