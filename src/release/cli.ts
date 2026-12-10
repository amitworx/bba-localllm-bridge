// Command-line wrapper around releaseCheck.ts for .github/workflows/publish.yml.
// Usage (after `npm run compile`):
//   node out/release/cli.js prepare --ref <refs/tags/vX.Y.Z> --notes-out <file>
//   node out/release/cli.js check-vsix --files <unzip -Z1 listing> --manifest <extension/package.json>
//   node out/release/cli.js published-state --show <vsce show --json output> --version <X.Y.Z>
// Values are also appended to $GITHUB_OUTPUT when it is set. Nothing here reads credentials.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import {
  assertTagMatchesVersion,
  checkVsixContents,
  extractChangelogSection,
  publishedState
} from './releaseCheck';

function arg(args: string[], name: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

function output(values: Record<string, string>): void {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  for (const line of lines) {
    console.log(line);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  }
}

function readPackage(path: string): { publisher: string; name: string; version: string } {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function main(argv: string[]): void {
  const [command, ...args] = argv;
  switch (command) {
    case 'prepare': {
      const pkg = readPackage('package.json');
      const version = assertTagMatchesVersion(arg(args, '--ref'), pkg.version);
      const notes = extractChangelogSection(readFileSync('CHANGELOG.md', 'utf8'), version);
      writeFileSync(arg(args, '--notes-out'), notes + '\n');
      output({ version, tag: `v${version}`, vsix: `${pkg.name}-${version}.vsix`, extension_id: `${pkg.publisher}.${pkg.name}` });
      return;
    }
    case 'check-vsix': {
      const pkg = readPackage('package.json');
      const files = readFileSync(arg(args, '--files'), 'utf8').split(/\r?\n/).filter(Boolean);
      const manifest = readPackage(arg(args, '--manifest'));
      const problems = checkVsixContents(files, manifest, { publisher: pkg.publisher, name: pkg.name, version: pkg.version });
      if (problems.length) {
        throw new Error(`VSIX validation failed:\n- ${problems.join('\n- ')}`);
      }
      console.log(`VSIX OK: ${files.length} entries, ${manifest.publisher}.${manifest.name}@${manifest.version}`);
      return;
    }
    case 'published-state': {
      const state = publishedState(readFileSync(arg(args, '--show'), 'utf8'), arg(args, '--version'));
      output({ state });
      return;
    }
    default:
      throw new Error(`Unknown command ${JSON.stringify(command)}`);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`::error::${error instanceof Error ? error.message.replace(/\n/g, '%0A') : String(error)}`);
  process.exitCode = 1;
}
