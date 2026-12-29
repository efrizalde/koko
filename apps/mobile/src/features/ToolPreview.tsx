import { useState } from "react";
import { Linking, View } from "react-native";
import { router } from "expo-router";
import type { ToolPreview as Preview } from "../../../../packages/koko-client/src/toolPreviewTypes";
import { commandOutputWindow, failureParts, fileTree, numberedSource, type FileNode } from "../../../../packages/koko-client/src/toolPreviewDisplay";
import { clipGraphemes } from "../../../../packages/koko-client/src/text";
import { SourceCode } from "../ui/SourceCode";
import { isRasterImagePath } from "../state/readPreview";
import { showToast } from "../ui/Toast";
import { CodeBody } from "../ui/Markdown";
import { Icon, T, Tap } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { openThreadFile } from "./ReadPreview";

const clip = (s: string, max = 500) => clipGraphemes(s, max);
function Disclosure({ title, children, initial = false }: { title: string; children: React.ReactNode; initial?: boolean }) {
  const [open, setOpen] = useState(initial);
  const { colors } = useTheme();
  return (
    <View style={{ minWidth: 0 }}>
      <Tap label={title} expanded={open} onPress={() => setOpen(!open)} feedback="highlight"
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, minHeight: 44, borderRadius: radius.sm }}>
        <T tone="muted">{open ? "▾" : "▸"}</T>
        <T variant="footnote" style={{ flex: 1, fontWeight: "600" }}>{clip(title)}</T>
      </Tap>
      {open && <View style={{ borderLeftWidth: 1, borderColor: colors.line, paddingStart: space.md, paddingBottom: space.sm, gap: space.xs }}>{children}</View>}
    </View>
  );
}
function Folder({ node, depth }: { node: FileNode; depth: number }) {
  if (!node.children.size || depth >= 12)
    return (
      <T variant="code">
        {clip(node.name)}
        {node.directory ? "/" : ""}
      </T>
    );
  return (
    <Disclosure title={node.name} initial={depth === 0 && node.children.size <= 6}>
      <View style={{ gap: space.xs }}>
        {[...node.children.values()].slice(0, 200).map((child, i) => (
          <Folder key={i} node={child} depth={depth + 1} />
        ))}
      </View>
    </Disclosure>
  );
}
function JsonNode({ name, value, depth = 0 }: { name: string; value: unknown; depth?: number }) {
  if (value === null || typeof value !== "object")
    return (
      <T variant="code">
        {name}: {clip(String(value))}
      </T>
    );
  if (depth >= 8) return <T variant="code">{name}: …</T>;
  const entries = Object.entries(value).slice(0, 100);
  return (
    <Disclosure title={`${name} ${Array.isArray(value) ? `[${(value as unknown[]).length}]` : "{…}"}`} initial={depth === 0}>
      <View style={{ gap: space.xs }}>
        {entries.map(([key, child]) => (
          <JsonNode key={key} name={key} value={child} depth={depth + 1} />
        ))}
      </View>
    </Disclosure>
  );
}
export function ToolPreview({ preview, threadId }: { preview: Preview; threadId: string }) {
  const { colors } = useTheme();
  switch (preview.kind) {
    case "records": {
      const open = (id: string) => {
        if (preview.target === "thread") router.push({ pathname: "/thread/[id]", params: { id } });
        if (preview.target === "note") router.push({ pathname: "/note", params: { id } });
        if (preview.target === "task") router.push({ pathname: "/todo-item", params: { id } });
      };
      return (
        <View style={{ gap: space.sm }}>
          {!preview.rows.length && <T>No results</T>}
          {preview.rows.slice(0, 12).map(({ id, label, detail }, i) => (
            <View key={i}>
              {id ? <Tap label={label} onPress={() => open(id)}><T tone="accent">{clip(label)}</T></Tap> : <T>{clip(label)}</T>}
              {!!detail && <T tone="muted">{clip(detail)}</T>}
            </View>
          ))}
          {preview.rows.length > 12 && <T tone="muted">{preview.rows.length - 12} more in full output</T>}
        </View>
      );
    }
    case "read": {
      const image = isRasterImagePath(preview.path);
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          {!image && (
            <Tap
              label={`Open ${preview.path} in file viewer`}
              onPress={() => void openThreadFile(threadId, preview.path, preview.startLine)}
              feedback="highlight"
              style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, borderRadius: radius.sm }}
            >
              <Icon name="doc" size={15} color={colors.muted} />
              <T variant="footnote" tone="accent" numberOfLines={1} style={{ flex: 1 }}>
                Open file
              </T>
              <Icon name="chevron.right" size={12} color={colors.muted} />
            </Tap>
          )}
          {preview.text.trim() ? (
            <SourceCode
              padding={0}
              language={preview.path.split(".").pop()?.toLowerCase() ?? ""}
              text={numberedSource(clip(preview.text, 8192).split("\n").slice(0, 50).join("\n"), preview.startLine)}
            />
          ) : (
            <T variant="footnote" tone="muted">
              {image ? "No text content. Tap the image to view it." : "No text preview. Open the file to view it."}
            </T>
          )}
        </View>
      );
    }
    case "search":
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          {preview.groups.length === 0 && <T variant="footnote" tone="muted">No matches found</T>}
          {preview.groups.slice(0, 100).map((group, i) => (
            <Disclosure key={i} title={group.path} initial={i === 0 && group.matches.length <= 6}>
              {group.matches.slice(0, 100).map((m, j) => (
                <Tap
                  key={j}
                  label={`Open ${group.path} line ${m.line ?? ""}`}
                  onPress={() => void openThreadFile(threadId, group.path, m.line)}
                  feedback="highlight"
                  style={{ paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.sm }}
                >
                  <T variant="code" tone="accent">
                    {m.line ?? ""}: {clip(m.text)}
                  </T>
                </Tap>
              ))}
            </Disclosure>
          ))}
        </View>
      );
    case "list":
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          {preview.entries.length === 0 && <T variant="footnote" tone="muted">No files listed</T>}
          {fileTree(preview.entries).map((node, i) => (
            <Folder key={i} node={node} depth={0} />
          ))}
        </View>
      );
    case "command": {
      const { text, truncated } = commandOutputWindow(preview.text, 12000, 80);
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          {(preview.exitCode != null || preview.durationMs != null) && <T variant="footnote" tone={preview.exitCode ? "negative" : "muted"}>
            {[
              preview.exitCode != null ? `Exit ${preview.exitCode}` : "",
              preview.durationMs != null ? `${preview.durationMs} ms` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </T>}
          {truncated && <T variant="footnote" tone="muted">Earlier output omitted</T>}
          <CodeBody embedded text={text} />
        </View>
      );
    }
    case "tests":
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
            {preview.passed != null && <T variant="footnote" tone="positive">{preview.passed} passed</T>}
            {preview.failed != null && <T variant="footnote" tone={preview.failed ? "negative" : "muted"}>{preview.failed} failed</T>}
            {preview.skipped != null && <T variant="footnote" tone="secondary">{preview.skipped} skipped</T>}
          </View>
          {preview.failures.slice(0, 30).map((failure, i) => {
            const { title, detail } = failureParts(failure, i);
            return detail ? (
              <Disclosure key={i} title={title} initial={i === 0}>
                <CodeBody embedded text={clip(detail, 4000)} />
              </Disclosure>
            ) : <T key={i} tone="negative">{clip(title)}</T>;
          })}
        </View>
      );
    case "gitStatus":
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          {!!preview.branch && <T variant="footnote" tone="secondary">{clip(preview.branch)}</T>}
          <CodeBody embedded
            text={clip(
              preview.files
                .slice(0, 80)
                .map((f) => `${f.status}  ${f.oldPath ? `${f.oldPath} → ` : ""}${f.path}`)
                .join("\n") || "No changes reported",
              8192,
            )}
          />
        </View>
      );
    case "gitLog":
      return preview.commits.length === 0 ? (
        <T variant="footnote" tone="muted">No commits reported</T>
      ) : (
        <CodeBody embedded
          text={clip(
            preview.commits
              .slice(0, 40)
              .map((c) => [c.hash, c.message, c.author, c.date].filter(Boolean).join(" · "))
              .join("\n"),
            8192,
          )}
        />
      );
    case "web":
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          {preview.results.length === 0 && <T variant="footnote" tone="muted">No results found</T>}
          {preview.results.slice(0, 30).map((r, i) => {
            let domain = "";
            try {
              const url = new URL(r.url);
              if (url.protocol === "https:" || url.protocol === "http:") domain = url.hostname;
            } catch {
              /* Display invalid links as plain text. */
            }
            return (
              <View key={i} style={{ gap: space.xs, paddingVertical: space.sm }}>
                {domain ? (
                  <Tap
                    label={`Open ${r.title}`}
                    onPress={() => void Linking.openURL(r.url).catch(() => showToast("Could not open link"))}
                  >
                    <T tone="accent">{clip(r.title || r.url)}</T>
                  </Tap>
                ) : (
                  <T>{clip(r.title || r.url)}</T>
                )}
                {!!domain && (
                  <T variant="footnote" tone="muted">
                    {domain}
                  </T>
                )}
                {!!r.snippet && <T>{clip(r.snippet)}</T>}
              </View>
            );
          })}
        </View>
      );
    case "agent":
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          <T variant="label">{clip(preview.task)}</T>
          <T variant="footnote" tone="secondary">{clip(preview.status)}</T>
          {!!preview.progress && <T>{clip(preview.progress)}</T>}
          {!!preview.result && <CodeBody embedded text={clip(preview.result)} />}
          {!!preview.usage && (
            <T variant="footnote" tone="muted">
              {clip(preview.usage)}
            </T>
          )}
        </View>
      );
    case "error":
      return (
        <View style={{ gap: space.sm, minWidth: 0 }}>
          <T tone="negative">{clip(preview.message)}</T>
          {!!preview.location && <T variant="code">{clip(preview.location)}</T>}
          {!!preview.detail && (
            <Disclosure title="Details">
              <CodeBody embedded text={clip(preview.detail)} />
            </Disclosure>
          )}
        </View>
      );
    case "json":
      return <JsonNode name="value" value={preview.value} />;
    case "text":
      return <CodeBody embedded text={clip(preview.text)} />;
  }
}
