# Project memory rules

The rules behind the project memory experiment: what in a chat is worth
remembering, what a new memory replaces, how a search ranks, and the short index
a session starts with. The daemon embeds `project-memory.wasm` and runs it with `wasmi`
([`project_memory/wasm.rs`](../../src/project_memory/wasm.rs)), so users and
packagers don't need Blood. The module has no imports: it can't open a
file, read a clock or reach the network.

Most of it is third-party code under the MIT license ([`LICENSE`](LICENSE)), with
Koko's changes. Its source and commit are in
[`THIRD_PARTY_NOTICES.md`](../../../../THIRD_PARTY_NOTICES.md).

## What is here

| Folder | Holds |
| :--- | :--- |
| `memory/`, `capture/`, `search/` | The original packages of the same name. |
| `mcp/` | Its text for search results and one memory in full, without the MCP server. |
| `koko/` | The one entry point (`koko_memory_rules`: JSON in, JSON out) and the original's session index, adapted. |

The original's store, hooks, command line, sync and meaning model are not here. Koko keeps
the rows in SQLite itself, and learns from its own turn events, so no file of an
agent changes.

## What Koko changed

- `capture/distill/indonesian.blood`: corrections, decisions and small talk in Indonesian, with
  hooks in the rules that ask it; Indonesian words in `memory/replacement/` and stop
  words in `search/text/`.
- `capture/distill/preferences/` and `decisions/one_off.blood`: "never mind", "always the same
  error" and "don't change the color" are not kept as rules (`capture/tests/everyday_tests.blood`).
- `capture/payload/observe.blood`: a step as the daemon knows it, instead of a hook's payload.
- `capture/distill/command_segments.blood`: `timeout 300 pnpm test` and `time pnpm test`
  count as `pnpm test`, so a fix is found under any of them.
- `capture/tests/benchmark_tests.blood` is left out: it needs a data set that isn't here.
- Fake keys in `capture/tests` are put together from parts, so secret scanners pass over them.

## Rebuild

With Blood 0.0.23 and LLVM (`wasm-ld` and `llvm-strip` on `PATH`), from this folder:

```sh
blood test --all-reaching
BLOOD_CPU=-mno-simd128 blood build koko.rules --release --opt z --emit cdylib --target wasm32-unknown-unknown -o project-memory.wasm
llvm-strip project-memory.wasm
```

Commit source and binary together. `wasmi` runs without SIMD, hence `BLOOD_CPU`.
