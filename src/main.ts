import * as core from '@actions/core'
import * as jsonMergeShopify from '@smartimpact-it/json-merge-shopify'
import {
  GitMerger,
  GitMergerOptions,
  GitMergerResult,
  JsonValidationError,
  Logger
} from '@smartimpact-it/json-merge-shopify'
import {execSync} from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import prettier from 'prettier'
import {PostMergeHookOptions, resolvePostMergeHookOptions} from './post-merge'
import {finishMerge, readBranchHead} from './publish'
import {applySeed, planSeed, SeedCapableMerger, SeedLibrary} from './seed'

const defaults: Record<string, string> = {
  'json-paths':
    'config/*.json,locales/*.json,templates/**/*.json,sections/**/*.json',
  'main-branch': 'main',
  'production-branch': 'production',
  'live-mirror-branch': 'live-mirror',
  'check-json-validity': 'true',
  'formatter-command': '',
  'commit-message': 'Merge JSON files',
  preferred: 'theirs',
  'exit-if-no-existing-deployment': 'false',
  'run-locally-only': 'false',
  verbose: 'false',
  'create-commit': 'true',
  'post-merge-node-script': '',
  'post-merge-script': '',
  'post-merge-command': '',
  postMergeCommand: '',
  'post-merge-script-command-continue-on-error': 'false',
  postMergeScriptCommandContinueOnError: 'false',
  'allow-locale-deletions-from-live': 'false',
  'require-baseline': 'false',
  'live-deploy-commit-pattern': '',
  seed: 'false',
  'seed-decisions-file': '',
  'fail-on-invalid-json': 'true'
}

// Options added after the library version this action was first typed
// against. Declaring them here keeps the wrapper compiling against any
// library release, while the library itself ignores options it predates.
type ActionMergerOptions = GitMergerOptions & {
  allowLocaleDeletionsFromLive?: boolean
  requireBaseline?: boolean
  liveDeployCommitPattern?: string | null
}

// Result fields of newer library releases, for the same reason.
type ActionMergerResult = GitMergerResult & {
  // file -> dotted translation keys the locale safety net kept (1.0.43)
  restoredLocaleKeys?: Record<string, string[]>
  // main's commit when the merge started (1.1.0)
  mainHead?: string
  // file -> conflicts and edit/delete outcomes resolved by `preferred` (1.1.0)
  resolvedConflicts?: Record<string, unknown[]>
  // theme paths whose baseline entry advanced (1.1.0)
  baselineUpdated?: string[]
}

const unique = (values: string[]): string[] => {
  return values.filter(
    (value, index) => value && values.indexOf(value) === index
  )
}

const toKebabCase = (name: string): string => {
  return name
    .replace(/_/g, '-')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
}

const toCamelCase = (name: string): string => {
  return toKebabCase(name).replace(/-([a-z0-9])/g, (_, character: string) =>
    character.toUpperCase()
  )
}

const toSnakeCase = (name: string): string => {
  return toKebabCase(name).replace(/-/g, '_')
}

const toInputEnvName = (name: string): string => {
  return `INPUT_${toSnakeCase(name).toUpperCase()}`
}

const getInputNameVariants = (name: string): string[] => {
  return unique([name, toKebabCase(name), toSnakeCase(name), toCamelCase(name)])
}

const getRawInput = (names: string[]): string => {
  for (const inputName of names) {
    const input = core.getInput(inputName, {required: false})
    if (input) return input
  }

  for (const inputName of names) {
    const envInput = process.env[toInputEnvName(inputName)]
    if (envInput) return envInput
  }

  return ''
}

const getInput = (name: string, aliases: string[] = []): string => {
  const names = unique(
    [name, ...aliases].flatMap(inputName => getInputNameVariants(inputName))
  )
  const input = getRawInput(names)

  if (input) return input

  for (const inputName of names) {
    if (defaults[inputName]) return defaults[inputName]
  }

  return ''
}

const getPostMergeHookOptions = (): PostMergeHookOptions => {
  return resolvePostMergeHookOptions(
    {
      continueOnError: getInput('post-merge-script-command-continue-on-error'),
      continueOnErrorAlias: getRawInput([
        'postMergeScriptCommandContinueOnError'
      ]),
      postMergeNodeScript: getInput('post-merge-node-script'),
      postMergeScript: getInput('post-merge-script'),
      postMergeCommand: getInput('post-merge-command'),
      postMergeCommandAlias: getRawInput(['postMergeCommand'])
    },
    core
  )
}

// The library reports errors as Error objects (a BaselineError, for
// instance); outputs need the message, not the object.
const describeError = (error: unknown): string => {
  if (!error) return ''
  if (error instanceof Error) return error.message
  return String(error)
}

const logger: Logger = (
  message: string | Error,
  type: 'log' | 'warn' | 'error' | 'success'
): void => {
  switch (type) {
    case 'log':
      core.info(message.toString())
      break
    case 'warn':
      core.warning(message)
      break
    case 'error':
      core.error(message)
      break
    case 'success':
      core.info(message.toString())
      break
  }
}

async function run(): Promise<void> {
  try {
    core.info('Starting the action...')

    const jsonPaths = getInput('json-paths')
      .split(/[,\n]/)
      .map(p => p.trim())
    const mainBranch = getInput('main-branch')
    const productionBranch = getInput('production-branch')
    const liveMirrorBranch = getInput('live-mirror-branch')
    const checkJsonValidity = getInput('check-json-validity')
    const formatterCommand = getInput('formatter-command')
    const commitMessage = getInput('commit-message')
    const preferred = getInput('preferred')
    const exitIfNoExistingDeployment = getInput(
      'exit-if-no-existing-deployment'
    )
    const runLocallyOnly = getInput('run-locally-only')
    const verbose = getInput('verbose')
    const configFile = getInput('config-file')
    const createCommitInput = getInput('create-commit')
    const allowLocaleDeletionsFromLive = getInput(
      'allow-locale-deletions-from-live'
    )
    const requireBaseline = getInput('require-baseline')
    const liveDeployCommitPattern = getInput('live-deploy-commit-pattern')
    const seed = getInput('seed')
    const seedDecisionsFile = getInput('seed-decisions-file')
    const failOnInvalidJson = getInput('fail-on-invalid-json')
    const postMergeHooks = getPostMergeHookOptions()

    // Get the project path from current working directory
    const gitRoot = process.env.GITHUB_WORKSPACE || process.cwd()

    // Create the formatter function if a command was provided
    let formatter: ((json: string, file: string) => Promise<string>) | null =
      null
    if (formatterCommand && formatterCommand.length > 0) {
      core.info('Creating the formatter function...')
      formatter = async (json: string): Promise<string> => {
        const tempPath = fs.mkdtempSync('json-merge-shopify')
        const tempFile = `${tempPath}/temp.json`
        fs.writeFileSync(tempFile, json)
        const command = formatterCommand.indexOf('%s')
          ? formatterCommand.replace('%s', tempFile)
          : `${formatterCommand} ${tempFile}`
        const formatted = execSync(command, {
          encoding: 'utf8'
        })
        fs.unlinkSync(tempFile)
        return formatted
      }
    } else {
      // Default formatter: use prettier but strip plugins that may not be
      // available in the action environment (e.g. @shopify/prettier-plugin-liquid
      // listed in the workspace .prettierrc).
      formatter = async (json: string, file: string): Promise<string> => {
        const filePath = path.resolve(gitRoot, file)
        const config =
          (await prettier.resolveConfig(filePath, {useCache: false})) || {}
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return (prettier as any).format(json, {...config, filepath: filePath})
        } catch (e: unknown) {
          const err = e as {code?: string}
          if (err?.code === 'MODULE_NOT_FOUND') {
            // A plugin listed in the config couldn't be loaded — retry without plugins.
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const {plugins: _plugins, ...configWithoutPlugins} =
              config as Record<string, unknown>
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return (prettier as any).format(json, {
              ...configWithoutPlugins,
              filepath: filePath
            })
          }
          throw e
        }
      }
    }

    // Catch the console.log output from the merger
    core.info('Catching the GitMerger output...')
    const mergerLog: string[] = []
    const mergerLogListener = (data: string): void => {
      mergerLog.push(data)
    }
    process.stdout.on('data', mergerLogListener)

    // Output the input parameters
    core.warning('Outputting the input parameters...')
    core.info(`jsonPaths: ${jsonPaths.join(', ')}`)
    core.info(`mainBranch: ${mainBranch}`)
    core.info(`productionBranch: ${productionBranch}`)
    core.info(`liveMirrorBranch: ${liveMirrorBranch}`)
    core.info(`checkJsonValidity: ${checkJsonValidity}`)
    core.info(`formatterCommand: ${formatterCommand}`)
    core.info(`commitMessage: ${commitMessage}`)
    core.info(`preferred: ${preferred}`)
    core.info(`exitIfNoExistingDeployment: ${exitIfNoExistingDeployment}`)
    core.info(`runLocallyOnly: ${runLocallyOnly}`)
    core.info(`verbose: ${verbose}`)
    core.info(`configFile: ${configFile}`)
    core.info(`createCommit: ${createCommitInput}`)
    core.info(`allowLocaleDeletionsFromLive: ${allowLocaleDeletionsFromLive}`)
    core.info(`requireBaseline: ${requireBaseline}`)
    core.info(`liveDeployCommitPattern: ${liveDeployCommitPattern}`)
    core.info(`seed: ${seed}`)
    core.info(`seedDecisionsFile: ${seedDecisionsFile}`)
    core.info(`failOnInvalidJson: ${failOnInvalidJson}`)
    core.info(`postMergeNodeScript: ${postMergeHooks.postMergeNodeScript}`)
    core.info(`postMergeScript: ${postMergeHooks.postMergeScript}`)
    core.info(
      `postMergeScriptCommandContinueOnError: ${postMergeHooks.continueOnError}`
    )
    core.info(`gitRoot: ${gitRoot}`)

    const mergerOptions: ActionMergerOptions = {
      gitRoot,
      jsonPaths,
      mainBranch,
      productionBranch,
      liveMirrorBranch,
      createCommit: false,
      checkJsonValidity: checkJsonValidity === 'true',
      preferred: preferred as 'ours' | 'theirs',
      formatter,
      commitMessage,
      exitIfNoExistingDeployment: exitIfNoExistingDeployment === 'true',
      runLocallyOnly: runLocallyOnly === 'true',
      logger,
      verbose: verbose === 'true',
      allowLocaleDeletionsFromLive: allowLocaleDeletionsFromLive === 'true',
      requireBaseline: requireBaseline === 'true',
      // Leave the library default in place when the input is empty.
      ...(liveDeployCommitPattern ? {liveDeployCommitPattern} : {})
    }

    // Initialize the merger
    core.info('\nInitializing the GitMerger...')
    let merger: GitMerger
    if (configFile && typeof configFile === 'string' && configFile.length > 0) {
      merger = new GitMerger(configFile, mergerOptions)
    } else {
      // If no config file was provided, let GitMerger try to find one.
      merger = new GitMerger(null, mergerOptions)
    }

    // The action validates and commits the final tree itself, after the
    // post-merge hooks. A config file can override the action's options, so
    // read the effective validation setting before turning the library's own
    // validation and commit off.
    const jsonValidityEnabled = merger.checkJsonValidity
    merger.checkJsonValidity = false
    merger.createCommit = false

    let existingJsonErrors: JsonValidationError[] | Error = []
    const beforeWrite = jsonValidityEnabled
      ? async () => {
          try {
            existingJsonErrors = await merger.collectJsonValidationErrors()
          } catch (error) {
            existingJsonErrors = new Error(describeError(error))
          }
        }
      : undefined

    // The main commit this run builds on. Library 1.1.0 reports it as
    // mainHead; older releases do not, so read it here too. If main is not
    // checked out yet, the merger creates it, and it is read afterwards.
    const mainHeadBeforeRun = readBranchHead(gitRoot, mainBranch)

    let result: ActionMergerResult
    let readyToPublish = true
    try {
      if (seed === 'true' && !seedDecisionsFile) {
        const planned = await planSeed(
          merger as unknown as SeedCapableMerger,
          jsonMergeShopify as unknown as SeedLibrary,
          core
        )
        core.info(planned.report)
        core.setOutput('seedReport', planned.report)
        core.setOutput('seedDecisionsTemplate', planned.decisionsTemplate)
        result = {mainHead: planned.plan.mainHead, mergedFiles: []}
        readyToPublish = false
      } else if (seed === 'true') {
        result = await applySeed(
          merger as unknown as SeedCapableMerger,
          path.resolve(gitRoot, seedDecisionsFile),
          core,
          beforeWrite
        )
      } else {
        core.info('Running the GitMerger...')
        result = await merger.run(beforeWrite)
      }
    } catch (error) {
      // The seed reports every refusal (a dirty work tree, an undecided or
      // stale decision) by throwing, and run() can throw too. Report it
      // through the outputs like any other merge error.
      result = {hasErrors: true, error, mergedFiles: []}
    }
    const errorMessage = describeError(result.error)

    const mainHead =
      result.mainHead ||
      mainHeadBeforeRun ||
      readBranchHead(gitRoot, mainBranch)
    core.setOutput('mainHead', mainHead || '')

    let hasCommitted = false
    let publishError: string | null = null

    if (!result.hasConflict && !result.hasErrors && readyToPublish) {
      const finished = await finishMerge({
        gitRoot,
        mainBranch,
        jsonPaths,
        mergedFiles: result.mergedFiles || [],
        startCommit: mainHead,
        checkJsonValidity: jsonValidityEnabled,
        existingJsonErrors,
        failOnInvalidJson: failOnInvalidJson === 'true',
        createCommit: createCommitInput !== 'false',
        hooks: postMergeHooks,
        merger,
        logger: core
      })
      hasCommitted = finished.hasCommitted
      publishError = finished.error
    }

    // Output the result
    core.setOutput('hasConflict', result.hasConflict ? 'true' : 'false')
    core.setOutput(
      'hasErrors',
      result.hasErrors || publishError ? 'true' : 'false'
    )
    core.setOutput('error', errorMessage || publishError || '')
    core.setOutput('hasCommitted', hasCommitted ? 'true' : 'false')
    core.setOutput('mergedFiles', result.mergedFiles || '')
    core.setOutput('log', mergerLog.join('\n'))
    core.setOutput(
      'restoredLocaleKeys',
      JSON.stringify(result.restoredLocaleKeys || {})
    )
    core.setOutput(
      'resolvedConflicts',
      JSON.stringify(result.resolvedConflicts || {})
    )
    core.setOutput('baselineUpdated', (result.baselineUpdated || []).join(','))

    if (result.hasConflict) {
      core.error('Conflict merging JSON files...')
      core.setFailed('Conflict merging JSON files')
    }
    if (result.hasErrors) {
      core.error(errorMessage || 'Error merging JSON files...')
      core.setFailed(errorMessage || 'Error merging JSON files')
    }
    if (publishError) {
      core.setFailed(publishError)
    }
    if (hasCommitted) {
      core.info('Committed the merged JSON files...')
    }
    if (result.mergedFiles && result.mergedFiles.length > 0) {
      core.info(`Merged the following files: ${result.mergedFiles}`)
    } else {
      core.info('No files were merged...')
    }
  } catch (error) {
    if (error instanceof Error) core.setFailed(error.message)
  }
}

run()
