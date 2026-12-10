// Release-source policy. A release tag must point at a commit on the first-parent history of an
// approved branch: `main`, or `release/MAJOR.MINOR` for a maintenance release of that line.
// First-parent history is what was merged or committed to the branch itself, so a commit that only
// exists inside a merged feature branch cannot be released. Versions only move forward: a release
// from main must be newer than every existing release tag, and a maintenance release newer than
// every existing tag of its MAJOR.MINOR line.

export interface BranchHistory {
  branch: string;
  /** `git rev-list --first-parent <branch>` output. */
  firstParent: readonly string[];
}

type Version = [number, number, number];

function parseStable(text: string): Version | undefined {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function checkReleaseSource(version: string, commit: string, histories: readonly BranchHistory[], existingTags: readonly string[]): { line: string } {
  const target = parseStable(version);
  if (!target) {
    throw new Error(`${version} is not a stable version`);
  }
  const maintenance = `release/${target[0]}.${target[1]}`;
  const line = ['main', maintenance].find((branch) =>
    histories.some((h) => h.branch === branch && h.firstParent.includes(commit)));
  if (!line) {
    throw new Error(`Commit ${commit} is not on the first-parent history of main or ${maintenance}. Tag a commit that was merged or committed to one of those branches.`);
  }
  const others = existingTags
    .map((tag) => ({ tag, v: parseStable(tag) }))
    .filter((t): t is { tag: string; v: Version } => t.v !== undefined && compare(t.v, target) !== 0)
    .filter((t) => line === 'main' || (t.v[0] === target[0] && t.v[1] === target[1]));
  const newest = others.sort((a, b) => compare(b.v, a.v))[0];
  if (newest && compare(newest.v, target) > 0) {
    throw new Error(`Version ${version} from ${line} must be greater than ${newest.tag}.`);
  }
  return { line };
}
