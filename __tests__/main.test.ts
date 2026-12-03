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

// Loads src/main.ts with the library and @actions/core mocked, runs it
// once with the given action inputs and returns the options GitMerger was
// constructed with.
const runActionWithInputs = async (
  inputs: Record<string, string>,
  runResult: Record<string, unknown> = {
    hasConflict: false,
    hasErrors: false,
    mergedFiles: []
  }
): Promise<{
  mergerOptions: Record<string, unknown>
  setFailed: jest.Mock
  outputs: Record<string, unknown>
}> => {
  const constructed: Record<string, unknown>[] = []
  const setFailed = jest.fn()
  const outputs: Record<string, unknown> = {}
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
    jest.doMock('@smartimpact-it/json-merge-shopify', () => ({
      GitMerger: jest.fn(
        (_config: unknown, options: Record<string, unknown>) => {
          constructed.push(options)
          return {
            run: async () => runResult,
            commit: async () => false
          }
        }
      )
    }))
    require('../src/main')
  })
  await new Promise(resolve => setImmediate(resolve))

  expect(constructed).toHaveLength(1)
  return {mergerOptions: constructed[0], setFailed, outputs}
}

describe('merger options', () => {
  test('keeps locale deletions from live disabled by default', async () => {
    const {mergerOptions, setFailed} = await runActionWithInputs({})

    expect(mergerOptions.allowLocaleDeletionsFromLive).toBe(false)
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('passes allow-locale-deletions-from-live to GitMerger', async () => {
    const {mergerOptions, setFailed} = await runActionWithInputs({
      'allow-locale-deletions-from-live': 'true'
    })

    expect(mergerOptions.allowLocaleDeletionsFromLive).toBe(true)
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('outputs the translation keys the safety net kept', async () => {
    const restoredLocaleKeys = {
      'locales/en.default.json': [
        'products.facets.active_filters_count_wrapped'
      ]
    }
    const {outputs, setFailed} = await runActionWithInputs(
      {},
      {
        hasConflict: false,
        hasErrors: false,
        mergedFiles: ['locales/en.default.json'],
        restoredLocaleKeys
      }
    )

    expect(JSON.parse(outputs.restoredLocaleKeys as string)).toEqual(
      restoredLocaleKeys
    )
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('outputs an empty object when no key was kept', async () => {
    const {outputs} = await runActionWithInputs({})

    expect(outputs.restoredLocaleKeys).toBe('{}')
  })

  test('maps allow-locale-deletions-from-live into the merge step', () => {
    expect(
      actionDefinition.inputs['allow-locale-deletions-from-live'].default
    ).toBe('false')
    const mergeStep = actionDefinition.runs.steps.find(
      (step: any) => step.id === 'merge-json'
    )
    expect(mergeStep.env.INPUT_ALLOW_LOCALE_DELETIONS_FROM_LIVE).toBe(
      '${{ inputs.allow-locale-deletions-from-live }}'
    )
    expect(actionDefinition.outputs.restoredLocaleKeys.value).toBe(
      '${{ steps.merge-json.outputs.restoredLocaleKeys }}'
    )
  })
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
})
