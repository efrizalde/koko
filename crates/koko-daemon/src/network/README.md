# Peer identity, private routing, and forwarded ports

An authenticated peer WebSocket carries signed membership, policy, and short-lived grants. When both ends support `ports.direct.v1` and have a Tailscale route, Koko can move the forwarding data separately onto TCP. The [user-facing connection guide](../../../../GUIDE.md#connect-to-another-machine-over-tailscale) describes how to set up a machine.

## Protect keys and prepare recovery

Native key storage uses Keychain on macOS, Secret Service on Linux, and user-scoped DPAPI on Windows. On a Unix host without a store, choose `KOKO_HEADLESS=1` or `KOKO_KEY_STORAGE=plaintext` before key creation. The explicit fallback keeps owner-only files. Returning to the native store migrates file-backed keys without changing identity.

Back up the protected entries with the database, `network/machine.key`, `network/data.key`, and any `settings.json.pre-secrets`. Reference files alone cannot restore a missing secret-store entry. Unlock the store as the same user before restarting. If the entry is missing, restore the matching entry. Headless mode cannot recover an existing opaque reference.

## Follow a port from one loopback to another

1. The client binds an IPv4 loopback address. Without a specified port it tries the destination number and higher ports as needed. Zero requests an ephemeral local port. Use the returned `local_port` in the browser.
2. The serving daemon authorizes the destination with `peer.ports.prepare`. On the direct path, it binds an ephemeral Tailscale-only listener and gives that caller a random 256-bit token. The client uses the peer’s recorded tailnet address.
3. The direct socket authenticates before carrying traffic. The serving daemon verifies the peer, live membership, session/grant, and current `machine:ports` scope. It can dial only a permitted server loopback port and rejects daemon API ports.
4. Forwarded data uses bidirectional copying with bounded connections and normal stream half-close behavior. Policy revocation, departure, shutdown, or idle expiry closes the relevant listeners and sockets. Release remains scoped to the caller’s forward ID.

Proxy requests connect to the destination once and do not need a page probe. Peers without the newer capability, unavailable direct routes, and incompatible hosts use `peer.ports.open/data/close` over the established WebSocket. The fallback preserves its authorization and framing. It can report a remote refusal when the first real connection arrives.

## Compare transports on an isolated fixture

Create scratch daemons and a local web workload. The benchmark maps a fake tailnet to loopback and creates both direct TCP and an old-version fallback. The page loads 300 modules at 2 KiB each. It records the median of twelve cache-disabled navigations per route, rotating order after warmup, and thirty HMR samples at 100 ms spacing. Report whether Vite transforms were warm and whether process startup was outside the sample.

Across actual hosts, use a candidate built elsewhere if the serving host has limited disk. Compare an otherwise identical old daemon or independent SSH route, without changing the destination workload. Record RTT, direct/DERP route, CPU, cache boundary, tool and browser versions, medians, and tail behavior. Loopback results do not predict a real tailnet.

Short HTTP/1.1 pages can be dominated by request round trips, because browsers limit concurrent connections per origin. Keep that separate from stream bandwidth and backpressure measurements on slow links. Record authorization, EOF, cancellation, fairness, and stalled connection behavior when changing window or relay flow control. Preserve evidence before removing the scratch servers.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Reproduce the local benchmark</summary>

```sh
node scripts/bench-port-forward.mjs /tmp/koko-port-benchmark
pnpm --dir /tmp/koko-port-benchmark --store-dir /tmp/koko-port-benchmark/.store install --ignore-scripts
node /tmp/koko-port-benchmark/server.mjs
```

</details>

<details>
<summary>Reproduce the local benchmark</summary>

```sh
CARGO_TARGET_DIR="$PWD/target" CARGO_INCREMENTAL=0 \
KOKO_PORT_BENCHMARK_ROOT=/tmp/koko-port-benchmark \
cargo test -p koko-daemon port_forward_benchmark_fixture -- --ignored --nocapture
```

</details>

<details>
<summary>Reproduce the local benchmark</summary>

```sh
ego-browser nodejs -e "await (await import('file://$PWD/scripts/bench-port-forward-browser.mjs')).benchmark('/tmp/koko-port-benchmark')"
```

</details>

<details>
<summary>Measure across machines</summary>

```sh
koko --data-dir /absolute/client-scratch --json ports forward instabox 58173
```

</details>
