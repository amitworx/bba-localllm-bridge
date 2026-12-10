// Command-line wrapper around the release modules for .github/workflows/publish.yml.
// Run after `npm run compile`; every command reads the repository's package.json from the cwd.
//   prepare         --ref <refs/tags/vX.Y.Z> --notes-out <file>
//   check-source    --commit <sha>
//   check-vsix      --files <unzip -Z1 listing> --manifest <extension/package.json>
//   published-state
//   fetch-published --out <file> [--attempts N] [--delay-seconds S]
//   plan-release    --release-dir <dir> --release-exists true|false --published-by-this-run true|false
//                   --checksum-out <file> [--marketplace-file <vsix>] [--artifact-file <vsix>]
//   extract-scripts --workflow <file> --out <dir>
// Results are printed and appended to $GITHUB_OUTPUT when set. Nothing here reads credentials;
// the Marketplace calls are anonymous public endpoints.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertTagMatchesVersion, checkVsixContents, extractChangelogSection } from './releaseCheck';
import { publicationState } from './publication';
import { planGitHubRelease } from './releasePlan';
import { checkReleaseSource } from './releaseSource';
import { extractRunScripts } from './workflowScripts';

const GALLERY = 'https://marketplace.visualstudio.com/_apis/public/gallery';
const API_ACCEPT = 'application/json;api-version=7.2-preview.1';

function arg(args: string[], name: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

function optionalArg(args: string[], name: string): string | undefined {
  return args.includes(name) ? arg(args, name) : undefined;
}

function flag(args: string[], name: string): boolean {
  const value = arg(args, name);
  if (value !== 'true' && value !== 'false') {
    throw new Error(`${name} must be true or false`);
  }
  return value === 'true';
}

function output(values: Record<string, string>): void {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  lines.forEach((line) => console.log(line));
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  }
}

interface Pkg { publisher: string; name: string; version: string }
const readPackage = (path: string): Pkg => JSON.parse(readFileSync(path, 'utf8'));
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const sha256IfPresent = (path: string | undefined) => (path && existsSync(path) ? sha256(path) : undefined);
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).split('\n').map((l) => l.trim()).filter(Boolean);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function packageUrl(pkg: Pkg): string {
  return `${GALLERY}/publishers/${encodeURIComponent(pkg.publisher)}/vsextensions/${encodeURIComponent(pkg.name)}/${encodeURIComponent(pkg.version)}/vspackage`;
}

async function marketplaceState(pkg: Pkg): Promise<string> {
  const query = await fetch(`${GALLERY}/extensionquery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: API_ACCEPT },
    body: JSON.stringify({ filters: [{ criteria: [{ filterType: 7, value: `${pkg.publisher}.${pkg.name}` }], pageNumber: 1, pageSize: 1 }], flags: 1 }),
    signal: AbortSignal.timeout(30_000)
  });
  if (query.status !== 200) {
    throw new Error(`Cannot tell whether the version is on the Marketplace: the gallery query returned HTTP ${query.status}`);
  }
  const queryJson: unknown = await query.json();
  const probe = await fetch(packageUrl(pkg), { method: 'GET', headers: { Accept: API_ACCEPT }, signal: AbortSignal.timeout(60_000) });
  const body = probe.status === 200 ? '' : await probe.text();
  if (probe.status === 200) {
    await probe.body?.cancel();
  }
  return publicationState(queryJson, { status: probe.status, body }, pkg);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  const pkg = readPackage('package.json');
  switch (command) {
    case 'prepare': {
      const version = assertTagMatchesVersion(arg(args, '--ref'), pkg.version);
      const notes = extractChangelogSection(readFileSync('CHANGELOG.md', 'utf8'), version);
      writeFileSync(arg(args, '--notes-out'), notes + '\n');
      output({ version, tag: `v${version}`, vsix: `${pkg.name}-${version}.vsix`, extension_id: `${pkg.publisher}.${pkg.name}` });
      return;
    }
    case 'check-source': {
      const commit = git('rev-parse', '--verify', `${arg(args, '--commit')}^{commit}`)[0];
      const branches = git('for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin/main', 'refs/remotes/origin/release/')
        .filter((b) => b === 'main' || /^release\/\d+\.\d+$/.test(b));
      const histories = branches.map((branch) => ({ branch, firstParent: git('rev-list', '--first-parent', `refs/remotes/origin/${branch}`) }));
      const tags = git('tag', '--list', 'v*');
      const { line } = checkReleaseSource(pkg.version, commit, histories, tags);
      console.log(`Release source OK: ${commit} is on the first-parent history of ${line}`);
      output({ line });
      return;
    }
    case 'check-vsix': {
      const files = readFileSync(arg(args, '--files'), 'utf8').split(/\r?\n/).filter(Boolean);
      const manifest = readPackage(arg(args, '--manifest'));
      const problems = checkVsixContents(files, manifest, pkg);
      if (problems.length) {
        throw new Error(`VSIX validation failed:\n- ${problems.join('\n- ')}`);
      }
      console.log(`VSIX OK: ${files.length} entries, ${manifest.publisher}.${manifest.name}@${manifest.version}`);
      return;
    }
    case 'published-state': {
      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          output({ published_state: await marketplaceState(pkg) });
          return;
        } catch (error) {
          lastError = error;
          console.log(`Attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`);
          await sleep(10_000);
        }
      }
      throw lastError;
    }
    case 'fetch-published': {
      // The Marketplace can take a few minutes to serve a newly published version.
      const out = arg(args, '--out');
      const attempts = Number(optionalArg(args, '--attempts') ?? '10');
      const delay = Number(optionalArg(args, '--delay-seconds') ?? '30') * 1000;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const response = await fetch(packageUrl(pkg), { headers: { Accept: API_ACCEPT }, signal: AbortSignal.timeout(60_000) });
          if (response.status === 200) {
            writeFileSync(out, Buffer.from(await response.arrayBuffer()));
            console.log(`Downloaded the published VSIX: ${sha256(out)}`);
            return;
          }
          console.log(`Attempt ${attempt}: HTTP ${response.status}`);
        } catch (error) {
          console.log(`Attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (attempt < attempts) {
          await sleep(delay);
        }
      }
      console.log(`::warning::The published VSIX for ${pkg.version} could not be downloaded from the Marketplace.`);
      return;
    }
    case 'plan-release': {
      const vsixName = `${pkg.name}-${pkg.version}.vsix`;
      const releaseDir = arg(args, '--release-dir');
      const plan = planGitHubRelease({
        vsixName,
        marketplaceSha256: sha256IfPresent(optionalArg(args, '--marketplace-file')),
        artifactSha256: sha256IfPresent(optionalArg(args, '--artifact-file')),
        publishedByThisRun: flag(args, '--published-by-this-run'),
        release: flag(args, '--release-exists') ? {
          vsixSha256: sha256IfPresent(join(releaseDir, vsixName)),
          checksumContent: existsSync(join(releaseDir, `${vsixName}.sha256`)) ? readFileSync(join(releaseDir, `${vsixName}.sha256`), 'utf8') : undefined
        } : undefined
      });
      if (plan.action === 'fail') {
        throw new Error(plan.reasons.join('\n'));
      }
      plan.notices.forEach((notice) => console.log(`::notice::${notice}`));
      if (plan.action !== 'none') {
        writeFileSync(arg(args, '--checksum-out'), plan.checksum);
      }
      output({
        action: plan.action,
        upload_vsix: String(plan.action === 'upload' && plan.files.includes('vsix')),
        upload_checksum: String(plan.action === 'upload' && plan.files.includes('checksum'))
      });
      return;
    }
    case 'extract-scripts': {
      const out = arg(args, '--out');
      mkdirSync(out, { recursive: true });
      extractRunScripts(readFileSync(arg(args, '--workflow'), 'utf8')).forEach(({ job, name, script }, index) => {
        const file = join(out, `${String(index + 1).padStart(2, '0')}-${job}-${name.replace(/[^\w]+/g, '-').toLowerCase()}.sh`);
        // GitHub runs `shell: bash` steps as `bash --noprofile --norc -eo pipefail {0}`.
        writeFileSync(file, `#!/usr/bin/env bash\n# ${job}: ${name}\nset -eo pipefail\n${script}`);
        console.log(file);
      });
      return;
    }
    default:
      throw new Error(`Unknown command ${JSON.stringify(command)}`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`::error::${error instanceof Error ? error.message.replace(/\n/g, '%0A') : String(error)}`);
  process.exitCode = 1;
});
