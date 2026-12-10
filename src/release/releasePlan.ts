// Decides what the GitHub release job may do. The VSIX attached to a release is always the file
// downloaded from the Marketplace for that version, which is the published file byte for byte
// (verified live on 2026-12-10 for 0.0.3 and 0.1.0). The run's own artifact is only a cross-check.
// A rebuilt, mismatched or unverifiable file is never attached, and existing assets are never
// overwritten: any inconsistency fails the job for a person to resolve (docs/RELEASING.md).

export interface ExistingRelease {
  /** SHA-256 of the release's VSIX asset, or undefined when the release has no such asset. */
  vsixSha256?: string;
  /** Contents of the release's `<vsix>.sha256` asset, or undefined when it has none. */
  checksumContent?: string;
}

export interface ReleaseFacts {
  vsixName: string;
  /** SHA-256 of the VSIX downloaded from the Marketplace; undefined when it could not be downloaded. */
  marketplaceSha256?: string;
  /** SHA-256 of this run's validated artifact; undefined when the artifact is unavailable. */
  artifactSha256?: string;
  /** True when this workflow run's publish job uploaded the version. */
  publishedByThisRun: boolean;
  /** The existing GitHub release for the tag, or undefined when there is none. */
  release?: ExistingRelease;
}

export type ReleasePlan =
  | { action: 'create'; checksum: string; notices: string[] }
  | { action: 'upload'; files: Array<'vsix' | 'checksum'>; checksum: string; notices: string[] }
  | { action: 'none'; notices: string[] }
  | { action: 'fail'; reasons: string[] };

/** Parses a one-entry `sha256sum` file (`<hex>  <name>` or `<hex> *<name>`). */
export function parseChecksumFile(content: string): { sha256: string; name: string } | undefined {
  const text = content.endsWith('\n') ? content.slice(0, -1) : content;
  const match = /^([0-9a-f]{64}) [ *]([^\r\n]+)$/.exec(text);
  return match ? { sha256: match[1], name: match[2] } : undefined;
}

export function planGitHubRelease(facts: ReleaseFacts): ReleasePlan {
  const { vsixName, marketplaceSha256: published, artifactSha256: artifact, publishedByThisRun, release } = facts;
  if (!published) {
    return { action: 'fail', reasons: [`The published ${vsixName} could not be downloaded from the Marketplace, so there is no verified file to attach. Re-run this job later.`] };
  }
  const notices: string[] = [];
  if (artifact === undefined) {
    notices.push('This run\'s artifact is not available; attaching the VSIX downloaded from the Marketplace.');
  } else if (artifact !== published) {
    if (publishedByThisRun) {
      return { action: 'fail', reasons: [`This run published a VSIX with SHA-256 ${artifact}, but the Marketplace serves ${published}. Investigate before releasing.`] };
    }
    notices.push(`This run's rebuilt VSIX (${artifact}) differs from the published VSIX (${published}); it is not used. Attaching the VSIX downloaded from the Marketplace.`);
  }
  const checksum = `${published}  ${vsixName}\n`;
  if (!release) {
    return { action: 'create', checksum, notices };
  }
  const reasons: string[] = [];
  if (release.vsixSha256 !== undefined && release.vsixSha256 !== published) {
    reasons.push(`The existing release asset ${vsixName} (${release.vsixSha256}) does not match the published VSIX (${published}).`);
  }
  if (release.checksumContent !== undefined) {
    const parsed = parseChecksumFile(release.checksumContent);
    if (!parsed || parsed.name !== vsixName || parsed.sha256 !== published) {
      reasons.push(`The existing release asset ${vsixName}.sha256 is not a complete checksum of the published VSIX.`);
    }
  }
  if (reasons.length) {
    return { action: 'fail', reasons: [...reasons, 'Existing assets are never overwritten automatically. See docs/RELEASING.md, Recovery.'] };
  }
  const files: Array<'vsix' | 'checksum'> = [];
  if (release.vsixSha256 === undefined) {
    files.push('vsix');
  }
  if (release.checksumContent === undefined) {
    files.push('checksum');
  }
  return files.length ? { action: 'upload', files, checksum, notices } : { action: 'none', notices };
}
