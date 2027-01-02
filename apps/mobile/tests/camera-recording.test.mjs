import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  HOLD_TO_RECORD_MS,
  MAX_VIDEO_SECONDS,
  clipVerdict,
  formatRecordingTime,
  microphonePlan,
  recordingCap,
  videoAttachment,
} from "../src/state/cameraRecordingModel.ts";

const MiB = 1024 * 1024;
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("recording caps match the tighter of the file cap and the remaining budget", () => {
  // Plenty of budget: the 25 MB file cap and the minute cap decide.
  assert.deepEqual(recordingCap(90 * MiB, 25 * MiB), {
    maxFileSize: 25 * MiB,
    maxDuration: MAX_VIDEO_SECONDS,
  });
  // Little budget left: the clip stops inside it, duration scaled to match.
  const tight = recordingCap(3 * MiB, 25 * MiB);
  assert.equal(tight.maxFileSize, 3 * MiB);
  assert.ok(tight.maxDuration >= 1 && tight.maxDuration < MAX_VIDEO_SECONDS);
  // No room at all records nothing.
  assert.deepEqual(recordingCap(0, 25 * MiB), { maxFileSize: 0, maxDuration: 0 });
  assert.deepEqual(recordingCap(-5 * MiB, 25 * MiB), {
    maxFileSize: 0,
    maxDuration: 0,
  });
});

test("a nonsensical budget, clip size, or clock never records or attaches", () => {
  // A NaN cap handed to the recorder would record without limit.
  assert.deepEqual(recordingCap(Number.NaN, 25 * MiB), { maxFileSize: 0, maxDuration: 0 });
  assert.deepEqual(recordingCap(90 * MiB, Number.POSITIVE_INFINITY), {
    maxFileSize: 0,
    maxDuration: 0,
  });
  // A clip whose size cannot be read is refused, never attached.
  for (const size of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
    const verdict = clipVerdict({ size, maxFileSize: 25 * MiB, discarded: false });
    assert.equal(verdict.action, "refuse");
    assert.match(verdict.reason, /could not be read/);
  }
  // A nonsensical cap leaves no room, so a real clip meets it.
  assert.equal(
    clipVerdict({ size: 4 * MiB, maxFileSize: Number.NaN, discarded: false }).action,
    "refuse",
  );
  assert.equal(formatRecordingTime(Number.NaN), "0:00");
  assert.equal(formatRecordingTime(Number.POSITIVE_INFINITY), "0:00");
});

test("the microphone is asked for once, then a denial records without sound", () => {
  assert.equal(
    microphonePlan({ granted: true, canAskAgain: false, asked: true }),
    "record-with-sound",
  );
  assert.equal(
    microphonePlan({ granted: false, canAskAgain: true, asked: false }),
    "ask-first",
  );
  // Asked and denied: holding again records muted instead of re-asking.
  assert.equal(
    microphonePlan({ granted: false, canAskAgain: true, asked: true }),
    "record-muted",
  );
  // Turned off in system settings: muted, never a broken silent clip.
  assert.equal(
    microphonePlan({ granted: false, canAskAgain: false, asked: false }),
    "record-muted",
  );
});

test("a finished clip attaches, is refused with its size named, or is discarded", () => {
  assert.deepEqual(
    clipVerdict({ size: 4 * MiB, maxFileSize: 25 * MiB, discarded: false }),
    { action: "attach" },
  );
  const refused = clipVerdict({
    size: 30 * MiB,
    maxFileSize: 25 * MiB,
    discarded: false,
  });
  assert.equal(refused.action, "refuse");
  assert.match(refused.reason, /30 MB/);
  assert.match(refused.reason, /25 MB/);
  assert.match(refused.reason, /not attached/);
  assert.equal(
    clipVerdict({ size: 0, maxFileSize: 25 * MiB, discarded: false }).action,
    "refuse",
  );
  // Leaving mid-recording discards whatever size the partial clip reached.
  assert.deepEqual(
    clipVerdict({ size: 30 * MiB, maxFileSize: 25 * MiB, discarded: true }),
    { action: "discard" },
  );
});

test("recorded clips keep their container's name and media type", () => {
  assert.deepEqual(videoAttachment("file:///cache/clip.MOV", 7), {
    name: "Video-7.mov",
    mimeType: "video/quicktime",
  });
  assert.deepEqual(videoAttachment("file:///cache/clip.mp4?x=1", 7), {
    name: "Video-7.mp4",
    mimeType: "video/mp4",
  });
  assert.deepEqual(videoAttachment("file:///cache/clip", 7), {
    name: "Video-7.mp4",
    mimeType: "video/mp4",
  });
  assert.equal(formatRecordingTime(7.9), "0:07");
  assert.equal(formatRecordingTime(65), "1:05");
  assert.ok(HOLD_TO_RECORD_MS > 0 && HOLD_TO_RECORD_MS < 500);
});

test("the composer camera holds to record and the draft admits the clip", () => {
  const camera = read("../src/features/ComposerCamera.tsx");
  assert.match(camera, /delayLongPress=\{HOLD_TO_RECORD_MS\}/);
  assert.match(camera, /onLongPress=\{beginHold\}/);
  assert.match(camera, /onPressOut=\{endHold\}/);
  assert.match(camera, /recordAsync\(\{/);
  assert.match(camera, /maxDuration: cap\.current\.maxDuration/);
  assert.match(camera, /maxFileSize: cap\.current\.maxFileSize/);
  assert.match(camera, /useMicrophonePermissions/);
  assert.match(camera, /mute=\{muted\}/);
  // Leaving mid-recording discards instead of attaching.
  assert.match(camera, /discardRecording\(\)/);
  assert.match(camera, /Tap for photo · hold for video/);

  const composer = read("../src/features/Composer.tsx");
  assert.match(composer, /onAttachVideo=\{landVideo\}/);
  assert.match(composer, /maxVideoBytes=\{/);
  // The clip joins through the same budget admission as a photo, a
  // picked file, a re-attached file, a menu pick, and a pasted file.
  assert.equal(composer.match(/admitFiles\(/g).length, 5);
});

test("the app declares microphone access for recorded sound", () => {
  const app = JSON.parse(read("../app.json")).expo;
  assert.ok(app.android.permissions.includes("android.permission.RECORD_AUDIO"));
  const plugins = Object.fromEntries(
    app.plugins.filter(Array.isArray).map(([name, options]) => [name, options]),
  );
  assert.equal(plugins["expo-camera"].recordAudioAndroid, true);
  assert.match(plugins["expo-camera"].microphonePermission, /Record sound/);
  // A false here would strip the permission back out of the native config.
  assert.match(plugins["expo-image-picker"].microphonePermission, /Record sound/);
});
