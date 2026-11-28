import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runCheck } from '../src/check.js'

/**
 * One release candidate.
 * @param {number} index Candidate index.
 * @returns {object} The candidate.
 */
function candidate(index) {
  return {
    name: 'release-' + String(index),
    version: '1.0.0',
    parsed: { kind: 'release', url: 'https://github.com/o/r/releases/latest/download/asset.tgz', repository: 'github.com/o/r' },
  }
}

/**
 * Count the release inspections running at once.
 * @param {number} delay Milliseconds each inspection waits.
 * @returns {{inspect: Function, peak: () => number}} The seam and its peak.
 */
function counting(delay) {
  let active = 0
  let peak = 0
  return {
    async inspect() {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, delay))
      active -= 1
      return { ok: true, version: '1.1.0', digest: 'sha512-x' }
    },
    peak: () => peak,
  }
}

describe('release check fan-out', () => {
  it('bounds concurrent release inspections', async () => {
    const counter = counting(20)
    const result = await runCheck({
      candidates: [0, 1, 2, 3, 4].map(candidate),
      commits: new Map(),
      cache: /** @type {object} */ ({}),
      listVersions: async () => ({ status: 'listed', installed: '1.0.0', versions: [] }),
      inspectRelease: counter.inspect,
      releaseConcurrency: 2,
    })
    assert.equal(result.states.length, 5)
    assert.equal(result.updates.length, 5)
    assert.ok(counter.peak() <= 2, 'peak was ' + String(counter.peak()))
  })

  it('honours a single-slot bound', async () => {
    const counter = counting(10)
    await runCheck({
      candidates: [0, 1, 2].map(candidate),
      commits: new Map(),
      cache: /** @type {object} */ ({}),
      listVersions: async () => ({ status: 'listed', installed: '1.0.0', versions: [] }),
      inspectRelease: counter.inspect,
      releaseConcurrency: 1,
    })
    assert.equal(counter.peak(), 1)
  })

  it('keeps other sources completing alongside a bounded release set', async () => {
    const result = await runCheck({
      candidates: [
        ...Array.from({ length: 4 }, (_, index) => candidate(index)),
        { name: 'npm-a', version: '1.0.0', parsed: { kind: 'registry' } },
      ],
      commits: new Map(),
      cache: /** @type {object} */ ({}),
      listVersions: async () => ({ status: 'listed', installed: '1.0.0', versions: [{ version: '1.1.0', bundle: true }] }),
      inspectRelease: async () => ({ ok: true, version: '1.1.0', digest: 'sha512-x' }),
      releaseConcurrency: 2,
    })
    assert.equal(result.updates.length, 5)
    assert.deepEqual(result.updates.map((entry) => entry.name).includes('npm-a'), true)
  })
})
