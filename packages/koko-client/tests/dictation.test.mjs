import assert from "node:assert/strict";
import test from "node:test";
import {
  applyDictionary,
  DictationController,
  dictationComposerState,
  dictationNotice,
  dictationOutcome,
  chooseTranscript,
  dictationGate,
  dictationTransition,
  dictionaryHotwords,
  IDLE_DICTATION,
  insertTranscript,
  mergeDictionaries,
  mergeDictatedTranscript,
  needsSpaceBetween,
  NO_SPEECH_NOTE_MS,
  nextFailoverDestination,
  planClips,
  rebasePartial,
  redactVoiceCredential,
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

test("dictionary terms with dollar signs stay literal", () => {
  const entries = [{ term: "Bada$$", aliases: ["badass"] }];
  assert.equal(applyDictionary("play badass now", entries), "play Bada$$ now");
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

test("guillemets space by which side hugs a word, in either direction", () => {
  // After a closing guillemet, hugging or set off by a no-break space.
  const french = "«bonjour»";
  assert.equal(insertTranscript(french, french.length, "ensuite").text, "«bonjour» ensuite");
  const spaced = "«\u202fbonjour\u202f»";
  assert.equal(
    insertTranscript(spaced, spaced.length, "ensuite").text,
    "«\u202fbonjour\u202f» ensuite",
  );
  const nbsp = "«\u00a0bonjour\u00a0»";
  assert.equal(insertTranscript(nbsp, nbsp.length, "ensuite").text, "«\u00a0bonjour\u00a0» ensuite");
  // The same glyphs point the other way in German.
  const german = "»Wort«";
  assert.equal(insertTranscript(german, german.length, "danach").text, "»Wort« danach");
  // Before an opening guillemet, and the first word inside it.
  assert.equal(insertTranscript(french, 0, "il dit").text, "il dit «bonjour»");
  assert.equal(insertTranscript(spaced, 0, "il dit").text, "il dit «\u202fbonjour\u202f»");
  assert.equal(insertTranscript(german, 0, "er sagte").text, "er sagte »Wort«");
  assert.equal(insertTranscript("«", 1, "bonjour").text, "«bonjour");
  assert.equal(insertTranscript("«»", 1, "bonjour").text, "«bonjour»");
  assert.equal(insertTranscript("»«", 1, "Wort").text, "»Wort«");
  assert.equal(insertTranscript(french, 1, "vraiment").text, "«vraiment bonjour»");
  assert.equal(insertTranscript(german, 1, "wirklich").text, "»wirklich Wort«");
  // The last word inside a closing guillemet gains no space before it.
  assert.equal(insertTranscript(french, french.length - 1, "tout").text, "«bonjour tout»");
  assert.equal(insertTranscript(german, german.length - 1, "alle").text, "»Wort alle«");
  // A quoted transcript spaces on its outer sides, either way round.
  assert.equal(insertTranscript("il dit", 6, "«bonjour»").text, "il dit «bonjour»");
  assert.equal(insertTranscript("er sagte", 8, "»Wort«").text, "er sagte »Wort«");
  // Spaced on both sides with regular spaces, the mark is left as
  // dictated rather than guessed from its glyph.
  assert.equal(insertTranscript("bonjour » ensuite", 9, "vraiment").text, "bonjour »vraiment ensuite");
  assert.equal(insertTranscript("dit « bonjour", 5, "vraiment").text, "dit «vraiment bonjour");
});

test("the German low opening quote opens, its closing quote ends a word", () => {
  assert.equal(insertTranscript("„", 1, "Wort").text, "„Wort");
  const german = "„Wort“";
  assert.equal(insertTranscript(german, german.length, "danach").text, "„Wort“ danach");
  assert.equal(insertTranscript(german, 0, "er sagte").text, "er sagte „Wort“");
  assert.equal(insertTranscript(german, german.length - 1, "alle").text, "„Wort alle“");
  const single = "‚Wort‘";
  assert.equal(insertTranscript(single, single.length, "danach").text, "‚Wort‘ danach");
  // The same high quote still opens in English.
  const english = "“hello”";
  assert.equal(insertTranscript(english, 0, "she said").text, "she said “hello”");
  assert.equal(insertTranscript(english, 1, "really").text, "“really hello”");
  assert.equal(insertTranscript(english, english.length, "again").text, "“hello” again");
});

test("an ellipsis ends a word, CJK drafts still gain no spaces", () => {
  assert.equal(insertTranscript("wait…", 5, "what").text, "wait… what");
  assert.equal(insertTranscript("wait…", 5, "123").text, "wait… 123");
  assert.equal(insertTranscript("…", 0, "wait").text, "wait…");
  assert.equal(insertTranscript("你好…", 3, "世界").text, "你好…世界");
  assert.equal(insertTranscript("你好", 2, "世界").text, "你好世界");
  // Pairwise, with no context, guillemets take the French defaults and
  // the low quote and ellipsis are unambiguous.
  assert.equal(needsSpaceBetween("»", "e"), true);
  assert.equal(needsSpaceBetween("«", "b"), false);
  assert.equal(needsSpaceBetween("t", "«"), true);
  assert.equal(needsSpaceBetween("„", "W"), false);
  assert.equal(needsSpaceBetween("t", "„"), true);
  assert.equal(needsSpaceBetween("…", "w"), true);
  assert.equal(needsSpaceBetween("t", "…"), false);
  assert.equal(needsSpaceBetween("…", "世"), false);
  // Punctuation rules survive an explicit mode, as brackets already did.
  assert.equal(needsSpaceBetween("«", "b", "spaced"), false);
  assert.equal(needsSpaceBetween("a", "»", "spaced"), false);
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

test("the meter sits above a typable editor until send locks it", () => {
  assert.deepEqual(dictationComposerState({ phase: "idle", pendingSend: false }), {
    meter: null,
    editorEditable: true,
  });
  for (const phase of ["preparing", "recording", "transcribing"]) {
    assert.deepEqual(dictationComposerState({ phase, pendingSend: false }), {
      meter: "above-editor",
      editorEditable: true,
    });
  }
  assert.deepEqual(dictationComposerState({ phase: "transcribing", pendingSend: true }), {
    meter: "above-editor",
    editorEditable: false,
  });
  assert.deepEqual(dictationComposerState({ phase: "failed", pendingSend: false }), {
    meter: null,
    editorEditable: true,
  });
});

test("a path typed while recording and the transcript both land, selection kept", () => {
  // Fixture: dictation starts in an empty composer, a file path is
  // typed mid-recording, then the transcript merges at the selection.
  const typed = "src/main.ts";
  const merged = mergeDictatedTranscript(typed, { start: typed.length, end: typed.length }, "fix the bug");
  assert.equal(merged.text, "src/main.ts fix the bug");
  assert.deepEqual(merged.selection, { start: merged.text.length, end: merged.text.length });
  // Typing in the middle is preserved on both sides of the merge.
  const middle = mergeDictatedTranscript("open then ship", { start: 5, end: 5 }, "the file");
  assert.equal(middle.text, "open the file then ship");
  assert.deepEqual(middle.selection, { start: 13, end: 13 });
  // Only the selected range is replaced.
  const replaced = mergeDictatedTranscript("fix src/old.ts now", { start: 4, end: 14 }, "src/new.ts");
  assert.equal(replaced.text, "fix src/new.ts now");
});

test("dictating over a fully selected draft appends and keeps every character", () => {
  // Selecting all to copy a backup, then dictating a follow-up, must not
  // wipe the unsent draft.
  const draft = "my long unsent draft";
  const merged = mergeDictatedTranscript(draft, { start: 0, end: draft.length }, "follow up");
  assert.equal(merged.text, "my long unsent draft follow up");
  assert.deepEqual(merged.selection, { start: merged.text.length, end: merged.text.length });
  // A selection clamped past the draft bounds still counts as full.
  const clamped = mergeDictatedTranscript(draft, { start: 0, end: draft.length + 10 }, "again");
  assert.equal(clamped.text, "my long unsent draft again");
  // Spacing follows the same boundary rules as any other insertion.
  const cjk = mergeDictatedTranscript("你好", { start: 0, end: 2 }, "世界");
  assert.equal(cjk.text, "你好世界");
  // A partial selection still replaces only that range, even at the edges.
  const head = mergeDictatedTranscript("old draft text", { start: 0, end: 3 }, "new");
  assert.equal(head.text, "new draft text");
  const tail = mergeDictatedTranscript("draft old", { start: 6, end: 9 }, "new");
  assert.equal(tail.text, "draft new");
  // An empty draft is just an insertion, and a silent transcript over a
  // full selection changes nothing.
  assert.equal(mergeDictatedTranscript("", { start: 0, end: 0 }, "first words").text, "first words");
  assert.equal(mergeDictatedTranscript(draft, { start: 0, end: draft.length }, "  ").text, draft);
});

test("silence is the same quiet self-clearing note everywhere, failure keeps retry", () => {
  const quiet = { tone: "quiet", message: "No speech heard", autoClearMs: NO_SPEECH_NOTE_MS, retry: false };
  // Composer, settings voice test, and text fields render this one
  // notice; there is no per-surface variant to drift.
  assert.deepEqual(dictationNotice(dictationOutcome("")), quiet);
  assert.deepEqual(dictationNotice(dictationOutcome("um uh")), quiet);
  assert.deepEqual(dictationNotice({ kind: "silence" }), quiet);
  assert.deepEqual(dictationNotice({ kind: "failure", message: "provider dropped" }), {
    tone: "error",
    message: "provider dropped",
    autoClearMs: null,
    retry: true,
  });
  assert.equal(dictationNotice({ kind: "transcript", text: "hello" }), null);
});

test("deferred partials rebase around manual edits, never over them", () => {
  const published = "hello wrld";
  const range = { start: 6, end: 10 };
  assert.deepEqual(rebasePartial(published, range, "src/x.ts hello wrld", "world"), {
    text: "src/x.ts hello world",
    voiceRange: { start: 15, end: 20 },
  });
  assert.deepEqual(rebasePartial(published, range, "hello wrld please", "world"), {
    text: "hello world please",
    voiceRange: { start: 6, end: 11 },
  });
  // An edit inside the published voice range defers the partial.
  assert.equal(rebasePartial(published, range, "hello world", "worlds"), null);
  assert.equal(rebasePartial(published, range, "say hello wrld please", "world"), null);
});

function fakeRecognizer({ connect, finish } = {}) {
  const calls = { connect: 0, sent: [], finish: 0, cancel: 0 };
  return {
    calls,
    async connect() {
      calls.connect += 1;
      if (connect) await connect(calls.connect);
    },
    sendAudio(chunk) {
      calls.sent.push([...chunk]);
    },
    async finish() {
      calls.finish += 1;
      return finish ? finish(calls.finish) : "hello world";
    },
    cancel() {
      calls.cancel += 1;
    },
  };
}

const voicedChunk = () => new Float32Array([0.5, -0.5]);
const silentChunk = () => new Float32Array([0.001, -0.001]);

test("audio spoken while connecting is buffered and delivered in order", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const recognizer = fakeRecognizer({ connect: () => gate });
  const controller = new DictationController({ recognizer });
  await controller.start();
  controller.pushAudio(new Float32Array([0.5]));
  controller.pushAudio(new Float32Array([0.25]));
  assert.deepEqual(recognizer.calls.sent, []);
  release();
  const outcome = await controller.stop();
  assert.deepEqual(outcome, { kind: "transcript", text: "hello world" });
  assert.deepEqual(recognizer.calls.sent, [[0.5], [0.25]]);
  assert.equal(controller.session.phase, "idle");
});

test("stopping early surfaces a connection failure through the stop result", async () => {
  const recognizer = fakeRecognizer({
    connect: async () => {
      throw new Error("connection refused");
    },
  });
  const controller = new DictationController({ recognizer });
  await controller.start();
  controller.pushAudio(voicedChunk());
  assert.deepEqual(await controller.stop(), { kind: "failure", message: "connection refused" });
  assert.equal(controller.hasRetainedAudio, true);
});

test("a silent take ends without waiting for the connection and retains nothing", async () => {
  const recognizer = fakeRecognizer({ connect: () => new Promise(() => {}) });
  const controller = new DictationController({ recognizer });
  await controller.start();
  controller.pushAudio(silentChunk());
  assert.deepEqual(await controller.stop(), { kind: "silence" });
  assert.equal(controller.hasRetainedAudio, false);
  assert.equal(recognizer.calls.finish, 0);
});

test("send during recording locks editing, then settles once", async () => {
  const recognizer = fakeRecognizer();
  const controller = new DictationController({ recognizer });
  await controller.start();
  controller.pushAudio(voicedChunk());
  assert.equal(controller.composerState().editorEditable, true);
  controller.pressSend();
  assert.deepEqual(controller.session, { phase: "transcribing", pendingSend: true });
  assert.equal(controller.composerState().editorEditable, false);
  assert.deepEqual(await controller.stop(), { kind: "transcript", text: "hello world" });
  assert.equal(recognizer.calls.finish, 1);
  assert.equal(controller.composerState().editorEditable, true);
});

test("partials throttle while unstable, apply at once when stable, never resurrect", async () => {
  let clock = 0;
  const controller = new DictationController({
    recognizer: fakeRecognizer(),
    now: () => clock,
    partialThrottleMs: 400,
  });
  await controller.start();
  assert.equal(controller.offerPartial("hel", false), "hel");
  clock = 100;
  assert.equal(controller.offerPartial("hello", false), null);
  assert.equal(controller.flushDeferredPartial(), null);
  clock = 400;
  assert.equal(controller.flushDeferredPartial(), "hello");
  clock = 450;
  assert.equal(controller.offerPartial("hello world", true), "hello world");
  controller.cancel();
  clock = 5000;
  assert.equal(controller.offerPartial("zombie", true), null);
  assert.equal(controller.flushDeferredPartial(), null);
  assert.equal(controller.hasRetainedAudio, false);
});

test("retry replays retained audio without reopening the microphone", async () => {
  const recognizer = fakeRecognizer({
    finish: (attempt) => {
      if (attempt === 1) throw new Error("provider dropped");
      return "recovered words";
    },
  });
  const controller = new DictationController({ recognizer });
  await controller.start();
  controller.pushAudio(voicedChunk());
  assert.deepEqual(await controller.stop(), { kind: "failure", message: "provider dropped" });
  assert.equal(controller.hasRetainedAudio, true);
  assert.deepEqual(await controller.retry(), { kind: "transcript", text: "recovered words" });
  // The same chunk was sent once live and once on replay.
  assert.deepEqual(recognizer.calls.sent, [
    [0.5, -0.5],
    [0.5, -0.5],
  ]);
});

test("cancel and microphone errors retain nothing", async () => {
  const cancelled = new DictationController({ recognizer: fakeRecognizer() });
  await cancelled.start();
  cancelled.pushAudio(voicedChunk());
  cancelled.cancel();
  assert.equal(cancelled.hasRetainedAudio, false);
  assert.deepEqual(await cancelled.retry(), { kind: "silence" });

  const mic = new DictationController({ recognizer: fakeRecognizer() });
  await mic.start();
  mic.pushAudio(voicedChunk());
  assert.deepEqual(mic.microphoneError(new Error("device unplugged")), {
    kind: "failure",
    message: "device unplugged",
  });
  assert.equal(mic.hasRetainedAudio, false);
});

test("the synced credential is redacted from shown errors", async () => {
  assert.equal(redactVoiceCredential("auth failed for key-123", "key-123"), "auth failed for [redacted]");
  assert.equal(redactVoiceCredential("token a%20b rejected", "a b"), "token [redacted] rejected");
  const recognizer = fakeRecognizer({
    connect: async () => {
      throw new Error("startup rejected key-123");
    },
  });
  const controller = new DictationController({ recognizer, credential: "key-123" });
  await controller.start();
  controller.pushAudio(voicedChunk());
  assert.deepEqual(await controller.stop(), { kind: "failure", message: "startup rejected [redacted]" });
  assert.deepEqual(controller.microphoneError(new Error("mic failed with key-123")), {
    kind: "failure",
    message: "mic failed with [redacted]",
  });
});

test("capture fails rather than sending unfiltered audio", async () => {
  const recognizer = fakeRecognizer();
  const controller = new DictationController({
    recognizer,
    speakerFilter: async () => {
      throw new Error("filter model missing");
    },
  });
  await assert.rejects(controller.start(), /filter model missing/);
  assert.equal(recognizer.calls.connect, 0);
  assert.deepEqual(recognizer.calls.sent, []);
  assert.equal(controller.session.phase, "failed");

  const filtered = new DictationController({
    recognizer,
    speakerFilter: async () => (chunk) => chunk.map((sample) => sample / 2),
  });
  await filtered.start();
  filtered.pushAudio(new Float32Array([0.5]));
  await filtered.stop();
  assert.deepEqual(recognizer.calls.sent, [[0.25]]);
});
