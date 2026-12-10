// Release checks used by .github/workflows/publish.yml. Pure functions, no I/O,
// so every rule that gates a Marketplace publish is covered by unit tests.

const STABLE_TAG = /^(?:refs\/tags\/)?v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Returns the version from a `vX.Y.Z` tag or `refs/tags/vX.Y.Z` ref; throws for anything else. */
export function parseReleaseTag(refOrTag: string): string {
  const match = STABLE_TAG.exec(refOrTag);
  if (!match) {
    throw new Error(`${JSON.stringify(refOrTag)} is not a stable release tag (expected vMAJOR.MINOR.PATCH, no pre-release or build suffix)`);
  }
  return `${match[1]}.${match[2]}.${match[3]}`;
}

/** The tag must name exactly the version in package.json. Returns that version. */
export function assertTagMatchesVersion(refOrTag: string, packageVersion: string): string {
  const version = parseReleaseTag(refOrTag);
  if (!STABLE_VERSION.test(packageVersion)) {
    throw new Error(`package.json version ${JSON.stringify(packageVersion)} is not a stable MAJOR.MINOR.PATCH version`);
  }
  if (version !== packageVersion) {
    throw new Error(`Tag version ${version} does not match package.json version ${packageVersion}`);
  }
  return version;
}

/**
 * Returns the notes under the `## <version>` heading of CHANGELOG.md, up to the next `## ` heading.
 * Accepts `## 1.2.3`, `## v1.2.3`, `## [1.2.3]` and a trailing date such as `## 1.2.3 - 2026-12-01`.
 */
export function extractChangelogSection(changelog: string, version: string): string {
  const lines = changelog.replace(/\r\n?/g, '\n').split('\n');
  const escaped = version.replace(/\./g, '\\.');
  const heading = new RegExp(`^##\\s+\\[?v?${escaped}\\]?(?:\\s.*)?$`);
  const start = lines.findIndex((line) => heading.test(line.trimEnd()));
  if (start < 0) {
    throw new Error(`CHANGELOG.md has no "## ${version}" section`);
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end).join('\n').trim();
  if (!body) {
    throw new Error(`CHANGELOG.md section for ${version} is empty`);
  }
  return body;
}

export interface ExtensionIdentity {
  publisher: string;
  name: string;
  version: string;
}

// Files vsce adds itself, then files the extension needs at runtime. Anything else is rejected,
// so build scratch files, sources, tests, docs or secrets can never reach the Marketplace.
const REQUIRED_FILES = [
  'extension.vsixmanifest',
  '[Content_Types].xml',
  'extension/package.json',
  'extension/readme.md',
  'extension/changelog.md',
  'extension/license.txt',
  'extension/out/extension.js'
];
const ALLOWED = [
  /^extension\.vsixmanifest$/,
  /^\[Content_Types\]\.xml$/,
  /^extension\/(package\.json|readme\.md|changelog\.md|license(\.txt)?)$/i,
  /^extension\/images\/icon\.png$/,
  /^extension\/out\/(?!test\/|e2e\/|release\/)[\w./-]+\.js(\.map)?$/
];

const FORBIDDEN_PREFIXES = [
  'src/', 'out/test/', 'out/e2e/', 'out/release/', 'docs/', '.github/', '.vscode/', '.vscode-test/'
];
const FORBIDDEN_TOP_LEVEL = ['AGENTS.md', 'ARCHITECTURE.md', 'PROJECT.md', 'ROADMAP.md'];

function forbiddenReason(file: string): string | undefined {
  if (ALLOWED.some((pattern) => pattern.test(file))) {
    return undefined;
  }
  const rel = file.startsWith('extension/') ? file.slice('extension/'.length) : file;
  const base = rel.split('/').pop() ?? rel;
  if (FORBIDDEN_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    return 'development file';
  }
  if (FORBIDDEN_TOP_LEVEL.includes(rel)) {
    return 'developer doc';
  }
  if (base === '.env' || base.startsWith('.env.') || base === '.npmrc') {
    return 'possible secret';
  }
  if (base.endsWith('.vsix')) {
    return 'nested package';
  }
  return 'unexpected file';
}

/**
 * Checks a VSIX file listing (`unzip -Z1`) and its embedded extension/package.json against the
 * identity being released. Returns a list of problems; empty means the package is publishable.
 * vsce stores README/CHANGELOG/LICENSE in lower case, so names are compared case-insensitively.
 */
export function checkVsixContents(files: readonly string[], manifest: Partial<ExtensionIdentity>, expected: ExtensionIdentity): string[] {
  const problems: string[] = [];
  for (const key of ['publisher', 'name', 'version'] as const) {
    if (manifest[key] !== expected[key]) {
      problems.push(`VSIX ${key} is ${JSON.stringify(manifest[key])}, expected ${JSON.stringify(expected[key])}`);
    }
  }
  const present = new Set(files.map((file) => file.toLowerCase()));
  for (const file of REQUIRED_FILES) {
    if (!present.has(file.toLowerCase()) && !(file === 'extension/license.txt' && present.has('extension/license'))) {
      problems.push(`VSIX is missing ${file}`);
    }
  }
  for (const file of files) {
    const reason = forbiddenReason(file);
    if (reason) {
      problems.push(`VSIX must not contain ${file} (${reason})`);
    }
  }
  return problems;
}

export type PublishedState = 'published' | 'not-published' | 'unknown';

/**
 * Interprets `vsce show <publisher.name> --json` output. `unknown` means the Marketplace truncated
 * the version list, so absence cannot be proven; the publish step then relies on the Marketplace
 * rejecting a duplicate version. Unexpected output throws so the workflow fails closed.
 */
export function publishedState(showOutput: string, version: string): PublishedState {
  const text = showOutput.trim();
  if (text === 'undefined') {
    return 'not-published';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Could not parse `vsce show --json` output');
  }
  const versions = (parsed as { versions?: unknown })?.versions;
  if (!Array.isArray(versions)) {
    throw new Error('`vsce show --json` output has no versions list');
  }
  if (versions.some((v) => (v as { version?: unknown })?.version === version)) {
    return 'published';
  }
  return (parsed as { versionsTruncated?: unknown }).versionsTruncated === true ? 'unknown' : 'not-published';
}
