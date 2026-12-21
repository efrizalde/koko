import { router, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { BackHandler, Keyboard, Platform, ScrollView, useWindowDimensions, View } from "react-native";
import { PairingScanner } from "../src/features/PairingScanner";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isPrivateCleartext, normalizeDaemonUrl, parsePairingInvitation } from "../src/state/protocol";
import { addEnvironment, pairEnvironment, problemFor } from "../src/state/runtime";
import type { ProblemModel } from "../src/state/problems";
import type { ErrorValue } from "../src/ui/Problem";
import { PalMessage } from "../src/ui/KokoPal";
import { SectionFooter } from "../src/ui/List";
import { Button, ErrorBanner, Field, IconButton, T } from "../src/ui/primitives";
import { Toggle } from "../src/ui/Toggle";
import { CONTENT_MAX_WIDTH, gutter, space, useTheme } from "../src/ui/theme";

// Pair this phone with Koko on a computer: scan the invitation's QR code, or
// type its address and six-digit code. An access token is the fallback.
/** Pairing has no machine yet and no retry loop: an unreachable address is the address, not a computer that is away. */
function pairingProblem(e: unknown): ProblemModel {
  const problem = problemFor(e, "connect to your computer");
  return problem.kind === "offline"
    ? {
        ...problem,
        title: "Can't reach that address",
        body: "Check the address and that Koko is running on your computer, then try again.",
        actions: [],
      }
    : problem;
}

export default function Connect() {
  const { invitation, autoconnect, scan } = useLocalSearchParams<{
    invitation?: string;
    autoconnect?: string;
    scan?: string;
  }>();
  const [step, setStep] = useState<"start" | "scan" | "form">(
    invitation ? "form" : scan === "1" ? "scan" : "start",
  );
  const form = useRef<ScrollView>(null);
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
  const manual = () => {
    setStep("form");
    setAdvanced(false);
    setToken("");
    setError("");
    setAllowLanCleartext(false);
    if (expected) {
      setExpected(undefined);
      setAddress("");
      setCode("");
    }
  };
  const backToStart = useCallback(() => {
    Keyboard.dismiss();
    setStep("start");
    setError("");
  }, []);
  useFocusEffect(
    useCallback(() => {
      if (step === "start" || busy) return;
      const listener = BackHandler.addEventListener("hardwareBackPress", () => {
        backToStart();
        return true;
      });
      return () => listener.remove();
    }, [step, busy, backToStart]),
  );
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
        Platform.OS === "android" &&
        isPlain &&
        isRawIp &&
        host !== "127.0.0.1" &&
        host !== "::1" &&
        host !== "10.0.2.2";
      lanCleartext = !androidRawIpCleartext && isPrivateCleartext(normalized);
    }
  } catch {
    lanCleartext = false;
    androidRawIpCleartext = false;
  }
  const receive = useCallback((value: string, auto = false) => {
    const parsed = parsePairingInvitation(value);
    setStep("form");
    setError("");
    setToken("");
    setAdvanced(false);
    setAllowLanCleartext(false);
    setExpected(parsed?.environmentId);
    setAddress(parsed?.url ?? "");
    setCode(parsed?.code ?? "");
    if (parsed) {
      if (__DEV__ && auto && !isPrivateCleartext(parsed.url)) {
        setBusy(true);
        pairEnvironment(parsed.url, parsed.code, "", parsed.environmentId, {
          onAwaitingApproval: () => setAwaitingApproval(true),
        })
          .then(() => router.dismissTo("/"))
          .catch((e) => setError(pairingProblem(e)))
          .finally(() => {
            setBusy(false);
            setAwaitingApproval(false);
          });
      }
    } else setError("This invitation is incomplete. Create a new one in Koko on your computer.");
  }, []);
  useEffect(() => {
    if (invitation) receive(invitation, autoconnect === "1");
  }, [invitation, autoconnect, receive]);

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
      setError(
        "Android blocks unencrypted raw IP connections. Enter your Tailscale MagicDNS hostname (*.ts.net) or an https:// address.",
      );
      return;
    }
    if (lanCleartext && !allowLanCleartext) {
      setError("Allow the unencrypted connection above, or use an HTTPS address.");
      return;
    }
    if (busy) return;
    Keyboard.dismiss();
    setError("");
    setBusy(true);
    try {
      const opt = { allowLanCleartext: lanCleartext && allowLanCleartext };
      if (advanced) await addEnvironment({ url: address, token: token.trim(), ...opt }, name, opt);
      else
        await pairEnvironment(address, code, name, expected, {
          ...opt,
          onAwaitingApproval: () => setAwaitingApproval(true),
        });
      router.dismissTo("/");
    } catch (e) {
      setError(pairingProblem(e));
    } finally {
      setBusy(false);
      setAwaitingApproval(false);
    }
  }

  const title =
    step === "start"
      ? "Connect a computer"
      : step === "scan"
        ? "Scan QR code"
        : advanced
          ? "Access token"
          : "Pair computer";
  return (
    <View style={{ flex: 1, backgroundColor: Platform.OS === "android" ? "transparent" : colors.page }}>
      <Stack.Screen
        options={{
          title,
          headerLeft:
            step === "start" || busy
              ? undefined
              : () => <IconButton name="chevron.left" label="Pairing options" onPress={backToStart} />,
          headerRight:
            Platform.OS === "ios"
              ? () => <IconButton name="xmark" label="Close sheet" onPress={() => router.back()} />
              : undefined,
        }}
      />
      {step === "scan" ? (
        <PairingScanner onScan={receive} onManual={manual} />
      ) : (
        <ScrollView
          key={step}
          ref={form}
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            flexGrow: 1,
            paddingHorizontal: gutter(width),
            paddingTop: space.md,
            paddingBottom: Platform.OS === "ios" ? insets.bottom + space.md : space.lg,
            maxWidth: CONTENT_MAX_WIDTH,
            width: "100%",
            alignSelf: "center",
          }}
        >
          {step === "start" ? (
            <>
              <View style={{ flexGrow: 1, justifyContent: "center", paddingBottom: space.xl }}>
                <PalMessage mood="pair" />
              </View>
              <Button capsule role="prominent" icon="qrcode.viewfinder" onPress={() => setStep("scan")}>
                Scan QR code
              </Button>
              <Button role="plain" onPress={manual}>
                Enter code manually
              </Button>
            </>
          ) : (
            <>
              <View style={{ gap: space.md }}>
                <Field
                  editable={!busy}
                  label="Computer address"
                  placeholder={Platform.OS === "android" ? "my-pc.tailnet.ts.net" : "100.64.0.2:4173"}
                  value={address}
                  onChangeText={(text) => {
                    setAddress(text);
                    setError("");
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
                    <T variant="headline" tone="negative">
                      Use MagicDNS or HTTPS on Android
                    </T>
                    <T variant="caption" tone="secondary">
                      Android blocks unencrypted raw IP connections in release builds. Use your Tailscale hostname
                      (*.ts.net), a .local/.lan name, or an https:// address.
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
                      <T variant="headline" tone="warning">
                        Unencrypted LAN connection
                      </T>
                      <T variant="caption" tone="secondary">
                        Koko cannot verify that this connection is encrypted. Use HTTPS or allow this address only
                        on a network you trust.
                      </T>
                    </View>
                    <Toggle
                      accessibilityLabel="Allow unencrypted LAN connection"
                      testID="allow-lan-cleartext"
                      value={allowLanCleartext}
                      disabled={busy}
                      onValueChange={setAllowLanCleartext}
                    />
                  </View>
                )}
                {advanced ? (
                  <Field
                    editable={!busy}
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
                    editable={!busy}
                    label="Pairing code"
                    variant="code"
                    placeholder="000000"
                    value={code}
                    onChangeText={(text) => setCode(text.replace(/\D/g, ""))}
                    maxLength={6}
                  />
                )}
                <Field
                  editable={!busy}
                  label="Computer name (optional)"
                  placeholder="MacBook Pro"
                  value={name}
                  onChangeText={setName}
                />
              </View>
              <View style={{ marginTop: space.md }}>
                <SectionFooter>
                  {advanced
                    ? "Only use an access token from a computer you trust."
                    : "Check the address and six-digit code against the invitation on your computer."}
                </SectionFooter>
              </View>
              {awaitingApproval && (
                <T tone="secondary" style={{ textAlign: "center", paddingTop: space.md }}>
                  {"Waiting for approval. Approve this phone in Koko on your computer."}
                </T>
              )}
              <ErrorBanner error={error} />
              <View style={{ flexGrow: 1, justifyContent: "flex-end", paddingTop: space.lg }}>
                <Button capsule role="prominent" busy={busy} disabled={!ready} onPress={() => void submit()}>
                  Connect
                </Button>
              </View>
              <View style={{ alignItems: "center", paddingTop: space.sm }}>
                <Button
                  role="plain"
                  disabled={busy}
                  onPress={() => {
                    Keyboard.dismiss();
                    form.current?.scrollTo({ y: 0 });
                    setAdvanced(!advanced);
                    setError("");
                  }}
                >
                  {advanced ? "Use a pairing code instead" : "Use an access token instead"}
                </Button>
              </View>
            </>
          )}
        </ScrollView>
      )}
    </View>
  );
}
