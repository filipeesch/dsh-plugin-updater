import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { stageReleaseTarget } from '../src/apply.js'
import { integrityOf } from '../src/archive.js'
import { makeFixtureTgz, releaseManifest } from './helpers/tgz.js'

const NAME = '@filipeesch/dsh-design-bundle'
const URL = 'https://github.com/filipeesch/dsh-design/releases/download/v1.0.1/dsh-design-bundle.tgz'

/** @type {string} */
let profileDir
/** @type {Array<{cleanup: Function}>} */
const fixtures = []

beforeEach(async () => {
  profileDir = await mkdtemp(join(tmpdir(), 'updater-stage-'))
})

afterEach(async () => {
  await rm(profileDir, { recursive: true, force: true })
  for (const fixture of fixtures.splice(0)) await fixture.cleanup()
})

/**
 * Stage one fixture version.
 * @param {string} version Version.
 * @param {object} [options] Stage options.
 * @returns {Promise<object>} The result.
 */
async function stage(version, options = {}) {
  const fixture = await makeFixtureTgz(releaseManifest({ version }))
  fixtures.push(fixture)
  return stageReleaseTarget({
    name: NAME,
    profileDir,
    fetchImpl: async () => new Response(fixture.bytes),
    ...options,
  }, { version, digest: fixture.digest, downloadUrl: URL })
}

describe('staged release artifacts', () => {
  it('keeps a new artifact separate from the one an older resolution names', async () => {
    const first = await stage('1.0.1')
    assert.equal(first.ok, true)
    const firstBytes = await readFile(first.path)
    const second = await stage('1.0.2')
    assert.equal(second.ok, true)
    assert.notEqual(first.path, second.path)
    assert.equal(integrityOf(await readFile(first.path)), integrityOf(firstBytes))
    assert.equal(integrityOf(await readFile(second.path)), second.digest)
  })

  it('keeps three distinct artifacts and their digests', async () => {
    const a = await stage('1.0.1')
    const b = await stage('1.0.2')
    const c = await stage('1.0.3')
    assert.equal(new Set([a.path, b.path, c.path]).size, 3)
    for (const entry of [a, b, c]) {
      assert.equal(integrityOf(await readFile(entry.path)), entry.digest)
    }
  })

  it('leaves the prior resolution archive and lockfile untouched when the next artifact is staged', async () => {
    const first = await stage('1.0.1')
    assert.equal(first.ok, true)
    const firstBytes = await readFile(first.path)
    const lock = [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      "      '" + NAME + "':",
      '        specifier: ' + URL,
      '        version: file:' + first.path,
      '',
    ].join('\n')
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), lock)
    const second = await stage('1.0.2')
    assert.equal(second.ok, true)
    assert.notEqual(second.path, first.path)
    assert.equal(integrityOf(await readFile(first.path)), integrityOf(firstBytes))
    assert.equal(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8'), lock)
  })

  it('refuses an archive that expands beyond the staging budget', async () => {
    const result = await stage('1.0.1', { expandedMaxBytes: 8 })
    assert.equal(result.ok, false)
    assert.match(result.reason, /expands beyond/)
    const stageDir = join(profileDir, '.dsh-plugin-updater', 'staged')
    const entries = await import('node:fs/promises').then(({ readdir }) => readdir(stageDir).catch(() => []))
    assert.deepEqual(entries, [])
  })

  it('refuses a download beyond the staging byte budget', async () => {
    const result = await stage('1.0.1', { downloadMaxBytes: 8 })
    assert.equal(result.ok, false)
    assert.match(result.reason, /larger than/)
  })
})
