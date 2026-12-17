import test from "node:test";
import assert from "node:assert/strict";
import { deviceAccess } from "../src/deviceAccess.ts";

test("one writes value: read alone lists devices but never changes them", () => {
  assert.deepEqual(deviceAccess(["access_read"]), { read: true, writes: false });
  assert.deepEqual(deviceAccess(["access_write"]), { read: true, writes: true });
  assert.deepEqual(deviceAccess(["access_read", "access_write"]), { read: true, writes: true });
  assert.deepEqual(deviceAccess(["orchestration_read"]), { read: false, writes: false });
  assert.deepEqual(deviceAccess(undefined), { read: false, writes: false });
  assert.deepEqual(deviceAccess(null), { read: false, writes: false });
});
