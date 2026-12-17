// Standalone native verification of word-level diff changes (#302): the
// same patch in the unified and side-by-side layouts, with the toggle
// off (`WORD_DIFF=off`, the before) and on (the after). No daemon, no
// production data. Run through @gpuix/react/automation with
// GPUIX_BACKGROUND=1 (`word-diff.verify.ts`).
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { Label, ThemeProvider, useTheme } from '../ui.tsx'
import { SplitDiff } from './SplitDiff.tsx'
import { UnifiedDiff } from './UnifiedDiff.tsx'

const PATCH = `diff --git a/src/greeting.ts b/src/greeting.ts
--- a/src/greeting.ts
+++ b/src/greeting.ts
@@ -1,6 +1,6 @@
 // Greeting factory
-export const greeting = "Hello";
+export const greeting = "Welcome back";
 export function greet(name: string) {
-  return greeting + name;
+  return greeting + ", " + name + "!";
 }
-export const retries = 2;
+export const retries = 5;
`

function Lab() {
  const t = useTheme()
  const wordDiff = process.env.WORD_DIFF !== 'off'
  return (
    <div testId="word-diff-ready" style={{ width: '100%', height: '100%', padding: 24, display: 'flex', flexDirection: 'column', gap: 16, backgroundColor: t.surface }}>
      <Label color={t.text} size={14} weight={600}>{wordDiff ? 'Word-level changes on' : 'Word-level changes off'}</Label>
      <Label color={t.textSecondary} size={12}>Unified</Label>
      <div style={{ borderWidth: 1, borderColor: t.border, borderRadius: 6, overflow: 'hidden' }}>
        <UnifiedDiff viewportWidth={860} t={t} path="src/greeting.ts" patch={PATCH} palette="default" wordDiff={wordDiff} pickLine={() => {}} />
      </div>
      <Label color={t.textSecondary} size={12}>Side by side</Label>
      <div style={{ borderWidth: 1, borderColor: t.border, borderRadius: 6, overflow: 'hidden' }}>
        <SplitDiff patch={PATCH} palette="default" wordDiff={wordDiff} />
      </div>
    </div>
  )
}

render(<ThemeProvider><Lab /></ThemeProvider>, { title: 'Word diff', width: 920, height: 760, focus: false })
