/**
 * The exact release resolutions this updater has installed.
 *
 * pnpm re-resolves a tarball dependency's URL on later package operations: the
 * importer keeps the moving link, and the recorded tarball returns to that link
 * even when the exact immutable asset was written earlier. The updater keeps its
 * own record of the artifact it verified and re-states the lockfile resolution
 * after its own package operations, so the exact resolution does not depend on
 * pnpm preserving a field it treats as derived.
 * @module dsh-plugin-updater/release-record
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Where one profile's records live. */
const RECORD_FILE = '.dsh-plugin-updater/releases.json'

/**
 * Read the profile's release records.
 * @param {string} profileDir Profile directory.
 * @returns {Promise<Record<string, {spec: string, version: string, integrity: string, tarball: string}>>}
 *   Records by package name.
 */
export async function readReleaseRecord(profileDir) {
  try {
    const parsed = JSON.parse(await readFile(join(profileDir, RECORD_FILE), 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Write one file through a temporary sibling.
 * @param {string} path Target.
 * @param {string} text Content.
 * @returns {Promise<void>}
 */
async function atomicWrite(path, text) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + '.' + String(process.pid) + '.' + String(Date.now()) + '.tmp'
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, path)
}

/**
 * Record the exact artifact a package was updated to.
 * @param {string} profileDir Profile directory.
 * @param {string} name Package name.
 * @param {{spec: string, version: string, integrity: string, tarball: string}} entry
 *   The exact resolution.
 * @returns {Promise<void>}
 */
export async function writeReleaseRecord(profileDir, name, entry) {
  try {
    const record = await readReleaseRecord(profileDir)
    record[name] = {
      spec: entry.spec,
      version: entry.version,
      integrity: entry.integrity,
      ...entry.tarball === undefined ? {} : { tarball: entry.tarball },
      ...entry.file === undefined ? {} : { file: entry.file },
      ...entry.treeDigest === undefined ? {} : { treeDigest: entry.treeDigest },
      ...entry.lock === undefined ? {} : { lock: entry.lock },
    }
    await atomicWrite(join(profileDir, RECORD_FILE), JSON.stringify(record, undefined, 2) + '\n')
  } catch {
    // The record is a repair aid, never the only recovery source: a profile
    // that cannot store it still updates and still restores from the backup.
  }
}

/**
 * Forget the exact artifact for one package.
 * @param {string} profileDir Profile directory.
 * @param {string} name Package name.
 * @returns {Promise<void>}
 */
export async function removeReleaseRecord(profileDir, name) {
  try {
    const record = await readReleaseRecord(profileDir)
    if (!Object.hasOwn(record, name)) return
    delete record[name]
    await atomicWrite(join(profileDir, RECORD_FILE), JSON.stringify(record, undefined, 2) + '\n')
  } catch {
    // Same as above: this is not a recovery source.
  }
}
