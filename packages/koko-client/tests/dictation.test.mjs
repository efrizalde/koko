import assert from "node:assert/strict";
import test from "node:test";
import {
  applyDictionary,
  chooseTranscript,
  dictationGate,
  dictationTransition,
  dictionaryHotwords,
  IDLE_DICTATION,
  insertTranscript,
  mergeDictionaries,
  needsSpaceBetween,
  nextFailoverDestination,
  planClips,
  removeFillers,
  resampleLinear,
  transcribeClips,
} from "../src/dictation.ts";

const onDevice = { kind: "on-device" };
const cloud = { kind: "cloud", providerId: "example" };
const paired = { kind: "paired-machine", machineId: "desk" };

test("nothing records until the user picks a destination", () => {
  assert.deepEqual(dictationGate({ enabled: true, destination: null, failoverChain: [] }), {
    ready: false,
    reason: "no-destination",
  });
  assert.deepEqual(dictationGate({ enabled: false, destination: onDevice, failoverChain: [] }), {
    ready: false,
    reason: "disabled",
  });
  assert.deepEqual(dictationGate({ enabled: true, destination: paired, failoverChain: [] }), {
    ready: true,
    destination: paired,
  });
});

test("failures never silently reroute audio; only the user's chain is walked", () => {
  const settings = { enabled: true, destination: cloud, failoverChain: [] };
  assert.equal(nextFailoverDestination(settings, cloud), null);
  const chained = { ...settings, failoverChain: [paired, onDevice] };
  assert.deepEqual(nextFailoverDestination(chained, cloud), paired);
  assert.deepEqual(nextFailoverDestination(chained, paired, [cloud]), onDevice);
  assert.equal(nextFailoverDestination(chained, onDevice, [cloud, paired]), null);
});

test("long recordings plan bounded clips with no arbitrary length cap", () => {
  assert.deepEqual(planClips(0), []);
  assert.deepEqual(planClips(90_000), [{ index: 0, startMs: 0, endMs: 90_000 }]);
  const clips = planClips(60 * 60 * 1000);
  assert.equal(clips.length, 30);
  assert.ok(clips.every((clip) => clip.endMs - clip.startMs <= 120_000));
  assert.equal(clips.at(-1).endMs, 60 * 60 * 1000);
  assert.deepEqual(planClips(250_000, 120_000).map((clip) => [clip.startMs, clip.endMs]), [
    [0, 120_000],
    [120_000, 240_000],
    [240_000, 250_000],
  ]);
});

test("a recording spanning multiple clips inserts one transcript in order", async () => {
  const clips = planClips(300_000);
  const result = await transcribeClips(clips, async (clip) => ` part ${clip.index} `);
  assert.deepEqual(result, { status: "done", text: "part 0 part 1 part 2" });
});

test("cancelling between clips inserts nothing and abandons the rest", async () => {
  const signal = { aborted: false };
  const seen = [];
  const result = await transcribeClips(
    planClips(300_000),
    async (clip) => {
      seen.push(clip.index);
      if (clip.index === 0) signal.aborted = true;
      return `part ${clip.index}`;
    },
    signal,
  );
  assert.deepEqual(result, { status: "cancelled" });
  assert.deepEqual(seen, [0]);
});

test("a failed clip keeps the completed partial instead of pretending success", async () => {
  const boom = new Error("provider dropped");
  const result = await transcribeClips(planClips(300_000), async (clip) => {
    if (clip.index === 1) throw boom;
    return `part ${clip.index}`;
  });
  assert.equal(result.status, "failed");
  assert.equal(result.clipIndex, 1);
  assert.equal(result.completedText, "part 0");
  assert.equal(result.error, boom);
});

test("8 kHz capture resamples to 16 kHz with phase continuity across blocks", () => {
  const whole = resampleLinear([0, 1, 0, -1, 0], 8000, 16000);
  const first = resampleLinear([0, 1, 0], 8000, 16000);
  const second = resampleLinear([0, -1, 0], 8000, 16000, first.phase);
  assert.deepEqual([...first.samples, ...second.samples], [...whole.samples]);
  assert.deepEqual([...resampleLinear([0.5, -0.5], 16000, 16000).samples], [0.5, -0.5]);
});

test("project dictionary wins collisions and the combined cap holds", () => {
  const merged = mergeDictionaries(
    [
      { term: "Koko", aliases: ["coco"] },
      { term: "Efrizal", aliases: ["effy"] },
    ],
    [{ term: "koko", aliases: ["coco", "ko ko"] }],
  );
  assert.deepEqual(merged, [
    { term: "koko", aliases: ["coco", "ko ko"] },
    { term: "Efrizal", aliases: ["effy"] },
  ]);
  const capped = mergeDictionaries(
    Array.from({ length: 10 }, (_, i) => ({ term: `personal ${i}`, aliases: [] })),
    [{ term: "project", aliases: [] }],
    3,
  );
  assert.deepEqual(capped.map((entry) => entry.term), ["project", "personal 0", "personal 1"]);
});

test("hotwords carry dictionary terms only, never transcript sentences", () => {
  assert.deepEqual(dictionaryHotwords([{ term: "Koko", aliases: ["coco"] }]), ["Koko"]);
});

test("dictionary aliases rewrite whole words only", () => {
  const entries = [{ term: "Koko", aliases: ["coco"] }];
  assert.equal(applyDictionary("ask Coco about coconuts", entries), "ask Koko about coconuts");
});

test("filler removal treats combining marks as word characters", () => {
  assert.equal(removeFillers("um, ship it uh today"), "ship it today");
  // A decomposed accent must not lose its ending to a phantom filler.
  const name = "Rene\u0301e um said so";
  assert.equal(removeFillers(name), "Rene\u0301e said so");
  assert.equal(removeFillers("the drummer hummed"), "the drummer hummed");
});

test("cleanup can be skipped per dictation, raw stays available", () => {
  assert.equal(chooseTranscript("raw text", "Raw text.", false), "Raw text.");
  assert.equal(chooseTranscript("raw text", "Raw text.", true), "raw text");
  assert.equal(chooseTranscript("raw text", "", false), "raw text");
  assert.equal(chooseTranscript("raw text", null, false), "raw text");
});

test("insertion preserves the draft and spaces word-separated scripts", () => {
  assert.deepEqual(insertTranscript("hello world", 5, "there"), {
    text: "hello there world",
    cursor: 11,
  });
  assert.equal(insertTranscript("", 0, "first words").text, "first words");
  assert.equal(insertTranscript("hello ", 6, "there").text, "hello there");
  assert.equal(insertTranscript("hello", 5, "  ").text, "hello");
  // Bengali, Devanagari (including a vowel-sign ending), Arabic-script.
  assert.equal(insertTranscript("আমি", 3, "ভালো").text, "আমি ভালো");
  assert.equal(insertTranscript("नमस्ते", 6, "दुनिया").text, "नमस्ते दुनिया");
  assert.equal(insertTranscript("مرحبا", 5, "بالعالم").text, "مرحبا بالعالم");
  // Danda and Arabic punctuation end words on both sides.
  assert.equal(insertTranscript("ठीक है।", 7, "चलो").text, "ठीक है। चलो");
  assert.equal(insertTranscript("সত্যি॥", 6, "হ্যাঁ").text, "সত্যি॥ হ্যাঁ");
  assert.equal(insertTranscript("كيف حالك؟", 9, "بخير").text, "كيف حالك؟ بخير");
  assert.equal(insertTranscript("اچھا۔", 5, "ٹھیک").text, "اچھا۔ ٹھیک");
});

test("CJK boundaries gain no space, explicit modes override the script guess", () => {
  assert.equal(insertTranscript("你好", 2, "世界").text, "你好世界");
  assert.equal(insertTranscript("こんにちは", 5, "世界").text, "こんにちは世界");
  assert.equal(needsSpaceBetween("你", "a", "spaced"), true);
  assert.equal(needsSpaceBetween("a", "b", "unspaced"), false);
  // Punctuation rules survive an explicit mode.
  assert.equal(needsSpaceBetween("(", "a", "spaced"), false);
  assert.equal(needsSpaceBetween("a", ".", "spaced"), false);
  assert.equal(needsSpaceBetween("।", "a", "unspaced"), true);
});

test("session lifecycle: send finishes first, cancel discards idempotently", () => {
  let session = dictationTransition(IDLE_DICTATION, "start");
  assert.equal(session.phase, "preparing");
  session = dictationTransition(session, "prepared");
  assert.equal(session.phase, "recording");
  session = dictationTransition(session, "send");
  assert.deepEqual(session, { phase: "transcribing", pendingSend: true });
  assert.deepEqual(dictationTransition(session, "done"), IDLE_DICTATION);

  const recording = { phase: "recording", pendingSend: false };
  assert.deepEqual(dictationTransition(recording, "cancel"), IDLE_DICTATION);
  assert.deepEqual(dictationTransition(IDLE_DICTATION, "cancel"), IDLE_DICTATION);
  // Dictation never sends on its own: stop alone carries no pending send.
  assert.deepEqual(dictationTransition(recording, "stop"), {
    phase: "transcribing",
    pendingSend: false,
  });
  assert.equal(dictationTransition(recording, "fail").phase, "failed");
});
