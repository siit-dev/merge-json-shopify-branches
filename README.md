# Merge Shopify JSON files — v2

Version 2 requires Node 24 or newer. Run `actions/setup-node` with `node-version: 24`
before invoking this composite action. It uses a private Shopify CLI 5.0.1 installation,
with a versioned cache and PATH entry, rather than a CLI already installed on the runner.
The standalone `@shopify/theme` package is not needed.

Pin the immutable v2 release commit in consumers. The `releases/v1` channel keeps its
own Shopify CLI setup and gets the same non-strict defaults.
This release is coordinated with
`@smartimpact-it/json-merge-shopify` 1.1.0, installed from npm and included in the
checked-in action bundle.

The v2 code starts from released v1 (1f6b128), since `main` has diverged from the
production implementation. The PR into `main` therefore also carries existing
v1 functionality; the migration itself is reviewable against that v1 commit.

# Merge Shopify JSONs between branches

This action is used to merge Shopify JSONs between branches. It will merge the JSONs from the source branch into the target branch and commit the changes.

## Usage

```yaml
name: Merge JSON files

concurrency:
  group: main
  cancel-in-progress: true

on:
  workflow_dispatch:

env:
  NODE_VERSION: 24
  NPM_VERSION: 11

jobs:
  merge-json:
    name: Merge JSON files
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v3.6.0
        with:
          node-version: ${{ env.NODE_VERSION }}

      - uses: siit-dev/merge-json-shopify-branches@v2.1.0
```

## Usage with protected branches

If the `main` branch is a protected Github branch, you will need to use a Personal Access Token with the `repo` scope to commit the changes. For example, you can use the [`CasperWA/push-protected`](https://github.com/CasperWA/push-protected) action to commit the changes.

You will also need to pass the `push-after-commit` input to the action and set it to `false`. This will prevent the action from pushing the changes to the remote repository. Then you can use the `CasperWA/push-protected` action to push the changes to the remote repository.

Also make sure to create the `PUSH_TO_PROTECTED_BRANCH` secret in the repository settings and add the Personal Access Token as the value. The PAT should have the `repo` scope and be created by an `admin` of the repository ([see more](https://github.com/CasperWA/push-protected#pat-user-permissions)).

```yaml
name: Merge JSON files

concurrency:
  group: main
  cancel-in-progress: true

on:
  workflow_dispatch:

env:
  NODE_VERSION: 24
  NPM_VERSION: 11

jobs:
  merge-json:
    name: Merge JSON files
    runs-on: ubuntu-latest
    if: github.event.inputs.merge == 'true' && github.ref == 'refs/heads/main'
    steps:
      - uses: actions/checkout@v3
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v3.6.0
        with:
          node-version: ${{ env.NODE_VERSION }}

      - uses: siit-dev/merge-json-shopify-branches@v2.1.0
        id: merge-json
        with:
          push-after-commit: false

      - name: Push the changes, if there are any
        if: success() && steps.merge-json.outputs.hasCommitted == 'true'
        uses: CasperWA/push-protected@v2
        with:
          token: ${{ secrets.PUSH_TO_PROTECTED_BRANCH }}
          branch: main
          unprotect_reviews: true
```

## Parameters

| Parameter                        | Description                    | Default                                                                                                                                                      |
| -------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `json-paths`                     | JSON paths to merge            | `config/*.json,locales/*.json,templates/**/*.json,sections/**/*.json`                                                                                         |
| `main-branch`                    | Main branch                    | `main`                                                                                                                                                       |
| `production-branch`              | Production branch              | `production`                                                                                                                                                 |
| `live-mirror-branch`             | Live mirror branch             | `live-mirror`                                                                                                                                                |
| `check-json-validity`            | Check JSON validity            | `true`                                                                                                                                                       |
| `formatter-command`              | Formatter command              | Leave blank to use Prettier                                                                                                                                  |
| `commit-message`                 | Commit message                 | ` [AUTOMATED] Update JSON files from ``#liveMirror#`` branch: #files# `                                                                                      |
| `push-after-commit`              | Push after commit              | `true`                                                                                                                                                       |
| `preferred`                      | Preferred merge strategy       | `theirs`                                                                                                                                                     |
| `exit-if-no-existing-deployment` | Exit if no existing deployment | `true`                                                                                                                                                       |
| `config-git-user`                | Configure git user             | `true`                                                                                                                                                       |
| `verbose`                        | Verbose                        | `false`                                                                                                                                                      |
| `config-file`                    | Config file                    | The path to a config file that will be used to load the settings. See [json-merge-shopify](https://www.npmjs.com/package/@smartimpact-it/json-merge-shopify) |
| `create-commit`                  | Create a commit after merging  | `true`                                                                                                                                                       |
| `post-merge-node-script`         | Path to a Node.js script to run after merging and before committing, relative to the repository root | Leave blank to skip                                                                                                                         |
| `post-merge-script`              | Shell command to run after merging and before committing | Leave blank to skip                                                                                                                                 |
| `post-merge-command`             | Alias for `post-merge-script` | Leave blank to skip                                                                                                                                  |
| `postMergeCommand`               | Alias for `post-merge-script` | Leave blank to skip                                                                                                                                          |
| `post-merge-script-command-continue-on-error` | Continue when the post-merge script or command fails | `false`                                                                                                                           |
| `postMergeScriptCommandContinueOnError` | Alias for `post-merge-script-command-continue-on-error` | `false`                                                                                                                       |
| `allow-locale-deletions-from-live` | Let `live-mirror` delete translation keys from `locales/*.json` (see [Locale safety net](#locale-safety-net)) | `false` |
| `require-baseline`               | Stop instead of guessing a merge base when a path has no baseline entry (see [Merge baseline](#merge-baseline)) | `false` |
| `live-deploy-commit-pattern`     | Pattern that identifies deploy commits on `live-mirror` | Leave blank for the library default |
| `seed`                           | Run the baseline seed instead of a merge (see [Seeding the baseline](#seeding-the-baseline)) | `false` |
| `seed-decisions-file`            | Seed mode: reviewed decisions file, relative to the repository root | Leave blank to only report the differences |

## Outputs

| Output         | Description |
| -------------- | ----------- |
| `hasConflict`  | `true` when the merge has conflicts |
| `hasErrors`    | `true` when the merge, the JSON validation or the head check failed |
| `error`        | The error message |
| `hasCommitted` | `true` when the action created a commit |
| `mergedFiles`  | The merged files |
| `log`          | The output of the merge process |
| `startCommit`  | The `main` commit the run started from (see [Publishing](#publishing)) |
| `seedReport`   | Seed mode: the differences between `main` and `live-mirror` |

Automated commits include Shopify shop and editor information in the commit body when the `live-mirror` commits provide it. The title remains the configured `commit-message`. A `Shopify-Source-Commit` footer prevents older editors from being included again; on the first run, the action uses the last `[AUTOMATED]` commit time as a best-effort boundary.

## Locale safety net

A sync never deletes a translation key from `main`. After the merge, every key that `main` has in a `locales/*.json` file and that the merge result dropped is put back, at any depth. `live-mirror` can still add keys and change values, and `main` can still delete keys. Template, section and config files are not affected: deleting a section or block in the theme editor still reaches `main`. The keys put back are listed in the log and in the commit body, under "Kept translation keys".

Set `allow-locale-deletions-from-live` to `true` to let deletions from `live-mirror` through, as before. The option needs `@smartimpact-it/json-merge-shopify` 1.0.43 or newer, which this release bundles. It is a safety net, not the fix for the merge base: until a repository is seeded and `require-baseline` is on, value changes and template edits that `main` has not deployed yet can still be reverted.

## Merge baseline

The 3-way merge needs a base: the last version of each file that `main` accepted from the live theme. Library 1.1.0 keeps it in `.github/live-mirror-baseline/`. Every sync that processes a live change to a path records the live commit and content it accepted for that path, and commits the baseline together with the theme JSON. If only the baseline changed, the sync makes a commit with just the baseline. A deploy commit on `live-mirror` replaces the stored base only when it carries the provenance trailers that the deploy workflow writes (`Main-Source-Commit:`, `Production-Source-Commit:`, `Deployed-Paths:`). Use `live-deploy-commit-pattern` when your deploy commits use a different subject than the library default.

The baseline folder is not deployed and is not matched by `json-paths`. Add it to `.prettierignore`, and do not edit it by hand.

With `require-baseline: false` (the default), a path with no baseline entry falls back to the old base selection, so repositories that have not been seeded keep working as before. Seed the repository first, then set `require-baseline: true`: a path without an entry, or an unreadable baseline, then stops the run and publishes nothing.

## Seeding the baseline

Seeding records, once, which differences between `main` and `live-mirror` are `main`'s own work and which are live changes that `main` should take. Run it in two steps with `seed: true`:

1. Without `seed-decisions-file`, the action only reports the differences, path by path and key by key, in the log and in the `seedReport` output. Nothing is committed.
2. Review the differences, write the decisions file, and run again with `seed-decisions-file` pointing at it. The action applies the "take" decisions to `main`, writes the baseline from live's current content, then runs the post-merge hooks, validates and commits everything in one commit, like a merge.

The decisions file format is defined by `@smartimpact-it/json-merge-shopify` (`npx json-merge-shopify seed --help`).

## Publishing

The action owns validation and the commit, whatever a config file says:

1. The merge (or the seed) runs. A conflict or a merge error publishes nothing.
2. The post-merge hooks run. A failing hook publishes nothing, unless the hooks continue on error.
3. Everything is staged, and Shopify Theme Check validates the final tree: every file matching `json-paths`, plus every JSON file the merge or a hook added or changed. Invalid JSON publishes nothing.
4. The action commits only on the `main` commit the run started from (the `startCommit` output). If HEAD is no longer `main` at that commit, for example because a hook committed, or if `origin` has moved `main` since, the run fails and commits nothing. The next run merges from the new head. Without an `origin` remote, only the local head is checked.

With `create-commit: false`, steps 1 to 3 still run, but nothing is staged or committed.

The push after the commit is a plain fast-forward, so git also rejects it if `main` moves between the check and the push. When `push-after-commit` is `false` and a later step pushes, that step should push without force.

## Post-merge hooks

Post-merge hooks run only when the merge finishes without conflicts or errors. They run before JSON validation, so their output is validated with the merge result, and before the action creates a commit (see [Publishing](#publishing)).

Both hook types run with the consumer repository root as their working directory.

Use `post-merge-node-script` when you want to run a repository-relative Node.js script. The action resolves the path from the repository root and runs it with Node.

Use `post-merge-script` when you want to run a shell command exactly as provided. The command is not prefixed with `node`, so it can call any executable available in the runner environment. `post-merge-command` and `postMergeCommand` are supported as aliases for this raw command hook.

If both `post-merge-node-script` and `post-merge-script` are configured, the Node script runs first and the raw script command runs second. If `post-merge-script` and a command alias are both configured, `post-merge-script` takes precedence. If both command aliases are configured without `post-merge-script`, `post-merge-command` takes precedence.

By default, a failing post-merge script or command fails the action and prevents the commit step from running. Set `post-merge-script-command-continue-on-error` or `postMergeScriptCommandContinueOnError` to `true` to log the hook failure and continue.

Both post-merge hook types receive these environment variables:

| Variable       | Description                                      |
| -------------- | ------------------------------------------------ |
| `MERGED_FILES` | Comma-separated list of files merged by the action |
| `HAS_CONFLICT` | `true` when the merge result has conflicts       |
| `HAS_ERRORS`   | `true` when the merge result has errors          |
| `GIT_ROOT`     | Repository root path                             |
