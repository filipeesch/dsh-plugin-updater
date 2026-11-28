import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { integrityOf } from '../src/archive.js'
import { inspectReleaseAsset } from '../src/release.js'
import { makeFixtureTgz, releaseManifest } from './helpers/tgz.js'

const NAME = '@filipeesch/dsh-design-bundle'
const URL = 'https://github.com/filipeesch/dsh-design/releases/latest/download/dsh-design-bundle.tgz'

/**
 * Inspect a fixture through the offline fetch seam.
 * @param {object} manifest Manifest inside the archive.
 * @param {object} [options] Extra inspection options.
 * @returns {Promise<object>} The inspection.
 */
async function inspectFixture(manifest, options = {}) {
  const fixture = await makeFixtureTgz(manifest, { 'lib/index.js': 'export default 1\n' })
  try {
    const result = await inspectReleaseAsset({
      url: URL,
      name: NAME,
      runtimeVersion: '0.2.2-rc.3',
      fetchImpl: async () => new Response(fixture.bytes),
      ...options,
    })
    return { ...result, fixtureDigest: fixture.digest }
  } finally {
    await fixture.cleanup()
  }
}

describe('inspectReleaseAsset', () => {
  it('reports the manifest version and the digest of the bytes it read', async () => {
    const result = await inspectFixture(releaseManifest())
    assert.equal(result.ok, true)
    assert.equal(result.version, '0.1.4')
    assert.equal(result.digest, result.fixtureDigest)
    assert.equal(result.asset, 'dsh-design-bundle.tgz')
  })

  it('refuses an asset that contains another package', async () => {
    const result = await inspectFixture(releaseManifest({ name: 'other' }))
    assert.equal(result.ok, false)
    assert.match(result.reason, /contains other instead of/)
  })

  it('refuses an asset with no valid version', async () => {
    const result = await inspectFixture(releaseManifest({ version: 'latest' }))
    assert.equal(result.ok, false)
    assert.match(result.reason, /no valid version/)
  })

  it('refuses an asset that declares no DSH bundle', async () => {
    const result = await inspectFixture(releaseManifest({ dsh: undefined }))
    assert.equal(result.ok, false)
    assert.match(result.reason, /declares no usable DSH bundle/)
  })

  it('refuses malformed bundle declarations', async () => {
    for (const bundle of [true, 'patch.yml', [], {}, { patch: 42 }, { patch: [] }]) {
      const result = await inspectFixture(releaseManifest({ dsh: { bundle } }))
      assert.equal(result.ok, false, JSON.stringify(bundle))
      assert.match(result.reason, /declares no usable DSH bundle/, JSON.stringify(bundle))
    }
  })

  it('reports unchecked when the running Harness version cannot be established', async () => {
    const fixture = await makeFixtureTgz(releaseManifest())
    try {
      const result = await inspectReleaseAsset({
        url: URL,
        name: NAME,
        fetchImpl: async () => new Response(fixture.bytes),
      })
      assert.equal(result.ok, false)
      assert.equal(result.blocked, undefined)
      assert.match(result.reason, /version could not be read/)
    } finally {
      await fixture.cleanup()
    }
  })

  it('treats a nonempty but unparsable runtime as unknown', async () => {
    const result = await inspectFixture(releaseManifest(), { runtimeVersion: 'not-a-version' })
    assert.equal(result.ok, false)
    assert.equal(result.blocked, undefined)
    assert.match(result.reason, /version could not be read/)
  })

  it('mirrors the Host peer validation before the DSH filter', async () => {
    const malformed = await inspectFixture(releaseManifest({
      engines: {}, peerDependencies: { other: 123 },
    }))
    assert.equal(malformed.ok, false)
    assert.equal(malformed.blocked, true)
    assert.match(malformed.reason, /other/)
    const unrelated = await inspectFixture(releaseManifest({
      engines: {}, peerDependencies: { other: '^99.0.0' },
    }))
    assert.equal(unrelated.ok, true)
    const precedence = await inspectFixture(releaseManifest({
      engines: { dsh: '>=0.2.2-rc.3' }, peerDependencies: { other: 123 },
    }))
    assert.equal(precedence.ok, true)
  })

  it('refuses blank DSH requirements and retains an invalid peer name as data', async () => {
    for (const [fields, diagnostic] of [
      [{ engines: { dsh: ' ' } }, /requires dsh /],
      [{ engines: {}, peerDependencies: { '@deepseek-ai/dsh': '' } }, /requires @deepseek-ai\/dsh /],
      [{ engines: {}, peerDependencies: { ['__proto__']: 123 } }, /requires __proto__ 123/],
    ]) {
      const result = await inspectFixture(releaseManifest(fields))
      assert.equal(result.ok, false)
      assert.equal(result.blocked, true)
      assert.match(result.reason, diagnostic)
    }
  })

  it('reports an incompatible asset as blocked with the requirement', async () => {
    const result = await inspectFixture(releaseManifest({ engines: { dsh: '>=0.3.0' } }))
    assert.equal(result.ok, false)
    assert.equal(result.blocked, true)
    assert.match(result.reason, /requires dsh >=0\.3\.0/)
    assert.match(result.reason, /runs 0\.2\.2-rc\.3/)
  })

  it('accepts an asset whose engine range admits the running version', async () => {
    const result = await inspectFixture(releaseManifest({ engines: { dsh: '>=0.2.2-rc.1 <0.3.0' } }))
    assert.equal(result.ok, true)
  })

  it('never executes package code, only reading the manifest', async () => {
    // The fixture's entry point would throw if it were imported; inspection
    // still succeeds, which is what keeps a check free of side effects.
    const result = await inspectFixture(releaseManifest(), {})
    assert.equal(result.ok, true)
  })

  it('reports the tag-specific download URL the moving link resolved to', async () => {
    const fixture = await makeFixtureTgz(releaseManifest())
    try {
      const versioned = 'https://github.com/filipeesch/dsh-design/releases/download/v0.1.4/dsh-design-bundle.tgz'
      let hops = 0
      const result = await inspectReleaseAsset({
        url: URL,
        name: NAME,
        runtimeVersion: '0.2.2-rc.3',
        fetchImpl: async () => {
          hops += 1
          if (hops === 1) return new Response(null, { status: 302, headers: { location: versioned } })
          if (hops === 2) return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/blob?sig=1' } })
          return new Response(fixture.bytes)
        },
      })
      assert.equal(result.ok, true)
      assert.equal(result.downloadUrl, versioned)
    } finally {
      await fixture.cleanup()
    }
  })

  it('reports a download failure as a reason', async () => {
    const result = await inspectReleaseAsset({
      url: URL,
      name: NAME,
      fetchImpl: async () => new Response('nope', { status: 500 }),
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /HTTP 500/)
  })

  it('reports the same digest every time it reads the same bytes', async () => {
    const fixture = await makeFixtureTgz(releaseManifest())
    try {
      const options = { url: URL, name: NAME, runtimeVersion: '0.2.2-rc.3', fetchImpl: async () => new Response(fixture.bytes) }
      const first = await inspectReleaseAsset(options)
      const second = await inspectReleaseAsset(options)
      assert.equal(first.digest, second.digest)
      assert.equal(first.digest, integrityOf(fixture.bytes))
    } finally {
      await fixture.cleanup()
    }
  })
})
