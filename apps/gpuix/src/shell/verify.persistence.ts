// Run under verify.fixture.ts. Separate processes exercise the real exit flush.
import assert from 'node:assert/strict'
import { connect } from '../state.ts'
import { startLive } from '../nav/live.ts'
import { getNav, setNav } from '../nav/store.ts'
import { environmentKey } from './environment.ts'
assert.equal(environmentKey(), process.env.KOKO_DATA_DIR)
await connect(); startLive()
if (process.argv[2] === 'write') {
  setNav({
    unread: { 'fixture-thread': true }, attentionDismissals: { 'fixture-thread': 123 },
    sidebarView: 'activity', activityCollapsed: { working: true, settled: false },
    settled: { done: { seq: 3, at: 100 } },
    palSectionsCollapsed: { pals: true, groups: false },
  })
  process.exit(0)
}
assert.deepEqual(getNav().unread, { 'fixture-thread': true })
assert.deepEqual(getNav().attentionDismissals, { 'fixture-thread': 123 })
assert.equal(getNav().sidebarView, 'activity')
assert.deepEqual(getNav().activityCollapsed, { working: true })
assert.deepEqual(getNav().settled, { done: { seq: 3, at: 100 } })
assert.deepEqual(getNav().palSectionsCollapsed, { pals: true, groups: false })
console.log('PASS sidebar preferences persist across process exit without reopening Settled')
process.exit(0)
