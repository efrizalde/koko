import { test } from "node:test";
import assert from "node:assert/strict";
import { createReplyPool, generateReplies, parseGeneratedReplies, replyExcerpt, replyModels } from "../src/state/replyGeneration.ts";

test("only bounded prose leaves the phone", () => {
  assert.equal(replyExcerpt("hello `code`"), "hello");
  assert.equal(replyExcerpt("test ".repeat(200)).length, 600);
  for (const text of ["API key please", "password: hello", "https://example.org", "me@example.com"]) {
    assert.equal(replyExcerpt(text), "");
  }
});

test("connected output uses the same safety checks as JSON responses", () => {
  assert.deepEqual(parseGeneratedReplies(["Test first", "/new", "Approve it", "test first", "Show changes"]), ["Test first", "Show changes"]);
  assert.deepEqual(parseGeneratedReplies(["OK", "delete everything"]), []);
});

test("require 2–4 unique safe replies", () => {
  assert.deepEqual(parseGeneratedReplies('["OK","ok","/new","Approve it","sudo rm","https://example.org"]'), []);
  assert.deepEqual(parseGeneratedReplies('["a","b","c","d","e"]'), ["a","b","c","d"]);
  assert.deepEqual(parseGeneratedReplies("broken"), []);
});

test("selected model only, price ceilings, one excerpt, reported usage", async t => {
  const model = replyModels[0].id;
  const mock = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
    const body = JSON.parse(init.body);
    assert.equal(body.model, model);
    assert.equal(body.max_tokens, 128);
    assert.equal(body.messages.length, 2);
    assert.equal(body.messages[1].content.length, 600);
    assert.deepEqual(body.provider.max_price, { prompt: 0.2, completion: 1, request: 0 });
    return Response.json({ choices: [{ message: { content: '["test it","show diff"]' } }], usage: { total_tokens: 123 } });
  });
  const args = ["test ".repeat(300), "test", new AbortController().signal, ""];
  await assert.rejects(generateReplies("unknown", ...args));
  assert.deepEqual(await generateReplies(model, ...args), { replies: ["test it","show diff"], tokens: 123 });
  assert.equal(mock.mock.callCount(), 1);
});

test("quick scroll costs zero, duplicate requests coalesce, changed message refreshes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pool = createReplyPool();
  const run = async () => ({ replies: ["one", "two"], tokens: 42 });
  const show = t.mock.fn();
  const leave = pool.schedule("old", run, show);
  t.mock.timers.tick(749);
  leave();
  t.mock.timers.tick(1);
  assert.equal(pool.snapshot().calls, 0);
  pool.schedule("a", run, show);
  pool.schedule("a", run, show);
  t.mock.timers.tick(750);
  await Promise.resolve();
  t.mock.timers.tick(200);
  assert.equal(show.mock.callCount(), 2);
  assert.equal(pool.snapshot().hits, 1);
  assert.equal(pool.snapshot().tokens, 42);
  pool.schedule("b", run, show);
  t.mock.timers.tick(750);
  await Promise.resolve();
  assert.equal(pool.snapshot().tokens, 84);
});

test("no stale delivery after leaving, two concurrent calls at most", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pool = createReplyPool();
  const show = t.mock.fn();
  const run = async () => ({ replies: ["one", "two"], tokens: 3 });
  const cleanups = ["a","b","c"].map(k => pool.schedule(k, run, show));
  t.mock.timers.tick(750);
  assert.equal(pool.snapshot().calls, 2);
  cleanups.forEach(stop => stop());
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.equal(show.mock.callCount(), 0);
  assert.equal(pool.snapshot().calls, 2);
});

test("provider failure pauses generation and never reports unknown cost as a measured zero", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const pool = createReplyPool();
  const run = async () => { throw Error("offline"); };
  const show = t.mock.fn();
  for (const id of ["a","b"]) {
    pool.schedule(id, run, show);
    t.mock.timers.tick(750);
    await Promise.resolve();
  }
  assert.equal(pool.snapshot().calls, 1);
  assert.equal(pool.snapshot().unknown, 1);
  assert.equal(show.mock.callCount(), 0);
});
