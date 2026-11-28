/**
 * Release archives built on the fly, so inspection and recovery tests never
 * reach the network.
 * @module test/helpers/tgz
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { packPackageDirectory } from '../../src/archive.js'

/**
 * Build a package directory and pack it as a release asset.
 * @param {object} manifest Package manifest.
 * @param {Record<string, string>} [files] Extra files, keyed by relative path.
 * @returns {Promise<{
 *   root: string, dir: string, destination: string, bytes: Buffer, digest: string,
 *   cleanup: () => Promise<void>
 * }>} The fixture.
 */
export async function makeFixtureTgz(manifest, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'updater-tgz-'))
  const dir = join(root, 'package')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest, undefined, 2))
  for (const [relative, content] of Object.entries(files)) {
    const path = join(dir, relative)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }
  const destination = join(root, 'fixture.tgz')
  const packed = await packPackageDirectory({ directory: dir, destination })
  if (packed.ok !== true) throw new Error(packed.reason)
  return {
    root,
    dir,
    destination,
    bytes: await readFile(destination),
    digest: packed.digest,
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

/**
 * A release bundle manifest.
 * @param {object} [overrides] Fields to replace.
 * @returns {object} The manifest.
 */
export function releaseManifest(overrides = {}) {
  return {
    name: '@filipeesch/dsh-design-bundle',
    version: '0.1.4',
    private: true,
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    engines: { dsh: '>=0.2.2-rc.3 <0.3.0' },
    ...overrides,
  }
}
