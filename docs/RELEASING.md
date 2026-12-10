# Releasing

Releases are published by [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) when a version tag is pushed. It authenticates to the VS Code Marketplace with **OIDC Trusted Publishing**: GitHub issues a short-lived identity token to the publish job, the Marketplace exchanges it for a credential that lasts about 15 minutes, and nothing long-lived is stored anywhere. There is no PAT, no `VSCE_PAT` secret and no fallback credential.

Branch pushes and pull requests never run the workflow.

## Release policy

A tag `vX.Y.Z` is released only if all of these hold. Each rule is enforced in code under `src/release` and covered by unit tests.

- **Tag format.** The tag is exactly `vMAJOR.MINOR.PATCH`. Pre-release and build suffixes, leading zeros and other prefixes are rejected.
- **Version match.** The tag equals `package.json` `version` at the tagged commit.
- **Release notes.** `CHANGELOG.md` at the tagged commit has a non-empty `## X.Y.Z` section, which becomes the release notes.
- **Approved source.** The tagged commit is on the **first-parent history** of `main`. For a maintenance release, it may instead be on the first-parent history of `release/X.Y` for the same `X.Y`.
  - First-parent history is what was merged or committed to the branch itself. A commit that only exists inside a merged feature branch is rejected, even though it is an ancestor of `main`.
  - With merge commits, tag the merge commit on `main`.
  - With squash or rebase merges, tag the resulting commit on `main`.
  - A plain "ancestor of main" check is not enough. It would allow tagging any intermediate commit of any merged branch, including ones that never passed CI as a whole.
- **Versions only move forward.**
  - A release from `main` must be greater than every existing release tag.
  - A maintenance release from `release/X.Y` must be greater than every existing `vX.Y.*` tag.
- **No republish.** The version must be proven absent from the Marketplace before publishing.
  - Two independent public signals must agree: the gallery query API, which reports an explicit `TotalCount`, and the version's package download, which returns `404 ExtensionAssetNotFoundException` when the version doesn't exist.
  - A malformed, truncated, throttled or contradictory answer fails the run. It never counts as "not published".

### Maintenance releases

To patch an older line while `main` has moved on:

1. Create `release/X.Y` from the last `vX.Y.*` tag: `git branch release/X.Y vX.Y.Z` then `git push origin release/X.Y`. Protect it like `main`.
2. Merge the fix into `release/X.Y` through a pull request. Bump to `X.Y.(Z+1)` and add the changelog section.
3. Tag the resulting commit on `release/X.Y`.

## How the workflow works

The workflow has three jobs. A run is serialised with every other run (`concurrency: marketplace-publish`, never cancelled). Every `run:` step uses `bash -eo pipefail` and receives workflow values only through `env:`, never through inline `${{ }}` expressions.

1. **Verify and package** (`contents: read`):
   - Checks out the tag with all branches and tags, and checks that the tag resolves to the run's commit.
   - Runs `npm ci` and `npm run check` (compile, lint, unit tests).
   - Applies the release policy above.
   - Packages the VSIX and records its SHA-256.
   - Validates the VSIX:
     - The publisher, name and version inside it must match `package.json`.
     - The file list must match an allowlist: manifest, readme, changelog, license, icon and `out/**/*.js`.
   - Determines the Marketplace publication state.
   - Uploads the VSIX, its `.sha256` and the notes as the run artifact `release-X.Y.Z` (kept 90 days).
2. **Publish to the VS Code Marketplace** (`environment: marketplace`, `contents: read`, `id-token: write`):
   - Runs only when verify proved the version `not-published`.
   - Installs with `npm ci --ignore-scripts`.
   - Re-checks the artifact's SHA-256.
   - Runs `npx vsce publish --oidc --packagePath <vsix>`. With `--oidc`, vsce 4.x ignores `--pat`/`VSCE_PAT`, refuses to combine them and fails if GitHub did not issue a token.
3. **Create the GitHub release** (`contents: write`):
   - Runs only after verify succeeded and publish either succeeded or was skipped because the version was already published. It never runs after a failed or cancelled publish.
   - **The VSIX it attaches is always the file downloaded from the Marketplace for that version.** The Marketplace serves the uploaded VSIX byte for byte: checked on 2026-12-10, the Marketplace copies of 0.0.3 and 0.1.0 have the same SHA-256 as the files that were uploaded.
   - The run's artifact is only a cross-check, so a rebuilt or unverified file can never be presented as the published one:
     - The artifact is first checked against the verify job's SHA-256.
     - If this run published and the Marketplace copy differs from the artifact, the job fails.
     - If this run did not publish, a rebuilt artifact that differs is ignored, with a notice.
     - If the artifact is missing or expired, the Marketplace copy is used.
     - If the Marketplace copy cannot be downloaded (retried for about 5 minutes after a publish), the job fails rather than falling back to the artifact.
   - Existing release assets are never overwritten (no `--clobber`):
     - A release with the correct VSIX and checksum is left alone.
     - A release missing one of them gets only the missing file.
     - A release with a mismatched VSIX or an incomplete or wrong `.sha256` fails the job for a person to resolve.
   - Finally it downloads the release assets again and checks them byte for byte against the Marketplace copy and the checksum.

The decision logic is `planGitHubRelease` in `src/release/releasePlan.ts`; `src/test/releasePlan.test.ts` covers each scenario in the recovery table below.

Every action in both workflows is pinned to a full commit SHA, with the release version in a comment:

| Action | Version |
| --- | --- |
| `actions/checkout` | v7.0.1 |
| `actions/setup-node` | v7.2.0 |
| `actions/upload-artifact` | v7.0.2 |
| `actions/download-artifact` | v8.0.2 |

To update an action:

1. Resolve the tag to its commit: `gh api repos/actions/checkout/commits/v7.0.2 --jq .sha`.
2. Check `.commit.verification.verified` is true.
3. Replace both the SHA and the comment in **both** workflows.

`src/test/workflows.test.ts` fails on any unpinned action. The release pipeline uses Node 24 (active LTS), and CI keeps Node 22, the minimum vsce 4.x supports.

## Checking the workflows locally

`npm run check` runs the static workflow tests (`src/test/workflows.test.ts`). They check that:

- Only `publish` can request an OIDC token.
- `verify` is read-only.
- The release job's conditions are exact.
- The workflow is tag-triggered only.
- No secrets, PATs or alternative credentials are referenced.
- Every action is pinned.
- No `run:` script interpolates `${{ }}`.

Lint the workflows and their shell scripts with:

```
actionlint .github/workflows/*.yml          # with shellcheck on PATH, also lints run: blocks
node out/release/cli.js extract-scripts --workflow .github/workflows/publish.yml --out <dir>
shellcheck -S style <dir>/*.sh
```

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
4. **Branch ruleset** for `main` and `release/*`:
   - Require a pull request and the `Bridge checks` status check.
   - Block force pushes and deletion.

   The release policy trusts these branches' first-parent history, so their protection is part of the release protection.
5. **Actions settings** (Settings > Actions > General):
   - Workflow permissions: *Read repository contents* (the workflows ask for more per job).
   - Require approval for workflows from outside collaborators.
   - Optionally, allow only GitHub-owned actions, plus actions pinned to a full SHA.

## Each release

1. On a branch, bump `version` in `package.json` and add a `## X.Y.Z` section to `CHANGELOG.md`.
2. Run `npm run check`. For request/response changes, also run `npm run e2e` and record the result in `docs/VERIFICATION.md`.
3. Merge to `main` through a pull request and wait for `Bridge checks` to pass.
4. Tag the commit that the merge produced on `main`, and push the tag:

   ```
   git switch main && git pull --ff-only
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Open the *Publish release* run and approve the `marketplace` deployment when the verify job has passed.
6. Check the Marketplace listing and the GitHub release (see *Verifying a release*).

## Verifying a release

Anyone can confirm that the GitHub release carries exactly the published file:

```
curl -sSL -o marketplace.vsix "https://marketplace.visualstudio.com/_apis/public/gallery/publishers/amitworx/vsextensions/bba-localllm-bridge/X.Y.Z/vspackage"
gh release download vX.Y.Z -R amitworx/bba-localllm-bridge -p "bba-localllm-bridge-X.Y.Z.vsix*"
sha256sum marketplace.vsix bba-localllm-bridge-X.Y.Z.vsix
sha256sum --check bba-localllm-bridge-X.Y.Z.vsix.sha256
```

All three SHA-256 values (Marketplace copy, release asset, `.sha256` file) must be identical.

## Recovery

A published Marketplace version is permanent: it can't be replaced or published again. Every recovery path either finishes the same version without republishing, or moves to a new version. In every row, the release job attaches only the Marketplace copy.

| Situation | What happens / what to do |
| --- | --- |
| **Verify failed** (policy, tests, VSIX check, publication state ambiguous). Nothing was published. | Fix the cause. If the tag itself was wrong, delete it with the admin bypass (`git push origin :refs/tags/vX.Y.Z`, `git tag -d vX.Y.Z`) and tag the fixed commit. If the Marketplace answer was ambiguous, use *Re-run all jobs* later. |
| **Publish rejected at approval, or failed before upload** (for example a trust policy mismatch: vsce reports the token exchange failed). | Fix the setting, then *Re-run failed jobs*. It reuses the validated artifact. |
| **Publish failed and you are not sure whether the upload landed.** | *Re-run all jobs*. Verify determines the publication state again. If the version is now listed, publish is skipped and the release job attaches the Marketplace copy. If not, it publishes. |
| **Marketplace publication succeeded, GitHub release failed.** | *Re-run failed jobs* on the same run. The release job downloads the Marketplace copy, checks it against the original artifact, and creates the release or completes the missing assets. |
| **The original artifact is unavailable** (expired, or a new attempt). | Nothing special: the release job attaches the Marketplace copy and logs a notice. |
| **A full re-run built a different VSIX.** | Expected, because VSIX builds are not byte-reproducible. The rebuilt file is ignored with a notice and the Marketplace copy is attached. |
| **This run published, but the Marketplace serves different bytes.** | The job fails. Do not release. Compare the hashes with *Verifying a release* and investigate what was published. |
| **The Marketplace copy cannot be downloaded** right after publishing. | The job fails after about 5 minutes of retries. *Re-run failed jobs* later. |
| **An existing release has a mismatched VSIX or an incomplete or wrong `.sha256`.** | The job fails and changes nothing. Inspect the release. Delete only the wrong asset (`gh release delete-asset vX.Y.Z <name>`), then *Re-run failed jobs* to upload the verified file. |
| **A bad version was published.** | Don't delete or move the tag. Fix forward with a new patch version. If needed, unpublish or deprecate the version in the Marketplace management page. |

Never move an existing release tag to a different commit. Never add a PAT or other secret as a "temporary" fallback: the workflow intentionally has none.

Known limitation: GitHub's `releases/tags/{tag}` API doesn't return draft releases. Don't create a draft release by hand for a release tag, or the job will create a second, published release next to it.
