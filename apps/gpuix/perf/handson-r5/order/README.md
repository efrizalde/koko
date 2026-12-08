# Verify startup ordering and scroll after image close

The hands-on round reserved port 4343 and scratch `hr5-order` daemon and configuration folders. Start windows in the background on the verified hidden test display. Take a UI lease before a visual run.

The startup test restores a 3,000-turn conversation in a dataset with 20 projects and 300 threads. The paired harness requested five cold and five warm launches per variant, holding the daemon and addon fixed. The before case substituted four application modules from `e1ffabf63` before starting the clock.

The second case watches the logical scroll anchor after a large image closes and row geometry changes. Check the anchor and neighboring rows before comparing any timings. Record what was already warm and keep the image evidence separate from the startup clock.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Reproduce</summary>

```sh
python3 perf/handson-r5/order/build.py
KOKO_COLDSTART_QUIET_LANE=hr5-order bun perf/coldstart/quiet.ts python3 perf/handson-r5/order/paired.py
bun native/ui-lease.ts hr5-order-images bun perf/handson-r5/order/lightbox.ts after
bun native/ui-lease.ts hr5-order-frames bun perf/handson-r5/order/startup-frames.ts after
bun native/ui-lease.ts hr5-order-desktop node perf/handson-r5/order/desktop.mjs
```

</details>
