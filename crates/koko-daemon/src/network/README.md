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

## Why round trips dominate a forwarded preview

Bandwidth is rarely the first problem. A dev server page can be hundreds of small modules, and over plain HTTP/1.1 a browser opens at most six connections to one origin and sends one request at a time on each. Every group of six modules therefore waits for a round trip to the other machine, even when each module is tiny and the link has spare capacity. The fast path below attacks that serialization first: ready sockets remove the connection round trip, one multiplexed HTTP/2 connection removes the six-at-a-time limit, compression shrinks the bytes that do cross, and the cache avoids re-asking for responses the viewing machine already holds. These live in `ports/` beside this file: `direct.rs`, `fast.rs`, `http.rs`, `cache.rs`, `load.rs`, and `hop.rs`. Keep this text tied to those modules and their named constants when either changes.

Only a target that supports `ports.direct.v2` gets the fast path. The plain listener still sniffs the first bytes of each browser connection (`http.rs`): an HTTP/1.x request is parsed and carried as described here, while anything else, a server-first protocol, a target without ready sockets, and the WebSocket transport fallback all stay byte-for-byte TCP. A WebSocket upgrade such as hot reload always gets its own raw socket to the target, and server-sent events are ordinary streaming responses.

## Ready sockets

With `ports.direct.v1` the target connects to the dev server before it answers, so each browser connection costs two round trips before its first byte. Version 2 answers as soon as the caller is authorized and then waits for a one-byte mode: `R` for raw bytes, `H` for the forward's HTTP/2 connection, and `P` for a throughput probe. The viewing machine keeps `WARM_SOCKETS` (4) such authorized sockets ready per forward, so a browser connection usually starts with no round trip at all, and the pool refills behind each socket taken.

Refresh is bounded on both ends. The caller discards a ready socket older than `WARM_KEEP` (45 seconds) and one that has already closed, well before the target stops waiting for its mode byte at `WARM_WAIT` (60 seconds). Sockets are kept ready only while the forward has been used within `WARM_WHILE_ACTIVE` (10 minutes); after that the pool empties instead of holding authorized sockets open for an idle forward. Replacing a route, for example after a new session or a member route falling back, drops the old route's ready sockets.

A ready socket is authorized before it waits, not when it is used: the per-forward token is checked on every connection, together with who the connection comes from. A source address verified once is remembered for `VERIFIED_FOR` (10 minutes), but that never skips the token check.

## Fast mode: HTTP/2 over a pinned local certificate

Fast mode serves the same forward at `https://localhost:<https_port>` for Koko's own web views (`fast.rs`). The web view speaks HTTP/2 to this listener, every request travels over one HTTP/2 connection to the target, and the target sends them on to the dev server over pooled HTTP/1.1 connections. A cold load then costs about one round trip per level of the page's import graph instead of one per six modules. Requests on the Fast listener are counted, compressed, and cached exactly as on the plain listener.

The desktop turns Fast mode on when the forward's measured round trip is above `FAST_RTT_MS` (40 ms in `apps/gpuix/src/preview/fast.ts`), unless the user made a choice for that server by hand; a hand-made choice always wins. It needs a web view, a plain-HTTP dev server, and a target with ready sockets; otherwise the page stays on the plain address. The plain `http://localhost` address remains the one shown, copied, and opened in an external browser.

That address change is the known risk. The HTTPS listener is a different origin from the plain one, so cookies and site storage do not carry over, an OAuth redirect registered for the plain origin will not match, and a page that hard-codes an `http://localhost` API address can hit mixed-content blocking from the HTTPS page. Plain HTTP stays one click away in the address bar for pages that break this way. The dev server still sees the `Host` the browser used, and `x-forwarded-proto` carries the scheme the page was viewed over.

Browsers speak HTTP/2 only over TLS, so the listener presents a certificate generated once per install and kept in `network/preview-tls/` in the data directory (`tls.rs`): self-signed for `localhost`, `127.0.0.1`, and `::1`, valid for `VALID_DAYS` (365 days) and replaced `RENEW_BEFORE_DAYS` (30 days) before it expires, with the key file owner-only (`0600`) on Unix. It is not a CA certificate and no system trust store ever learns about it. Only Koko's web views accept it, and only for a `localhost` or `127.0.0.1` HTTPS origin: on macOS by the SHA-256 fingerprint of the certificate for that exact origin, on Windows by its PEM for that exact origin remembered per host in the document's own InPrivate profile, and on Linux by its PEM for that host across every web view of the process, because that web view offers no narrower exception. Every other client rejects the certificate, and every other TLS error still fails. Widening any of those scopes would let this per-install key vouch for origins it was never meant to.

## Compression

Dev servers send modules uncompressed because loopback bytes are free; across machines they are the slow part. On the parsed-HTTP path the target gzips responses itself (`direct.rs`), at the fastest level and flushed per chunk so streamed responses keep streaming. The browser decompresses as it would from any server.

Compression is deliberately narrow. It applies only when the request lists `gzip` in `Accept-Encoding` with a quality above zero, never for `HEAD`, and only to a whole `200` body of a text-like type (`text/*`, JavaScript, JSON, XML, WebAssembly, SVG, or a web app manifest). It never applies to an already-encoded body, a `206` or any `Content-Range` response (those describe the uncompressed bytes), a response with `Cache-Control: no-transform`, a body whose known length is under 512 bytes, or an event stream. A gzipped response drops its `Content-Length`, gains `Content-Encoding: gzip` and `Vary: accept-encoding`, and a strong `ETag` is weakened because the bytes changed; when the viewing machine caches the forward, the dev server's original tag travels beside it so revalidation can send exactly what the dev server issued.

## The viewing-side cache

When the target supports `ports.cache.v1`, the viewing machine keeps responses the forward already carried (`cache.rs`), keyed by host, path, and the request headers the response varies on. The request's `Cookie` is always part of the key, an absent one included, so a response kept for one session, or for none, is never answered to another. The cache lives in memory and ends with the forward.

Only whole `200` answers to plain `GET` requests with an `ETag` or `Last-Modified` validator are kept. Never cached: a response with `Set-Cookie`, `Cache-Control: private` or `no-store`, `Vary: *`, a range response, a request with an `Authorization` header, or an event stream. Bounds are `MAX_ENTRY` (32 MiB for one response as it travelled), `MAX_FORWARD` (96 MiB per forward), and `MAX_TOTAL` (256 MiB across all forwards), least recently used first out.

A kept response is answered locally without asking the target only in two cases: this page load's revalidation batch confirmed it within `BATCH_FRESH` (120 seconds) and the request is a subresource the page loads (a script, style, image, font, or worker, never a `fetch` or XHR), or the response's own `max-age` still covers it and neither side asked for a checked answer. `no-cache`, `max-age=0`, and `must-revalidate` responses are revalidated every time outside a batch, and anything else is revalidated on its own, where a `304` costs a round trip but no body.

Revalidation is batched per page load. A navigation sends one batch request over the forward's HTTP/2 connection covering every kept response of that host, up to `MAX_BATCH` (2000); the target checks each validator against its dev server over loopback in parallel and streams back fresh, changed with its new compressed body, or gone, quick answers first. A request of the page waits only for its own record, not the whole answer. Changed bodies in one batch answer are budgeted to what the link carries, so a large change set falls back to ordinary fetching for the rest instead of stalling the page.

Invalidation is coarse on purpose. A hot-reload message on the forward's WebSockets makes everything stale at once, and any request other than `GET`, `HEAD`, `OPTIONS`, or `TRACE` makes everything of its host stale, because a dev server's API write usually changes more than the one URL it touched. Stale here means revalidated before use, not silently served and not necessarily evicted.

## Load progress on a slow link

The viewing side counts each parsed response's bytes as they arrive (`load.rs`), so a slow page looks slow instead of broken. A load starts with each navigation, or with the first request after `QUIET` (1.5 seconds) with none open, and ends when none has been open for `QUIET`. Bytes answered from the cache are counted separately from bytes received over the network.

Progress shows only while it is genuinely slow. The forward carries a load only while one of its counted requests has been open at least `SLOW_REQUEST` (2 seconds), and clients are told about it only after `ANNOUNCE_AFTER` (2 seconds) when it also looks slow: a rate under `SLOW_RATE` (500,000 bytes per second), more than `LONG_LOAD` (10 seconds) of estimated time left, or more than that elapsed with no estimate. Updates go out at most every `ANNOUNCE_EVERY` (3 seconds), plus once more when the load stops showing so the notice goes away. A fast page, and one that merely polls quickly, shows nothing.

The estimate is the previous complete load's total of received plus cached bytes, kept when a load settles. It is a guess about this page from the last one, not a promise: the first load has no estimate, and a page that changed size will finish early or run past it. The rate is measured over a recent window, so a stall shows as a falling rate rather than a frozen average. What is not part of a page load is left out so it neither keeps a load open nor shows as one: a request open `STALLED` (5 seconds) with no bytes for as long (a long poll or idle stream), a request open `TRICKLE_AFTER` (20 seconds) averaging under `TRICKLE_RATE` (512 bytes per second), and requests still open from the previous page after a navigation.

## Routing a forward through another member

The direct path between two machines can be far slower than a path through a third member of the same network, and the tailnet keeps a direct path once it has one, so Koko measures and chooses itself (`hop.rs`, `ports.route.v1`). Measuring happens in the background when a load looks slow or after a load ends, so probes never compete with a fast page, and the forward keeps working on the direct route meanwhile. The direct route is probed first (mode `P`, at most `PROBE_LIMIT`, 2 MiB, read for about `PROBE_TIME`, 2.5 seconds); at `GOOD_ENOUGH` (1,000,000 bytes per second) or faster it is kept and no member is asked. Otherwise up to `MAX_CANDIDATES` (3) members are measured, each twice, one route at a time so they do not share the link. A member is used only when every round shows at least `GAIN` (2.0) times the direct speed and at least `MIN_RATE` (64 KiB per second); among those, the one whose slowest round is fastest wins. Candidates are unpaused members with a session open now that support `ports.route.v1`, and the target must support it too; older members are never asked. The choice is kept per target for `BOOK_FOR` (15 minutes), so the next forward to that machine takes the route at once without measuring again. New connections and the forward's next HTTP/2 connection take the new route; open connections finish where they are.

Trust is scoped per route, not shared with the forward. The member binds a listener for one forward of the viewing machine and a random token, checks the token and that the connection comes from the viewing machine's node, resolves the target's forward listener from membership rather than from anything the viewer sends, and needs `machine:relay` from the viewer's grants and policy, as for any relay. The target separately issues a token that works only for that route through that member: the forward's own token never passes through the member. The target checks the route token on every connection, along with the viewing machine's ports permission and the member's standing: the member must be a current, unpaused member with a session that may use the target's ports itself. Dropping the member, or it losing any of that, ends every connection let in through it, ready sockets included.

The member sees the route token as it passes, so the token alone does not prove who answers. After it, the viewing machine sends a fresh nonce and the target answers with an Ed25519 signature from its membership key over the nonce, the forward, its listener port, and the three machine ids. The viewer verifies that against the target's key in membership before sending a byte of the page, so the member cannot answer in the target's place or replay an old answer. The residual trust is real and should not be papered over: the member still carries the bytes, which are not encrypted beyond WireGuard on each leg, so after the proof it could read or change them. That is why routes are chosen only among the user's own members already granted `machine:relay`. Pinning TLS to the target would close that too, at the cost of a TLS layer on every relayed socket; it is not done today.

A member route that stops answering falls back to the direct route, whose ready sockets were kept warm all along, and that member is not chosen again for a few minutes before routes are measured again. Nothing about the page changes when the route does: authorization, the destination loopback port, and the refusal of daemon API ports are the target's checks on every connection, whichever member carried it.

## Compare transports on an isolated fixture

Create scratch daemons and a local web workload. The benchmark maps a fake tailnet to loopback and creates both direct TCP and an old-version fallback. The page loads 300 modules at 2 KiB each. It records the median of twelve cache-disabled navigations per route, rotating order after warmup, and thirty HMR samples at 100 ms spacing. Report whether Vite transforms were warm and whether process startup was outside the sample. Any timings recorded from this fixture describe the revision, machines, and link they were measured on; treat them as revision-specific evidence for that change, not as a standing property of the transport, and re-measure before quoting them for a later one.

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
