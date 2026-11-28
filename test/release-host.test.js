import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { UpdaterService } from '../src/host.js'
import { integrityOf, packPackageDirectory, treeDigestOfDirectory } from '../src/archive.js'
import { readInstalledResolution } from '../src/profile.js'

const NAME = '@filipeesch/dsh-design-bundle'
const URL = 'https://github.com/filipeesch/dsh-design/releases/latest/download/dsh-design-bundle.tgz'
const OLD = '0.1.3'
const NEW = '0.1.4'
const NEW_DIGEST = 'sha512-new'
const VERSIONED = 'https://github.com/filipeesch/dsh-design/releases/download/v0.1.4/dsh-design-bundle.tgz'

/** @type {string} */
let root
/** @type {string} */
let stagePath
/** @type {string} */
let stageTree

/**
 * A lockfile recording the moving release resolution.
 * @param {string} version Resolved version.
 * @param {string} integrity Recorded integrity.
 * @returns {string} The text.
 */
function lockfile(version, integrity, spec = URL, tarball = URL) {
  return [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    "      '" + NAME + "':",
    '        specifier: ' + spec,
    '        version: ' + spec,
    '',
    'packages:',
    '',
    "  '" + NAME + '@' + spec + "':",
    '    resolution: {integrity: ' + integrity + ', tarball: ' + tarball + '}',
    '    version: ' + version,
    '',
  ].join('\n')
}

/**
 * Seed a profile with one release-installed bundle.
 * @param {{selected?: boolean}} [options] Selection.
 * @returns {Promise<{profileDir: string, backupDir: string}>} The paths.
 */
async function seed(options = {}) {
  const profileDir = join(root, 'profile')
  const backupDir = join(root, 'backups')
  const packageDir = join(profileDir, 'node_modules', ...NAME.split('/'))
  await mkdir(packageDir, { recursive: true })
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({
    name: NAME,
    version: OLD,
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'p',
    dsh: { profile: { bundles: options.selected === false ? [] : [NAME] } },
    dependencies: { [NAME]: URL },
  }, undefined, 2))
  await writeFile(join(profileDir, 'pnpm-lock.yaml'), lockfile(OLD, 'sha512-old'))
  return { profileDir, backupDir }
}

/**
 * A plugin manager double.
 * @param {object} profile Paths.
 * @param {{application?: string, enabledSeen?: boolean[]}} [behaviour] Activation override.
 * @returns {object} The manager.
 */
function manager(profile, behaviour = {}) {
  return {
    async setBundleEnabled(name, enabled) {
      if (Array.isArray(behaviour.enableSeen)) behaviour.enableSeen.push(enabled)
      const manifest = JSON.parse(await readFile(join(profile.profileDir, 'package.json'), 'utf8'))
      const bundles = manifest.dsh.profile.bundles ?? []
      manifest.dsh.profile.bundles = enabled
        ? [...bundles.filter((entry) => entry !== name), name]
        : bundles.filter((entry) => entry !== name)
      await writeFile(join(profile.profileDir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
      return {
        changed: true,
        application: enabled && behaviour.enableApplication === 'restart-required' ? 'restart-required' : 'applied',
        ...enabled && behaviour.enableApplication === 'restart-required' ? { restartReason: 'no-hmr' } : {},
        stage: 'enable',
        target: name,
      }
    },
    async listBundles() {
      return [
        {
          name: '@deepseek-ai/dsh-base', official: true, availability: 'installation', version: '0.2.2-rc.3',
          enabled: true, installed: false, removable: false, rows: [], overrides: [],
        },
        {
          name: NAME, official: false, availability: 'profile', version: OLD, enabled: true, installed: true,
          removable: true, source: URL, rows: [], overrides: [],
        },
      ]
    },
    async listVersions() {
      throw new Error('a release asset must never ask a registry')
    },
    async installBundle(spec, options) {
      if (Array.isArray(behaviour.enabledSeen)) behaviour.enabledSeen.push(options?.enabled)
      if (!spec.startsWith('file:')) throw new Error('the manager must not receive the moving URL: ' + spec)
      const version = options?.expected?.version ?? NEW
      const packageDir = join(profile.profileDir, 'node_modules', ...NAME.split('/'))
      await mkdir(packageDir, { recursive: true })
      await writeFile(join(packageDir, 'package.json'), JSON.stringify({
        name: NAME, version, dsh: { bundle: { patch: './cordis.patch.yml' } },
      }))
      await writeFile(join(packageDir, 'lib.js'), 'export default ' + version + '\n')
      const digest = version === NEW ? NEW_DIGEST : integrityOf(await readFile(spec.slice('file:'.length)))
      await writeFile(join(profile.profileDir, 'pnpm-lock.yaml'), lockfile(version, digest, spec, spec))
      const manifest = JSON.parse(await readFile(join(profile.profileDir, 'package.json'), 'utf8'))
      manifest.dependencies[NAME] = spec
      await writeFile(join(profile.profileDir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
      return { changed: true, application: 'applied', stage: 'install', target: NAME, version }
    },
    async removeBundle(name) {
      await rm(join(profile.profileDir, 'node_modules', ...NAME.split('/')), { recursive: true, force: true })
      const manifest = JSON.parse(await readFile(join(profile.profileDir, 'package.json'), 'utf8'))
      delete manifest.dependencies[NAME]
      manifest.dsh.profile.bundles = (manifest.dsh.profile.bundles ?? []).filter((entry) => entry !== NAME)
      await writeFile(join(profile.profileDir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
  }
}

/**
 * The service under test.
 * @param {object} profile Paths.
 * @param {object} pluginManager The manager.
 * @param {object} [overrides] Extra options.
 * @returns {object} The service.
 */
function service(profile, pluginManager, overrides = {}) {
  return new UpdaterService({
    profileDir: profile.profileDir,
    cacheDir: join(root, 'clones'),
    backupDir: profile.backupDir,
    pluginManager,
    releaseInspector: async (request) => ({ ok: true, name: request.name, version: NEW, digest: NEW_DIGEST, downloadUrl: VERSIONED }),
    releaseStage: async () => ({
      ok: true, path: stagePath, fileSpec: 'file:' + stagePath, digest: NEW_DIGEST, version: NEW, treeDigest: stageTree,
    }),
    config: () => ({}),
    writeConfig: async () => {},
    emit: () => {},
    ...overrides,
  })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'updater-release-host-'))
  const stageDir = join(root, 'stage')
  await mkdir(stageDir, { recursive: true })
  await writeFile(join(stageDir, 'package.json'), JSON.stringify({
    name: NAME, version: NEW, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(stageDir, 'lib.js'), 'export default ' + NEW + '\n')
  stagePath = join(root, 'staged.tgz')
  const packed = await packPackageDirectory({ directory: stageDir, destination: stagePath })
  assert.equal(packed.ok, true)
  stageTree = packed.treeDigest
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('release detection in the host', () => {
  it('checks the saved latest link without asking a registry or Git', async () => {
    const profile = await seed()
    const seen = []
    const target = service(profile, manager(profile), {
      releaseInspector: async (request) => {
        seen.push(request)
        return { ok: true, name: request.name, version: NEW, digest: NEW_DIGEST, downloadUrl: VERSIONED }
      },
    })
    const check = await target.check()
    assert.deepEqual(check.updates.map((entry) => entry.kind), ['release'])
    assert.equal(check.updates[0].identity.available, NEW)
    assert.equal(check.updates[0].identity.digest, NEW_DIGEST)
    // The running version comes from the installation inventory, and is passed
    // to the check so compatibility can be judged before an install.
    assert.equal(seen[0].runtimeVersion, '0.2.2-rc.3')
  })

  it('reports a failed release check without failing the profile', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile), {
      releaseInspector: async () => ({ ok: false, reason: 'the download answered HTTP 502' }),
    })
    const check = await target.check()
    assert.deepEqual(check.unchecked.map((entry) => entry.name), [NAME])
    assert.match(check.unchecked[0].reason, /HTTP 502/)
  })

  it('does not offer a release candidate as trusted through a repository action', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile))
    await target.check()
    await assert.rejects(() => target.trustRepository({ name: NAME }), /not installed from a git repository/)
  })

  it('updates the release and keeps the stable source', async () => {
    const profile = await seed()
    const enabledSeen = []
    const enableSeen = []
    const target = service(profile, manager(profile, { enabledSeen, enableSeen }))
    await target.check()
    const result = await target.updateOne({ name: NAME })
    assert.equal(result.outcome, 'updated')
    const manifest = JSON.parse(await readFile(join(profile.profileDir, 'package.json'), 'utf8'))
    assert.equal(manifest.dependencies[NAME], URL)
    const installed = JSON.parse(await readFile(join(profile.profileDir, 'node_modules', ...NAME.split('/'), 'package.json'), 'utf8'))
    assert.equal(installed.version, NEW)
    const lock = await readFile(join(profile.profileDir, 'pnpm-lock.yaml'), 'utf8')
    assert.match(lock, /specifier: .*releases\/latest\/download\/dsh-design-bundle\.tgz/)
    assert.match(lock, /version: file:/)
    assert.match(lock, /tarball: file:/)
    assert.match(lock, /integrity: sha512-new/)
    assert.deepEqual(enabledSeen, [false])
    assert.deepEqual(enableSeen, [true])
  })

  it('keeps a deselected bundle off during the update', async () => {
    const profile = await seed({ selected: false })
    const enabledSeen = []
    const enableSeen = []
    const target = service(profile, manager(profile, { enabledSeen, enableSeen }))
    await target.check()
    const result = await target.updateOne({ name: NAME })
    assert.equal(result.outcome, 'updated')
    assert.deepEqual(enabledSeen, [false])
    assert.deepEqual(enableSeen, [])
  })

  it('reports a restart the Host asked for in the snapshot', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile, { enableApplication: 'restart-required' }))
    await target.check()
    const result = await target.updateOne({ name: NAME })
    assert.equal(result.outcome, 'updated')
    assert.equal(result.result.application, 'restart-required')
    const snapshot = await target.snapshot()
    assert.deepEqual(snapshot.restartRequired, [NAME])
  })

  it('reports a release candidate unchecked when the Harness version is unknown', async () => {
    const profile = await seed()
    const managerDouble = manager(profile)
    // No installation-supplied bundle, so the running version cannot be read.
    managerDouble.listBundles = async () => [{
      name: NAME, official: false, availability: 'profile', version: OLD, enabled: true, installed: true,
      removable: true, source: URL, rows: [], overrides: [],
    }]
    const seen = []
    const target = service(profile, managerDouble, {
      releaseInspector: async (request) => {
        seen.push(request)
        return { ok: false, reason: 'the running DeepSeek Harness version could not be read, so compatibility of ' + NAME + ' cannot be verified' }
      },
    })
    const check = await target.check()
    assert.deepEqual(check.unchecked.map((entry) => entry.name), [NAME])
    assert.equal(seen[0].runtimeVersion, undefined)
  })

  it('keeps a restart the recovery reported', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile))
    target.lastCheck = { candidates: [{ name: NAME }] }
    target.noteRestart(NAME, {
      outcome: 'failed',
      failure: { code: 'operation-error', diagnostic: 'activation failed', restored: true },
      restore: { application: 'restart-required' },
    })
    assert.deepEqual(target.currentRestartRequired(), [NAME])
  })

  it('re-states the recorded exact resolution after another package operation', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile))
    await target.check()
    await target.updateOne({ name: NAME })
    // Simulate pnpm re-resolving the tarball to the moving link during a later
    // git/registry operation; the updater's record is what puts the exact
    // resolution back.
    const lockPath = join(profile.profileDir, 'pnpm-lock.yaml')
    // A later non-frozen operation can rewrite the importer and resolution back
    // to the moving link; the installed tree is still the recorded artifact.
    await writeFile(lockPath, lockfile(NEW, NEW_DIGEST))
    await target.reassertReleaseResolutions()
    const resolution = await readInstalledResolution(profile.profileDir, NAME)
    assert.equal(resolution.specifier, URL)
    assert.equal(resolution.resolved.startsWith('file:'), true)
    assert.equal(resolution.tarball.startsWith('file:'), true)
    assert.equal(resolution.integrity, NEW_DIGEST)
  })

  it('keeps a restart the recovery activation reported', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile))
    target.lastCheck = { candidates: [{ name: NAME }] }
    target.noteRestart(NAME, {
      outcome: 'failed',
      failure: { code: 'operation-error', diagnostic: 'target failed', restored: true },
      restoreActivation: { application: 'restart-required' },
    })
    assert.deepEqual(target.currentRestartRequired(), [NAME])
  })

  it('does not relabel a changed artifact with the recorded provenance', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile))
    await target.check()
    await target.updateOne({ name: NAME })
    const packageDir = join(profile.profileDir, 'node_modules', ...NAME.split('/'))
    await writeFile(join(packageDir, 'lib.js'), 'different bytes\n')
    await writeFile(join(profile.profileDir, 'pnpm-lock.yaml'), lockfile(NEW, NEW_DIGEST))
    await target.reassertReleaseResolutions()
    const resolution = await readInstalledResolution(profile.profileDir, NAME)
    assert.equal(resolution.resolved, URL)
    assert.equal(resolution.tarball, URL)
  })

  it('does not add a restart for a live recovery', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile))
    target.lastCheck = { candidates: [{ name: NAME }] }
    target.noteRestart(NAME, { outcome: 'failed', failure: { restored: true }, restore: { application: 'applied' } })
    assert.deepEqual(target.currentRestartRequired(), [])
  })

  it('updates every pending release in a queue', async () => {
    const profile = await seed()
    const target = service(profile, manager(profile))
    await target.check()
    const outcome = await target.updateAll()
    assert.equal(outcome.results.length, 1)
    assert.equal(outcome.results[0].outcome, 'updated')
  })
})
