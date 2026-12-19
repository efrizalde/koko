import assert from "node:assert/strict";
import test from "node:test";
import {
  pullPageKey,
  registerFocusedPullPage,
  shouldPushPullPage,
} from "../src/state/pullNavigation.ts";

const page = { projectId: "project-a", number: 12 };

test("tapping the open pull request again does not push a duplicate", () => {
  assert.equal(shouldPushPullPage(page), true);
  const blur = registerFocusedPullPage(page);
  assert.equal(shouldPushPullPage(page), false);
  assert.equal(shouldPushPullPage({ ...page }), false);
  blur();
  // Blurred (a sheet over it, or Back): opening it pushes normally.
  assert.equal(shouldPushPullPage(page), true);
});

test("identity is the whole page, not just the number", () => {
  const blur = registerFocusedPullPage(page);
  assert.equal(shouldPushPullPage({ projectId: "project-b", number: 12 }), true);
  assert.equal(shouldPushPullPage({ projectId: "project-a", number: 13 }), true);
  assert.equal(shouldPushPullPage({ ...page, repo: "api" }), true);
  blur();
  const blurRepo = registerFocusedPullPage({ ...page, repo: "api" });
  assert.equal(shouldPushPullPage({ ...page, repo: "api" }), false);
  assert.equal(shouldPushPullPage({ ...page, repo: "web" }), true);
  assert.equal(shouldPushPullPage(page), true);
  blurRepo();
});

test("a stale blur cleanup does not clear a newer focused page", () => {
  const blurFirst = registerFocusedPullPage(page);
  const blurSecond = registerFocusedPullPage({ projectId: "project-a", number: 13 });
  blurFirst();
  assert.equal(shouldPushPullPage({ projectId: "project-a", number: 13 }), false);
  blurSecond();
  assert.equal(shouldPushPullPage({ projectId: "project-a", number: 13 }), true);
});

test("keys separate project, repository, and number", () => {
  assert.notEqual(pullPageKey(page), pullPageKey({ ...page, repo: "api" }));
  assert.equal(pullPageKey(page), pullPageKey({ projectId: "project-a", number: 12 }));
});
