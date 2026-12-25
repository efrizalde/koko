import { Camera, CameraView, useCameraPermissions } from "expo-camera";
import * as DocumentPicker from "expo-document-picker";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Linking, ScrollView, useWindowDimensions, View } from "react-native";
import { parsePairingInvitation } from "../state/protocol";
import { errorText } from "../state/runtime";
import { haptics } from "../ui/haptics";
import { Button, Empty, ErrorBanner, T } from "../ui/primitives";
import { CONTENT_MAX_WIDTH, gutter, radius, space, useTheme } from "../ui/theme";

// Point the camera at the pairing QR code on the computer, or pick a screenshot of it.
export function PairingScanner({ onScan, onManual }: { onScan: (value: string) => void; onManual: () => void }) {
  const [permission, requestPermission] = useCameraPermissions();
  const { colors } = useTheme();
  const { width, height } = useWindowDimensions();
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const handled = useRef(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      handled.current = false;
      return () => {
        handled.current = true;
        setFocused(false);
      };
    }, []),
  );
  function accept(value: string) {
    if (handled.current) return;
    if (!parsePairingInvitation(value)) {
      setError("This isn't a Koko invitation. Create a new QR code on your computer.");
      return;
    }
    handled.current = true;
    haptics.success();
    onScan(value);
  }
  async function scanImage() {
    setBusy(true);
    setError("");
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: "image/*", copyToCacheDirectory: true });
      if (result.canceled) return;
      const codes = await Camera.scanFromURLAsync(result.assets[0].uri, ["qr"]);
      const match = codes.find((code) => parsePairingInvitation(code.data));
      if (match) accept(match.data);
      else setError("No Koko invitation found. Choose an image that shows the whole pairing QR code.");
    } catch (e) {
      setError(
        e instanceof Error && /MLKit|Google Play Services/i.test(e.message)
          ? "QR scanning needs Google Play Services on this phone. Enter the code instead."
          : errorText(e, "read that image"),
      );
    } finally {
      setBusy(false);
    }
  }
  const finder = Math.min(width - 2 * gutter(width) - 32, height * 0.34, 320);
  const denied = permission?.canAskAgain === false;

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        flexGrow: 1,
        paddingHorizontal: gutter(width),
        paddingTop: space.lg,
        paddingBottom: space.lg,
        maxWidth: CONTENT_MAX_WIDTH,
        width: "100%",
        alignSelf: "center",
        gap: space.lg,
      }}
    >
      {permission?.granted ? (
        <>
          <View
            style={{
              width: finder,
              height: finder,
              alignSelf: "center",
              borderRadius: radius.xl,
              overflow: "hidden",
              backgroundColor: colors.raised,
            }}
          >
            {focused && !busy ? (
              <CameraView
                style={{ flex: 1 }}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                onBarcodeScanned={(result) => accept(result.data)}
              />
            ) : null}
          </View>
          <T variant="subhead" tone="secondary" style={{ textAlign: "center" }}>
            Open the pairing invitation in Koko on your computer, then point the camera at its QR code.
          </T>
        </>
      ) : (
        <Empty
          icon="camera"
          title={denied ? "Camera access is off" : "Allow the camera to scan"}
          detail={
            denied
              ? "Turn on camera access for Koko in Settings, or choose a screenshot of the QR code."
              : "Koko uses the camera only to read the pairing QR code."
          }
          action={
            <Button
              capsule
              role="prominent"
              icon="camera"
              onPress={() => {
                if (denied) void Linking.openSettings();
                else void requestPermission();
              }}
            >
              {denied ? "Open Settings" : "Allow camera"}
            </Button>
          }
        />
      )}
      <ErrorBanner error={error} />
      <View style={{ flexGrow: 1 }} />
      <View style={{ gap: space.sm }}>
        <Button capsule icon="photo" busy={busy} onPress={() => void scanImage()}>
          Choose QR image
        </Button>
        <Button disabled={busy} role="plain" onPress={onManual}>
          Enter the code instead
        </Button>
      </View>
    </ScrollView>
  );
}
