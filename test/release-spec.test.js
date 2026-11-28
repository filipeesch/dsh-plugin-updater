import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isPinned, parseDependency } from '../src/spec.js'

const NAME = '@filipeesch/dsh-design-bundle'
const URL = 'https://github.com/filipeesch/dsh-design/releases/latest/download/dsh-design-bundle.tgz'

describe('release asset specs', () => {
  it('classifies the saved latest-download URL as a release asset', () => {
    const parsed = parseDependency(NAME, URL)
    assert.equal(parsed.kind, 'release')
    assert.equal(parsed.repository, 'github.com/filipeesch/dsh-design')
    assert.equal(parsed.url, URL)
    assert.equal(parsed.asset, 'dsh-design-bundle.tgz')
  })

  it('does not pretend the URL is pinned to a commit', () => {
    assert.equal(isPinned(URL, NAME), false)
  })

  it('leaves a genuine repository URL as Git', () => {
    const parsed = parseDependency('x', 'https://github.com/o/r')
    assert.equal(parsed.kind, 'git')
    assert.equal(parsed.repository, 'github.com/o/r')
  })

  it('leaves a genuine Git shorthand as Git', () => {
    assert.equal(parseDependency('x', 'github:filipeesch/deepseek-harness-kanban').kind, 'git')
  })

  it('does not treat another archive host as a release asset', () => {
    assert.notEqual(parseDependency(NAME, 'https://example.com/asset.tgz').kind, 'release')
  })

  it('does not treat a pinned release URL as the supported stable link', () => {
    const parsed = parseDependency(NAME, 'https://github.com/o/r/releases/download/v1/asset.tgz')
    assert.notEqual(parsed.kind, 'release')
  })

  it('does not treat a non-tarball latest asset as a release asset', () => {
    assert.notEqual(parseDependency(NAME, 'https://github.com/o/r/releases/latest/download/asset.zip').kind, 'release')
  })

  it('requires HTTPS and the github.com host', () => {
    assert.notEqual(parseDependency(NAME, 'http://github.com/o/r/releases/latest/download/a.tgz').kind, 'release')
    assert.notEqual(parseDependency(NAME, 'https://example.com/o/r/releases/latest/download/a.tgz').kind, 'release')
  })
})
