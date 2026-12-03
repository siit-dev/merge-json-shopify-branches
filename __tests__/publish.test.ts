import {execFileSync} from 'child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'fs'
import {tmpdir} from 'os'
import path from 'path'
import {afterEach, describe, expect, jest, test} from '@jest/globals'
import {
  assertMainUnchanged,
  finishMerge,
  FinishMergeOptions,
  listJsonFilesToValidate,
  PublishBlockedError,
  PublishingMerger,
  readBranchHead
} from '../src/publish'
import {PostMergeHookLogger} from '../src/post-merge'

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, {cwd, encoding: 'utf8', stdio: 'pipe'}).trim()

const configureIdentity = (repository: string): void => {
  git(repository, ['config', 'user.name', 'Test'])
  git(repository, ['config', 'user.email', 'test@example.com'])
  git(repository, ['config', 'commit.gpgsign', 'false'])
}

const writeFile = (file: string, content: string): void => {
  mkdirSync(path.dirname(file), {recursive: true})
  writeFileSync(file, content)
}

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, {recursive: true, force: true})
  }
})

interface Fixture {
  root: string
  repository: string
  remote: string
  startCommit: string
  hook: (body: string) => string
}

// A theme repository on main with an origin remote, where the merger has
// already staged a merged template, as GitMerger.run() leaves it.
const createFixture = (): Fixture => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'action-publish-')))
  roots.push(root)
  const repository = path.join(root, 'theme repo')
  const remote = path.join(root, 'remote.git')

  mkdirSync(repository)
  git(repository, ['init', '-q', '-b', 'main'])
  configureIdentity(repository)
  writeFile(path.join(repository, '.gitignore'), 'templates/ignored.json\n')
  writeFile(path.join(repository, 'templates/index.json'), '{"sections": {}}\n')
  writeFile(path.join(repository, 'locales/en.default.json'), '{}\n')
  writeFile(path.join(repository, 'config/settings_data.json'), '{}\n')
  git(repository, ['add', '-A'])
  git(repository, ['commit', '-q', '-m', 'Initial theme'])

  git(root, ['init', '-q', '--bare', '-b', 'main', remote])
  git(repository, ['remote', 'add', 'origin', remote])
  git(repository, ['push', '-q', 'origin', 'main'])
  const startCommit = git(repository, ['rev-parse', 'HEAD'])

  // The merge result, staged by the merger.
  writeFile(
    path.join(repository, 'templates/index.json'),
    '{"sections": {"merged": {"type": "main"}}}\n'
  )
  git(repository, ['add', 'templates/index.json'])

  // Writes a hook script outside the repository and returns its command.
  // The script moves into the fixture repository first, so that it never
  // touches the checkout running the tests, whatever directory the hook
  // runner starts it in.
  const hook = (body: string): string => {
    const script = path.join(root, `hook-${Math.random()}.cjs`)
    writeFileSync(
      script,
      `process.chdir(${JSON.stringify(
        repository
      )});\nconst fs = require('fs');\n${body}\n`
    )
    return `node '${script}'`
  }

  return {root, repository, remote, startCommit, hook}
}

const createLogger = (): jest.Mocked<PostMergeHookLogger> => ({
  info: jest.fn(),
  warning: jest.fn(),
  error: jest.fn()
})

// A merger whose collectJsonValidationErrors records what it saw and whose commit makes a
// real commit, like GitMerger.commit().
const createMerger = (
  repository: string,
  isValid = true
): jest.Mocked<PublishingMerger> & {seen: Record<string, string>[]} => {
  const seen: Record<string, string>[] = []
  return {
    seen,
    collectJsonValidationErrors: jest.fn(async (files: string[]) => {
      const snapshot: Record<string, string> = {}
      for (const file of files) {
        const absolute = path.join(repository, file)
        snapshot[file] = existsSync(absolute)
          ? readFileSync(absolute, 'utf8')
          : '<missing>'
      }
      seen.push(snapshot)
      return isValid
        ? []
        : [
            {
              filePath: 'templates/index.json',
              message: 'New error',
              startRow: 1,
              startColumn: 1
            }
          ]
    }),
    commit: jest.fn(async () => {
      git(repository, ['commit', '-q', '-m', '[AUTOMATED] Sync'])
      return true
    })
  }
}

const options = (
  fixture: Fixture,
  merger: PublishingMerger,
  overrides: Partial<FinishMergeOptions> = {}
): FinishMergeOptions => ({
  gitRoot: fixture.repository,
  mainBranch: 'main',
  jsonPaths: ['templates/**/*.json', 'locales/*.json'],
  mergedFiles: ['templates/index.json'],
  startCommit: fixture.startCommit,
  checkJsonValidity: true,
  createCommit: true,
  hooks: {postMergeNodeScript: '', postMergeScript: '', continueOnError: false},
  merger,
  logger: createLogger(),
  ...overrides
})

describe('finishMerge', () => {
  test('validates the final tree after the post-merge hook and commits it', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)
    writeFile(
      path.join(fixture.repository, 'templates/ignored.json'),
      '{"ignored": true}\n'
    )
    const hook = fixture.hook(`
      fs.writeFileSync('templates/hook.json', '{"from": "hook"}\\n')
      fs.writeFileSync('config/settings_data.json', '{"filled": true}\\n')
    `)

    const result = await finishMerge(
      options(fixture, merger, {
        hooks: {
          postMergeNodeScript: '',
          postMergeScript: hook,
          continueOnError: false
        }
      })
    )

    expect(result).toEqual({hasCommitted: true, error: null})
    expect(merger.collectJsonValidationErrors).toHaveBeenCalledTimes(1)
    const validated = merger.seen[0]
    // The hook's output existed when validation ran.
    expect(validated['templates/hook.json']).toBe('{"from": "hook"}\n')
    // A JSON file the hook changed outside json-paths is validated too.
    expect(validated['config/settings_data.json']).toBe('{"filled": true}\n')
    // Unchanged files that match json-paths are still selected.
    expect(Object.keys(validated)).toEqual(
      expect.arrayContaining([
        'templates/index.json',
        'locales/en.default.json'
      ])
    )
    expect(Object.keys(validated)).not.toContain('templates/ignored.json')
    expect(merger.commit).toHaveBeenCalledTimes(1)

    const committed = git(fixture.repository, [
      'show',
      '--name-only',
      '--format=',
      'HEAD'
    ]).split('\n')
    expect(committed.sort()).toEqual([
      'config/settings_data.json',
      'templates/hook.json',
      'templates/index.json'
    ])
    expect(git(fixture.repository, ['rev-parse', 'HEAD^'])).toBe(
      fixture.startCommit
    )
  })

  test('commits nothing when the final tree is invalid', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository, false)

    const result = await finishMerge(
      options(fixture, merger, {failOnInvalidJson: true})
    )

    expect(result).toEqual({
      hasCommitted: false,
      error: 'There are errors in the JSON files. Please fix them first.'
    })
    expect(merger.commit).not.toHaveBeenCalled()
    expect(git(fixture.repository, ['rev-parse', 'HEAD'])).toBe(
      fixture.startCommit
    )
  })

  test('without fail-on-invalid-json, commits and warns when the final tree is invalid', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository, false)
    const logger = createLogger()

    const result = await finishMerge(
      options(fixture, merger, {failOnInvalidJson: false, logger})
    )

    expect(result).toEqual({hasCommitted: true, error: null})
    expect(merger.collectJsonValidationErrors).toHaveBeenCalledTimes(1)
    expect(merger.commit).toHaveBeenCalledTimes(1)
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        'Committing because fail-on-invalid-json is false.'
      )
    )
  })

  test('reports existing errors and allows an unrelated change', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)
    const issue = {
      filePath: 'locales/en.default.json',
      message: 'Existing translation error',
      startRow: 15,
      startColumn: 1
    }
    merger.collectJsonValidationErrors.mockResolvedValueOnce([issue])
    const logger = createLogger()
    const result = await finishMerge(
      options(fixture, merger, {
        existingJsonErrors: [{...issue, startRow: 10}],
        logger
      })
    )

    expect(result).toEqual({hasCommitted: true, error: null})
    expect(logger.warning).toHaveBeenCalledWith(
      'Shopify Theme Check found 1 existing JSON error(s).'
    )
  })

  test('blocks another occurrence of an existing error', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)
    const issue = {
      filePath: 'locales/en.default.json',
      message: 'Duplicate error',
      startRow: 15,
      startColumn: 1
    }
    merger.collectJsonValidationErrors.mockResolvedValueOnce([
      issue,
      {...issue, startRow: 16}
    ])
    const result = await finishMerge(
      options(fixture, merger, {existingJsonErrors: [issue]})
    )

    expect(result.hasCommitted).toBe(false)
    expect(merger.commit).not.toHaveBeenCalled()
  })

  test('blocks malformed schema written by a hook before invoking Theme Check', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)
    const hook = fixture.hook(
      "fs.writeFileSync('locales/fr.schema.json', '{ broken')"
    )
    const result = await finishMerge(
      options(fixture, merger, {
        hooks: {
          postMergeNodeScript: '',
          postMergeScript: hook,
          continueOnError: false
        },
        failOnInvalidJson: false
      })
    )

    expect(result.hasCommitted).toBe(false)
    expect(result.error).toContain('locales/fr.schema.json')
    expect(merger.collectJsonValidationErrors).not.toHaveBeenCalled()
    expect(merger.commit).not.toHaveBeenCalled()
  })

  test('a failing hook publishes nothing', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)

    await expect(
      finishMerge(
        options(fixture, merger, {
          hooks: {
            postMergeNodeScript: '',
            postMergeScript: 'exit 3',
            continueOnError: false
          }
        })
      )
    ).rejects.toThrow('post-merge script failed')

    expect(merger.collectJsonValidationErrors).not.toHaveBeenCalled()
    expect(merger.commit).not.toHaveBeenCalled()
    expect(git(fixture.repository, ['rev-parse', 'HEAD'])).toBe(
      fixture.startCommit
    )
  })

  test('commits nothing when main moved on origin during the run', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)
    const other = path.join(fixture.root, 'other clone')
    git(fixture.root, ['clone', '-q', fixture.remote, other])
    configureIdentity(other)
    writeFile(path.join(other, 'locales/en.default.json'), '{"new": "key"}\n')
    git(other, ['commit', '-q', '-am', 'Developer change'])
    git(other, ['push', '-q', 'origin', 'main'])
    const movedTo = git(other, ['rev-parse', 'HEAD'])

    const result = await finishMerge(options(fixture, merger))

    expect(result.hasCommitted).toBe(false)
    expect(result.error).toBe(
      `"main" moved on "origin" from ${fixture.startCommit} to ${movedTo} during the run. Nothing was committed; the next run merges from the new head.`
    )
    expect(merger.collectJsonValidationErrors).toHaveBeenCalledTimes(1)
    expect(merger.commit).not.toHaveBeenCalled()
    expect(git(fixture.repository, ['rev-parse', 'HEAD'])).toBe(
      fixture.startCommit
    )
  })

  test('commits nothing when a hook committed on main', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)
    const hook = fixture.hook(`
      require('child_process').execFileSync('git', ['commit', '-q', '-m', 'Hook commit'])
      fs.writeFileSync('templates/after.json', '{}\\n')
    `)

    const result = await finishMerge(
      options(fixture, merger, {
        hooks: {
          postMergeNodeScript: '',
          postMergeScript: hook,
          continueOnError: false
        }
      })
    )

    const head = git(fixture.repository, ['rev-parse', 'HEAD'])
    expect(head).not.toBe(fixture.startCommit)
    expect(result).toEqual({
      hasCommitted: false,
      error: `"main" moved locally from ${fixture.startCommit} to ${head} during the run, for example through a commit in a post-merge hook. Nothing was committed.`
    })
    expect(merger.commit).not.toHaveBeenCalled()
  })

  test('without a remote, checks only the local head', async () => {
    const fixture = createFixture()
    git(fixture.repository, ['remote', 'remove', 'origin'])
    const merger = createMerger(fixture.repository)
    const logger = createLogger()

    const result = await finishMerge(options(fixture, merger, {logger}))

    expect(result).toEqual({hasCommitted: true, error: null})
    expect(logger.warning.mock.calls).toContainEqual([
      'There is no "origin" remote, so only the local "main" head was checked.'
    ])
  })

  test('skips validation when it is turned off', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository, false)

    const result = await finishMerge(
      options(fixture, merger, {checkJsonValidity: false})
    )

    expect(result).toEqual({hasCommitted: true, error: null})
    expect(merger.collectJsonValidationErrors).not.toHaveBeenCalled()
  })

  test('without create-commit, validates the hook output but stages and commits nothing', async () => {
    const fixture = createFixture()
    const merger = createMerger(fixture.repository)
    const hook = fixture.hook(
      `fs.writeFileSync('templates/hook.json', '{"from": "hook"}\\n')`
    )

    const result = await finishMerge(
      options(fixture, merger, {
        createCommit: false,
        hooks: {
          postMergeNodeScript: '',
          postMergeScript: hook,
          continueOnError: false
        }
      })
    )

    expect(result).toEqual({hasCommitted: false, error: null})
    expect(merger.seen[0]['templates/hook.json']).toBe('{"from": "hook"}\n')
    expect(merger.commit).not.toHaveBeenCalled()
    expect(
      git(fixture.repository, ['diff', '--cached', '--name-only']).split('\n')
    ).toEqual(['templates/index.json'])
  })
})

describe('head guard', () => {
  test('reads the head of a local branch', () => {
    const fixture = createFixture()

    expect(readBranchHead(fixture.repository, 'main')).toBe(fixture.startCommit)
    expect(readBranchHead(fixture.repository, 'missing')).toBeNull()
  })

  test('refuses to publish without a start commit', () => {
    const fixture = createFixture()

    expect(() =>
      assertMainUnchanged({
        gitRoot: fixture.repository,
        mainBranch: 'main',
        startCommit: null,
        logger: createLogger()
      })
    ).toThrow(PublishBlockedError)
  })

  test('refuses to publish from another branch', () => {
    const fixture = createFixture()
    git(fixture.repository, ['switch', '-q', '-c', 'feature'])

    expect(() =>
      assertMainUnchanged({
        gitRoot: fixture.repository,
        mainBranch: 'main',
        startCommit: fixture.startCommit,
        logger: createLogger()
      })
    ).toThrow('Expected to commit on "main", but HEAD is on "feature".')
  })

  test('refuses to publish when origin cannot be read', () => {
    const fixture = createFixture()
    git(fixture.repository, [
      'remote',
      'set-url',
      'origin',
      path.join(fixture.root, 'missing.git')
    ])

    expect(() =>
      assertMainUnchanged({
        gitRoot: fixture.repository,
        mainBranch: 'main',
        startCommit: fixture.startCommit,
        logger: createLogger()
      })
    ).toThrow(/^Could not read "main" from "origin"/)
  })

  test('lists only existing, non-ignored JSON files', () => {
    const fixture = createFixture()
    writeFile(path.join(fixture.repository, 'templates/ignored.json'), '{}\n')
    git(fixture.repository, ['rm', '-q', 'locales/en.default.json'])

    expect(
      listJsonFilesToValidate(fixture.repository, [
        'templates/**/*.json',
        'locales/*.json',
        ''
      ]).paths.sort()
    ).toEqual(['templates/index.json'])
  })

  test('includes changed schema files and skips unchanged schema files', () => {
    const fixture = createFixture()
    writeFile(path.join(fixture.repository, 'locales/fr.schema.json'), '{}\n')
    writeFile(
      path.join(fixture.repository, 'config/settings_schema.json'),
      '[]\n'
    )
    git(fixture.repository, ['add', '-A'])
    git(fixture.repository, ['commit', '-q', '-m', 'Schema files'])
    // Changed afterwards, as a hook might.
    writeFile(
      path.join(fixture.repository, 'locales/fr.schema.json'),
      '{"changed": true}\n'
    )
    writeFile(path.join(fixture.repository, 'locales/de.schema.json'), '{}\n')

    expect(
      listJsonFilesToValidate(fixture.repository, [
        'templates/**/*.json',
        'locales/*.json',
        'config/*.json'
      ]).paths.sort()
    ).toEqual([
      'config/settings_data.json',
      'locales/de.schema.json',
      'locales/en.default.json',
      'locales/fr.schema.json',
      'templates/index.json'
    ])
  })
})
