// Attributed Pal reply inside a regular thread. Full-width reading prose
// (never a chat bubble), calm surfaces, and 44pt minimum touch targets.
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { memo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { palMentionPart } from "../../../../packages/koko-client/src/userInput";
import type { PalConsultationBlock } from "../../../../packages/koko-client/src/transcript";
import { addContext } from "../state/draft";
import {
  retryPalConsultation,
  setPendingReplyConsultation,
  stopPalConsultation,
  usePal,
} from "../state/pals";
import { avatarView } from "../state/palsModel";
import type { Pal, PalAvatar as PalAvatarType } from "../state/protocol";
import { failedToast } from "../ui/failedToast";
import { Markdown } from "../ui/Markdown";
import { Icon, T, Tap } from "../ui/primitives";
import { showToast } from "../ui/Toast";
import { space, useTheme } from "../ui/theme";
import { useStreamedText } from "../ui/useStreamedText";
import { Working } from "../ui/Working";
import { PalAvatar } from "./Pals";

const clockTime = (iso: string) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
};

/** Fallback face when a consulted Pal has since been deleted. */
export function ConsultationPalAvatar({
  pal,
  palId,
  name,
  avatar,
  hue,
  size = 28,
}: {
  pal?: Pal;
  palId: string;
  name: string;
  avatar?: PalAvatarType | null;
  hue?: number | null;
  size?: number;
}) {
  if (pal) return <PalAvatar pal={pal} size={size} />;
  const view = avatarView({
    id: palId,
    profile: { name, avatar: avatar ?? undefined, hue: hue ?? undefined },
  });
  const box = {
    width: size,
    height: size,
    borderRadius: size / 2,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    overflow: "hidden" as const,
    backgroundColor: view.background,
  };
  if (view.kind === "emoji") {
    return (
      <View accessible={false} style={box}>
        <T style={{ fontSize: size * 0.56, lineHeight: size * 0.72 }} maxFontSizeMultiplier={1}>
          {view.emoji}
        </T>
      </View>
    );
  }
  const letter = Array.from(name.trim())[0]?.toUpperCase() ?? "P";
  return (
    <View accessible={false} style={box}>
      <T
        variant="headline"
        tone="onAccent"
        style={{ fontSize: size * 0.44, lineHeight: size * 0.56 }}
        maxFontSizeMultiplier={1}
      >
        {view.kind === "initial" ? view.letter : letter}
      </T>
    </View>
  );
}

export const PalConsultationRow = memo(function PalConsultationRow({
  block,
  threadId,
  active = true,
}: {
  block: PalConsultationBlock;
  threadId: string;
  active?: boolean;
}) {
  const { colors } = useTheme();
  const livePal = usePal(block.palId);
  const displayName = livePal?.profile.name.trim() || block.palName.trim() || "Pal";
  const running = block.status === "running";
  const stopped = block.status === "stopped";
  const failed = block.status === "failed";
  const complete = !running;
  const shown = useStreamedText(block.text, complete, active);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const time = clockTime(block.at);

  const openPal = () => {
    if (!livePal) return;
    router.push({ pathname: "/pal", params: { palId: livePal.id } });
  };

  const reply = () => {
    setPendingReplyConsultation(threadId, block.consultationId);
    addContext(threadId, palMentionPart({ id: block.palId, name: displayName }));
  };

  const copy = () => {
    if (!block.text.trim()) return;
    void Clipboard.setStringAsync(block.text).then(() => showToast("Copied"));
  };

  const stop = () => {
    if (busy || !running) return;
    setBusy(true);
    void stopPalConsultation(threadId, block.consultationId)
      .catch((e) => failedToast(e, `stop ${displayName}`, { params: { thread_id: threadId } }))
      .finally(() => setBusy(false));
  };

  const retry = () => {
    if (busy || running) return;
    setBusy(true);
    void retryPalConsultation(threadId, block.consultationId)
      .catch((e) => failedToast(e, `retry ${displayName}`, { params: { thread_id: threadId } }))
      .finally(() => setBusy(false));
  };

  const toolCountLabel =
    block.tools.length === 1 ? "1 tool step" : `${block.tools.length} tool steps`;

  return (
    <View
      style={{
        gap: space.xs,
        paddingVertical: space.xs,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {livePal ? (
          <Tap
            label={`Open ${displayName}`}
            feedback="none"
            onPress={openPal}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            style={{ minWidth: 28, minHeight: 28, justifyContent: "center", alignItems: "center" }}
          >
            <ConsultationPalAvatar
              pal={livePal}
              palId={block.palId}
              name={displayName}
              avatar={block.palAvatar}
              hue={block.palHue}
              size={28}
            />
          </Tap>
        ) : (
          <ConsultationPalAvatar
            palId={block.palId}
            name={displayName}
            avatar={block.palAvatar}
            hue={block.palHue}
            size={28}
          />
        )}
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
          <T variant="label" numberOfLines={1} style={{ fontWeight: "600", flexShrink: 1 }}>
            {displayName}
          </T>
          <T variant="caption" tone="muted">
            Pal
          </T>
          {time ? (
            <T variant="caption" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {time}
            </T>
          ) : null}
          {stopped ? (
            <T variant="caption" tone="secondary">
              Stopped
            </T>
          ) : null}
        </View>
      </View>

      {block.tools.length > 0 && (
        <View style={{ gap: space.xs }}>
          <Tap
            label={toolsOpen ? `Hide ${toolCountLabel}` : `Show ${toolCountLabel}`}
            expanded={toolsOpen}
            feedback="none"
            onPress={() => setToolsOpen((value) => !value)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              minHeight: 44,
              alignSelf: "flex-start",
            }}
          >
            <Icon name="hammer" size={13} color={colors.muted} />
            <T variant="footnote" tone="secondary">
              {toolCountLabel}
            </T>
            <Icon name={toolsOpen ? "chevron.down" : "chevron.right"} size={11} color={colors.muted} />
          </Tap>
          {toolsOpen && (
            <View
              style={{
                marginStart: space.xs,
                paddingStart: space.md,
                borderStartWidth: StyleSheet.hairlineWidth,
                borderColor: colors.line,
                gap: space.xs,
              }}
            >
              {block.tools.map((tool) => (
                <View key={tool.id} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <Icon
                    name={
                      tool.is_error
                        ? "exclamationmark.triangle"
                        : tool.completed
                          ? "checkmark.circle.fill"
                          : "clock"
                    }
                    size={13}
                    color={tool.is_error ? colors.negative : colors.muted}
                  />
                  <T
                    variant="footnote"
                    tone={tool.is_error ? "negative" : "secondary"}
                    numberOfLines={2}
                    style={{ flex: 1 }}
                  >
                    {tool.summary ? `${tool.name}: ${tool.summary}` : tool.name}
                  </T>
                </View>
              ))}
            </View>
          )}
        </View>
      )}

      {running && !shown.trim() ? (
        <Working label={`Waiting for ${displayName}`} active={active} />
      ) : null}

      {shown.trim() ? <Markdown chat text={shown} settled={complete} /> : null}

      {running && shown.trim() ? (
        <Working label="Replying" active={active} />
      ) : null}

      {failed ? (
        <T variant="footnote" tone="negative">
          {block.error?.trim() || `${displayName} could not reply. Try again.`}
        </T>
      ) : null}

      <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg, flexWrap: "wrap" }}>
        {running ? (
          <Tap
            label={`Stop ${displayName}`}
            disabled={busy}
            feedback="none"
            onPress={stop}
            style={{ minHeight: 44, justifyContent: "center", flexDirection: "row", alignItems: "center", gap: space.xs }}
          >
            <Icon name="stop.fill" size={12} color={colors.secondary} />
            <T variant="footnote" tone="secondary" style={{ fontWeight: "500" }}>
              Stop
            </T>
          </Tap>
        ) : (
          <Tap
            label={`Reply to ${displayName}`}
            feedback="none"
            onPress={reply}
            style={{ minHeight: 44, justifyContent: "center", flexDirection: "row", alignItems: "center", gap: space.xs }}
          >
            <Icon name="arrow.turn.up.left" size={13} color={colors.accent} />
            <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>
              Reply
            </T>
          </Tap>
        )}
        {block.text.trim() ? (
          <Tap
            label={`Copy ${displayName}'s reply`}
            feedback="none"
            onPress={copy}
            style={{ minHeight: 44, justifyContent: "center", flexDirection: "row", alignItems: "center", gap: space.xs }}
          >
            <Icon name="doc.on.doc" size={13} color={colors.secondary} />
            <T variant="footnote" tone="secondary">
              Copy
            </T>
          </Tap>
        ) : null}
        {(failed || stopped) ? (
          <Tap
            label={`Retry ${displayName}`}
            disabled={busy}
            feedback="none"
            onPress={retry}
            style={{ minHeight: 44, justifyContent: "center", flexDirection: "row", alignItems: "center", gap: space.xs }}
          >
            <Icon name="arrow.clockwise" size={13} color={colors.accent} />
            <T variant="footnote" tone="accent" style={{ fontWeight: "500" }}>
              Retry
            </T>
          </Tap>
        ) : null}
      </View>
    </View>
  );
});
