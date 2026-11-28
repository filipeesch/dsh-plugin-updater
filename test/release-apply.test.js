import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { prepareReleaseRecovery, reloadLocal, updateGit, updateRelease } from '../src/apply.js'
import {
  integrityOf, packPackageDirectory, readPackageManifestFromFile, treeDigestOfDirectory, treeDigestOfTgz,
} from '../src/archive.js'
import { readInstalledResolution } from '../src/profile.js'

const NAME = '@filipeesch/dsh-design-bundle'
const URL = 'https://github.com/filipeesch/dsh-design/releases/latest/download/dsh-design-bundle.tgz'
const VERSIONED = 'https://github.com/filipeesch/dsh-design/releases/download/v0.1.4/dsh-design-bundle.tgz'
const OLD = '0.1.3'
const NEW = '0.1.4'
const OLD_DIGEST = 'sha512-old'
const NEW_DIGEST = 'sha512-new'

/** @type {string} */
let root
/** @type {string} */
let profileDir
/** @type {string} */
let backupDir
/** @type {string} */
let stagePath
/** @type {string} */
let stageTree

const packageDir = () => join(profileDir, 'node_modules', ...NAME.split('/'))

/**
 * A lockfile that records one resolved release.
 * @param {string} version Resolved version.
 * @param {string} integrity Recorded integrity.
 * @param {string} [tarball] Resolved URL.
 * @param {string} [spec] Importer specifier and package key.
 * @returns {string} The lockfile text.
 */
function lockfile(version, integrity, tarball = URL, spec = URL) {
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
    'snapshots:',
    '',
    "  '" + NAME + '@' + spec + "':",
    '    dependencies: {}',
    '',
  ].join('\n')
}

/**
 * Write the installed package manifest.
 * @param {string} version Installed version.
 * @returns {Promise<void>}
 */
async function writeInstalled(version) {
  await mkdir(packageDir(), { recursive: true })
  await writeFile(join(packageDir(), 'package.json'), JSON.stringify({ name: NAME, version, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  await writeFile(join(packageDir(), 'lib.js'), 'export default ' + version + '\n')
}

/**
 * The manifest currently on disk.
 * @returns {Promise<object>} The parsed manifest.
 */
async function manifestOf() {
  return JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
}

/**
 * The dependency value the profile currently saves.
 * @returns {Promise<string>} The value.
 */
async function savedValue() {
  return (await manifestOf()).dependencies[NAME]
}

/**
 * The bundle selection the profile currently saves.
 * @returns {Promise<string[]>} The selection.
 */
async function selection() {
  return (await manifestOf()).dsh?.profile?.bundles ?? []
}

/**
 * The installed version on disk.
 * @returns {Promise<string|undefined>} The version.
 */
async function installedVersion() {
  try {
    return JSON.parse(await readFile(join(packageDir(), 'package.json'), 'utf8')).version
  } catch {
    return undefined
  }
}

/**
 * Rewrite the profile manifest while preserving unrelated fields.
 * @param {(manifest: object) => void} change The edit.
 * @returns {Promise<void>}
 */
async function editManifest(change) {
  const manifest = await manifestOf()
  change(manifest)
  await writeFile(join(profileDir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
}

/**
 * A host that performs the writes the real one performs.
 * @param {object} [overrides] Per-call behaviour.
 * @returns {object} The host double and its calls.
 */
function hostDouble(overrides = {}) {
  const calls = []
  const removePackage = async () => {
    await rm(packageDir(), { recursive: true, force: true })
    await editManifest((manifest) => {
      delete manifest.dependencies[NAME]
      manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== NAME)
    })
  }
  return {
    calls,
    async installBundle(spec, options) {
      calls.push({ kind: 'install', spec, options })
      if (overrides.install !== undefined) {
        const answer = await overrides.install(spec, options, calls)
        if (answer !== undefined) return answer
      }
      if (overrides.fail !== undefined && await overrides.fail(spec, options, calls)) {
        return { changed: false, application: 'failed', stage: 'install', error: { code: 'operation-error', diagnostic: 'pnpm failed' } }
      }
      if (overrides.refuseInstallOver !== undefined && await overrides.refuseInstallOver(spec, options, calls)) {
        return { changed: false, application: 'failed', stage: 'install', error: { code: 'already-installed' } }
      }
      // Every install this flow performs is a staged file; the moving URL is
      // never passed to the package manager.
      if (spec.startsWith('file:')) {
        const version = options?.expected?.version ?? NEW
        await writeInstalled(version)
        if (version === NEW) {
          await writeFile(join(profileDir, 'pnpm-lock.yaml'), lockfile(NEW, NEW_DIGEST, spec, spec))
        } else {
          const digest = integrityOf(await readFile(spec.slice('file:'.length)))
          await writeFile(join(profileDir, 'pnpm-lock.yaml'), lockfile(version, digest, spec, spec))
        }
        await editManifest((manifest) => { manifest.dependencies[NAME] = spec })
        return { changed: true, application: 'applied', stage: 'install', target: NAME, version }
      }
      throw new Error('the manager must not receive the moving URL: ' + spec)
    },
    async removeBundle(name) {
      calls.push({ kind: 'remove', name })
      if (overrides.remove !== undefined) return overrides.remove(name, calls)
      await removePackage()
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ kind: 'enable', name, enabled })
      if (overrides.enable !== undefined) {
        const answer = await overrides.enable(name, enabled, calls)
        if (answer !== undefined) return answer
      }
      await editManifest((manifest) => {
        const bundles = manifest.dsh.profile.bundles ?? []
        manifest.dsh.profile.bundles = enabled
          ? [...bundles.filter((entry) => entry !== name), name]
          : bundles.filter((entry) => entry !== name)
      })
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
  }
}

/**
 * Run one update with the checked target.
 * @param {object} host Host double.
 * @param {object} [overrides] Extra input.
 * @returns {Promise<object>} The outcome.
 */
function run(host, overrides = {}) {
  return updateRelease({
    name: NAME,
    url: URL,
    saved: URL,
    target: { version: NEW, digest: NEW_DIGEST, downloadUrl: VERSIONED },
    profileDir,
    backupDir,
    host,
    inspect: async () => ({ ok: true, version: NEW, digest: NEW_DIGEST, downloadUrl: VERSIONED }),
    stage: async () => ({
      ok: true, path: stagePath, fileSpec: 'file:' + stagePath, digest: NEW_DIGEST, version: NEW, treeDigest: stageTree,
    }),
    ...overrides,
  })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'updater-release-apply-'))
  profileDir = join(root, 'profile')
  backupDir = join(root, 'backups')
  await writeInstalled(OLD)
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'p',
    dsh: { profile: { bundles: [NAME] } },
    dependencies: { [NAME]: URL },
  }, undefined, 2))
  await writeFile(join(profileDir, 'pnpm-lock.yaml'), lockfile(OLD, OLD_DIGEST))
  const stagePkg = join(root, 'stage-pkg')
  await mkdir(stagePkg, { recursive: true })
  await writeFile(join(stagePkg, 'package.json'), JSON.stringify({
    name: NAME, version: NEW, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(stagePkg, 'lib.js'), 'export default ' + NEW + '\n')
  stagePath = join(profileDir, '.dsh-plugin-updater', 'staged', NAME.replace(/[^A-Za-z0-9._-]+/g, '_') + '.tgz')
  const packed = await packPackageDirectory({ directory: stagePkg, destination: stagePath })
  assert.equal(packed.ok, true)
  stageTree = packed.treeDigest
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('updateRelease success', () => {
  it('removes, installs with activation deferred, verifies and then enables', async () => {
    const host = hostDouble()
    const result = await run(host)
    assert.equal(result.outcome, 'updated')
    assert.deepEqual(host.calls.map((call) => call.kind), ['remove', 'install', 'enable'])
    assert.equal(host.calls[1].spec.startsWith('file:'), true)
    assert.equal(host.calls[1].options.enabled, false)
    assert.deepEqual(host.calls[1].options.expected, { name: NAME, version: NEW })
    assert.equal(host.calls[2].enabled, true)
    assert.equal(await savedValue(), URL)
    assert.equal(await installedVersion(), NEW)
    assert.deepEqual(await selection(), [NAME])
    assert.equal(result.result.application, 'applied')
  })

  it('keeps the stable source and records the exact resolution for a frozen install', async () => {
    const host = hostDouble()
    await run(host)
    const lock = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
    assert.match(lock, /specifier: .*releases\/latest\/download\/dsh-design-bundle\.tgz/)
    assert.match(lock, /specifier: .*releases\/latest\/download\/dsh-design-bundle\.tgz/)
    assert.match(lock, /version: file:/)
    assert.match(lock, /tarball: file:/)
    assert.match(lock, /integrity: sha512-new/)
    const resolution = await readInstalledResolution(profileDir, NAME)
    assert.equal(resolution.specifier, URL)
    assert.equal(resolution.resolved.startsWith('file:'), true)
    assert.equal(resolution.tarball.startsWith('file:'), true)
    assert.equal(resolution.version, NEW)
    assert.equal(resolution.integrity, NEW_DIGEST)
    const record = JSON.parse(await readFile(join(profileDir, '.dsh-plugin-updater', 'releases.json'), 'utf8'))
    assert.equal(record[NAME].spec, URL)
    assert.equal(record[NAME].version, NEW)
    assert.equal(record[NAME].integrity, NEW_DIGEST)
    assert.equal(record[NAME].file.startsWith('file:'), false)
    assert.equal(typeof record[NAME].treeDigest, 'string')
    assert.equal(record[NAME].lock.packages.length > 0, true)
  })

  it('does not publish target metadata over the still-installed previous release', async () => {
    let before
    const host = hostDouble({
      install: async () => {
        before = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
        return undefined
      },
    })
    await run(host)
    assert.match(before, /version: 0\.1\.3/)
    assert.doesNotMatch(before, /integrity: sha512-new/)
    assert.doesNotMatch(before, /0\.1\.4/)
    assert.equal(existsSync(stagePath), true)
    assert.equal(await installedVersion(), NEW)
  })

  it('creates a backup that reproduces the installed tree', async () => {
    const before = await treeDigestOfDirectory(packageDir())
    const host = hostDouble()
    await run(host)
    const directory = join(backupDir, NAME.replace(/[^A-Za-z0-9._-]+/g, '_'))
    const files = await readdir(directory)
    const backup = join(directory, files.find((file) => file.startsWith(OLD + '-') && file.endsWith('.tgz')))
    assert.equal(existsSync(backup), true)
    const manifest = await readPackageManifestFromFile(backup)
    assert.equal(manifest.ok, true)
    assert.equal(manifest.manifest.version, OLD)
    const bytes = await readFile(backup)
    const tree = treeDigestOfTgz(bytes)
    assert.equal(tree.ok, true)
    assert.equal(tree.digest, before.digest)
    assert.equal(integrityOf(bytes).startsWith('sha512-'), true)
  })

  it('does not turn on a bundle the profile had deselected', async () => {
    await editManifest((manifest) => { manifest.dsh.profile.bundles = [] })
    const host = hostDouble()
    await run(host)
    assert.equal(host.calls[1].options.enabled, false)
    assert.equal(host.calls.some((call) => call.kind === 'enable'), false)
    assert.deepEqual(await selection(), [])
  })

  it('reports a Host restart requirement without claiming live activation', async () => {
    const host = hostDouble({
      enable: async () => ({ changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: NAME }),
    })
    const result = await run(host)
    assert.equal(result.outcome, 'updated')
    assert.equal(result.result.application, 'restart-required')
    assert.equal(await installedVersion(), NEW)
  })

  it('refuses an installed package it cannot back up faithfully', async () => {
    await symlink('package.json', join(packageDir(), 'linked.json'))
    const host = hostDouble()
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.step, 'prepare')
    assert.equal(result.failure.code, 'recovery-unavailable')
    assert.match(result.reason, /symbolic link/)
    assert.deepEqual(host.calls, [])
    assert.equal(await installedVersion(), OLD)
  })
})

describe('updateRelease refusal before mutation', () => {
  it('does not install when the asset changed since the check', async () => {
    const host = hostDouble()
    const result = await run(host, { inspect: async () => ({ ok: true, version: NEW, digest: 'sha512-other', downloadUrl: VERSIONED }) })
    assert.equal(result.outcome, 'failed')
    assert.equal(result.step, 'check')
    assert.equal(result.failure.code, 'asset-changed')
    assert.deepEqual(host.calls, [])
    assert.equal(await installedVersion(), OLD)
    assert.equal(await savedValue(), URL)
  })

  it('does not replace a package whose recovery cannot be established', async () => {
    await rm(packageDir(), { recursive: true, force: true })
    const host = hostDouble()
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.step, 'prepare')
    assert.equal(result.failure.code, 'recovery-unavailable')
    assert.deepEqual(host.calls, [])
    assert.equal(await savedValue(), URL)
  })

  it('refuses a target without the checked identity', async () => {
    const host = hostDouble()
    const result = await run(host, { target: { version: NEW, digest: NEW_DIGEST } })
    assert.equal(result.outcome, 'failed')
    assert.equal(result.failure.code, 'asset-unavailable')
    assert.deepEqual(host.calls, [])
  })

  it('refuses when the lockfile cannot bind the installed release', async () => {
    await rm(join(profileDir, 'pnpm-lock.yaml'), { force: true })
    const host = hostDouble()
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.failure.code, 'source-unresolved')
    assert.deepEqual(host.calls, [])
    assert.equal(await installedVersion(), OLD)
  })

  it('refuses a resolution without integrity', async () => {
    const lock = (await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8'))
      .replace(/integrity: sha512-old, /, '')
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), lock)
    const host = hostDouble()
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.failure.code, 'source-unresolved')
    assert.deepEqual(host.calls, [])
  })

  it('reports cancellation during staging without a manager call', async () => {
    const host = hostDouble()
    const result = await run(host, { stage: async () => ({ ok: false, code: 'cancelled', reason: 'the check was cancelled' }) })
    assert.equal(result.outcome, 'cancelled')
    assert.deepEqual(host.calls, [])
  })

  it('refuses a changed saved source', async () => {
    await editManifest((manifest) => { manifest.dependencies[NAME] = 'https://github.com/o/r/releases/latest/download/other.tgz' })
    const host = hostDouble()
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.failure.code, 'source-unresolved')
    assert.deepEqual(host.calls, [])
  })
})

describe('updateRelease replacement phases', () => {
  it('deselects instead of removing when the Host is running the package without live reload', async () => {
    const host = hostDouble({
      remove: async () => ({ changed: false, application: 'failed', stage: 'remove', error: { code: 'stop-profile' } }),
    })
    const result = await run(host)
    assert.equal(result.outcome, 'updated')
    assert.deepEqual(host.calls.map((call) => call.kind), ['remove', 'enable', 'install', 'enable'])
    assert.deepEqual(host.calls.map((call) => call.enabled).filter((value) => value !== undefined), [false, true])
    assert.equal(await installedVersion(), NEW)
    assert.deepEqual(await selection(), [NAME])
  })

  it('restores the previous package when a removal fails after removing it', async () => {
    const host = hostDouble({
      remove: async () => {
        await rm(packageDir(), { recursive: true, force: true })
        await editManifest((manifest) => {
          delete manifest.dependencies[NAME]
          manifest.dsh.profile.bundles = []
        })
        return { changed: false, application: 'failed', stage: 'remove', error: { code: 'operation-error', diagnostic: 'reload failed' } }
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'restored')
    assert.equal(await installedVersion(), OLD)
    assert.deepEqual(await selection(), [NAME])
    assert.equal(result.failure.restored, true)
  })

  it('restores the selection when a removal fails after deselecting the bundle', async () => {
    const host = hostDouble({
      remove: async () => {
        await editManifest((manifest) => { manifest.dsh.profile.bundles = [] })
        return { changed: false, application: 'failed', stage: 'remove', error: { code: 'operation-error', diagnostic: 'pnpm remove failed' } }
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.step, 'remove')
    assert.deepEqual(await selection(), [NAME])
    assert.equal(await installedVersion(), OLD)
    assert.equal(host.calls.some((call) => call.kind === 'enable' && call.enabled === true), true)
  })

  it('leaves the previous package in place when a deferred install fails', async () => {
    const host = hostDouble({
      remove: async () => ({ changed: false, application: 'failed', stage: 'remove', error: { code: 'stop-profile' } }),
      fail: async () => true,
    })
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.step, 'install')
    assert.equal(await installedVersion(), OLD)
    assert.equal(await savedValue(), URL)
    assert.match(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8'), /version: 0\.1\.3/)
  })

  it('restores the previous release after an activation failure', async () => {
    let activations = 0
    const host = hostDouble({
      enable: async (name, enabled) => {
        if (!enabled) return undefined
        activations += 1
        if (activations > 1) return undefined
        return { changed: true, application: 'failed', stage: 'enable', error: { code: 'operation-error', diagnostic: 'import failed' } }
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'restored')
    assert.equal(result.restore.application, 'applied')
    assert.equal(await installedVersion(), OLD)
    assert.equal(await savedValue(), URL)
    assert.equal(result.failure.restored, true)
    assert.match(result.failure.diagnostic, /import failed/)
    assert.match(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8'), /version: 0\.1\.3/)
    // The recovery records the previous archive and its tree, not the target.
    const record = JSON.parse(await readFile(join(profileDir, '.dsh-plugin-updater', 'releases.json'), 'utf8'))
    assert.equal(record[NAME].version, OLD)
    assert.match(record[NAME].file, /0\.1\.3-[0-9a-f]+\.tgz$/)
  })

  it('does not activate an artifact whose integrity does not match', async () => {
    let installs = 0
    const host = hostDouble({
      install: async (spec) => {
        if (!spec.includes('/staged/')) return undefined
        installs += 1
        await writeInstalled(NEW)
        await writeFile(join(profileDir, 'pnpm-lock.yaml'), lockfile(NEW, 'sha512-something-else'))
        return { changed: true, application: 'applied', stage: 'install', target: NAME, version: NEW }
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'restored')
    assert.equal(await installedVersion(), OLD)
    // No enable for the target: the recovery's own enable comes after the
    // backup installation.
    const kinds = host.calls.map((call) => call.kind)
    const firstInstall = kinds.indexOf('install')
    const backupInstall = kinds.lastIndexOf('install')
    assert.equal(kinds.slice(firstInstall + 1, backupInstall).includes('enable'), false)
    assert.match(result.reason, /integrity/)
  })

  it('reports both failures when the recovery itself fails', async () => {
    let activations = 0
    const host = hostDouble({
      enable: async (name, enabled) => {
        if (!enabled) return undefined
        activations += 1
        if (activations > 1) return undefined
        return { changed: true, application: 'failed', stage: 'enable', error: { code: 'operation-error', diagnostic: 'import failed' } }
      },
      install: async (spec) => spec.includes('/staged/')
        ? undefined
        : { changed: false, application: 'failed', stage: 'install', error: { code: 'operation-error', diagnostic: 'backup install failed' } },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.step, 'restore')
    assert.equal(result.failure.recovery.diagnostic, 'backup install failed')
    assert.match(result.failure.reference, /0\.1\.3-[0-9a-f]+\.tgz$/)
    assert.match(result.reason, /could not restore/)
    assert.match(result.reason, /deselected/)
    assert.equal(await installedVersion(), NEW)
    assert.deepEqual(await selection(), [])
    const backupIndex = host.calls.findIndex((call) => call.kind === 'install' && !call.spec.includes('/staged/'))
    assert.equal(host.calls.slice(backupIndex + 1).some((call) => call.kind === 'enable' && call.enabled === true), false)
  })

  it('cancels after a successful staged install and never enables the target', async () => {
    const controller = new AbortController()
    const host = hostDouble({
      install: async (spec) => {
        if (spec.includes('/staged/')) controller.abort()
        return undefined
      },
    })
    const result = await run(host, { signal: controller.signal })
    assert.equal(result.outcome, 'cancelled')
    assert.equal(await installedVersion(), OLD)
    assert.deepEqual(await selection(), [NAME])
    const kinds = host.calls.map((call) => call.kind)
    const first = kinds.indexOf('install')
    const last = kinds.lastIndexOf('install')
    assert.equal(kinds.slice(first + 1, last).includes('enable'), false)
  })

  it('restores a selection the failed activation had already written', async () => {
    let failed = false
    const host = hostDouble({
      enable: async (name, enabled) => {
        if (!enabled || failed) return undefined
        failed = true
        await editManifest((manifest) => { manifest.dsh.profile.bundles = [NAME] })
        return { changed: true, application: 'failed', stage: 'enable', error: { code: 'operation-error', diagnostic: 'import failed' } }
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'restored')
    assert.equal(result.failure.restored, true)
    assert.deepEqual(await selection(), [NAME])
    assert.equal(await installedVersion(), OLD)
    assert.equal(host.calls.filter((call) => call.kind === 'enable' && call.enabled === true).length, 2)
  })

  it('does not treat a same-version different tree as untouched', async () => {
    const host = hostDouble({
      install: async (spec) => {
        if (!spec.includes('/staged/')) return undefined
        await writeInstalled(OLD)
        await writeFile(join(packageDir(), 'lib.js'), 'tampered\n')
        return { changed: false, application: 'failed', stage: 'install', error: { code: 'operation-error', diagnostic: 'replace failed' } }
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'restored')
    assert.equal(result.failure.restored, true)
    assert.equal(await installedVersion(), OLD)
    assert.equal(await readFile(join(packageDir(), 'lib.js'), 'utf8'), 'export default 0.1.3\n')
  })

  it('reports a restart the recovery activation asked for', async () => {
    let activations = 0
    const host = hostDouble({
      enable: async (name, enabled) => {
        if (!enabled) return undefined
        activations += 1
        if (activations === 1) {
          return { changed: true, application: 'failed', stage: 'enable', error: { code: 'operation-error', diagnostic: 'import failed' } }
        }
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: NAME }
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'restored')
    assert.equal(result.failure.restored, true)
    assert.equal(result.restoreActivation.application, 'restart-required')
    assert.equal(await installedVersion(), OLD)
  })

  it('recovers when the update is cancelled after the previous package was removed', async () => {
    const controller = new AbortController()
    const host = hostDouble({
      remove: async () => {
        controller.abort()
        await rm(packageDir(), { recursive: true, force: true })
        await editManifest((manifest) => {
          delete manifest.dependencies[NAME]
          manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== NAME)
        })
        return { changed: true, application: 'applied', stage: 'remove' }
      },
    })
    const result = await run(host, { signal: controller.signal })
    assert.equal(result.outcome, 'cancelled')
    assert.equal(await installedVersion(), OLD)
    assert.equal(await savedValue(), URL)
    assert.deepEqual(await selection(), [NAME])
  })

  it('preserves unrelated profile writes during recovery', async () => {
    const host = hostDouble({
      remove: async () => ({ changed: false, application: 'failed', stage: 'remove', error: { code: 'stop-profile' } }),
      fail: async () => {
        await editManifest((manifest) => {
          manifest.dependencies['unrelated-dep'] = '^2.0.0'
          manifest.dsh.profile.bundles.push('unrelated-bundle')
        })
        const lock = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
        await writeFile(join(profileDir, 'pnpm-lock.yaml'), lock + "\n  unrelated-dep@2.0.0:\n    resolution: {integrity: sha512-unrelated}\n")
        return true
      },
    })
    const result = await run(host)
    assert.equal(result.outcome, 'failed')
    const manifest = await manifestOf()
    assert.equal(manifest.dependencies['unrelated-dep'], '^2.0.0')
    assert.equal(manifest.dsh.profile.bundles.includes('unrelated-bundle'), true)
    assert.equal(manifest.dsh.profile.bundles.includes(NAME), true)
    assert.match(await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8'), /unrelated-dep@2\.0\.0/)
    assert.equal(await installedVersion(), OLD)
  })
})

describe('prepareReleaseRecovery', () => {
  it('accepts a lockfile that still points at the moving latest link', async () => {
    const previous = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(previous.ok, true)
    assert.equal(previous.version, OLD)
    assert.equal(previous.resolution, undefined)
  })

  it('accepts a stable versioned lockfile resolution', async () => {
    const stable = 'https://github.com/filipeesch/dsh-design/releases/download/v0.1.3/dsh-design-bundle.tgz'
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), lockfile(OLD, OLD_DIGEST, stable, stable))
    const previous = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(previous.ok, true)
    assert.equal(previous.version, OLD)
  })

  it('publishes a different recovery archive when only the mtime changes', async () => {
    const first = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(first.ok, true)
    const firstBytes = await readFile(first.path)
    const later = new Date('2030-01-01T00:00:00Z')
    await utimes(join(packageDir(), 'package.json'), later, later)
    const second = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(second.ok, true)
    assert.notEqual(second.path, first.path)
    assert.equal(integrityOf(await readFile(first.path)), integrityOf(firstBytes))
    assert.equal(second.treeDigest, first.treeDigest)
  })

  it('reuses an identical published recovery archive without rewriting it', async () => {
    const first = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(first.ok, true)
    const firstBytes = await readFile(first.path)
    const second = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(second.ok, true)
    assert.equal(second.path, first.path)
    assert.equal(integrityOf(await readFile(first.path)), integrityOf(firstBytes))
  })

  it('refuses a published recovery path whose bytes no longer match', async () => {
    const first = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(first.ok, true)
    await writeFile(first.path, 'tampered')
    const second = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(second.ok, false)
    assert.match(second.reason, /already exists with different bytes/)
    assert.equal(await readFile(first.path, 'utf8'), 'tampered')
  })

  it('refuses when the installed package is missing', async () => {
    await rm(packageDir(), { recursive: true, force: true })
    const previous = await prepareReleaseRecovery({ name: NAME, profileDir, backupDir, saved: URL })
    assert.equal(previous.ok, false)
    assert.match(previous.reason, /could not be verified/)
  })
})

describe('native reload outcomes', () => {
  it('reports the Host application instead of a generic success', async () => {
    const host = {
      async setBundleEnabled(name, enabled) {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', enabled }
      },
    }
    const result = await reloadLocal({ name: 'x', host })
    assert.equal(result.outcome, 'reloaded')
    assert.equal(result.result.application, 'restart-required')
  })

  it('re-enables the bundle when the second toggle fails', async () => {
    const seen = []
    const host = {
      async setBundleEnabled(name, enabled) {
        seen.push(enabled)
        if (seen.length === 2) throw new Error('reload failed')
        return { application: 'applied' }
      },
    }
    const result = await reloadLocal({ name: 'x', host })
    assert.equal(result.outcome, 'failed')
    assert.deepEqual(seen, [false, true, true])
    assert.match(result.reason, /reload failed/)
  })

  it('reports a Host activation failure as a failure', async () => {
    const host = {
      async setBundleEnabled(name, enabled) {
        return enabled
          ? { changed: false, application: 'failed', stage: 'enable', error: { code: 'operation-error', diagnostic: 'import failed' } }
          : { changed: true, application: 'applied', stage: 'enable' }
      },
    }
    const result = await reloadLocal({ name: 'x', host })
    assert.equal(result.outcome, 'failed')
    assert.equal(result.failure.code, 'operation-error')
  })
})

describe('git updates preserve the selection', () => {
  it('passes a disabled selection to every installation', async () => {
    const options = []
    const host = {
      async installBundle(spec, received) {
        options.push(received)
        return { application: 'applied' }
      },
    }
    const result = await updateGit({
      name: 'dsh-kanban',
      repository: 'github.com/filipeesch/deepseek-harness-kanban',
      saved: 'github:filipeesch/deepseek-harness-kanban',
      previousCommit: 'a'.repeat(40),
      targetCommit: 'b'.repeat(40),
      profileDir,
      host,
      enabled: false,
    })
    assert.equal(result.outcome, 'updated')
    assert.ok(options.length > 0)
    assert.ok(options.every((option) => option.enabled === false))
  })
})
