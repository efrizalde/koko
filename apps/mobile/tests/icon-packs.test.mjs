import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  DOWNLOADABLE_PACKS,
  ICON_PACKS,
  ICON_PACK_QUOTA_BYTES,
  PREDOWNLOADED_PACKS,
  assertPackQuota,
  canonicalPackArtwork,
  downloadPackArtwork,
  formatPackSize,
  hugeIconSvg,
  iconPack,
  installPackAtomically,
  packMeanings,
  packUpdateAvailable,
  parseInstalledIndex,
  parsePackPayload,
  removePackAtomically,
  resolveIconPackPref,
  sanitizeIconSvg,
} from "../src/ui/iconPacks.ts";
import { iconGlyphs } from "../src/ui/iconGlyphs.ts";
import { artwork as animeArtwork } from "../src/ui/iconArtwork/anime.ts";
import { artwork as kawaiiArtwork } from "../src/ui/iconArtwork/kawaii.ts";
import { artwork as kubaiArtwork } from "../src/ui/iconArtwork/kubai.ts";
import { artwork as lineArtwork } from "../src/ui/iconArtwork/line.ts";
import { artwork as clayArtwork } from "../src/ui/iconArtwork/clay.ts";
import { iconSetPreviews } from "../src/ui/iconArtwork/previews.ts";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const digest = async (text) => sha256(text);

test("six sets ship with the app and every other style is downloadable", () => {
  assert.deepEqual(
    PREDOWNLOADED_PACKS.map((pack) => pack.id),
    ["line", "anime", "kawaii", "kubai", "current", "clay"],
  );
  // 34 with-icons styles, 5 Kubai variants, 1 free Hugeicons style,
  // and Native: 41 sets, 35 of them downloadable.
  assert.equal(ICON_PACKS.length, 41);
  assert.equal(DOWNLOADABLE_PACKS.length, 35);
  assert.equal(ICON_PACKS.filter((pack) => pack.source.startsWith("with")).length, 34);
  assert.equal(ICON_PACKS.filter((pack) => pack.source === "kubai").length, 5);
  assert.equal(ICON_PACKS.filter((pack) => pack.source === "huge").length, 1);
  assert.equal(new Set(ICON_PACKS.map((pack) => pack.id)).size, ICON_PACKS.length);
  // Even downloading everything fits the local quota.
  const total = DOWNLOADABLE_PACKS.reduce((sum, pack) => sum + pack.size, 0);
  assert.ok(total < ICON_PACK_QUOTA_BYTES, `${total} bytes of packs`);
});

test("every pack manifest entry is complete and pinned", () => {
  for (const pack of ICON_PACKS) {
    assert.ok(pack.name && pack.subtitle && pack.version && pack.license, pack.id);
    assert.match(pack.sha256, /^[0-9a-f]{64}$/, pack.id);
    assert.equal(pack.glyphCount, packMeanings(pack).length, pack.id);
    assert.ok(pack.glyphCount > 0 && pack.glyphCount <= 217, pack.id);
    if (pack.predownloaded) {
      assert.equal(pack.size, 0, pack.id);
    } else {
      assert.ok(pack.size > 0, pack.id);
      assert.ok(pack.preview?.includes(`@${pack.version}/`), pack.preview);
      assert.ok(pack.sourceUrl.includes(`@${pack.version}/`), pack.sourceUrl);
    }
    // Only Kubai variants may miss glyphs upstream; the rest cover all 217.
    if (!pack.id.startsWith("kubai-")) assert.deepEqual(pack.missing, [], pack.id);
    // Every meaning a pack cannot draw falls back to Anime artwork.
    for (const meaning of Object.keys(iconGlyphs)) {
      if (!packMeanings(pack).includes(meaning)) {
        assert.equal(typeof animeArtwork[meaning], "string", `${pack.id} ${meaning}`);
      }
    }
  }
  assert.equal(iconPack("kubai-duotone").glyphCount, 161);
  assert.equal(iconPack("kubai-line").glyphCount, 189);
  assert.equal(iconPack("hugeicons").glyphCount, 217);
  assert.equal(formatPackSize(512), "512 B");
  assert.equal(formatPackSize(2048), "2 KB");
  assert.equal(formatPackSize(1574199), "1.5 MB");
  assert.equal(formatPackSize(1024 * 1024 - 513), "1023 KB");
  assert.equal(formatPackSize(1024 * 1024 - 512), "1.0 MB");
  assert.equal(formatPackSize(1024 * 1024 - 1), "1.0 MB");
});

test("bundled artwork hashes match the manifest and previews sanitize", () => {
  const bundled = {
    anime: animeArtwork,
    kawaii: kawaiiArtwork,
    kubai: kubaiArtwork,
    line: lineArtwork,
    clay: clayArtwork,
  };
  for (const [id, artwork] of Object.entries(bundled)) {
    assert.equal(sha256(canonicalPackArtwork(artwork)), iconPack(id).sha256, id);
    assert.equal(sanitizeIconSvg(iconSetPreviews[id], iconPack(id).source), iconSetPreviews[id], id);
  }
});

test("the sanitizer allows drawing artwork and rejects everything else", () => {
  const good =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs><path d="M1 1h2" fill="url(#g)"/></svg>';
  assert.equal(sanitizeIconSvg(good, "with"), good);
  for (const bad of [
    '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>',
    '<svg viewBox="0 0 24 24"><path d="M1 1" onload="alert(1)"/></svg>',
    '<svg viewBox="0 0 24 24"><a href="https://example.com"><path d="M1 1"/></a></svg>',
    '<svg viewBox="0 0 24 24"><image href="x.png"/></svg>',
    '<svg viewBox="0 0 24 24"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg viewBox="0 0 24 24"><path d="M1 1" fill="url(https://example.com/x)"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M1 1" style="fill:red"/></svg>',
    '<svg><path d="M1 1"/></svg>',
    "not svg at all",
    '<svg viewBox="0 0 24 24"><path d="M1 1"></svg>',
  ]) {
    assert.equal(sanitizeIconSvg(bad, "with"), null, bad);
  }
  // Kubai filters and classes are stripped, the padded viewBox cropped.
  const kubai =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2.5 -5.5 36 36" class="x"><defs><filter id="f"><feGaussianBlur stdDeviation="2"/></filter></defs><g filter="url(#f)"><path d="M1 1"/></g></svg>';
  const clean = sanitizeIconSvg(kubai, "kubai");
  assert.match(clean, /viewBox="0\.7 -2\.7 30 30"/);
  assert.doesNotMatch(clean, /filter|class=/);
});

test("Hugeicons modules are parsed into sanitized SVG, never evaluated", () => {
  const moduleText =
    'const Home01Icon = [["path", { d: "M3 11h18", stroke: "currentColor", strokeWidth: "1.5", key: "0" }]];\nexport { Home01Icon as default };';
  assert.equal(
    hugeIconSvg(moduleText),
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M3 11h18" stroke="currentColor" stroke-width="1.5"/></svg>',
  );
  assert.equal(hugeIconSvg('[["script", { d: "x", key: "0" }]]'), null);
  assert.equal(hugeIconSvg('[["path", { d: "M1 1", onload: "x", key: "0" }]]'), null);
  assert.equal(hugeIconSvg(""), null);
});

// A fake pack over the real registry, so download assembly runs the
// exact code path a real pack takes, hash included.
function fakePack() {
  const base = iconPack("duo");
  const glyphSvg = (meaning) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M${meaning.length} 1h2"/></svg>`;
  const artwork = {};
  for (const meaning of packMeanings(base)) artwork[meaning] = glyphSvg(meaning);
  const pack = {
    ...base,
    size: Object.values(artwork).reduce((sum, svg) => sum + svg.length, 0),
    sha256: sha256(canonicalPackArtwork(artwork)),
  };
  const byGlyph = new Map(
    packMeanings(base).map((meaning) => [iconGlyphs[meaning].anime, artwork[meaning]]),
  );
  const fetchText = async (url) => {
    const glyph = url.split("/").pop().replace(".svg", "");
    if (!byGlyph.has(glyph)) throw new Error("404");
    return byGlyph.get(glyph);
  };
  return { pack, artwork, fetchText };
}

test("a download assembles, reports progress, and verifies its hash", async () => {
  const { pack, artwork, fetchText } = fakePack();
  const seen = [];
  const downloaded = await downloadPackArtwork(pack, {
    fetchText,
    digest,
    onProgress: (progress) => seen.push(progress),
  });
  assert.deepEqual(downloaded, artwork);
  assert.equal(seen.at(-1).filesDone, 217);
  assert.equal(seen.at(-1).filesTotal, 217);
  assert.equal(seen.at(-1).bytesDone, pack.size);
  for (let i = 1; i < seen.length; i += 1) {
    assert.ok(seen[i].bytesDone >= seen[i - 1].bytesDone);
  }
});

test("hash, corrupt, and network failures install nothing", async () => {
  const { pack, fetchText } = fakePack();
  await assert.rejects(
    downloadPackArtwork({ ...pack, sha256: "0".repeat(64) }, { fetchText, digest }),
    (error) => error.code === "hash",
  );
  await assert.rejects(
    downloadPackArtwork(pack, {
      fetchText: async () => '<svg viewBox="0 0 24 24"><script>x</script></svg>',
      digest,
    }),
    (error) => error.code === "corrupt",
  );
  await assert.rejects(
    downloadPackArtwork(pack, {
      fetchText: async () => {
        throw new Error("offline");
      },
      digest,
    }),
    (error) => error.code === "network",
  );
  await assert.rejects(
    downloadPackArtwork(iconPack("anime"), { fetchText, digest }),
    (error) => error.code === "unsupported",
  );
});

function fakeAdapter(failOn = null) {
  const files = new Map();
  const maybeFail = (op, name) => {
    if (failOn === `${op}:${name}`) throw new Error("disk full");
  };
  return {
    files,
    read: (name) => files.get(name) ?? null,
    write: (name, text) => {
      maybeFail("write", name);
      files.set(name, text);
    },
    copy: (from, to) => {
      maybeFail("copy", to);
      files.set(to, files.get(from));
    },
    move: (from, to) => {
      maybeFail("move", to);
      files.set(to, files.get(from));
      files.delete(from);
    },
    remove: (name) => files.delete(name),
    exists: (name) => files.has(name),
  };
}

test("install, update, and delete are atomic with rollback on failure", () => {
  const { pack, artwork } = fakePack();
  const adapter = fakeAdapter();
  const index = installPackAtomically(adapter, pack, artwork, { version: 1, packs: {} }, 123);
  assert.equal(index.packs[pack.id].version, pack.version);
  assert.equal(index.packs[pack.id].preview, artwork.house);
  assert.deepEqual(parsePackPayload(adapter.read(`${pack.id}.json`), pack), artwork);
  assert.deepEqual(parseInstalledIndex(adapter.read("index.json")).packs[pack.id].sha256, pack.sha256);
  assert.equal([...adapter.files.keys()].some((name) => name.includes(".tmp.")), false);
  assert.equal([...adapter.files.keys()].some((name) => name.includes(".bak.")), false);

  // An update replaces the pack only once the new one is fully written.
  const updated = { ...pack, version: "0.7.0", sha256: "a".repeat(64) };
  const next = installPackAtomically(adapter, updated, artwork, index, 456);
  assert.equal(next.packs[pack.id].version, "0.7.0");
  assert.equal(packUpdateAvailable("0.6.0", updated), true);
  assert.equal(packUpdateAvailable("0.7.0", updated), false);
  assert.equal(packUpdateAvailable("0.8.0", updated), false);
  // Same version, new manifest hash: the installed artwork is stale.
  assert.equal(packUpdateAvailable("0.6.0", pack, "b".repeat(64)), true);
  assert.equal(packUpdateAvailable("0.6.0", pack, pack.sha256), false);

  // A failure moving the index rolls the pack file back too.
  const failing = fakeAdapter("move:index.json");
  const before = installPackAtomically(
    fakeAdapter(),
    pack,
    artwork,
    { version: 1, packs: {} },
    1,
  );
  failing.files.set(`${pack.id}.json`, "old pack");
  failing.files.set("index.json", JSON.stringify(before));
  assert.throws(
    () => installPackAtomically(failing, updated, artwork, before, 2),
    (error) => error.code === "storage",
  );
  assert.equal(failing.read(`${pack.id}.json`), "old pack");
  assert.equal(failing.read("index.json"), JSON.stringify(before));

  // Delete removes the file and the index entry together.
  const afterDelete = removePackAtomically(adapter, updated, next);
  assert.deepEqual(afterDelete.packs, {});
  assert.equal(adapter.exists(`${pack.id}.json`), false);
  assert.deepEqual(parseInstalledIndex(adapter.read("index.json")).packs, {});
});

test("corrupt preferences, indexes, and payloads fall back safely", () => {
  assert.equal(resolveIconPackPref("glass", { version: 1, packs: {} }), "line");
  assert.equal(resolveIconPackPref(null, { version: 1, packs: {} }), "line");
  assert.equal(resolveIconPackPref(42, { version: 1, packs: {} }), "line");
  assert.equal(resolveIconPackPref("clay", { version: 1, packs: {} }), "clay");
  assert.deepEqual(parseInstalledIndex("not json"), { version: 1, packs: {} });
  assert.deepEqual(parseInstalledIndex(null), { version: 1, packs: {} });
  const index = parseInstalledIndex(
    JSON.stringify({
      packs: {
        glass: { version: "0.6.0", size: 10, sha256: "x", preview: "<script>x</script>" },
        anime: { version: "0.6.0", sha256: "x" },
        nope: { version: "1", sha256: "x" },
      },
    }),
  );
  assert.deepEqual(Object.keys(index.packs), ["glass"]);
  assert.equal(index.packs.glass.preview, null);
  const pack = iconPack("glass");
  assert.equal(parsePackPayload("not json", pack), null);
  assert.equal(parsePackPayload(JSON.stringify({ id: "duo", artwork: {} }), pack), null);
  assert.equal(
    parsePackPayload(
      JSON.stringify({ id: "glass", artwork: { house: "<svg viewBox=\"0 0 24 24\"><script>x</script></svg>" } }),
      pack,
    ),
    null,
  );
});

test("the storage quota refuses packs that would overflow it", () => {
  const pack = iconPack("soft3d");
  const full = {
    version: 1,
    packs: {
      glass: { version: "0.6.0", size: ICON_PACK_QUOTA_BYTES, sha256: "x", preview: null, installedAt: 0 },
    },
  };
  assert.throws(() => assertPackQuota(full, pack), (error) => error.code === "quota");
  // Replacing an installed pack only counts the difference.
  const replacing = {
    version: 1,
    packs: {
      soft3d: { version: "0.5.0", size: ICON_PACK_QUOTA_BYTES, sha256: "x", preview: null, installedAt: 0 },
    },
  };
  assert.doesNotThrow(() => assertPackQuota(replacing, pack));
});
