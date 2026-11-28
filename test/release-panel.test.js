import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ZOD_REQUIRED, loadBundle } from './helpers/bundle.js'

/** @returns {object} The bundle exports. */
function bundle() {
  return loadBundle().exports.get('dsh-plugin-updater')
}

/**
 * A translator that keeps the key visible.
 * @param {string} key Key.
 * @returns {string} The key.
 */
function translate(key) {
  return key
}

describe('the release asset source', () => {
  it('labels it differently from a Git checkout', () => {
    assert.equal(bundle().sourceLabel({ kind: 'release' }, translate), 'row.sourceRelease')
    assert.equal(bundle().sourceLabel({ kind: 'git' }, translate), 'row.sourceGit')
  })

  it('shows the installed and offered versions', () => {
    assert.equal(bundle().versionLine({ installed: '0.1.3', available: '0.1.4' }, translate), '0.1.3 \u2192 0.1.4')
  })

  it('builds the row from the release identity', () => {
    const rows = bundle().rowsFromSnapshot({
      updates: [{
        name: '@filipeesch/dsh-design-bundle',
        kind: 'release',
        installed: '0.1.3',
        identity: { available: '0.1.4', digest: 'sha512-x' },
      }],
    })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].kind, 'release')
    assert.equal(rows[0].action, 'update')
    assert.equal(rows[0].available, '0.1.4')
  })
})

describe('pending restart rows', () => {
  it('marks the row the snapshot reports as awaiting a restart', () => {
    const rows = bundle().rowsFromSnapshot({
      updates: [{ name: 'a', kind: 'release', identity: { available: '2.0.0' } }],
      restartRequired: ['a'],
    })
    assert.equal(rows[0].restart, true)
  })

  it('does not mark a row that is not awaiting one', () => {
    const rows = bundle().rowsFromSnapshot({ updates: [{ name: 'a', kind: 'release', identity: {} }], restartRequired: [] })
    assert.equal(rows[0].restart, undefined)
  })

  it('keeps the mark when a settled attempt is merged', () => {
    const row = { name: 'a', kind: 'release', action: 'update', state: 'idle', trusted: false, restart: true }
    const merged = bundle().mergeRow(row, {
      state: 'settled', outcome: 'updated', row: { ...row }, restart: true,
    }, [])
    assert.equal(merged.restart, true)
  })

  it('marks a settled row the snapshot reports as awaiting a restart', () => {
    const row = { name: 'a', kind: 'release', action: 'update', state: 'idle', trusted: false }
    const merged = bundle().mergeRow(row, {
      state: 'settled', outcome: 'updated', row: { ...row },
    }, [], ['a'])
    assert.equal(merged.restart, true)
    assert.equal(bundle().statusOf(merged, translate).label, 'phase.restartRequired')
  })
})

describe('recovery restart reporting', () => {
  it('keeps a restart the recovery reported', () => {
    assert.equal(bundle().isRestartRequired({
      outcome: 'failed',
      failure: { code: 'operation-error', diagnostic: 'activation failed', restored: true },
      restore: { application: 'restart-required' },
    }), true)
  })

  it('does not invent a restart for a live recovery', () => {
    assert.equal(bundle().isRestartRequired({
      outcome: 'restored',
      restore: { application: 'applied' },
    }), false)
  })

  it('reads the recovery activation past a failed target', () => {
    assert.equal(bundle().isRestartRequired({
      outcome: 'failed',
      result: { application: 'failed' },
      restoreActivation: { application: 'restart-required' },
    }), true)
    assert.equal(bundle().isRestartRequired({
      outcome: 'failed',
      result: { application: 'failed' },
      restoreActivation: { application: 'applied' },
    }), false)
  })
})

describe('the restart badge', () => {
  it('replaces the success badge when the Host asked for a restart', () => {
    const status = bundle().statusOf({ state: 'settled', outcome: 'updated', restart: true }, translate)
    assert.equal(status.tone, 'warn')
    assert.equal(status.label, 'phase.restartRequired')
  })

  it('keeps the success badge when the change went live', () => {
    const status = bundle().statusOf({ state: 'settled', outcome: 'updated' }, translate)
    assert.equal(status.tone, 'success')
    assert.equal(status.label, 'phase.updated')
  })

  it('does not turn a failure into a restart', () => {
    const status = bundle().statusOf({ state: 'settled', outcome: 'failed', restart: true }, translate)
    assert.equal(status.tone, 'error')
  })
})

describe('diagnosis with a recovery reference', () => {
  it('copies the verified backup path', () => {
    const text = bundle().diagnosisText({
      name: 'x',
      kind: 'release',
      state: 'failed',
      failure: {
        code: 'operation-error',
        diagnostic: 'install failed',
        restored: false,
        recovery: { code: 'operation-error', diagnostic: 'backup failed' },
        reference: '/tmp/backups/x/0.1.3.tgz',
      },
    })
    assert.match(text, /backup: \/tmp\/backups\/x\/0\.1\.3\.tgz/)
  })
})
