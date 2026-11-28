import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runCheck } from '../src/check.js'
import { checkRelease } from '../src/release.js'

const NAME = '@filipeesch/dsh-design-bundle'
const URL = 'https://github.com/filipeesch/dsh-design/releases/latest/download/dsh-design-bundle.tgz'
const DIGEST = 'sha512-abc'
const VERSIONED = 'https://github.com/filipeesch/dsh-design/releases/download/v0.1.4/dsh-design-bundle.tgz'

/**
 * An inspection the host would return.
 * @param {object} [overrides] Fields to replace.
 * @returns {object} The inspection.
 */
function inspected(overrides = {}) {
  return { ok: true, name: NAME, version: '0.1.4', digest: DIGEST, downloadUrl: VERSIONED, ...overrides }
}

/**
 * A release candidate.
 * @param {object} [overrides] Fields to replace.
 * @returns {object} The candidate.
 */
function candidate(overrides = {}) {
  return {
    name: NAME,
    version: '0.1.3',
    saved: URL,
    parsed: { kind: 'release', repository: 'github.com/filipeesch/dsh-design', url: URL, asset: 'dsh-design-bundle.tgz' },
    ...overrides,
  }
}

describe('checkRelease', () => {
  it('offers the manifest version of a newer asset with its digest', async () => {
    const state = await checkRelease({
      name: NAME, url: URL, installed: '0.1.3', repository: 'github.com/filipeesch/dsh-design',
      inspect: async () => inspected(),
    })
    assert.equal(state.state, 'update')
    assert.equal(state.kind, 'release')
    assert.equal(state.identity.available, '0.1.4')
    assert.equal(state.identity.digest, DIGEST)
    assert.equal(state.identity.downloadUrl, VERSIONED)
  })

  it('compares the manifest version, not the release tag', async () => {
    const state = await checkRelease({
      name: NAME, url: URL, installed: '0.1.3',
      inspect: async () => inspected({ version: '0.1.4', tag: 'v9.9.9' }),
    })
    assert.equal(state.state, 'update')
    assert.equal(state.identity.available, '0.1.4')
  })

  it('offers nothing for an equal or older manifest version', async () => {
    for (const version of ['0.1.3', '0.1.2']) {
      const state = await checkRelease({ name: NAME, url: URL, installed: '0.1.3', inspect: async () => inspected({ version }) })
      assert.equal(state.state, 'current')
      assert.equal(state.identity, undefined)
    }
  })

  it('reports a candidate that cannot run here as blocked', async () => {
    const state = await checkRelease({
      name: NAME, url: URL, installed: '0.1.3',
      inspect: async () => ({ ok: false, blocked: true, reason: 'requires dsh >=0.3.0; this DeepSeek Harness runs 0.2.2-rc.3' }),
    })
    assert.equal(state.state, 'blocked')
    assert.match(state.reason, /requires/)
  })

  it('reports an inspection failure as unchecked with its reason', async () => {
    const state = await checkRelease({
      name: NAME, url: URL, installed: '0.1.3',
      inspect: async () => ({ ok: false, reason: 'the download answered HTTP 404' }),
    })
    assert.equal(state.state, 'unchecked')
    assert.match(state.reason, /HTTP 404/)
  })

  it('contains an inspection that throws', async () => {
    const state = await checkRelease({
      name: NAME, url: URL, installed: '0.1.3',
      inspect: async () => { throw new Error('network down') },
    })
    assert.equal(state.state, 'unchecked')
    assert.match(state.reason, /network down/)
  })

  it('asks for the installed name and the saved URL', async () => {
    const seen = []
    await checkRelease({ name: NAME, url: URL, installed: '0.1.3', inspect: async (request) => { seen.push(request); return inspected() } })
    assert.deepEqual(seen, [{ name: NAME, url: URL }])
  })
})

describe('runCheck with a release candidate', () => {
  /**
   * Run one release check through the collector.
   * @param {object} [options] Extra inputs.
   * @returns {Promise<object>} The result.
   */
  async function run(options = {}) {
    return runCheck({
      candidates: [candidate()],
      commits: new Map(),
      cache: /** @type {object} */ ({}),
      listVersions: async () => ({ status: 'listed', installed: '1.0.0', versions: [] }),
      inspectRelease: async () => inspected(),
      ...options,
    })
  }

  it('collects the release update', async () => {
    const result = await run()
    assert.deepEqual(result.updates.map((entry) => entry.name), [NAME])
    assert.equal(result.total, 1)
  })

  it('counts an ignored release version as ignored and offers a newer one later', async () => {
    const ignored = await run({ ignored: [{ name: NAME, identity: '0.1.4' }] })
    assert.deepEqual(ignored.updates, [])
    assert.equal(ignored.ignored.length, 1)
    assert.equal(ignored.total, 0)
    const newer = await run({ ignored: [{ name: NAME, identity: '0.1.4' }], inspectRelease: async () => inspected({ version: '0.1.5' }) })
    assert.deepEqual(newer.updates.map((entry) => entry.name), [NAME])
  })

  it('keeps a failing registry candidate contained beside a release check', async () => {
    const result = await run({
      candidates: [
        candidate(),
        { name: 'broken-npm', version: '1.0.0', parsed: { kind: 'registry' } },
      ],
      listVersions: async () => { throw new Error('registry unreachable') },
    })
    assert.deepEqual(result.updates.map((entry) => entry.name), [NAME])
    assert.deepEqual(result.unchecked.map((entry) => entry.name), ['broken-npm'])
  })

  it('reports a throwing release inspection as one unchecked candidate', async () => {
    const result = await run({ inspectRelease: async () => { throw new Error('artifact unreadable') } })
    assert.equal(result.unchecked.length, 1)
    assert.match(result.unchecked[0].reason, /artifact unreadable/)
    assert.equal(result.states[0].kind, 'release')
  })
})
