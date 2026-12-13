import { router, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Platform, ScrollView, useWindowDimensions, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isPrivateCleartext, normalizeDaemonUrl, parsePairingInvitation } from "../src/state/protocol";
import { addEnvironment, pairEnvironment, problemFor } from "../src/state/runtime";
import type { ProblemModel } from "../src/state/problems";
import type { ErrorValue } from "../src/ui/Problem";
import { HeaderActions } from "../src/ui/ActionMenu";
import { Brand } from "../src/ui/Brand";
import { SectionFooter, SectionHeader } from "../src/ui/List";
import { Button, ErrorBanner, Field, T } from "../src/ui/primitives";
import { Toggle } from "../src/ui/Toggle";
import { CONTENT_MAX_WIDTH, gutter, space, useTheme } from "../src/ui/theme";

// Pair this phone with Koko on a computer: scan the invitation's QR code, or
// type its address and six-digit code. An access token is the fallback.
/** Pairing has no machine yet and no retry loop: an unreachable address is the address, not a computer that is away. */
function pairingProblem(e: unknown): ProblemModel {
  const problem = problemFor(e, "connect to your computer");
  return problem.kind === "offline"
    ? { ...problem, title: "Can't reach that address", body: "Check the address and that Koko is running on your computer, then try again.", actions: [] }
    : problem;
}

export default function Connect() {
  const { invitation, autoconnect } = useLocalSearchParams<{ invitation?: string; autoconnect?: string }>();
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [allowLanCleartext, setAllowLanCleartext] = useState(false);
  const [expected, setExpected] = useState<string>();
  const [error, setError] = useState<ErrorValue>("");
  const [busy, setBusy] = useState(false);
  const [awaitingApproval, setAwaitingApproval] = useState(false);
  let lanCleartext = false;
  let androidRawIpCleartext = false;
  try {
    if (address.trim()) {
      const normalized = normalizeDaemonUrl(address);
      const u = new URL(normalized);
      const host = u.hostname.replace(/^\[|\]$/g, "");
      const isRawIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
      const isPlain = u.protocol === "http:" || u.protocol === "ws:";
      androidRawIpCleartext =
        Platform.OS === "android" && isPlain && isRawIp && host !== "127.0.0.1" && host !== "::1" && host !== "10.0.2.2";
      lanCleartext = !androidRawIpCleartext && isPrivateCleartext(normalized);
    }
  } catch {
    lanCleartext = false;
    androidRawIpCleartext = false;
  }
  useEffect(() => {
    if (!invitation) return;
    const parsed = parsePairingInvitation(invitation);
    if (parsed) {
      setAddress(parsed.url);
      setCode(parsed.code);
      setExpected(parsed.environmentId);
      setAdvanced(false);
      setAllowLanCleartext(false);
      if (__DEV__ && autoconnect === "1" && !isPrivateCleartext(parsed.url)) {
        setBusy(true);
        pairEnvironment(parsed.url, parsed.code, "", parsed.environmentId, { onAwaitingApproval: () => setAwaitingApproval(true) })
          .then(() => router.dismissTo("/"))
          .catch((e) => setError(pairingProblem(e)))
          .finally(() => {
            setBusy(false);
            setAwaitingApproval(false);
          });
      }
    } else setError("This invitation is incomplete. Create a new one in Koko on your computer.");
  }, [invitation, autoconnect]);

  const ready =
    !!address.trim() &&
    (advanced ? !!token.trim() : /^\d{6}$/.test(code.trim())) &&
    !androidRawIpCleartext &&
    (!lanCleartext || allowLanCleartext);
  async function submit() {
    if (!address.trim()) {
      setError("Enter the address shown on your computer.");
      return;
    }
    if (!advanced && !/^\d{6}$/.test(code.trim())) {
      setError("Enter the six-digit pairing code.");
      return;
    }
    if (androidRawIpCleartext) {
      setError("Android blocks unencrypted raw IP connections. Enter your Tailscale MagicDNS hostname (*.ts.net) or an https:// address.");
      return;
    }
    if (lanCleartext && !allowLanCleartext) {
      setError("Allow the unencrypted connection above, or use an HTTPS address.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const opt = { allowLanCleartext: lanCleartext && allowLanCleartext };
      if (advanced) await addEnvironment({ url: address, token: token.trim(), ...opt }, name, opt);
      else await pairEnvironment(address, code, name, expected, { ...opt, onAwaitingApproval: () => setAwaitingApproval(true) });
      router.dismissTo("/");
    } catch (e) {
      setError(pairingProblem(e));
    } finally {
      setBusy(false);
      setAwaitingApproval(false);
    }
  }

  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: colors.grouped }}>
      <Stack.Screen options={{ headerStyle: { backgroundColor: colors.grouped } }} />
      {Platform.OS === "ios" && (
        <>
          <Stack.Toolbar placement="left">
            <Stack.Toolbar.Button onPress={() => router.back()}>Cancel</Stack.Toolbar.Button>
          </Stack.Toolbar>
          <HeaderActions buttons={[{ title: "Connect", prominent: true, disabled: !ready || busy, onPress: () => void submit() }]} />
        </>
      )}
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: gutter(width),
          paddingTop: space.lg,
          paddingBottom: insets.bottom + space["2xl"],
          maxWidth: CONTENT_MAX_WIDTH,
          width: "100%",
          alignSelf: "center",
        }}
      >
        <View style={{ alignItems: "center", gap: space.md, paddingBottom: space.xl }}>
          <Brand size={44} />
          <T style={{ textAlign: "center" }}>Build in parallel.</T>
          <T tone="secondary" style={{ textAlign: "center", maxWidth: 340 }}>
            Open Koko on your computer, choose its environment menu, then create a pairing invitation.
          </T>
        </View>
        <Button icon="qrcode.viewfinder" onPress={() => router.push("/scan-pairing")}>
          Scan QR code
        </Button>

        <SectionHeader title={advanced ? "Or enter an access token" : "Or enter the code"} />
        <View style={{ gap: space.lg }}>
          <Field
            label="Computer address"
            placeholder={Platform.OS === "android" ? "my-pc.tailnet.ts.net" : "100.64.0.2:4173"}
            value={address}
            onChangeText={(text) => {
              setAddress(text);
              setAllowLanCleartext(false);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            textContentType="URL"
          />
          {androidRawIpCleartext && (
            <View
              testID="android-cleartext-ip-warning"
              style={{
                padding: space.md,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.negative,
                backgroundColor: colors.negativeSoft,
                gap: 4,
              }}
            >
              <T variant="headline" tone="negative">Use MagicDNS or HTTPS on Android</T>
              <T variant="caption" tone="secondary">
                Android blocks unencrypted raw IP connections in release builds. Use your Tailscale hostname (*.ts.net), a .local/.lan name, or an https:// address.
              </T>
            </View>
          )}
          {lanCleartext && (
            <View
              testID="lan-cleartext-warning"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.md,
                padding: space.md,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.warning,
                backgroundColor: colors.warningSoft,
              }}
            >
              <View style={{ flex: 1, gap: 4 }}>
                <T variant="headline" tone="warning">Unencrypted LAN connection</T>
                <T variant="caption" tone="secondary">
                  Koko cannot verify that this connection is encrypted. Use HTTPS or allow this address only on a network you trust.
                </T>
              </View>
              <Toggle
                accessibilityLabel="Allow unencrypted LAN connection"
                testID="allow-lan-cleartext"
                value={allowLanCleartext}
                onValueChange={setAllowLanCleartext}
              />
            </View>
          )}
          {advanced ? (
            <Field
              label="Access token"
              value={token}
              onChangeText={setToken}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="Paste your access token"
            />
          ) : (
            <Field
              label="Pairing code"
              variant="code"
              placeholder="000000"
              value={code}
              onChangeText={(text) => setCode(text.replace(/\D/g, ""))}
              maxLength={6}
            />
          )}
          <Field label="Computer name (optional)" placeholder="MacBook Pro" value={name} onChangeText={setName} />
        </View>
        <SectionFooter>
          {"Use the address from your pairing invitation. Away from home, keep both devices on the same Tailscale network."}
        </SectionFooter>
        {awaitingApproval && (
          <T tone="secondary" style={{ textAlign: "center", paddingTop: space.md }}>
            {"Waiting for approval on your computer. Approve this phone there, for example with koko pair approve."}
          </T>
        )}
        <ErrorBanner error={error} />
        {Platform.OS !== "ios" && (
          <View style={{ paddingTop: space.lg }}>
            <Button role="prominent" busy={busy} disabled={!ready} onPress={() => void submit()}>
              Connect
            </Button>
          </View>
        )}
        <View style={{ alignItems: "center", paddingTop: space.lg }}>
          <Button
            role="plain"
            size="medium"
            onPress={() => {
              setAdvanced(!advanced);
              setError("");
            }}
          >
            {advanced ? "Use a pairing code instead" : "Use an access token instead"}
          </Button>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
