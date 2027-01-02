// Each machine's agent and model catalog kept on the phone between launches (#650): a fresh read
// is written to the bounded per-machine list cache, a cold start serves it read-only as pending
// choices until the machine answers again, and removing the machine wipes it with its other lists.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const catalog = await import("../src/state/providerCatalog.ts");
const { cachedProviders, providersForCache } = await import("../src/state/providerCatalogModel.ts");
const { ListCache, listCache, setListCacheStorage } = await import("../src/state/listCache.ts");
const { modelChoices } = await import("../../../packages/koko-client/src/models.ts");

const provider = (kind, models = []) => ({
  kind,
  display_name: kind,
  available: true,
  binary_path: `/usr/bin/${kind}`,
  supported_permission_modes: ["supervised"],
  supports_fork: true,
  supports_model_switch: true,
  supported_efforts: ["low", "high"],
  models: models.map((id) => ({ id, display_name: id, efforts: ["low", "high"] })),
  instances: ["default"],
});

/** A fresh phone over the same saved file: new cache storage, empty in-memory catalog. */
function coldStart(saved) {
  catalog.forgetAllProviders();
  setListCacheStorage({ read: () => saved.text, write: (text) => { saved.text = text; } });
}

test("cold start serves the last-read catalog, fresh read replaces it, removal wipes it (#650)", () => {
  const saved = { text: null };
  coldStart(saved);
  assert.equal(catalog.providersList("mac"), undefined, "nothing known before any read");

  catalog.rememberProviders("mac", [provider("claude-code", ["opus", "sonnet"])]);
  assert.equal(catalog.hasFreshProviders("mac"), true);
  listCache().flush();
  assert.ok(saved.text.includes('"providers"'), "written to the per-machine list cache");
  assert.ok(!saved.text.includes("/usr/bin/"), "binary paths stay off disk, so a cached catalog launches nothing");

  // Cold start, machine away: the catalog is back before any answer, but it is not fresh.
  coldStart(saved);
  const served = catalog.providersList("mac");
  assert.deepEqual(served.map((p) => [p.kind, p.models.map((m) => m.id)]), [["claude-code", ["opus", "sonnet"]]]);
  assert.equal(served[0].binary_path, undefined);
  assert.equal(catalog.hasFreshProviders("mac"), false, "a cached catalog never counts as an answer");

  // The machine answers with a smaller catalog: it wins in memory and on disk, and a pending
  // selection of a model that is gone stays visible as a custom choice instead of vanishing.
  catalog.rememberProviders("mac", [provider("claude-code", ["opus"])]);
  assert.equal(catalog.hasFreshProviders("mac"), true);
  assert.deepEqual(catalog.providersList("mac")[0].models.map((m) => m.id), ["opus"]);
  const choices = modelChoices(catalog.providersList("mac")[0].models, "sonnet").models;
  assert.deepEqual(choices.map((c) => [c.id, c.custom ?? false]), [["", false], ["sonnet", true], ["opus", false]]);
  listCache().flush();

  coldStart(saved);
  assert.deepEqual(catalog.providersList("mac")[0].models.map((m) => m.id), ["opus"], "the fresh list is what survives");

  // Removing the machine wipes its catalog with its other lists, memory and disk.
  listCache().wipeMachine("mac");
  listCache().flush();
  catalog.forgetProviders("mac");
  assert.equal(catalog.providersList("mac"), undefined);
  coldStart(saved);
  assert.equal(catalog.providersList("mac"), undefined, "still gone after a cold start");
});

test("a read in flight while its machine is forgotten cannot resurrect the catalog (#650)", () => {
  const saved = { text: null };
  coldStart(saved);
  const token = catalog.providersToken("pc");
  catalog.forgetProviders("pc");
  catalog.rememberProviders("pc", [provider("codex", ["gpt"])], token);
  assert.equal(catalog.providersList("pc"), undefined);
  // A read started after the forget (the machine was added back) lands normally.
  catalog.rememberProviders("pc", [provider("codex", ["gpt"])], catalog.providersToken("pc"));
  assert.deepEqual(catalog.providersList("pc").map((p) => p.kind), ["codex"]);
  // The all-caches wipe clears disk first, then memory (runtime.ts), so nothing resurrects.
  listCache().clear();
  listCache().flush();
  catalog.forgetAllProviders();
  assert.equal(catalog.providersList("pc"), undefined, "the all-caches wipe forgets memory too");
});

test("unreadable saved catalogs are never served half-parsed (#650)", () => {
  assert.equal(cachedProviders(undefined), undefined);
  assert.equal(cachedProviders("nope"), undefined);
  assert.equal(cachedProviders([{ nope: true }]), undefined);
  assert.deepEqual(cachedProviders([]), [], "a saved empty list is a real answer");
  const [kept] = cachedProviders([
    { kind: "codex", models: [{ id: "gpt" }, { display_name: "no id" }, "junk"], instances: "default" },
    { display_name: "no kind" },
  ]);
  assert.equal(kept.display_name, "codex", "missing names fall back instead of breaking the picker");
  assert.deepEqual(kept.models.map((m) => m.id), ["gpt"]);
  assert.deepEqual(kept.instances, []);
  assert.deepEqual(providersForCache([provider("codex")])[0].binary_path, undefined);

  // Blank names and ids are unreadable too, not rows with nothing to read.
  assert.equal(cachedProviders([{ kind: "   " }]), undefined);
  const [named] = cachedProviders([
    {
      kind: "codex",
      display_name: "  ",
      supported_permission_modes: [" ", "supervised"],
      supported_efforts: [" "],
      models: [
        { id: "gpt", display_name: " ", efforts: ["", "low"] },
        { id: "  " },
      ],
      instances: ["", "default"],
    },
    { kind: "   ", models: [{ id: "ghost" }] },
  ]);
  assert.equal(named.display_name, "codex", "a blank provider name falls back to its kind");
  assert.deepEqual(named.supported_permission_modes, ["supervised"]);
  assert.deepEqual(named.supported_efforts, []);
  assert.deepEqual(named.models.map((m) => [m.id, m.display_name, m.efforts]), [["gpt", "gpt", ["low"]]]);
  assert.deepEqual(named.instances, ["default"]);
});

test("provider lists stay inside the list-cache bounds with the new kind (#650)", () => {
  let text = null;
  const cache = new ListCache({ read: () => text, write: (next) => { text = next; } }, 60_000);
  // Item cap: far more providers than any machine reports.
  cache.put("mac", "providers", Array.from({ length: 900 }, (_, i) => provider(`agent-${i}`)));
  assert.equal(cache.get("mac", "providers").length, 500);
  // Byte cap: a few providers with huge catalogs shrink instead of blowing the file up.
  const huge = Array.from({ length: 20 }, (_, i) => provider(`agent-${i}`, Array.from({ length: 400 }, (_, j) => `model-${i}-${j}-${"x".repeat(200)}`)));
  cache.put("mac", "providers", huge);
  assert.ok(JSON.stringify(cache.get("mac", "providers")).length <= 1024 * 1024);
  // Machine cap: the ninth machine pushes out the least recently saved one, catalog included.
  for (let i = 0; i < 9; i++) cache.put(`machine-${i}`, "providers", [provider("codex")]);
  cache.flush();
  const machines = Object.keys(JSON.parse(text).machines);
  assert.equal(machines.length, 8);
  assert.ok(!machines.includes("mac"), "the oldest machine's lists, catalog included, are the ones dropped");
});
