import {execFileSync} from 'child_process'
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import path from 'path'
import {test, expect} from '@jest/globals'
const yaml = require('js-yaml')

const action = yaml.load(
  readFileSync(path.join(__dirname, '../action.yml'), 'utf8')
) as any
const configure = action.runs.steps.find(
  (step: any) => step.name === 'Configure private Shopify CLI'
).run
const cache = action.runs.steps.find(
  (step: any) => step.name === 'Cache Shopify CLI'
).with
const script = action.runs.steps.find(
  (step: any) => step.name === 'Install Shopify CLI'
).run

test('allows custom checks by default', () => {
  expect(action.inputs['allow-custom-checks']).toMatchObject({
    required: false,
    default: 'true'
  })
})

test('passes the custom check setting to Shopify CLI', () => {
  const step = action.runs.steps.find(
    (step: any) => step.name === 'Run the merge code'
  )
  expect(step.env.SHOPIFY_FLAG_ALLOW_CUSTOM_CHECKS).toBe(
    "${{ inputs.allow-custom-checks == 'true' && '1' || '0' }}"
  )
})

test('uses the same version in all private Shopify CLI steps', () => {
  const versionsByStep = [configure, JSON.stringify(cache), script].map(
    step => step.match(/\b5\.\d+\.\d+\b/g) ?? []
  )
  for (const versions of versionsByStep) {
    expect(versions.length).toBeGreaterThan(0)
  }
  expect([...new Set(versionsByStep.flat())]).toHaveLength(1)
})

test('installs and checks the private v5 binary even when an older global CLI exists', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'action-cli-'))
  const bin = path.join(root, 'bin')
  const prefix = path.join(root, '.npm-global-shopify/5.2.3')
  mkdirSync(bin)
  const marker = path.join(root, 'global-called')
  writeFileSync(
    path.join(bin, 'shopify'),
    `#!/bin/sh\ntouch '${marker}'\necho 3.94.3\n`,
    {mode: 0o755}
  )
  writeFileSync(
    path.join(bin, 'npm'),
    `#!${process.execPath}\nconst fs=require('fs'); const p=process.env.SHOPIFY_CLI_PREFIX; fs.writeFileSync(process.env.TEST_ARGS, JSON.stringify(process.argv.slice(2))); fs.mkdirSync(p+'/node_modules/.bin',{recursive:true}); fs.writeFileSync(p+'/node_modules/.bin/shopify', '#!/bin/sh\\necho 5.2.3\\n',{mode:0o755});\n`,
    {mode: 0o755}
  )
  try {
    const env = {
      ...process.env,
      HOME: root,
      GITHUB_ENV: path.join(root, 'github-env'),
      GITHUB_PATH: path.join(root, 'github-path'),
      PATH: bin + path.delimiter + process.env.PATH,
      SHOPIFY_CLI_PREFIX: prefix,
      TEST_ARGS: path.join(root, 'args')
    }
    execFileSync('bash', ['-e', '-c', configure], {env, stdio: 'pipe'})
    expect(readFileSync(env.GITHUB_ENV, 'utf8')).toContain(
      `SHOPIFY_CLI_PREFIX=${prefix}`
    )
    execFileSync('bash', ['-e', '-c', script], {env, stdio: 'pipe'})
    expect(readFileSync(env.TEST_ARGS, 'utf8')).toContain('@shopify/cli@5.2.3')
    const cliPath = readFileSync(env.GITHUB_PATH, 'utf8').trim()
    expect(
      execFileSync('shopify', ['version'], {
        env: {...env, PATH: cliPath + path.delimiter + env.PATH},
        encoding: 'utf8'
      }).trim()
    ).toBe('5.2.3')
    expect(require('fs').existsSync(marker)).toBe(false)
    writeFileSync(
      path.join(prefix, 'node_modules/.bin/shopify'),
      '#!/bin/sh\necho 4.9.5\n',
      {
        mode: 0o755
      }
    )
    expect(() =>
      execFileSync('bash', ['-e', '-c', script], {env, stdio: 'pipe'})
    ).toThrow()
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
})
