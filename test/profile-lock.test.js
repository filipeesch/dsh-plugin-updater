import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { captureLockBlocks, restoreClosure, restoreLockBlocks, writeDependency, writeFileResolution } from '../src/profile-files.js'

const NAME = '@filipeesch/dsh-design-bundle'
const URL = 'https://github.com/filipeesch/dsh-design/releases/latest/download/dsh-design-bundle.tgz'

/** @type {string} */
let profileDir

beforeEach(async () => {
  profileDir = await mkdtemp(join(tmpdir(), 'updater-profile-lock-'))
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'p',
    dependencies: { unrelated: '^1.0.0' },
  }, undefined, 2))
})

afterEach(async () => {
  await rm(profileDir, { recursive: true, force: true })
})

describe('dependency closure recovery', () => {
  it('keeps an old-only transitive block when the target removed it', async () => {
    const lock = [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      "      '" + NAME + "':",
      '        specifier: ' + URL,
      '        version: ' + URL,
      '',
      'packages:',
      '',
      "  '" + NAME + '@' + URL + "':",
      '    resolution: {integrity: sha512-old, tarball: ' + URL + '}',
      '    version: 0.1.3',
      '',
      '  old-only@1.0.0:',
      '    resolution: {integrity: sha512-oldonly}',
      '    version: 1.0.0',
      '',
      'snapshots:',
      '',
      "  '" + NAME + '@' + URL + "':",
      '    dependencies:',
      '      old-only: 1.0.0',
      '',
      '  old-only@1.0.0:',
      '    dependencies: {}',
      '',
    ].join('\n')
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), lock)
    const captured = await captureLockBlocks(profileDir, NAME)
    assert.equal(captured.ok, true)
    assert.equal(captured.closure.snapshots.some((block) => block.lines[0].includes('old-only')), true)
    const without = lock.replace(/  old-only@1\.0\.0:\n    resolution:.*\n    version: 1\.0\.0\n\n/, '')
      .replace(/  old-only@1\.0\.0:\n    dependencies: \{\}\n\n/, '')
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), without)
    const restored = await restoreClosure(profileDir, NAME, captured)
    assert.equal(restored.ok, true)
    const text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
    assert.match(text, /old-only@1\.0\.0/)
  })
})

describe('exact file resolutions', () => {
  it('preserves a distinct same-name dependency needed by another bundle', async () => {
    const path = join(profileDir, 'pnpm-lock.yaml')
    const staged = NAME + '@file:stage.tgz'
    const shared = NAME + '@1.0.0'
    const lock = [
      'importers:', '  .:', '    dependencies:',
      "      '" + NAME + "':", '        specifier: file:stage.tgz', '        version: file:stage.tgz',
      '      consumer:', '        specifier: 1.0.0', '        version: 1.0.0',
      'packages:', "  '" + staged + "':", '    resolution: {tarball: file:stage.tgz}',
      "  '" + shared + "':", '    resolution: {integrity: sha512-registry}',
      '  consumer@1.0.0:', '    resolution: {integrity: sha512-consumer}',
      'snapshots:', "  '" + staged + "': {}", "  '" + shared + "': {}", '  consumer@1.0.0:',
      '    dependencies:', "      '" + NAME + "': 1.0.0", '',
    ].join('\n')
    await writeFile(path, lock)
    assert.equal((await writeFileResolution(profileDir, NAME, URL)).ok, true)
    const expected = lock.replace('specifier: file:stage.tgz', 'specifier: ' + URL)
    assert.equal(await readFile(path, 'utf8'), expected)
    const captured = await captureLockBlocks(profileDir, NAME)
    assert.equal(captured.ok, true)
    assert.equal((await restoreLockBlocks(profileDir, NAME, captured)).ok, true)
    assert.equal(await readFile(path, 'utf8'), expected)
  })
})

describe('profile edit coordination', () => {
  it('waits for the Host profile lock instead of writing across it', async () => {
    let release
    const held = new Promise((resolve) => { release = resolve })
    let acquired
    const ready = new Promise((resolve) => { acquired = resolve })
    const holder = withFileLock(join(profileDir, 'package.json'), async () => {
      acquired()
      await held
    })
    await ready
    let settled = false
    const write = writeDependency(profileDir, NAME, URL).finally(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(settled, false)
    release()
    await holder
    const result = await write
    assert.equal(result.ok, true)
    const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
    assert.equal(manifest.dependencies[NAME], URL)
    assert.equal(manifest.dependencies.unrelated, '^1.0.0')
  })
})
