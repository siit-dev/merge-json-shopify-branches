import {JsonValidationError} from '@smartimpact-it/json-merge-shopify'
import {readFileSync} from 'fs'
import {parse, printParseErrorCode} from 'jsonc-parser'
import type {ParseError} from 'jsonc-parser'
import {resolve} from 'path'
import {execFileSync} from 'child_process'
import {GitStagingExecutor, stageAndCommitPostMergeChanges} from './git-staging'
import {
  PostMergeHookExecutor,
  PostMergeHookLogger,
  PostMergeHookOptions,
  runPostMergeHooks
} from './post-merge'

// The parts of GitMerger this module needs.
export interface PublishingMerger {
  collectJsonValidationErrors(paths?: string[]): Promise<JsonValidationError[]>
  commit(): Promise<boolean>
}

// Raised when publishing must stop without a commit. The message says why.
export class PublishBlockedError extends Error {}

const unique = (values: string[]): string[] =>
  values.filter((value, index) => value && values.indexOf(value) === index)

const splitNul = (output: Buffer | string): string[] =>
  output
    .toString()
    .split('\0')
    .filter(value => value.length > 0)

const git = (
  executor: GitStagingExecutor,
  gitRoot: string,
  args: string[]
): string => {
  return executor('git', ['-C', gitRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).toString()
}

const getErrorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * The commit a local branch points to, or null when the branch does not
 * exist.
 */
export const readBranchHead = (
  gitRoot: string,
  branch: string,
  executor: GitStagingExecutor = execFileSync
): string | null => {
  try {
    const head = git(executor, gitRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${branch}^{commit}`
    ]).trim()
    return head || null
  } catch {
    return null
  }
}

// A sync normally leaves schema files alone. A hook can still write one,
// in which case its syntax and new Theme Check errors must be checked.
const isSchemaFile = (file: string): boolean =>
  file.endsWith('.schema.json') || file.endsWith('_schema.json')

/**
 * The JSON files to validate in the final tree: every file in the index or
 * the working tree that matches `jsonPaths`, plus every added or changed
 * JSON file, so that JSON a post-merge hook wrote outside `jsonPaths` is
 * validated too. Unchanged schema files are left out. Paths are relative to
 * `gitRoot`.
 */
export const listJsonFilesToValidate = (
  gitRoot: string,
  jsonPaths: string[],
  executor: GitStagingExecutor = execFileSync
): {paths: string[]; changedPaths: string[]} => {
  const pathspecs = jsonPaths
    .map(jsonPath => jsonPath.trim())
    .filter(jsonPath => jsonPath.length > 0)
    .map(jsonPath => `:(glob)${jsonPath}`)

  const matching =
    pathspecs.length > 0
      ? splitNul(
          git(executor, gitRoot, [
            'ls-files',
            '-z',
            '--cached',
            '--others',
            '--exclude-standard',
            '--',
            ...pathspecs
          ])
        )
      : []
  const changed = splitNul(
    git(executor, gitRoot, [
      'diff',
      '--name-only',
      '-z',
      '--diff-filter=d',
      'HEAD'
    ])
  )
  const untracked = splitNul(
    git(executor, gitRoot, ['ls-files', '-z', '--others', '--exclude-standard'])
  )

  const changedPaths = unique(
    [...changed, ...untracked].filter(file => file.endsWith('.json'))
  )
  return {
    paths: unique([
      ...matching.filter(file => !isSchemaFile(file)),
      ...changedPaths
    ]),
    changedPaths
  }
}

function checkJsonSyntax(gitRoot: string, paths: string[]): void {
  const invalidFiles: string[] = []
  for (const file of paths) {
    // Shopify theme files can start with generated comments. Parsing JSONC
    // accepts those and still rejects broken JSON even if ValidJSON is off.
    const errors: ParseError[] = []
    parse(readFileSync(resolve(gitRoot, file), 'utf8'), errors, {
      allowTrailingComma: true
    })
    if (errors.length > 0) {
      const first = errors[0]
      invalidFiles.push(
        `  - ${file} (${printParseErrorCode(first.error)}, offset ${
          first.offset
        })`
      )
    }
  }
  if (invalidFiles.length > 0) {
    throw new PublishBlockedError(
      `Invalid JSON in changed files:\n${invalidFiles.join('\n')}`
    )
  }
}

function findNewJsonErrors(
  gitRoot: string,
  before: JsonValidationError[],
  after: JsonValidationError[]
): JsonValidationError[] {
  // A line number can move when a file is edited. Match path and message,
  // while counting repeated errors so another occurrence still fails.
  const key = (issue: JsonValidationError): string =>
    JSON.stringify([resolve(gitRoot, issue.filePath), issue.message])
  const existing = new Map<string, number>()
  for (const issue of before) {
    const id = key(issue)
    existing.set(id, (existing.get(id) ?? 0) + 1)
  }

  return after.filter(issue => {
    const id = key(issue)
    const remaining = existing.get(id) ?? 0
    if (remaining === 0) return true
    existing.set(id, remaining - 1)
    return false
  })
}

export interface MainHeadGuardOptions {
  gitRoot: string
  mainBranch: string
  startCommit: string | null
  logger: PostMergeHookLogger
  remote?: string
  executor?: GitStagingExecutor
}

/**
 * Publish only on the head the run started from. Throws
 * PublishBlockedError when HEAD is no longer `mainBranch` at
 * `startCommit`, or when the remote's `mainBranch` has moved. Without the
 * remote (a local run), only the local check applies.
 */
export const assertMainUnchanged = ({
  gitRoot,
  mainBranch,
  startCommit,
  logger,
  remote = 'origin',
  executor = execFileSync
}: MainHeadGuardOptions): void => {
  if (!startCommit) {
    throw new PublishBlockedError(
      `Could not tell which "${mainBranch}" commit the run started from. Nothing was committed.`
    )
  }

  let branch = ''
  try {
    branch = git(executor, gitRoot, [
      'symbolic-ref',
      '--quiet',
      '--short',
      'HEAD'
    ]).trim()
  } catch {
    branch = ''
  }
  if (branch !== mainBranch) {
    throw new PublishBlockedError(
      `Expected to commit on "${mainBranch}", but HEAD is ${
        branch ? `on "${branch}"` : 'detached'
      }. Nothing was committed.`
    )
  }

  const head = git(executor, gitRoot, ['rev-parse', 'HEAD']).trim()
  if (head !== startCommit) {
    throw new PublishBlockedError(
      `"${mainBranch}" moved locally from ${startCommit} to ${head} during the run, for example through a commit in a post-merge hook. Nothing was committed.`
    )
  }

  try {
    git(executor, gitRoot, ['remote', 'get-url', remote])
  } catch {
    logger.warning(
      `There is no "${remote}" remote, so only the local "${mainBranch}" head was checked.`
    )
    return
  }

  let remoteHead: string
  try {
    remoteHead =
      git(executor, gitRoot, [
        'ls-remote',
        remote,
        `refs/heads/${mainBranch}`
      ]).split(/\s+/)[0] || ''
  } catch (error) {
    throw new PublishBlockedError(
      `Could not read "${mainBranch}" from "${remote}" to confirm the run still builds on ${startCommit}: ${getErrorMessage(
        error
      )}. Nothing was committed.`
    )
  }

  if (remoteHead !== startCommit) {
    throw new PublishBlockedError(
      remoteHead
        ? `"${mainBranch}" moved on "${remote}" from ${startCommit} to ${remoteHead} during the run. Nothing was committed; the next run merges from the new head.`
        : `"${remote}" has no "${mainBranch}" branch. Nothing was committed.`
    )
  }

  logger.info(`"${mainBranch}" is still at ${startCommit} on "${remote}".`)
}

export interface FinishMergeOptions {
  gitRoot: string
  mainBranch: string
  jsonPaths: string[]
  mergedFiles: string[]
  startCommit: string | null
  checkJsonValidity: boolean
  existingJsonErrors?: JsonValidationError[] | Error
  // When false, new Theme Check diagnostics are warnings. JSON syntax errors
  // still stop publication. Defaults to true.
  failOnInvalidJson?: boolean
  createCommit: boolean
  hooks: PostMergeHookOptions
  merger: PublishingMerger
  logger: PostMergeHookLogger
  remote?: string
  executor?: GitStagingExecutor
  hookExecutor?: PostMergeHookExecutor
}

export interface FinishMergeResult {
  hasCommitted: boolean
  // Set when validation or the head guard stopped the commit.
  error: string | null
}

/**
 * Everything after a clean merge: run the post-merge hooks, then validate
 * the final tree, then commit it, but only on the head the run started
 * from. A hook failure throws (unless the hooks continue on error); a
 * validation failure or a moved head returns an error and commits nothing.
 */
export const finishMerge = async ({
  gitRoot,
  mainBranch,
  jsonPaths,
  mergedFiles,
  startCommit,
  checkJsonValidity,
  existingJsonErrors = [],
  failOnInvalidJson = true,
  createCommit,
  hooks,
  merger,
  logger,
  remote,
  executor = execFileSync,
  hookExecutor
}: FinishMergeOptions): Promise<FinishMergeResult> => {
  runPostMergeHooks(
    hooks,
    {gitRoot, mergedFiles, hasConflict: false, hasErrors: false},
    logger,
    hookExecutor
  )

  const validateFinalTree = async (): Promise<void> => {
    if (!checkJsonValidity) return
    const {paths, changedPaths} = listJsonFilesToValidate(
      gitRoot,
      jsonPaths,
      executor
    )
    checkJsonSyntax(gitRoot, changedPaths)

    if (existingJsonErrors instanceof Error) {
      throw new PublishBlockedError(
        `Could not validate main before the merge: ${existingJsonErrors.message}`
      )
    }
    logger.info(
      `Validating ${paths.length} JSON files in the final tree, after the post-merge hooks...`
    )
    const finalErrors = await merger.collectJsonValidationErrors(paths)
    const introduced = findNewJsonErrors(
      gitRoot,
      existingJsonErrors,
      finalErrors
    )
    const existingCount = finalErrors.length - introduced.length
    if (existingCount > 0) {
      logger.warning(
        `Shopify Theme Check found ${existingCount} existing JSON error(s).`
      )
    }
    if (introduced.length === 0) return
    const details = introduced
      .map(
        issue =>
          `  - ${issue.filePath} (${issue.startRow}:${issue.startColumn} - ${issue.message})`
      )
      .join('\n')
    if (!failOnInvalidJson) {
      logger.warning(
        `Shopify Theme Check found new JSON errors. Committing because fail-on-invalid-json is false.\n${details}`
      )
      return
    }
    logger.error(`Shopify Theme Check found new JSON errors:\n${details}`)
    throw new PublishBlockedError(
      'There are errors in the JSON files. Please fix them first.'
    )
  }

  try {
    if (createCommit) {
      const hasCommitted = await stageAndCommitPostMergeChanges({
        gitRoot,
        commit: async () => merger.commit(),
        logger,
        executor,
        beforeCommit: async () => {
          await validateFinalTree()
          assertMainUnchanged({
            gitRoot,
            mainBranch,
            startCommit,
            logger,
            remote,
            executor
          })
        }
      })
      return {hasCommitted, error: null}
    }

    if (git(executor, gitRoot, ['status', '--porcelain']).trim()) {
      await validateFinalTree()
    }
    return {hasCommitted: false, error: null}
  } catch (error) {
    if (error instanceof PublishBlockedError) {
      return {hasCommitted: false, error: error.message}
    }
    throw error
  }
}
