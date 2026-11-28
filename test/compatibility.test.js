import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { describeRequirements, evaluateCompatibility, satisfiesRange } from '../src/compatibility.js'

describe('satisfiesRange', () => {
  it('accepts the DSH engines range used by real bundles', () => {
    assert.equal(satisfiesRange('0.2.2-rc.3', '>=0.2.2-rc.1 <0.3.0'), true)
    assert.equal(satisfiesRange('0.2.2', '>=0.2.2-rc.1 <0.3.0'), true)
    assert.equal(satisfiesRange('0.3.0', '>=0.2.2-rc.1 <0.3.0'), false)
    assert.equal(satisfiesRange('0.2.1', '>=0.2.2-rc.1 <0.3.0'), false)
  })

  it('follows caret semantics for zero-major versions', () => {
    assert.equal(satisfiesRange('0.2.5', '^0.2.2'), true)
    assert.equal(satisfiesRange('0.3.0-rc.1', '^0.2.2'), false)
    assert.equal(satisfiesRange('0.2.2-rc.3', '^0.2.2'), false)
  })

  it('follows tilde and x-range semantics', () => {
    assert.equal(satisfiesRange('1.2.9', '~1.2.3'), true)
    assert.equal(satisfiesRange('1.3.0', '~1.2.3'), false)
    assert.equal(satisfiesRange('1.9.9', '1.x'), true)
    assert.equal(satisfiesRange('2.0.0', '1.x'), false)
    assert.equal(satisfiesRange('1.2.3', '*'), true)
  })

  it('accepts alternative and hyphen ranges', () => {
    assert.equal(satisfiesRange('1.2.3', '>=1.0.0 || <0.5.0'), true)
    assert.equal(satisfiesRange('2.2.9', '1.2.3 - 2.3'), true)
    assert.equal(satisfiesRange('2.3.4', '1.2.3 - 2.3'), true)
    assert.equal(satisfiesRange('2.4.0', '1.2.3 - 2.3'), false)
  })

  it('compares a bare version as equality and a partial one as a span', () => {
    assert.equal(satisfiesRange('1.2.3', '1.2.3'), true)
    assert.equal(satisfiesRange('1.2.4', '1.2.3'), false)
    assert.equal(satisfiesRange('1.2.4', '1.2'), true)
  })

  it('treats an unreadable range as unmet', () => {
    assert.equal(satisfiesRange('1.2.3', 'not a range'), false)
    assert.equal(satisfiesRange('nonsense', '>=1.0.0'), false)
    assert.equal(satisfiesRange('1.2.3', ''), true)
  })
})

describe('evaluateCompatibility', () => {
  it('lets an own engines.dsh range decide alone', () => {
    const verdict = evaluateCompatibility({
      name: 'x',
      version: '1.0.0',
      engines: { dsh: '>=0.2.2-rc.3 <0.3.0' },
      peerDependencies: { '@deepseek-ai/dsh-plugin-manager': '^99.0.0' },
    }, '0.2.2-rc.3')
    assert.deepEqual(verdict, { ok: true })
  })

  it('reports the written requirement when the engine rejects the runtime', () => {
    const verdict = evaluateCompatibility({ engines: { dsh: '>=0.3.0' } }, '0.2.2-rc.3')
    assert.equal(verdict.ok, false)
    assert.equal(verdict.requirements['engines.dsh'], '>=0.3.0')
  })

  it('falls back to DSH peers and ignores unrelated peers', () => {
    const ok = evaluateCompatibility({
      peerDependencies: {
        '@deepseek-ai/dsh': '^0.2.0',
        react: '^18.0.0',
      },
    }, '0.2.2-rc.3')
    assert.deepEqual(ok, { ok: true })
    const unmet = evaluateCompatibility({ peerDependencies: { '@deepseek-ai/dsh-plugin-manager': '>=0.3.0' } }, '0.2.2-rc.3')
    assert.equal(unmet.ok, false)
    assert.equal(unmet.requirements['@deepseek-ai/dsh-plugin-manager'], '>=0.3.0')
  })

  it('treats a workspace protocol peer as the running version', () => {
    assert.deepEqual(evaluateCompatibility({ peerDependencies: { '@deepseek-ai/dsh': 'workspace:*' } }, '0.2.2-rc.3'), { ok: true })
  })

  it('makes no claim without a runtime version', () => {
    assert.deepEqual(evaluateCompatibility({ engines: { dsh: '>=99.0.0' } }, undefined), { ok: true })
  })

  it('validates every peer value before the DSH filter', () => {
    assert.deepEqual(evaluateCompatibility({
      engines: {}, peerDependencies: { other: 123 },
    }, '0.2.2'), { ok: false, requirements: { other: '123' } })
    assert.deepEqual(evaluateCompatibility({
      peerDependencies: { other: '^99.0.0' },
    }, '0.2.2'), { ok: true })
    assert.deepEqual(evaluateCompatibility({
      engines: { dsh: '>=0.2.2' }, peerDependencies: { other: 123 },
    }, '0.2.2'), { ok: true })
    assert.equal(evaluateCompatibility({
      engines: { dsh: 42 }, peerDependencies: { other: 123 },
    }, '0.2.2').ok, false)
  })

  it('rejects malformed requirement containers', () => {
    for (const manifest of [
      { engines: null }, { engines: [] }, { engines: 'x' },
      { peerDependencies: null }, { peerDependencies: [] }, { peerDependencies: 'x' },
    ]) {
      const verdict = evaluateCompatibility(manifest, '0.2.2-rc.3')
      assert.equal(verdict.ok, false, JSON.stringify(manifest))
    }
  })

  it('reports a malformed requirement as unmet', () => {
    const verdict = evaluateCompatibility({ engines: { dsh: 42 } }, '0.2.2-rc.3')
    assert.equal(verdict.ok, false)
    assert.equal(verdict.requirements['engines.dsh'], '42')
  })
})

describe('describeRequirements', () => {
  it('names an engine failure and a peer failure', () => {
    assert.match(describeRequirements({ 'engines.dsh': '>=0.3.0' }), /dsh >=0\.3\.0/)
    assert.match(describeRequirements({ '@deepseek-ai/dsh': '^0.3.0' }), /@deepseek-ai\/dsh \^0\.3\.0/)
  })
})

describe('Host semver parity', () => {
  it('matches the Host oracle on the documented boundaries', async () => {
    const semver = (await import('semver')).default
    const cases = [
      ['0.2.2', '>0.2.2', false],
      ['0.2.2', '<=0.2.2', true],
      ['0.2.2-rc.3', '>= 0.2.2-rc.3', true],
      ['0.2.2-rc.3', '>=0.2.2-rc.3 <0.3.0', true],
      ['0.2.2', '>=0.2.2-rc.3 <0.3.0', true],
      ['0.3.0-rc.1', '>=0.2.2-rc.3 <0.3.0', true],
      ['0.2.2-rc.3', '^0.2.2', false],
      ['1.3.0-0', '>1.2', true],
      ['1.4.0', '~1.2.3', false],
      ['0.2.2', '~>0.2.0', true],
      ['0.2.2', '>=0.02.0', false],
      ['0.2.2', '^0.2.2-beta.01', false],
      ['0.2.2', '2.x ||', true],
    ]
    for (const [version, range, expected] of cases) {
      assert.equal(satisfiesRange(version, range), expected, version + ' ' + range)
      assert.equal(semver.satisfies(version, range, { includePrerelease: true }), expected, 'oracle ' + version + ' ' + range)
    }
  })

  it('agrees with the oracle across the supported grammar', async () => {
    const semver = (await import('semver')).default
    const versions = [
      '0.2.1', '0.2.2-rc.1', '0.2.2-rc.3', '0.2.2', '0.2.3', '0.3.0-0', '0.3.0-rc.1', '0.3.0',
      '1.0.0-0', '1.0.0-rc.1', '1.0.0', '1.2.0-0', '1.2.0-rc.1', '1.2.0', '1.2.3-rc.1', '1.2.3',
      '1.2.4', '1.2.9', '1.3.0-0', '1.3.0-rc.1', '1.3.0', '1.3.1', '1.4.0', '2.0.0-0', '2.0.0',
      '2.3.4', '2.3.5-0', '2.4.0-0', '2.4.0', '3.0.0-0', '3.0.0',
    ]
    const ranges = [
      '>=0.2.2-rc.1 <0.3.0', '>=0.2.2-rc.3 <0.3.0', '>= 0.2.2-rc.3', '>0.2.2', '<=0.2.2',
      '^0.2.2', '~1.2.3', '1.2.x', '1.x', '*', '>=1.0.0 || <0.5.0', '1.2.3 - 2.3',
      '1.2 - 2.3.4', '>=1.2', '>1.2', '<=1.2', '<1.2', '=1.2', '^0', '^0.0', '^0.0.3', '^0.2',
      '~1', '~0.2.3', '1.2.3', '1.2', '1', 'v1.2.3', '>= 1.2.3 < 2.0.0', '~ 1.2.3', '^ 1.2.3',
      '1.2.3-rc.1 - 2.3', '1.2.3 - 2.3.4-rc.1',
    ]
    for (const range of ranges) {
      for (const version of versions) {
        assert.equal(
          satisfiesRange(version, range),
          semver.satisfies(version, range, { includePrerelease: true }),
          version + ' ' + range,
        )
      }
    }
  })
})
