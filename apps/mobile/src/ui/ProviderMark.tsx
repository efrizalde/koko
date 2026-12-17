import { useMemo } from "react";
import { SvgXml } from "react-native-svg";
import marks from "../generated/provider-marks.json";
import { useTheme } from "./theme";
/** An agent without a mark of its own (an ACP agent, a newer daemon's harness): a plain rounded square with a prompt. */
const GENERIC_MARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="3.5"/><path d="m8 10 2.5 2L8 14"/><path d="M13 14h3"/></svg>';

export function ProviderMark({
  kind,
  size = 20,
  color,
}: {
  /** A known harness kind, or a stored one this client may not know yet; unknown kinds get the generic mark. */
  kind: string;
  size?: number;
  color?: string;
}) {
  const { colors, dark } = useTheme();
  const source = (kind === "opencode" && dark ? marks.opencodeDark : (marks as Record<string, string>)[kind]) ?? GENERIC_MARK;
  const ink = color ?? colors.ink;
  // Resolve XML paint explicitly: currentColor inheritance can stay black on native.
  // Keep the original brand colors and gradients for non-monochrome artwork.
  const xml = useMemo(
    () => source.replaceAll("currentColor", ink),
    [source, ink],
  );
  return (
    <SvgXml
      xml={xml}
      width={size}
      height={size}
      color={ink}
      accessible={false}
    />
  );
}
