# Releasing

Publishing happens only when you push a version tag. Pushes to `main` and pull requests never publish.

## One-time setup

1. Create a Personal Access Token for the Marketplace: in Azure DevOps (https://dev.azure.com), User settings > Personal access tokens > New token, Organization **All accessible organizations**, Scopes **Marketplace > Manage**. Pick a sensible expiry and note it.
2. In GitHub, go to the repo's Settings > Environments > New environment, name it `marketplace`.
3. In that environment, add a secret named `VSCE_PAT` with the token.
4. Optional but recommended: under the environment's deployment protection rules, add yourself as a required reviewer. Every release then waits for your click before publishing.

Secrets are encrypted and are never available to workflows triggered by pull requests from forks, so this is safe on a public repository.

## Each release

1. Finish the work locally. Bump `version` in `package.json` and add a `## x.y.z` section to `CHANGELOG.md`.
2. Run `npm run check` and, for request/response changes, `npm run e2e`.
3. Commit and push to `main`.
4. Tag and push the tag:

   ```
   git tag v0.1.2
   git push origin v0.1.2
   ```

The Release workflow then checks the tag matches `package.json`, runs compile, lint and unit tests, packages the VSIX, publishes it to the Marketplace, and creates a GitHub release with the VSIX attached and the changelog section as notes.

If a step fails, nothing after it runs. Fix the problem, delete the tag (`git tag -d v0.1.2` and `git push origin :refs/tags/v0.1.2`), and tag again. A version that was already published cannot be published again; bump the version instead.
