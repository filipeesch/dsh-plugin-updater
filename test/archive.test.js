import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  downloadArchive, integrityOf, isReleaseDownloadUrl, packPackageDirectory, readPackageManifestFromFile, readTgzManifest,
} from '../src/archive.js'
import { makeFixtureTgz, releaseManifest } from './helpers/tgz.js'

const URL = 'https://github.com/o/r/releases/latest/download/asset.tgz'

/** A response for the download seam. @param {Buffer|string|null} body Body. @param {object} [init] Response init. @returns {Response} The response. */
function response(body, init = {}) {
  return new Response(body, init)
}

describe('downloadArchive', () => {
  it('follows an approved redirect chain and hashes the bytes it read', async () => {
    const fixture = await makeFixtureTgz(releaseManifest())
    try {
      const seen = []
      const result = await downloadArchive({
        url: URL,
        fetchImpl: async (url) => {
          seen.push(url)
          if (seen.length === 1) return response(null, { status: 302, headers: { location: 'https://github.com/o/r/releases/download/v1/asset.tgz' } })
          if (seen.length === 2) return response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/blob?sig=1' } })
          return response(fixture.bytes)
        },
      })
      assert.equal(result.ok, true)
      assert.equal(result.digest, integrityOf(fixture.bytes))
      assert.equal(seen.length, 3)
      assert.equal(result.finalUrl, 'https://release-assets.githubusercontent.com/blob?sig=1')
      // The tag-specific hop is what an update installs; the signed URL is not.
      assert.equal(result.assetUrl, 'https://github.com/o/r/releases/download/v1/asset.tgz')
    } finally {
      await fixture.cleanup()
    }
  })

  it('refuses a redirect that leaves the approved hosts', async () => {
    const result = await downloadArchive({
      url: URL,
      fetchImpl: async () => response(null, { status: 302, headers: { location: 'https://evil.example/asset.tgz' } }),
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /approved GitHub hosts/)
  })

  it('refuses a redirect without a location', async () => {
    const result = await downloadArchive({ url: URL, fetchImpl: async () => response(null, { status: 302 }) })
    assert.equal(result.ok, false)
    assert.match(result.reason, /without a location/)
  })

  it('refuses an endless redirect chain', async () => {
    const result = await downloadArchive({
      url: URL,
      fetchImpl: async () => response(null, { status: 302, headers: { location: 'https://github.com/o/r/releases/latest/download/asset.tgz' } }),
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /redirected more than/)
  })

  it('reports an HTTP failure', async () => {
    const result = await downloadArchive({ url: URL, fetchImpl: async () => response('missing', { status: 404 }) })
    assert.equal(result.ok, false)
    assert.match(result.reason, /HTTP 404/)
  })

  it('bounds the accepted body', async () => {
    const bytes = Buffer.alloc(32)
    const result = await downloadArchive({ url: URL, maxBytes: 16, fetchImpl: async () => response(bytes) })
    assert.equal(result.ok, false)
    assert.match(result.reason, /larger than 16 bytes/)
  })

  it('honours the declared content length', async () => {
    const result = await downloadArchive({
      url: URL,
      maxBytes: 16,
      fetchImpl: async () => response('x', { headers: { 'content-length': '9999' } }),
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /larger than 16 bytes/)
  })

  it('reports a deadline without leaking the fetch error', async () => {
    const result = await downloadArchive({
      url: URL,
      timeoutMs: 5,
      fetchImpl: (url, options) => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      }),
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /timed out/)
  })

  it('reports cancellation', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await downloadArchive({
      url: URL,
      signal: controller.signal,
      fetchImpl: async (url, options) => {
        if (options.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        return response('')
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.cancelled, true)
  })
})

describe('isReleaseDownloadUrl', () => {
  it('accepts the GitHub hosts a release passes through', () => {
    assert.equal(isReleaseDownloadUrl(URL), true)
    assert.equal(isReleaseDownloadUrl('https://release-assets.githubusercontent.com/x'), true)
    assert.equal(isReleaseDownloadUrl('https://objects.githubusercontent.com/x'), true)
  })

  it('refuses another host or scheme', () => {
    assert.equal(isReleaseDownloadUrl('http://github.com/x'), false)
    assert.equal(isReleaseDownloadUrl('https://example.com/x'), false)
    assert.equal(isReleaseDownloadUrl('not a url'), false)
  })
})

describe('packPackageDirectory', () => {
  it('writes a tarball whose manifest can be read back', async () => {
    const root = await mkdtemp(join(tmpdir(), 'updater-pack-'))
    try {
      const dir = join(root, 'package')
      const { mkdir, writeFile: write } = await import('node:fs/promises')
      await mkdir(join(dir, 'lib'), { recursive: true })
      await write(join(dir, 'package.json'), JSON.stringify(releaseManifest()))
      await write(join(dir, 'lib', 'index.js'), 'export default 1\n')
      const destination = join(root, 'out.tgz')
      const packed = await packPackageDirectory({ directory: dir, destination })
      assert.equal(packed.ok, true)
      assert.equal(packed.files, 2)
      const read = await readPackageManifestFromFile(destination)
      assert.equal(read.ok, true)
      assert.equal(read.manifest.name, '@filipeesch/dsh-design-bundle')
      // The digest names exactly the bytes the Host's integrity check sees.
      assert.equal(packed.digest, integrityOf(await readFile(destination)))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses a directory with nothing to pack', async () => {
    const root = await mkdtemp(join(tmpdir(), 'updater-pack-empty-'))
    try {
      const packed = await packPackageDirectory({ directory: root, destination: join(root, 'out.tgz') })
      assert.equal(packed.ok, false)
      assert.match(packed.reason, /no files/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('readTgzManifest', () => {
  it('reports an archive without a package manifest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'updater-no-manifest-'))
    try {
      const dir = join(root, 'package')
      const { mkdir, writeFile: write } = await import('node:fs/promises')
      await mkdir(dir, { recursive: true })
      await write(join(dir, 'readme.txt'), 'x')
      const destination = join(root, 'out.tgz')
      const packed = await packPackageDirectory({ directory: dir, destination })
      assert.equal(packed.ok, true)
      const read = await readTgzManifest(await readFile(destination))
      assert.equal(read.ok, false)
      assert.match(read.reason, /no package\/package\.json/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('bounds the expanded stream before the manifest is reached', async () => {
    const fixture = await makeFixtureTgz(releaseManifest(), { 'big.bin': 'x'.repeat(4096) })
    try {
      const read = await readTgzManifest(fixture.bytes, { expandedLimit: 512 })
      assert.equal(read.ok, false)
      assert.match(read.reason, /expands beyond 512 bytes/)
      const within = await readTgzManifest(fixture.bytes, { expandedLimit: 1024 * 1024 })
      assert.equal(within.ok, true)
    } finally {
      await fixture.cleanup()
    }
  })

  it('bounds the manifest it accepts', async () => {
    const fixture = await makeFixtureTgz(releaseManifest({ description: 'x'.repeat(2048) }))
    try {
      const read = await readTgzManifest(fixture.bytes, { manifestLimit: 256 })
      assert.equal(read.ok, false)
      assert.match(read.reason, /larger than 256 bytes/)
    } finally {
      await fixture.cleanup()
    }
  })
})
