import { CameraView, useCameraPermissions, useMicrophonePermissions } from "expo-camera";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  ReduceMotion,
  Easing,
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { Button, ErrorBanner, Icon, T, Tap } from "../ui/primitives";
import { useTheme } from "../ui/theme";
import type { SendRect } from "../state/sendTransition";
import { errorText } from "../state/runtime";
import {
  HOLD_TO_RECORD_MS,
  VIDEO_BITRATE,
  clipVerdict,
  formatRecordingTime,
  microphonePlan,
  recordingCap,
  type RecordingCap,
} from "../state/cameraRecordingModel";
import { formatBudgetBytes } from "../../../../packages/koko-client/src/attachmentBudget";

// The camera and captured image share a measured rectangle. Only the silhouette
// changes bounds; controls stay at their final size and the photo keeps its ratio.
export function ComposerCamera({
  origin,
  onAttach,
  onAttachVideo,
  maxVideoBytes,
  onClosed,
}: {
  origin: SendRect;
  onAttach: (uri: string) => Promise<SendRect | null>;
  /** Attach a recorded clip like a picked file; resolves to its draft chip. */
  onAttachVideo: (uri: string, size?: number) => Promise<SendRect | null>;
  /** Bytes a recording may use: the tighter of the file cap and the draft's remaining budget. */
  maxVideoBytes: number;
  onClosed: () => void;
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const [micPermission, requestMicPermission, getMicPermission] =
    useMicrophonePermissions();
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const [ready, setReady] = useState(false);
  const [facing, setFacing] = useState<"back" | "front">("back");
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoAspect, setPhotoAspect] = useState(1);
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"picture" | "video">("picture");
  const [starting, setStarting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [muted, setMuted] = useState(false);
  const [notice, setNotice] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [recordedBytes, setRecordedBytes] = useState(0);
  const camera = useRef<CameraView>(null);
  const locked = useRef(false);
  const alive = useRef(true);
  const held = useRef(false);
  const suppressPress = useRef(false);
  const pendingStart = useRef(false);
  const recordingActive = useRef(false);
  const discardClip = useRef(false);
  const micAsked = useRef(false);
  const cap = useRef<RecordingCap>({ maxFileSize: 0, maxDuration: 0 });
  const recordStartedAt = useRef(0);
  const position = useSharedValue(0);
  const outline = useSharedValue(0);
  const fade = useSharedValue(0);
  const flight = useSharedValue(0);
  const dismissal = useSharedValue(0);
  const destination = useSharedValue<SendRect | null>(null);
  const previewWidth = Math.min(width - 24, 440);
  const previewHeight = Math.min(
    previewWidth * 1.32,
    (height - insets.top - insets.bottom) * 0.62,
  );
  const preview = {
    x: (width - previewWidth) / 2,
    y: height - Math.max(insets.bottom, 12) - previewHeight - 8,
    width: previewWidth,
    height: previewHeight,
  };
  // Leaving mid-recording (close, background, unmount) discards the clip:
  // the recorder stops, its file is deleted when it settles, and the draft
  // is never touched.
  const discardRecording = useCallback(() => {
    if (!recordingActive.current && !pendingStart.current) return;
    discardClip.current = true;
    pendingStart.current = false;
    setStarting(false);
    setRecording(false);
    try {
      camera.current?.stopRecording();
    } catch {
      // The recording promise settles (or rejects) on its own either way.
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    const listener = AppState.addEventListener("change", (state) => {
      setForeground(state === "active");
      setReady(false);
      if (state !== "active" && (recordingActive.current || pendingStart.current)) {
        discardRecording();
        setMode("picture");
        setNotice("Recording discarded. Nothing was attached.");
      }
      if (state === "active") {
        void getPermission().catch((e) => setError(errorText(e, "check camera access")));
        void getMicPermission().catch(() => undefined);
      }
    });
    return () => {
      alive.current = false;
      discardRecording();
      listener.remove();
    };
  }, [getPermission, getMicPermission, discardRecording]);
  // The recording clock; the byte count arrives with progress events.
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(
      () => setElapsed((Date.now() - recordStartedAt.current) / 1000),
      250,
    );
    return () => clearInterval(timer);
  }, [recording]);
  const show = () => {
    position.set(withSpring(1, { duration: 400, dampingRatio: 1 }));
    outline.set(withSpring(1, { duration: 400, dampingRatio: 0.8 }));
    fade.set(
      withTiming(1, { duration: 140, reduceMotion: ReduceMotion.Never }),
    );
  };
  const close = useCallback(() => {
    if (locked.current) return;
    discardRecording();
    locked.current = true;
    setClosing(true);
    cancelAnimation(position);
    cancelAnimation(outline);
    if (!reduced)
      dismissal.set(
        withTiming(
          1,
          { duration: 260, easing: Easing.bezier(0.32, 0.72, 0, 1) },
          (done) => {
            if (done) scheduleOnRN(onClosed);
          },
        ),
      );
    fade.set(
      withTiming(
        0,
        { duration: 140, reduceMotion: ReduceMotion.Never },
        (done) => {
          if (done && reduced) scheduleOnRN(onClosed);
        },
      ),
    );
  }, [position, outline, dismissal, fade, reduced, onClosed, discardRecording]);
  async function capture() {
    if (
      locked.current ||
      !ready ||
      !foreground ||
      mode !== "picture" ||
      recordingActive.current ||
      pendingStart.current
    )
      return;
    locked.current = true;
    setBusy(true);
    setError("");
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    try {
      const result = await camera.current?.takePictureAsync({ quality: 0.85 });
      if (!result) throw new Error("Unable to take a photo. Try again.");
      if (alive.current) {
        setPhotoAspect(result.width / result.height);
        setPhoto(result.uri);
      }
    } catch (e) {
      if (alive.current) setError(errorText(e, "take the photo"));
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function backToPicture() {
    pendingStart.current = false;
    setStarting(false);
    setRecording(false);
    setElapsed(0);
    setRecordedBytes(0);
    setNotice("");
    if (mode !== "picture") {
      setReady(false);
      setMode("picture");
    }
  }
  function deleteClip(uri: string) {
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {
      // Cache cleanup is best-effort; the clip is not attached either way.
    }
  }
  // A hold: ask for the microphone once if needed (that hold only asks),
  // otherwise switch the camera to video and record until release.
  function beginHold() {
    if (
      locked.current ||
      photo ||
      !ready ||
      !foreground ||
      mode !== "picture" ||
      recordingActive.current ||
      pendingStart.current
    )
      return;
    suppressPress.current = true;
    held.current = true;
    setError("");
    cap.current = recordingCap(maxVideoBytes, maxVideoBytes);
    if (cap.current.maxDuration < 1) {
      setError(
        "No room for a video in this message. Remove an attachment, then hold the shutter to record.",
      );
      return;
    }
    const plan = microphonePlan({
      granted: micPermission?.granted ?? false,
      canAskAgain: micPermission?.canAskAgain ?? true,
      asked: micAsked.current,
    });
    if (plan === "ask-first") {
      micAsked.current = true;
      setNotice("Allow microphone access for sound, then hold the shutter again to record.");
      void requestMicPermission()
        .then((result) => {
          if (!alive.current) return;
          setNotice(
            result.granted
              ? "Microphone on. Hold the shutter to record with sound."
              : "Microphone off. Hold the shutter again to record without sound.",
          );
        })
        .catch((e) => {
          if (alive.current) setError(errorText(e, "ask for microphone access"));
        });
      return;
    }
    const withoutSound = plan === "record-muted";
    setMuted(withoutSound);
    setNotice(withoutSound ? "Microphone off, recording without sound." : "");
    discardClip.current = false;
    pendingStart.current = true;
    setStarting(true);
    setReady(false);
    setMode("video");
  }
  function endHold() {
    held.current = false;
    if (pendingStart.current && !recordingActive.current) {
      // Released while the camera was still switching modes: nothing recorded.
      backToPicture();
      setNotice("");
      return;
    }
    if (recordingActive.current) {
      try {
        camera.current?.stopRecording();
      } catch {
        // The recording promise settles on its own either way.
      }
    }
  }
  // Once the video camera is ready under a still-held shutter, record.
  useEffect(() => {
    if (mode !== "video" || !ready || !pendingStart.current || !held.current) return;
    pendingStart.current = false;
    setStarting(false);
    void record();
    // record reads refs and setters only; re-running on its identity would restart clips.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, ready]);
  async function record() {
    if (recordingActive.current) return;
    recordingActive.current = true;
    recordStartedAt.current = Date.now();
    setElapsed(0);
    setRecordedBytes(0);
    setRecording(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    let result: { uri: string } | undefined;
    try {
      result = await camera.current?.recordAsync({
        maxDuration: cap.current.maxDuration,
        maxFileSize: cap.current.maxFileSize,
        // The bitrate cap needs an explicit codec on iOS.
        ...(Platform.OS === "ios" ? { codec: "avc1" as const } : {}),
      });
    } catch {
      recordingActive.current = false;
      if (!discardClip.current && alive.current) {
        backToPicture();
        setError("That recording was interrupted, so nothing was attached. Hold the shutter to try again.");
      }
      return;
    }
    recordingActive.current = false;
    if (discardClip.current) {
      if (result?.uri) deleteClip(result.uri);
      return;
    }
    if (!alive.current) return;
    if (!result?.uri) {
      backToPicture();
      setError("That recording was interrupted, so nothing was attached. Hold the shutter to try again.");
      return;
    }
    let size: number | undefined;
    try {
      size = new File(result.uri).size ?? undefined;
    } catch {
      size = undefined;
    }
    const verdict = clipVerdict({
      size,
      maxFileSize: cap.current.maxFileSize,
      discarded: false,
    });
    if (verdict.action !== "attach") {
      deleteClip(result.uri);
      backToPicture();
      if (verdict.action === "refuse") setError(verdict.reason);
      return;
    }
    // Release (or the cap) attaches the clip like a picked file; its size
    // then shows against the draft's attachment budget.
    locked.current = true;
    setBusy(true);
    setRecording(false);
    try {
      await onAttachVideo(result.uri, size);
      deleteClip(result.uri);
      if (!alive.current) return;
      setClosing(true);
      fade.set(
        withTiming(
          0,
          { duration: 140, reduceMotion: ReduceMotion.Never },
          (done) => {
            if (done) scheduleOnRN(onClosed);
          },
        ),
      );
    } catch (e) {
      deleteClip(result.uri);
      locked.current = false;
      if (alive.current) {
        backToPicture();
        setError(errorText(e, "attach the video"));
        setBusy(false);
      }
    }
  }
  async function usePhoto() {
    if (!photo || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const rect = await onAttach(photo);
      if (!alive.current) return;
      destination.set(rect);
      setClosing(true);
      if (reduced || !rect) {
        fade.set(
          withTiming(
            0,
            { duration: 140, reduceMotion: ReduceMotion.Never },
            (done) => {
              if (done) scheduleOnRN(onClosed);
            },
          ),
        );
        return;
      }
      fade.set(
        withTiming(0, { duration: 140, reduceMotion: ReduceMotion.Never }),
      );
      // The destination is the actual laid-out thumbnail, including composer reflow.
      flight.set(
        withSpring(1, { duration: 400, dampingRatio: 1 }, (done) => {
          if (done) scheduleOnRN(onClosed);
        }),
      );
    } catch (e) {
      locked.current = false;
      if (alive.current) {
        setError(errorText(e, "attach the photo"));
        setBusy(false);
      }
    }
  }
  const chrome = useAnimatedStyle(() => ({ opacity: fade.get() }));
  const surface = useAnimatedStyle(() => {
    const p = reduced ? 1 : position.get();
    const s = reduced ? 1 : Math.max(0, outline.get());
    const w = origin.width + (preview.width - origin.width) * s;
    const h = origin.height + (preview.height - origin.height) * s;
    const y =
      origin.y + origin.height / 2 +
      (preview.y + preview.height / 2 - origin.y - origin.height / 2) * p - h / 2;
    return {
      width: w,
      height: h,
      opacity: destination.get()
        ? 0
        : reduced || (closing && busy && photo)
          ? fade.get()
          : 1,
      borderRadius: 36 + Math.sin(Math.PI * Math.min(1, s)) * 12,
      transform: [
        {
          translateX:
            origin.x +
            origin.width / 2 +
            (preview.x + preview.width / 2 - origin.x - origin.width / 2) * p -
            w / 2,
        },
        {
          translateY: y + dismissal.get() * (height - y + 16),
        },
      ],
    };
  });
  const photoFlight = useAnimatedStyle(() => {
    const to = destination.get();
    const p = reduced ? 1 : flight.get();
    return {
      opacity: to && !reduced ? 1 : 0,
      width: preview.width + ((to?.width ?? preview.width) - preview.width) * p,
      height:
        preview.height + ((to?.height ?? preview.height) - preview.height) * p,
      borderRadius: interpolate(p, [0, 1], [36, 16]),
      transform: [
        { translateX: preview.x + ((to?.x ?? preview.x) - preview.x) * p },
        { translateY: preview.y + ((to?.y ?? preview.y) - preview.y) * p },
      ],
    };
  });
  const flightImage = useAnimatedStyle(() => {
    const to = destination.get();
    const p = flight.get();
    const w =
      preview.width + ((to?.width ?? preview.width) - preview.width) * p;
    const h =
      preview.height + ((to?.height ?? preview.height) - preview.height) * p;
    // Keep cover framing continuous as the preview becomes a compact photo tile.
    const imageHeight = Math.max(h, w / photoAspect);
    return {
      width: imageHeight * photoAspect,
      height: imageHeight,
      left: (w - imageHeight * photoAspect) / 2,
      top: (h - imageHeight) / 2,
    };
  });
  return (
    <Modal
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      hardwareAccelerated
      onShow={show}
      onRequestClose={close}
    >
      <View
        style={{ flex: 1 }}
        accessibilityViewIsModal
        onAccessibilityEscape={close}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close camera"
          disabled={busy}
          onPress={close}
          style={StyleSheet.absoluteFill}
        />
        <Animated.View
          style={[
            {
              position: "absolute",
              top: 0,
              left: 0,
              overflow: "hidden",
              borderCurve: "continuous",
              backgroundColor: colors.raised,
            },
            surface,
          ]}
        >
          <View style={{ width: preview.width, height: preview.height }}>
            {photo ? (
              <Image
                source={{ uri: photo }}
                resizeMode="cover"
                style={StyleSheet.absoluteFill}
              />
            ) : permission?.granted && foreground ? (
              <CameraView
                // Remount on a mode or facing switch so readiness is the new
                // configuration's, never the previous one's.
                key={`${facing}-${mode}`}
                ref={camera}
                style={StyleSheet.absoluteFill}
                facing={facing}
                mode={mode}
                mute={muted}
                videoQuality="720p"
                videoBitrate={VIDEO_BITRATE}
                onCameraReady={() => setReady(true)}
                onRecordingProgress={(event) => {
                  setElapsed(event.duration);
                  setRecordedBytes(event.fileSize);
                }}
                onMountError={() =>
                  setError("Unable to open the camera. Close it and try again.")
                }
              />
            ) : null}
            <Animated.View
              pointerEvents={closing ? "none" : "auto"}
              style={[
                {
                  position: "absolute",
                  bottom: 0,
                  left: 0,
                  right: 0,
                  maxHeight: preview.height,
                  padding: 20,
                  backgroundColor:
                    photo || !permission?.granted || error
                      ? "#181818E8"
                      : "transparent",
                  gap: 12,
                },
                chrome,
              ]}
            >
              <ScrollView contentContainerStyle={{ gap: 12 }} bounces={false}>
                <ErrorBanner error={error} />
                {!permission?.granted ? (
                  <>
                    <T variant="label" style={{ color: "white" }}>
                      Allow camera access to take a photo.
                    </T>
                    <Button
                      onPress={() => {
                        void (
                          permission?.canAskAgain === false
                            ? Linking.openSettings()
                            : requestPermission()
                        ).catch((e) => setError(errorText(e, "ask for camera access")));
                      }}
                    >
                      {permission?.canAskAgain === false
                        ? "Open settings"
                        : "Allow camera"}
                    </Button>
                  </>
                ) : photo ? (
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 16,
                    }}
                  >
                    <Button
                      disabled={busy}
                      onPress={() => {
                        setReady(false);
                        setPhoto(null);
                        setError("");
                      }}
                    >
                      Retake
                    </Button>
                    <Button role="prominent" busy={busy} onPress={() => void usePhoto()}>
                      Use photo
                    </Button>
                  </View>
                ) : (
                  <>
                  <View style={{ alignItems: "center" }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        paddingHorizontal: 10,
                        paddingVertical: 4,
                        borderRadius: 999,
                        backgroundColor: "#00000066",
                      }}
                    >
                      {recording && (
                        <View
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 4,
                            backgroundColor: "#FF3B30",
                          }}
                        />
                      )}
                      <T
                        variant="footnote"
                        style={{ color: "white", fontVariant: ["tabular-nums"] }}
                        accessibilityLiveRegion="polite"
                      >
                        {recording
                          ? `${formatRecordingTime(elapsed)}${recordedBytes ? ` · ${formatBudgetBytes(recordedBytes)}` : ""}${muted ? " · no sound" : ""}`
                          : starting
                            ? "Starting video…"
                            : notice || "Tap for photo · hold for video"}
                      </T>
                    </View>
                  </View>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <Tap
                      label="Close camera"
                      onPress={close}
                      disabled={busy}
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: 22,
                        backgroundColor: "#00000066",
                        alignItems: "center",
                      }}
                    >
                      <Icon name="chevron.left" size={22} color="white" />
                    </Tap>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        recording
                          ? "Recording video, release to attach"
                          : "Take photo"
                      }
                      accessibilityHint="Tap for a photo. Hold to record a video with sound, release to attach it."
                      accessibilityState={{ disabled: busy || !foreground }}
                      disabled={busy || !foreground}
                      delayLongPress={HOLD_TO_RECORD_MS}
                      onPressIn={() => {
                        suppressPress.current = false;
                      }}
                      onLongPress={beginHold}
                      onPressOut={endHold}
                      onPress={() => {
                        if (suppressPress.current) {
                          suppressPress.current = false;
                          return;
                        }
                        void capture();
                      }}
                      style={({ pressed }) => ({
                        width: 72,
                        height: 72,
                        borderRadius: 36,
                        borderWidth: 3,
                        borderColor: recording ? "#FF3B30" : "white",
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: !ready && !recording && !starting ? 0.5 : 1,
                        transform: [{ scale: pressed && !reduced ? 0.96 : 1 }],
                      })}
                    >
                      <View
                        style={{
                          width: recording ? 30 : 58,
                          height: recording ? 30 : 58,
                          borderRadius: recording ? 8 : 29,
                          backgroundColor: recording ? "#FF3B30" : "white",
                        }}
                      />
                    </Pressable>
                    <Tap
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: 22,
                        backgroundColor: "#00000066",
                        alignItems: "center",
                      }}
                      label="Switch camera"
                      disabled={busy || recording || starting}
                      onPress={() => {
                        setReady(false);
                        setFacing((value) =>
                          value === "back" ? "front" : "back",
                        );
                      }}
                    >
                      <Icon
                        name="arrow.triangle.swap"
                        size={21}
                        color="white"
                      />
                    </Tap>
                  </View>
                  </>
                )}
              </ScrollView>
            </Animated.View>
          </View>
        </Animated.View>
        {photo && (
          <Animated.View
            pointerEvents="none"
            style={[
              { position: "absolute", left: 0, top: 0, overflow: "hidden" },
              photoFlight,
            ]}
          >
            <Animated.Image
              source={{ uri: photo }}
              resizeMode="contain"
              style={[{ position: "absolute" }, flightImage]}
            />
          </Animated.View>
        )}
      </View>
    </Modal>
  );
}
