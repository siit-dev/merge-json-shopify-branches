import * as path from 'path'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'fs'
import {tmpdir} from 'os'
import {describe, expect, jest, test} from '@jest/globals'
import {ExecFileSyncOptions} from 'child_process'
import {
  GitStagingExecutor,
  stageAndCommitPostMergeChanges
} from '../src/git-staging'
import {
  buildPostMergeHookEnv,
  PostMergeHookExecutor,
  PostMergeHookLogger,
  resolvePostMergeHookOptions,
  runPostMergeHooks
} from '../src/post-merge'

const yaml = require('js-yaml')

const gitRoot = '/tmp/merge-json-shopify-branches'

const actionDefinition = yaml.load(
  readFileSync(path.join(__dirname, '../action.yml'), 'utf8')
) as any

interface ActionRun {
  mergerOptions: Record<string, unknown>
  merger: Record<string, any>
  // The merger's own validation and commit settings when run() was called.
  stateAtRun: Record<string, unknown> | null
  finishMerge: jest.Mock
  setFailed: jest.Mock
  outputs: Record<string, unknown>
}

// Loads src/main.ts with the library, @actions/core and the publishing
// step mocked, runs it once with the given action inputs, and reports what
// GitMerger and finishMerge received.
const runActionWithInputs = async (
  inputs: Record<string, string>,
  {
    instance = {},
    library = {},
    finishResult = {hasCommitted: false, error: null}
  }: {
    instance?: Record<string, unknown>
    // Extra module exports of the mocked library.
    library?: Record<string, unknown>
    finishResult?: {hasCommitted: boolean; error: string | null}
  } = {}
): Promise<ActionRun> => {
  const constructed: Record<string, unknown>[] = []
  const instances: Record<string, any>[] = []
  let stateAtRun: Record<string, unknown> | null = null
  const setFailed = jest.fn()
  const outputs: Record<string, unknown> = {}
  const finishMerge = jest.fn(async () => finishResult)
  const allInputs: Record<string, string> = {
    'create-commit': 'false',
    ...inputs
  }

  jest.isolateModules(() => {
    jest.doMock('@actions/core', () => ({
      getInput: jest.fn((name: string) => allInputs[name] || ''),
      info: jest.fn(),
      warning: jest.fn(),
      error: jest.fn(),
      setOutput: jest.fn((name: string, value: unknown) => {
        outputs[name] = value
      }),
      setFailed
    }))
    jest.doMock('../src/publish', () => ({
      readBranchHead: jest.fn(() => 'start-commit'),
      finishMerge
    }))
    jest.doMock('@smartimpact-it/json-merge-shopify', () => ({
      ...library,
      GitMerger: jest.fn(
        (_config: unknown, options: Record<string, unknown>) => {
          constructed.push(options)
          const merger: Record<string, any> = {
            checkJsonValidity: options.checkJsonValidity,
            createCommit: options.createCommit,
            run: jest.fn(async () => {
              stateAtRun = {
                checkJsonValidity: merger.checkJsonValidity,
                createCommit: merger.createCommit
              }
              return {
                hasConflict: false,
                hasErrors: false,
                mergedFiles: ['templates/index.json']
              }
            }),
            commit: async () => false,
            collectJsonValidationErrors: async () => [],
            ...instance
          }
          instances.push(merger)
          return merger
        }
      )
    }))
    require('../src/main')
  })
  await new Promise(resolve => setImmediate(resolve))

  expect(constructed).toHaveLength(1)
  return {
    mergerOptions: constructed[0],
    merger: instances[0],
    stateAtRun,
    finishMerge,
    setFailed,
    outputs
  }
}

const finishOptions = (run: ActionRun): Record<string, unknown> =>
  (run.finishMerge.mock.calls[0] as unknown[])[0] as Record<string, unknown>

describe('merger options', () => {
  test('uses the non-strict defaults', async () => {
    const {mergerOptions, setFailed} = await runActionWithInputs({})

    expect(mergerOptions.allowLocaleDeletionsFromLive).toBe(false)
    expect(mergerOptions.requireBaseline).toBe(false)
    expect(mergerOptions).not.toHaveProperty('liveDeployCommitPattern')
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('passes allow-locale-deletions-from-live to GitMerger', async () => {
    const {mergerOptions, setFailed} = await runActionWithInputs({
      'allow-locale-deletions-from-live': 'true'
    })

    expect(mergerOptions.allowLocaleDeletionsFromLive).toBe(true)
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('passes require-baseline and live-deploy-commit-pattern to GitMerger', async () => {
    const {mergerOptions, setFailed} = await runActionWithInputs({
      'require-baseline': 'true',
      'live-deploy-commit-pattern': '^Sync from production'
    })

    expect(mergerOptions.requireBaseline).toBe(true)
    expect(mergerOptions.liveDeployCommitPattern).toBe('^Sync from production')
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('maps the new inputs and outputs in action.yml', () => {
    const mergeStep = actionDefinition.runs.steps.find(
      (step: any) => step.id === 'merge-json'
    )
    const inputs: Record<string, string | undefined> = {
      'allow-locale-deletions-from-live': 'false',
      'require-baseline': 'false',
      'live-deploy-commit-pattern': undefined,
      seed: 'false',
      'seed-decisions-file': undefined
    }
    for (const [input, defaultValue] of Object.entries(inputs)) {
      expect(actionDefinition.inputs[input].default).toBe(defaultValue)
      const variable = `INPUT_${input.replace(/-/g, '_').toUpperCase()}`
      expect(mergeStep.env[variable]).toBe(`\${{ inputs.${input} }}`)
    }
    for (const output of [
      'mainHead',
      'restoredLocaleKeys',
      'resolvedConflicts',
      'baselineUpdated',
      'seedReport',
      'seedDecisionsTemplate'
    ]) {
      expect(actionDefinition.outputs[output].value).toBe(
        `\${{ steps.merge-json.outputs.${output} }}`
      )
    }
  })
})

describe('publishing after the merge', () => {
  test('turns off the merger’s own validation and commit, and validates the final tree instead', async () => {
    // As if a config file had turned validation and commits on.
    const run = await runActionWithInputs(
      {'create-commit': 'true', 'check-json-validity': 'false'},
      {instance: {checkJsonValidity: true, createCommit: true}}
    )

    expect(run.stateAtRun).toEqual({
      checkJsonValidity: false,
      createCommit: false
    })
    expect(run.finishMerge).toHaveBeenCalledTimes(1)
    expect(finishOptions(run)).toEqual(
      expect.objectContaining({
        mainBranch: 'main',
        mergedFiles: ['templates/index.json'],
        startCommit: 'start-commit',
        checkJsonValidity: true,
        createCommit: true,
        merger: run.merger
      })
    )
    expect(run.outputs.mainHead).toBe('start-commit')
    expect(run.setFailed).not.toHaveBeenCalled()
  })

  test('skips final validation when check-json-validity is false', async () => {
    const run = await runActionWithInputs({'check-json-validity': 'false'})

    expect(finishOptions(run).checkJsonValidity).toBe(false)
    expect(finishOptions(run).createCommit).toBe(false)
  })

  test('fails the run when validation or the head guard blocks the commit', async () => {
    const run = await runActionWithInputs(
      {'create-commit': 'true'},
      {finishResult: {hasCommitted: false, error: 'main moved'}}
    )

    expect(run.setFailed).toHaveBeenCalledWith('main moved')
    expect(run.outputs).toEqual(
      expect.objectContaining({
        hasCommitted: 'false',
        hasErrors: 'true',
        error: 'main moved'
      })
    )
  })

  test('publishes nothing after a conflict', async () => {
    const run = await runActionWithInputs(
      {'create-commit': 'true'},
      {instance: {run: async () => ({hasConflict: true})}}
    )

    expect(run.finishMerge).not.toHaveBeenCalled()
    expect(run.setFailed).toHaveBeenCalledWith('Conflict merging JSON files')
  })
})

describe('result outputs', () => {
  test('uses the main commit the library reports', async () => {
    const run = await runActionWithInputs(
      {},
      {
        instance: {
          run: async () => ({
            hasConflict: false,
            hasErrors: false,
            mergedFiles: [],
            mainHead: 'library-head'
          })
        }
      }
    )

    expect(finishOptions(run).startCommit).toBe('library-head')
    expect(run.outputs.mainHead).toBe('library-head')
  })

  test('outputs the kept keys, resolved conflicts and baseline paths', async () => {
    const restoredLocaleKeys = {'locales/en.default.json': ['general.hello']}
    const resolvedConflicts = {
      'templates/index.json': [
        {
          path: 'sections.main.settings.title',
          kind: 'conflict',
          resolution: 'theirs',
          ours: 'Main',
          theirs: 'Live',
          ancestor: 'Old'
        }
      ]
    }
    const run = await runActionWithInputs(
      {},
      {
        instance: {
          run: async () => ({
            hasConflict: false,
            hasErrors: false,
            mergedFiles: ['templates/index.json', 'locales/en.default.json'],
            restoredLocaleKeys,
            resolvedConflicts,
            baselineUpdated: ['templates/index.json', 'locales/en.default.json']
          })
        }
      }
    )

    expect(JSON.parse(run.outputs.restoredLocaleKeys as string)).toEqual(
      restoredLocaleKeys
    )
    expect(JSON.parse(run.outputs.resolvedConflicts as string)).toEqual(
      resolvedConflicts
    )
    expect(run.outputs.baselineUpdated).toBe(
      'templates/index.json,locales/en.default.json'
    )
  })

  test('outputs the message of an error object, such as a BaselineError', async () => {
    const error = new Error('templates/index.json has no baseline entry')
    error.name = 'BaselineError'
    const run = await runActionWithInputs(
      {'require-baseline': 'true'},
      {
        instance: {
          run: async () => ({hasErrors: true, error, mergedFiles: []})
        }
      }
    )

    expect(run.finishMerge).not.toHaveBeenCalled()
    expect(run.outputs.error).toBe('templates/index.json has no baseline entry')
    expect(run.setFailed).toHaveBeenCalledWith(
      'templates/index.json has no baseline entry'
    )
  })

  test('reports an exception from the merge through the outputs', async () => {
    const run = await runActionWithInputs(
      {},
      {
        instance: {
          run: async () => {
            throw new Error('git checkout failed')
          }
        }
      }
    )

    expect(run.outputs.hasErrors).toBe('true')
    expect(run.outputs.error).toBe('git checkout failed')
    expect(run.setFailed).toHaveBeenCalledWith('git checkout failed')
  })

  test('outputs empty values when the library reports none', async () => {
    const run = await runActionWithInputs({})

    expect(run.outputs.restoredLocaleKeys).toBe('{}')
    expect(run.outputs.resolvedConflicts).toBe('{}')
    expect(run.outputs.baselineUpdated).toBe('')
  })
})

describe('seed mode', () => {
  const seedLibrary = {
    formatSeedPlan: jest.fn(() => 'templates/index.json: 2 differences'),
    seedDecisionsTemplate: jest.fn(() => ({
      differences: [{keyPath: 'sections.main', decision: null}]
    }))
  }

  const writeDecisions = (content: string): string => {
    const directory = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'action-seed-'))
    )
    const file = path.join(directory, 'decisions.json')
    writeFileSync(file, content)
    return file
  }

  test('plans the seed without a decisions file, and commits nothing', async () => {
    const planSeed = jest.fn(async () => ({
      mainHead: 'plan-head',
      liveHead: 'live-head',
      files: ['templates/index.json'],
      differences: [{keyPath: 'sections.main'}]
    }))
    const run = await runActionWithInputs(
      {seed: 'true', 'create-commit': 'true'},
      {instance: {planSeed}, library: seedLibrary}
    )

    expect(planSeed).toHaveBeenCalledTimes(1)
    expect(run.merger.run).not.toHaveBeenCalled()
    expect(run.finishMerge).not.toHaveBeenCalled()
    expect(run.outputs.seedReport).toBe('templates/index.json: 2 differences')
    expect(JSON.parse(run.outputs.seedDecisionsTemplate as string)).toEqual({
      differences: [{keyPath: 'sections.main', decision: null}]
    })
    expect(run.outputs.mainHead).toBe('plan-head')
    expect(run.outputs.hasCommitted).toBe('false')
    expect(run.setFailed).not.toHaveBeenCalled()
  })

  test('applies the decisions file and publishes like a merge', async () => {
    const decisions = {
      differences: [{keyPath: 'sections.main', decision: 'take'}]
    }
    const file = writeDecisions(JSON.stringify(decisions))
    const applySeed = jest.fn(async () => ({
      hasCommitted: false,
      changedFiles: [
        'templates/index.json',
        '.github/live-mirror-baseline/index.json'
      ],
      mergedFiles: ['templates/index.json'],
      taken: 1,
      kept: 0,
      mainHead: 'seed-head',
      liveHead: 'live-head'
    }))
    try {
      const run = await runActionWithInputs(
        {
          seed: 'true',
          'seed-decisions-file': file,
          'create-commit': 'true'
        },
        {instance: {applySeed}, library: seedLibrary}
      )

      expect(run.merger.run).not.toHaveBeenCalled()
      expect(applySeed).toHaveBeenCalledWith(decisions, expect.any(Function))
      expect(finishOptions(run)).toEqual(
        expect.objectContaining({
          startCommit: 'seed-head',
          mergedFiles: ['templates/index.json'],
          createCommit: true
        })
      )
      expect(run.setFailed).not.toHaveBeenCalled()
    } finally {
      rmSync(path.dirname(file), {recursive: true, force: true})
    }
  })

  test('fails before seeding when the decisions file is not JSON', async () => {
    const file = writeDecisions('{"differences": [')
    const applySeed = jest.fn(async () => ({}))
    try {
      const run = await runActionWithInputs(
        {seed: 'true', 'seed-decisions-file': file},
        {instance: {applySeed}, library: seedLibrary}
      )

      expect(applySeed).not.toHaveBeenCalled()
      expect(run.finishMerge).not.toHaveBeenCalled()
      expect(run.outputs.hasErrors).toBe('true')
      expect(run.setFailed).toHaveBeenCalledWith(
        expect.stringContaining(
          `The seed decisions file ${file} is not valid JSON`
        )
      )
    } finally {
      rmSync(path.dirname(file), {recursive: true, force: true})
    }
  })

  test('reports a refused seed through the outputs', async () => {
    const file = writeDecisions('{"version": 1, "decisions": []}')
    const message = 'templates/index.json sections.main: decision is still null'
    const applySeed = jest.fn(async () => {
      throw new Error(message)
    })
    try {
      const run = await runActionWithInputs(
        {seed: 'true', 'seed-decisions-file': file, 'create-commit': 'true'},
        {instance: {applySeed}, library: seedLibrary}
      )

      expect(run.finishMerge).not.toHaveBeenCalled()
      expect(run.outputs).toEqual(
        expect.objectContaining({
          hasErrors: 'true',
          hasCommitted: 'false',
          error: message
        })
      )
      expect(run.setFailed).toHaveBeenCalledWith(message)
    } finally {
      rmSync(path.dirname(file), {recursive: true, force: true})
    }
  })

  test('reports a refused plan through the outputs', async () => {
    const message = 'The work tree has uncommitted changes.'
    const planSeed = jest.fn(async () => {
      throw new Error(message)
    })
    const run = await runActionWithInputs(
      {seed: 'true'},
      {instance: {planSeed}, library: seedLibrary}
    )

    expect(run.outputs.seedReport).toBeUndefined()
    expect(run.outputs.hasErrors).toBe('true')
    expect(run.outputs.error).toBe(message)
    expect(run.setFailed).toHaveBeenCalledWith(message)
  })

  test.each([
    ['planning', {}],
    ['applying', {'seed-decisions-file': 'seed/decisions.json'}]
  ])(
    'fails clearly when the bundled library cannot seed (%s)',
    async (_mode, inputs) => {
      const run = await runActionWithInputs({seed: 'true', ...inputs})

      expect(run.merger.run).not.toHaveBeenCalled()
      expect(run.finishMerge).not.toHaveBeenCalled()
      expect(run.setFailed).toHaveBeenCalledWith(
        'Seed mode needs @smartimpact-it/json-merge-shopify 1.1.0 or newer, and the bundled version has no seed command.'
      )
    }
  )
})

const createLogger = (): jest.Mocked<PostMergeHookLogger> => ({
  info: jest.fn(),
  warning: jest.fn(),
  error: jest.fn()
})

const createExecutor = (): jest.MockedFunction<PostMergeHookExecutor> => {
  return jest.fn(() => '') as jest.MockedFunction<PostMergeHookExecutor>
}

const createGitExecutor = (
  hasStagedChanges: boolean,
  status = ''
): jest.MockedFunction<GitStagingExecutor> => {
  return jest.fn(
    (_file: string, args: string[], _options: ExecFileSyncOptions): string => {
      if (args.includes('status')) {
        return status
      }

      if (args.includes('diff') && hasStagedChanges) {
        throw {status: 1}
      }

      return ''
    }
  ) as jest.MockedFunction<GitStagingExecutor>
}

describe('post-merge hooks', () => {
  test.each(['node', 'shell'])(
    'runs real %s hooks from the consumer repository',
    type => {
      const root = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'action-hooks-'))
      )
      const repository = path.join(root, 'consumer repo')
      mkdirSync(repository)
      writeFileSync(path.join(repository, 'sentinel.txt'), 'consumer data')
      writeFileSync(
        path.join(repository, 'hook.cjs'),
        "const fs = require('fs'); fs.writeFileSync('result.txt', fs.readFileSync('sentinel.txt', 'utf8'));"
      )
      try {
        runPostMergeHooks(
          {
            postMergeNodeScript: type === 'node' ? 'hook.cjs' : '',
            postMergeScript: type === 'shell' ? 'node hook.cjs' : '',
            continueOnError: false
          },
          {
            gitRoot: repository,
            mergedFiles: [],
            hasConflict: false,
            hasErrors: false
          },
          createLogger()
        )
        expect(readFileSync(path.join(repository, 'result.txt'), 'utf8')).toBe(
          'consumer data'
        )
      } finally {
        rmSync(root, {recursive: true, force: true})
      }
    }
  )

  test('runs post-merge-node-script as a Node script', () => {
    const logger = createLogger()
    const executor = createExecutor()

    runPostMergeHooks(
      {
        postMergeNodeScript: 'scripts/post-merge.js',
        postMergeScript: '',
        continueOnError: false
      },
      {
        gitRoot,
        mergedFiles: ['templates/index.json'],
        hasConflict: false,
        hasErrors: false
      },
      logger,
      executor
    )

    const scriptPath = path.resolve(gitRoot, 'scripts/post-merge.js')
    expect(executor).toHaveBeenCalledWith(
      `node '${scriptPath}'`,
      expect.objectContaining({
        env: expect.objectContaining({
          MERGED_FILES: 'templates/index.json',
          HAS_CONFLICT: 'false',
          HAS_ERRORS: 'false',
          GIT_ROOT: gitRoot
        }),
        stdio: 'inherit'
      })
    )
  })

  test('runs post-merge-script as the raw command', () => {
    const logger = createLogger()
    const executor = createExecutor()

    runPostMergeHooks(
      {
        postMergeNodeScript: '',
        postMergeScript: 'npm run theme:build',
        continueOnError: false
      },
      {
        gitRoot,
        mergedFiles: [],
        hasConflict: false,
        hasErrors: false
      },
      logger,
      executor
    )

    expect(executor).toHaveBeenCalledWith(
      'npm run theme:build',
      expect.any(Object)
    )
    expect(executor.mock.calls[0][0]).not.toContain('node ')
  })

  test('supports postMergeCommand through the same hook option', () => {
    const logger = createLogger()
    const options = resolvePostMergeHookOptions(
      {
        postMergeNodeScript: '',
        postMergeScript: '',
        postMergeCommand: '',
        postMergeCommandAlias: 'echo from-camel-case-alias',
        continueOnError: '',
        continueOnErrorAlias: ''
      },
      logger
    )

    expect(options.postMergeScript).toBe('echo from-camel-case-alias')
  })

  test('prefers post-merge-command over postMergeCommand', () => {
    const logger = createLogger()
    const options = resolvePostMergeHookOptions(
      {
        postMergeNodeScript: '',
        postMergeScript: '',
        postMergeCommand: 'echo from-kebab-case',
        postMergeCommandAlias: 'echo from-camel-case',
        continueOnError: '',
        continueOnErrorAlias: ''
      },
      logger
    )

    expect(options.postMergeScript).toBe('echo from-kebab-case')
    expect(logger.warning.mock.calls).toContainEqual([
      'Both post-merge-command and postMergeCommand were provided. Using post-merge-command.'
    ])
  })

  test('prefers post-merge-script over command aliases', () => {
    const logger = createLogger()
    const options = resolvePostMergeHookOptions(
      {
        postMergeNodeScript: '',
        postMergeScript: 'echo from-script',
        postMergeCommand: 'echo from-command',
        postMergeCommandAlias: '',
        continueOnError: '',
        continueOnErrorAlias: ''
      },
      logger
    )

    expect(options.postMergeScript).toBe('echo from-script')
    expect(logger.warning.mock.calls).toContainEqual([
      'Both post-merge-script and post-merge-command were provided. Using post-merge-script.'
    ])
  })

  test('supports the camelCase continue-on-error alias', () => {
    const logger = createLogger()
    const options = resolvePostMergeHookOptions(
      {
        postMergeNodeScript: '',
        postMergeScript: '',
        postMergeCommand: '',
        postMergeCommandAlias: '',
        continueOnError: '',
        continueOnErrorAlias: 'true'
      },
      logger
    )

    expect(options.continueOnError).toBe(true)
  })

  test('runs node script before raw script when both are provided', () => {
    const logger = createLogger()
    const executor = createExecutor()

    runPostMergeHooks(
      {
        postMergeNodeScript: 'post-merge.js',
        postMergeScript: 'echo raw script',
        continueOnError: false
      },
      {
        gitRoot,
        mergedFiles: [],
        hasConflict: false,
        hasErrors: false
      },
      logger,
      executor
    )

    expect(executor).toHaveBeenNthCalledWith(
      1,
      `node '${path.resolve(gitRoot, 'post-merge.js')}'`,
      expect.any(Object)
    )
    expect(executor).toHaveBeenNthCalledWith(
      2,
      'echo raw script',
      expect.any(Object)
    )
  })

  test('throws when a hook fails by default', () => {
    const logger = createLogger()
    const executor = jest.fn(() => {
      throw new Error('boom')
    }) as jest.MockedFunction<PostMergeHookExecutor>

    expect(() =>
      runPostMergeHooks(
        {
          postMergeNodeScript: '',
          postMergeScript: 'exit 1',
          continueOnError: false
        },
        {
          gitRoot,
          mergedFiles: [],
          hasConflict: false,
          hasErrors: false
        },
        logger,
        executor
      )
    ).toThrow('post-merge script failed: boom')
  })

  test('continues when a hook fails and continue-on-error is enabled', () => {
    const logger = createLogger()
    const executor = jest.fn(() => {
      throw new Error('boom')
    }) as jest.MockedFunction<PostMergeHookExecutor>

    expect(() =>
      runPostMergeHooks(
        {
          postMergeNodeScript: '',
          postMergeScript: 'exit 1',
          continueOnError: true
        },
        {
          gitRoot,
          mergedFiles: [],
          hasConflict: false,
          hasErrors: false
        },
        logger,
        executor
      )
    ).not.toThrow()
    expect(logger.error.mock.calls).toContainEqual([
      'post-merge script failed: boom'
    ])
    expect(logger.warning.mock.calls).toContainEqual([
      'Continuing after failed post-merge script.'
    ])
  })

  test('builds the hook environment variables', () => {
    expect(
      buildPostMergeHookEnv({
        gitRoot,
        mergedFiles: ['a.json', 'b.json'],
        hasConflict: false,
        hasErrors: true
      })
    ).toEqual(
      expect.objectContaining({
        MERGED_FILES: 'a.json,b.json',
        HAS_CONFLICT: 'false',
        HAS_ERRORS: 'true',
        GIT_ROOT: gitRoot
      })
    )
  })
})

describe('post-merge staging and commit', () => {
  test('stages post-merge changes before checking for a commit', async () => {
    const logger = createLogger()
    const executor = createGitExecutor(true, 'M  templates/index.json\n')
    const commit = jest.fn(async () => true)

    await stageAndCommitPostMergeChanges({
      gitRoot,
      commit,
      logger,
      executor
    })

    expect(executor).toHaveBeenNthCalledWith(
      1,
      'git',
      ['-C', gitRoot, 'add', '-A'],
      expect.objectContaining({stdio: 'inherit'})
    )
    expect(executor).toHaveBeenNthCalledWith(
      3,
      'git',
      ['-C', gitRoot, 'diff', '--cached', '--quiet'],
      expect.objectContaining({stdio: 'ignore'})
    )
  })

  test('commits when post-merge changes are staged', async () => {
    const logger = createLogger()
    const executor = createGitExecutor(true, 'M  templates/index.json\n')
    const commit = jest.fn(async () => true)

    const hasCommitted = await stageAndCommitPostMergeChanges({
      gitRoot,
      commit,
      logger,
      executor
    })

    expect(hasCommitted).toBe(true)
    expect(commit).toHaveBeenCalledTimes(1)
    expect(logger.info.mock.calls).toContainEqual(['Creating the commit...'])
  })

  test('skips commit when there are no staged changes', async () => {
    const logger = createLogger()
    const executor = createGitExecutor(false)
    const commit = jest.fn(async () => true)

    const hasCommitted = await stageAndCommitPostMergeChanges({
      gitRoot,
      commit,
      logger,
      executor
    })

    expect(hasCommitted).toBe(false)
    expect(commit).not.toHaveBeenCalled()
    expect(logger.info.mock.calls).toContainEqual([
      'No staged changes to commit after post-merge hooks.'
    ])
  })

  test('runs beforeCommit on the staged tree, then commits', async () => {
    const order: string[] = []
    const executor = createGitExecutor(true, 'M  templates/index.json\n')
    const commit = jest.fn(async () => {
      order.push('commit')
      return true
    })

    const hasCommitted = await stageAndCommitPostMergeChanges({
      gitRoot,
      commit,
      logger: createLogger(),
      executor,
      beforeCommit: async () => {
        // Staging has happened by now.
        expect(executor).toHaveBeenCalledWith(
          'git',
          ['-C', gitRoot, 'add', '-A'],
          expect.anything()
        )
        order.push('beforeCommit')
      }
    })

    expect(hasCommitted).toBe(true)
    expect(order).toEqual(['beforeCommit', 'commit'])
  })

  test('does not commit when beforeCommit throws', async () => {
    const commit = jest.fn(async () => true)

    await expect(
      stageAndCommitPostMergeChanges({
        gitRoot,
        commit,
        logger: createLogger(),
        executor: createGitExecutor(true, 'M  templates/index.json\n'),
        beforeCommit: async () => {
          throw new Error('invalid JSON')
        }
      })
    ).rejects.toThrow('invalid JSON')
    expect(commit).not.toHaveBeenCalled()
  })

  test('skips beforeCommit when nothing is staged', async () => {
    const beforeCommit = jest.fn(async () => undefined)

    await stageAndCommitPostMergeChanges({
      gitRoot,
      commit: jest.fn(async () => true),
      logger: createLogger(),
      executor: createGitExecutor(false),
      beforeCommit
    })

    expect(beforeCommit).not.toHaveBeenCalled()
  })
})
