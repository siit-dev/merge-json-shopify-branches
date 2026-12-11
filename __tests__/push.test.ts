import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {spawnSync} from 'child_process'
import {createRequire} from 'module'
import {afterEach, describe, expect, test} from '@jest/globals'

const yaml = createRequire(__filename)('js-yaml')
const action = yaml.load(
  fs.readFileSync(path.join(__dirname, '..', 'action.yml'), 'utf8')
) as {runs: {steps: {name?: string; run?: string}[]}}
const pushStep = action.runs.steps.find(
  step => step.name === 'Push the changes, if there are any'
)!
const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, {recursive: true, force: true})
  }
})

function runPush(
  ahead: boolean,
  pushStatus: number
): {status: number | null; stdout: string; calls: string[]} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-json-push-'))
  temporaryDirectories.push(root)
  const log = path.join(root, 'git.log')
  fs.writeFileSync(
    path.join(root, 'git'),
    `#!/bin/sh
printf '%s\\n' "$1" >> "$TEST_GIT_LOG"
case "$1" in
  status) printf '%s\\n' "$TEST_GIT_STATUS" ;;
  push) exit "$TEST_GIT_PUSH_STATUS" ;;
  *) exit 1 ;;
esac
`,
    {mode: 0o755}
  )
  const {status, stdout} = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', pushStep.run!],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${root}${path.delimiter}${process.env.PATH}`,
        TEST_GIT_LOG: log,
        TEST_GIT_STATUS: ahead
          ? "Your branch is ahead of 'origin/main' by 1 commit."
          : "Your branch is up to date with 'origin/main'.",
        TEST_GIT_PUSH_STATUS: String(pushStatus)
      }
    }
  )
  return {
    status,
    stdout,
    calls: fs.readFileSync(log, 'utf8').trim().split('\n')
  }
}

describe('push after commit', () => {
  test('pushes and reports success when the branch is ahead', () => {
    const {status, stdout, calls} = runPush(true, 0)
    expect(status).toBe(0)
    expect(stdout).toContain('Pushed changes')
    expect(calls).toEqual(['status', 'push'])
  })

  test('preserves the git push exit status on failure', () => {
    const {status, stdout, calls} = runPush(true, 2)
    expect(status).toBe(2)
    expect(stdout).not.toContain('No changes to push')
    expect(calls).toEqual(['status', 'push'])
  })

  test('reports nothing to push when the branch is up to date', () => {
    const {status, stdout, calls} = runPush(false, 0)
    expect(status).toBe(0)
    expect(stdout).toContain('No changes to push')
    expect(calls).toEqual(['status'])
  })
})
