# Pal avatar and theme PNG decoder

The desktop app embeds `png.wasm` with Bun. Users and packagers do not need
Blood or a separate runtime. The module has no host imports. It handles
the five PNG scanline filters for 8-bit RGB and RGBA images with at least
256 KiB of pixel data. Unfiltered images skip the module entirely.

Each 256 KiB batch includes the previous decoded row. TypeScript samples the
centred square from the batch before the next call reuses its memory. This
avoids keeping a full decoded image alongside the inflated input. All rows
are checked, including rows below the crop. If the module cannot run, the
fallback reconstructs pixels in the inflated buffer and repeats the crop.

Theme imports use the same batches for full-size RGB and RGBA images.
They copy each batch to the output and retry from row zero in TypeScript on
failure. RGBA needs no second pixel buffer.

Rebuild from this directory with Blood 0.0.23 and LLVM 23.1.7
(`wasm-ld` and `llvm-strip` on PATH).

```sh
blood lint
blood build png --release --emit cdylib --target wasm32-unknown-unknown -o png.wasm
llvm-strip png.wasm
git diff --exit-code -- png.wasm
cd ..
bun test ./src/pals/squarePng.test.ts
```

Commit source and binary together. The diff should be empty when rebuilding
unchanged source. The GPUIX suite exercises the checked-in module and compares
its output across batch boundaries with the TypeScript decoder. The Blood
runtime license is in the repository's `THIRD_PARTY_NOTICES.md`.

## Work history pages

The desktop client loads `viewport/viewport.wasm` on the first bounds report from
a long work run. A new page enters the buffer 0.75 screens ahead. A page
that has not reached the viewport can travel three screens back from that
boundary before it unmounts. Once seen, it leaves at three screens.

When a trailing page travels more than three screens away, that work window
switches to a 0.4-screen lead for previously measured pages. New pages keep
the full lead so the client can correct their height estimates before they
enter view. So do measured pages while the scroll moves more than 0.2 screens
a frame, because mounting takes about two frames. On prefetch, seen pages on the opposite side can leave in the
same update beyond the return lead plus GPUIX's 96 px paint guard. Selection,
focus and find overrides stay in React.
The TypeScript fallback uses the same boundaries.

Rebuild from this directory with the tools above.

```sh
cd viewport
blood lint
blood build viewport --release --emit cdylib --target wasm32-unknown-unknown -o viewport.wasm
llvm-strip viewport.wasm
git diff --exit-code -- viewport.wasm
cd ../..
bun test ./src/transcript/WorkWindow.test.tsx
bun scripts/bench-chat-native.ts --sustained
bun scripts/bench-chat-native.ts --long-sweep
```

Compare the two scroll patterns separately. Both send 240 wheel events.
The first reverses every 24 events and the second every 60.
