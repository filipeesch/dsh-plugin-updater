import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { UpdaterService } from '../src/host.js'

const NAME = 'updater-local-probe'
/** @type {string} */
let root

/**
 * A service over one profile directory.
 * @param {string} profileDir The profile.
 * @returns {object} The service.
 */
function service(profileDir) {
  return new UpdaterService({
    profileDir,
    cacheDir: join(root, 'clones'),
    backupDir: join(root, 'backups'),
    pluginManager: {},
    config: () => ({}),
    writeConfig: async () => {},
    emit: () => {},
  })
}

/**
 * Seed a profile with a local bundle and a selection.
 * @param {string} name Profile name.
 * @param {boolean} selected Whether the bundle is selected.
 * @returns {Promise<{profileDir: string, directory: string}>} The paths.
 */
async function seed(name, selected) {
  const profileDir = join(root, name)
  const directory = join(root, name + '-plugin')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: NAME, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  await writeFile(join(directory, 'index.js'), 'export default 1\n')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'p',
    dsh: { profile: { bundles: selected ? [NAME] : [] } },
    dependencies: { [NAME]: 'link:' + directory },
  }, undefined, 2))
  // The files must be newer than the service start, as a running edit would be.
  const future = new Date(Date.now() + 60_000)
  await utimes(join(directory, 'index.js'), future, future)
  return { profileDir, directory }
}

before(async () => { root = await mkdtemp(join(tmpdir(), 'updater-local-')) })
after(async () => { await rm(root, { recursive: true, force: true }) })

describe('local reload candidates', () => {
  it('offers a reload for a selected local bundle whose files changed', async () => {
    const { profileDir, directory } = await seed('selected', true)
    const reloads = await service(profileDir).findReloads([{
      name: NAME,
      version: '1.0.0',
      saved: 'link:' + directory,
      parsed: { kind: 'local', path: directory },
    }])
    assert.equal(reloads.length, 1)
    assert.equal(reloads[0].name, NAME)
  })

  it('does not offer a reload for a deselected local bundle', async () => {
    // Offering one would make Reload select the plugin the user turned off.
    const { profileDir, directory } = await seed('deselected', false)
    const reloads = await service(profileDir).findReloads([{
      name: NAME,
      version: '1.0.0',
      saved: 'link:' + directory,
      parsed: { kind: 'local', path: directory },
    }])
    assert.deepEqual(reloads, [])
  })
})

describe('local reload actions', () => {
  /**
   * A service with a manager double that records toggles.
   * @param {string} profileDir The profile.
   * @returns {{service: object, calls: boolean[]}} The service and its calls.
   */
  function guarded(profileDir) {
    const calls = []
    const manager = {
      async setBundleEnabled(name, enabled) {
        calls.push(enabled)
        return { changed: true, application: 'applied', stage: 'enable', target: name }
      },
    }
    const target = new UpdaterService({
      profileDir,
      cacheDir: join(root, 'clones'),
      backupDir: join(root, 'backups'),
      pluginManager: manager,
      config: () => ({}),
      writeConfig: async () => {},
      emit: () => {},
    })
    return { service: target, calls }
  }

  /**
   * Point a service's last check at one local candidate.
   * @param {object} target The service.
   * @param {string} directory The local package.
   * @returns {void}
   */
  function candidate(target, directory) {
    target.lastCheck = {
      candidates: [{
        name: NAME,
        version: '1.0.0',
        saved: 'link:' + directory,
        parsed: { kind: 'local', path: directory },
      }],
    }
  }

  it('reloads a selected local bundle whose files changed', async () => {
    const { profileDir, directory } = await seed('action-selected', true)
    const { service: target, calls } = guarded(profileDir)
    candidate(target, directory)
    const result = await target.runItem({ name: NAME, kind: 'local' }, { kind: 'local', name: NAME }, {})
    assert.equal(result.outcome, 'reloaded')
    assert.deepEqual(calls, [false, true])
  })

  it('fails closed when the bundle was deselected after the check', async () => {
    const { profileDir, directory } = await seed('action-deselected', false)
    const { service: target, calls } = guarded(profileDir)
    candidate(target, directory)
    const result = await target.runItem({ name: NAME, kind: 'local' }, { kind: 'local', name: NAME }, {})
    assert.equal(result.outcome, 'failed')
    assert.equal(result.failure.code, 'not-selected')
    assert.deepEqual(calls, [])
  })

  it('fails closed when the files are no longer newer than the process', async () => {
    const { profileDir, directory } = await seed('action-stale', true)
    const { service: target, calls } = guarded(profileDir)
    candidate(target, directory)
    const old = new Date('2001-01-01T00:00:00Z')
    await utimes(join(directory, 'index.js'), old, old)
    const result = await target.runItem({ name: NAME, kind: 'local' }, { kind: 'local', name: NAME }, {})
    assert.equal(result.outcome, 'failed')
    assert.equal(result.failure.code, 'no-changes')
    assert.deepEqual(calls, [])
  })
})
