# Pal avatar PNG decoder

The desktop app embeds `png.wasm` with Bun. Users and packagers do not need
Blood or a separate runtime. The module has no host imports. It handles
the five PNG scanline filters for large 8-bit RGBA images. TypeScript still
handles the PNG container, compression, cropping and fallback decoding.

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
