import assert from "node:assert/strict";
import test from "node:test";
import { getStateFromPath } from "../node_modules/expo-router/build/fork/getStateFromPath.js";

const linking = {
  initialRouteName: "index",
  screens: { index: "", "thread/[id]": "thread/:id" },
};

test("a thread deep link keeps the home anchor and decodes its params once", () => {
  const state = getStateFromPath(
    "koko:///thread/task%2Bname?file=R%2BD+50%25&agent=a%40b&tag=a&tag=b",
    linking,
  );
  assert.deepEqual(state.routes.map(({ name }) => name), ["index", "thread/[id]"]);
  assert.equal(state.index, 1);
  assert.deepEqual({ ...state.routes[state.index].params }, {
    id: "task+name",
    file: "R+D 50%",
    agent: "a@b",
    tag: ["a", "b"],
  });
});
