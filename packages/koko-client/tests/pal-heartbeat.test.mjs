import test from "node:test"
import assert from "node:assert/strict"
import { heartbeatCard, heartbeatConfig, lessOften } from "../src/palHeartbeat.ts"

test("heartbeat is opt-in and starts hourly with local quiet hours", () => {
  assert.deepEqual(heartbeatConfig({}), {
    action: "configure", enabled: false, interval_minutes: 60, quiet_start: 0, quiet_end: 8,
  })
  assert.equal(lessOften({}).interval_minutes, 120)
  assert.equal(lessOften({ heartbeat: { interval_minutes: 960 } }).interval_minutes, 1440)
})

test("only an active Pal can show a matching suggestion in its canonical chat", () => {
  const message = { thread_id: "home", id: "m1" }
  const pal = { status: "active", canonical_thread_id: "home", heartbeat: { enabled: true, message } }
  assert.equal(heartbeatCard(pal, "home"), message)
  assert.equal(heartbeatCard(pal, "other"), undefined)
  assert.equal(heartbeatCard({ ...pal, status: "paused" }, "home"), undefined)
  assert.equal(heartbeatCard({ ...pal, canonical_thread_id: "next" }, "next"), undefined)
  assert.equal(heartbeatCard({ ...pal, heartbeat: { enabled: false, message } }, "home"), undefined)
  assert.equal(heartbeatCard(undefined, "home"), undefined)
})
