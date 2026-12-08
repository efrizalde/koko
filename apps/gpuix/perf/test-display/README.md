# Put screenshot windows off the working screen

Automated GPUIX runs using `GPUIX_BACKGROUND=1` can place their windows on a fully composited virtual Mac display. It is 1440 × 900 at 2×, refreshes at 60 Hz, and sits off the main screen’s bottom-left corner. The virtual screen uses private `CGVirtualDisplay` APIs.

The helper writes the display ID to `/tmp/koko-gpuix-test-display`. The native `automation_display.rs` hook and app `src/shell/window.ts` use that ID to choose the display and move the hidden window by origin. Setting the frame from a string can cause AppKit to snap it back to the main screen. With no marker, the normal built-in display is the fallback. Set `KOKO_TEST_DISPLAY=any` to restore GPUI’s default placement.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Hidden test display</summary>

```sh
clang -fobjc-arc -framework Foundation -framework CoreGraphics perf/test-display/main.m -o /tmp/koko-test-display
/tmp/koko-test-display &      # writes its display id to /tmp/koko-gpuix-test-display
kill %1                         # removes the display and the marker
```

</details>
