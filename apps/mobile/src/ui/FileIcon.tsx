import { useMemo } from "react";
import { SvgXml } from "react-native-svg";
import {
  fileIconColors,
  fileIconMarks,
  getFileIconName,
} from "../../../../packages/koko-client/src/fileIcons";
import { Icon, type IconName } from "./primitives";
import { useTheme } from "./theme";

// Generic file kinds draw from the app glyph set, one distinct contour
// each. Brand marks keep their own shape and colour in every icon set:
// file identity, not an action, so it never swaps with the set.
const GENERIC_ICON: Record<string, IconName> = {
  "code-brackets": "chevron.left.forwardslash.chevron.right",
  "file-text": "doc.plaintext",
  "page-text": "doc.text",
  "file-chart": "chart.bar",
  "calendar-days": "calendar",
  cmd: "terminal",
  lock: "lock",
  "file-png": "photo",
  "file-jpg": "photo",
  "image-alt-text": "photo",
  "file-pdf": "book",
  "file-zip": "archivebox",
  video: "play.circle",
  audio: "music.note",
  "settings-gear-1": "gearshape",
  database: "cylinder.split.1x2",
  markup: "globe",
  schema: "list.bullet.rectangle",
  key: "key",
  binary: "cpu",
  build: "hammer",
};

/**
 * The file identity mark for a path: a language or tool brand mark when
 * the shared registry knows one, otherwise a generic file glyph. The
 * status letter in change lists stays separate from this mark.
 */
export function FileIcon({
  path,
  size = 18,
  color,
}: {
  path: string;
  size?: number;
  /** Tint for generic glyphs. Brand marks keep their brand colour. */
  color?: string;
}) {
  const { colors } = useTheme();
  const name = getFileIconName(path);
  const mark = fileIconMarks[name];
  const xml = useMemo(() => {
    if (!mark) return null;
    const fill = mark.color ?? colors.ink;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${fill}"><path d="${mark.path}"/></svg>`;
  }, [mark, colors.ink]);
  if (xml) {
    return (
      <SvgXml xml={xml} width={size} height={size} accessible={false} />
    );
  }
  return (
    <Icon
      name={GENERIC_ICON[name] ?? "doc.plaintext"}
      size={size}
      color={color ?? fileIconColors[name] ?? colors.muted}
    />
  );
}
