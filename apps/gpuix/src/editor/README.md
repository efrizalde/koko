# Edit formatted documents in place

Notes, quick capture, panel notes, and task descriptions use one native rich editor. It keeps the desktop reading style while you edit. Document state is represented structurally during input and serialized back to Markdown. Untouched blocks preserve their source.

| Layer | Entry |
| :--- | :--- |
| React host, caret following, slash items | `RichEditor.tsx`, `slash.ts`, and `icons.ts` |
| Selection tools and links | `FormatBar.tsx` |
| Format boundary | `markdown.ts` and its round-trip tests |
| Upload and image lookup | `images.ts`, scoped to the note’s daemon |
| Native document and editor | `rich_doc.rs` and `rich_editor.rs` in the pinned GPUIX fork |

Supply an epoch for remote replacement or reload. Normal keystrokes send Markdown through a 120 ms coalescing window and flush on blur and unmount. Choose page or compact layout. Pass a scrolling ancestor for caret following, an optional image endpoint to enable image insertion, and the link handler for navigation. A remote edit replacing the document must advance the epoch.

## Editor state and command contracts

The document is a flat block list. Nesting comes from depth, quote, and continuation attributes. The typed blocks cover paragraphs, headings, ordered and unordered items, tasks, code, rules, images, and a raw source fallback for constructs such as tables and definitions. Inline runs carry marks and links, or atoms for task references and images. The serializer remembers source spans, preserves bytes between unchanged neighbors, and respects original CRLF. A changed block follows the desktop Markdown style while preserving a matching prefix where possible.

| Operation | Input and effect |
| :--- | :--- |
| `getDoc`, `getState`, `getSelection` | Read block JSON, editor state, or anchor/head/composition in UTF-16 offsets. |
| `select` and `focus` | Use block/offset positions and optional start/end caret placement. |
| `mark`, `toggle`, `turnInto` | Set inline emphasis or convert list, quote, and code blocks. Turn into first clears the previous block shape. |
| `slash`, `link`, `selectLink` | Replace the slash query as one history item, apply/remove a URL, or select the surrounding link. |
| `insertImage`, `insertTaskRef`, `insertText` | Insert structured content. Programmatic text may opt in to input rules. |
| `undo`, `redo`, `toggleTask` | Apply an edit-history action or toggle the selected task block. |
| `layout`, `stats`, `ime` | Inspect calculated geometry, shape counts, and the input-method route for checks. |

The native element receives source JSON, document epoch, editor theme, read-only state, placeholder text, task maps, and status glyphs. It emits edit/state messages and separate key, focus, blur, drop, and link events. Deliver decoded images by source ID through `setRichEditorImage`; empty bytes produce the unavailable state.

## Preserve the desktop editing behavior

Entering after a heading starts a paragraph. An empty list entry exits the list. Tab shifts list depth, and Backspace can unwrap or join a block. Markdown input rules apply immediately, with Backspace restoring the typed syntax. Continuous typing merges within a 500 ms history window. Formatting, paste, and completed IME compositions have their own undo steps, up to 200 retained steps.

Copy writes plain text and a structured block fragment. Ordinary editor paste can restore formatting, while the plain-text shortcut drops it. Dropped or pasted images go through the upload path. Double and triple clicks select a word or block, and the editor preserves selection through structural edits. While the input method owns marked text, Return commits the composition.

Test paragraph and heading conversion, lists and checklist state, quote and code blocks, task references, image loading, slash item order, selection commands, undo/redo, paste, and IME. The native element owns shaping, paint, text selection, and key handling. Size variation within one line uses the Zed fork’s per-run font scale. Run pure Markdown tests separately from the native behavior lab and typing measurements.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Using it</summary>

```tsx
const editor = useRef<RichEditorHandle>(null)
<RichEditor
  ref={editor}
  value={markdown}            // shown when `epoch` changes
  epoch={snapshot.epoch}      // bump to replace the text (remote edit, reload); typing never needs it
  onChange={md => session.edit({ body: md })}   // throttled 120 ms, flushed on blur and unmount
  variant="page"              // or "compact" (14px, 1.55, selection format bar)
  size={15} lineHeight={24} color={ink(t, 0.86)}  // optional overrides (task description)
  images={{ endpoint: () => rpc(noteId).endpoint }}  // null keeps the editor text-only (no Image item)
  scroller={scrollRef}        // scrolling ancestor that keeps the caret in view
  onOpenLink={openLink}       // ⌘-click on a link, click on a task chip
  onBackspaceAtStart={() => focusTitle()}
  onState={setState}          // formatting state for a toolbar (see EditorState)
  interceptKeys={['escape']} onKeyDown={e => { if (e.key === 'escape') { e.preventDefault(); done() } }}
/>
```

</details>

<details>
<summary>Verification</summary>

```sh
bun test src/editor                  # Markdown round trip and edit locality
bun src/editor/check.ts              # four modes, real key/mouse input against the lab
bun src/editor/perf.ts               # typing latency in a 2,000-word note, idle frames
bun scripts/visual-pair.ts editor9-note editor9-note-slash … --theme both
```

</details>
