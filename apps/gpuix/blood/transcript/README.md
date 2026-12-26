# Transcript scans

Bun embeds `transcript.wasm` as a file. Only the desktop app uses it.
The module reads UTF-16 code units and has no host imports. It computes
the same FNV-1a row keys as JavaScript and locates an ASCII match without
creating a lowercased copy or an array of matches. Search returns the last
match if the requested occurrence is missing, -1 for no match and -2 for
Unicode handling in TypeScript.

The JS caller limits queries to 32 units and scratch memory to 512 KiB.
It clears the buffer after each call. Short inputs, larger inputs and a
failed load or trap use the TypeScript implementation.

Rebuild from this directory with Blood 0.0.23 and LLVM 23.1.7 on PATH.
Packagers and users only need the checked-in file.

```sh
blood lint
blood build transcript --release --emit cdylib --target wasm32-unknown-unknown -o transcript.wasm
llvm-strip transcript.wasm
git diff --exit-code -- transcript.wasm
cd ../..
bun test ./src/transcript/markdown.test.ts ./src/find/find.test.ts
```

Commit the source and module together. The runtime license appears in
`THIRD_PARTY_NOTICES.md`.
