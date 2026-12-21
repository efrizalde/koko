// A typeset display formula (#75) in a sandboxed WebView with no access to the app or the daemon:
// the page (`mathPage.ts`) loads MathJax from jsDelivr only and posts its height back. Until it
// does, and for good when offline, on a TeX error or past the size limit, `fallback` shows instead.
import { memo, useMemo, useState, type ReactNode } from "react";
import { View, type ViewStyle } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { MATH_SOURCE_LIMIT, mathPage } from "./mathPage";
import { scaleFont } from "./textScale";
import { useTextScale, useTheme } from "./theme";

/** The prose size formulas are typeset at, before the reader's text scale. */
const FORMULA_PX = 17;

type MathViewProps = {
  tex: string;
  /** What reads while MathJax loads, and instead of it when it cannot typeset. */
  fallback: ReactNode;
  /** The typeset formula's frame (padding); hidden and out of flow while loading. */
  frameStyle?: ViewStyle;
  accessibilityLabel: string;
};

export const MathView = memo(function MathView({ tex, fallback, frameStyle, accessibilityLabel }: MathViewProps) {
  const { colors } = useTheme();
  const { textScale } = useTextScale();
  const [height, setHeight] = useState(0);
  const [failed, setFailed] = useState(tex.length > MATH_SOURCE_LIMIT);
  const html = useMemo(() => mathPage(tex, colors.ink, scaleFont(FORMULA_PX, textScale)), [tex, colors.ink, textScale]);
  if (failed) return fallback;
  const onMessage = (event: WebViewMessageEvent) => {
    try {
      const data = JSON.parse(event.nativeEvent.data) as {
        height?: number;
        error?: string;
      };
      if (data.error) setFailed(true);
      else if (data.height) setHeight(Math.min(1600, Math.max(16, data.height)));
    } catch {
      setFailed(true);
    }
  };
  return (
    <View>
      {!height && fallback}
      <View
        accessible={!!height}
        accessibilityLabel={accessibilityLabel}
        style={[
          frameStyle,
          !height && {
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            opacity: 0,
          },
        ]}
      >
        <WebView
          source={{ html }}
          originWhitelist={["about:blank", "https://cdn.jsdelivr.net"]}
          onMessage={onMessage}
          onShouldStartLoadWithRequest={(request) =>
            request.url === "about:blank" || request.url.startsWith("https://cdn.jsdelivr.net/")
          }
          onError={() => setFailed(true)}
          scrollEnabled={false}
          incognito
          javaScriptEnabled
          setSupportMultipleWindows={false}
          allowsLinkPreview={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{ height: height || 1, backgroundColor: "transparent" }}
          containerStyle={{ backgroundColor: "transparent", flex: 0 }}
        />
      </View>
    </View>
  );
});
