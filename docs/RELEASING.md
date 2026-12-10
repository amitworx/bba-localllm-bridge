# Releasing

Releases are published by [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) when a version tag is pushed. It authenticates to the VS Code Marketplace with **OIDC Trusted Publishing**: GitHub issues a short-lived identity token to the publish job, the Marketplace exchanges it for a credential that lasts about 15 minutes, and nothing long-lived is stored anywhere. There is no PAT, no `VSCE_PAT` secret and no fallback credential.

Branch pushes and pull requests never run the workflow.

## How the workflow works

The workflow has three jobs. A run is serialised with every other run (`concurrency: marketplace-publish`, never cancelled).

1. **Verify and package** (`contents: read`):
   - Checks out the tag with full history.
   - Checks that the tag resolves to the run's commit and that the commit is contained in `main`.
   - Runs `npm ci` and `npm run check` (compile, lint, unit tests).
   - Validates the tag (`src/release`, unit-tested):
     - The tag must be exactly `vMAJOR.MINOR.PATCH`. Pre-release and build suffixes, leading zeros and anything else are rejected.
     - The tag must equal `package.json` `version`.
     - `CHANGELOG.md` must have a non-empty `## X.Y.Z` section, which becomes the release notes.
   - Packages the VSIX and records its SHA-256.
   - Validates the VSIX:
     - The publisher, name and version inside it must match `package.json`.
     - The file list must match an allowlist: manifest, readme, changelog, license, icon and `out/**/*.js`. Sources, tests, release tooling, docs, CI config, `.env`/`.npmrc` and nested VSIX files fail the release.
   - Checks whether the Marketplace already lists this version (`vsce show --json`, anonymous).
   - Uploads the VSIX, its `.sha256` and the notes as the run artifact `release-X.Y.Z` (kept 90 days).
2. **Publish to the VS Code Marketplace** (`environment: marketplace`, `contents: read`, `id-token: write`):
   - Skipped when the version is already published, so a re-run never republishes.
   - Installs dependencies with `npm ci --ignore-scripts`, so no install script runs in the job that can mint a token.
   - Downloads the artifact and verifies its SHA-256 against the verify job.
   - Runs `npx vsce publish --oidc --packagePath <vsix>`. With `--oidc`, vsce 4.x ignores `--pat`/`VSCE_PAT`, refuses to combine them and fails if GitHub did not issue a token.
3. **Create the GitHub release** (`contents: write`):
   - Runs only after a successful publish, or when publish was skipped because the version was already on the Marketplace.
   - Verifies the SHA-256 again.
   - Creates release `vX.Y.Z` for the existing tag (`--verify-tag`) with the same VSIX, its `.sha256` and the changelog section as notes.
   - If the release already has the VSIX, it is left unchanged.

Every third-party action is pinned to a full commit SHA, with the release version in a comment:

| Action | Version |
| --- | --- |
| `actions/checkout` | v7.0.1 |
| `actions/setup-node` | v7.2.0 |
| `actions/upload-artifact` | v7.0.2 |
| `actions/download-artifact` | v8.0.2 |

To update an action, resolve the new tag to its commit (`gh api repos/actions/checkout/commits/v7.0.2 --jq .sha`), check that the commit is verified, and replace both the SHA and the comment. The release pipeline uses Node 24 (active LTS); vsce 4.x needs Node 22 or later.

## One-time setup (repository settings)

These are configured in GitHub and on the Marketplace, not in code. Check each one before the first tagged release.

1. **Marketplace trust policy**, already configured for publisher `amitworx`. It must match all of the following:
   - Provider GitHub Actions.
   - Repository `amitworx/bba-localllm-bridge`.
   - Workflow file `publish.yml`.
   - Environment `marketplace`.

   Renaming the workflow file or the environment breaks publishing until the policy is changed.
2. **Environment `marketplace`** (Settings > Environments):
   - Deployment branches and tags: choose *Selected branches and tags* and add a **tag** rule `v*`, so only tag runs can enter the environment.
   - Required reviewers: add yourself. Every publish then waits for an explicit approval, which is the last human check before a version becomes public and permanent.
   - Turn on *Prevent self-review* only if another maintainer can approve.
   - Remove any old `VSCE_PAT` secret from the environment and the repository, and revoke that PAT in Azure DevOps. Nothing reads it any more.
3. **Tag ruleset** (Settings > Rules > Rulesets > New tag ruleset), targeting `v*`:
   - Restrict creations to maintainers. Bypass list: repository admins only.
   - Restrict updates: a published tag must never move.
   - Restrict deletions. Allow deletion only through the admin bypass, for recovering a tag that failed before publishing.
   - Block force pushes.
4. **Branch ruleset for `main`**: require a pull request and the `Bridge checks` status check, and block force pushes. The workflow only publishes commits contained in `main`, so `main`'s protection is part of the release protection.
5. **Actions settings** (Settings > Actions > General):
   - Workflow permissions: *Read repository contents* (the workflow asks for more per job).
   - Require approval for workflows from outside collaborators.
   - Optionally, allow only GitHub-owned actions, plus actions pinned to a full SHA.

## Each release

1. On a branch, bump `version` in `package.json` and add a `## X.Y.Z` section to `CHANGELOG.md`.
2. Run `npm run check`. For request/response changes, also run `npm run e2e` and record the result in `docs/VERIFICATION.md`.
3. Merge to `main` through a pull request and wait for `Bridge checks` to pass.
4. Tag the merged commit on `main` and push the tag:

   ```
   git switch main && git pull --ff-only
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Open the *Publish release* run and approve the `marketplace` deployment when the verify job has passed.
6. Check the Marketplace listing and the GitHub release.

## Recovery

A published Marketplace version is permanent: it can't be replaced or published again. Every recovery path either finishes the same version without republishing, or moves to a new version.

| Where it stopped | What to do |
| --- | --- |
| **Verify failed** (bad tag, version mismatch, missing changelog, tests, VSIX check, not on `main`). Nothing was published. | Fix the cause on `main`. Delete the tag (admin bypass: `git push origin :refs/tags/vX.Y.Z`, then `git tag -d vX.Y.Z`) and tag the fixed commit. |
| **Publish was rejected at approval**, or failed before upload (for example a trust policy mismatch: `vsce` reports the token exchange failed). | Fix the setting, then use *Re-run failed jobs* on the same run. It reuses the validated artifact. |
| **Publish failed and you are not sure whether the upload landed.** | Check `npx @vscode/vsce show amitworx.bba-localllm-bridge --json` or the Marketplace page. If the version is listed, treat it as published (next row). If not, *Re-run failed jobs*. |
| **Published, but the GitHub release step failed.** | Use *Re-run failed jobs* on the **same** run. The publish job is not re-run, and the release job attaches the artifact that was published. |
| **Published, the release step failed, and the run can't be re-run** (artifact expired, or a full re-run was started). | A full re-run skips publishing but refuses to attach its rebuilt VSIX, because it isn't byte-identical to the published file. Create the release by hand with the published file. Download it from the original run's `release-X.Y.Z` artifact if it still exists, otherwise from `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/amitworx/vsextensions/bba-localllm-bridge/X.Y.Z/vspackage`. Then run `gh release create vX.Y.Z <vsix> --verify-tag --title vX.Y.Z --notes-file <notes>`. |
| **A bad version was published.** | Don't delete or move the tag. Fix forward with a new patch version. If needed, unpublish or deprecate the version in the Marketplace management page. |

Never move an existing release tag to a different commit. Never add a PAT or other secret as a "temporary" fallback: the workflow intentionally has none.
