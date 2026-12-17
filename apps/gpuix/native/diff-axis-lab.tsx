import '../src/native/local-build.ts'
import { render } from '@gpuix/react'
import { UnifiedDiff } from '../src/dock/UnifiedDiff.tsx'
import { THEMES } from '../src/theme.ts'
import { PR_SCROLL_LAYOUT } from '../src/pulls/scroll-layout.ts'

const n = Number(process.env.DIFF_ROWS ?? 30)
const patch = `diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,${n} +1,${n} @@\n${(' ' + 'abcdef '.repeat(n === 3 ? 1 : 40) + '\n').repeat(n)}`
render(<virtual-list {...PR_SCROLL_LAYOUT} testId="list" style={{ width: 500, height: 500 }}>
  <div style={{ display: 'flex', flexDirection: 'column' }}>
    <UnifiedDiff viewportWidth={500} t={THEMES.dark} path={String(n)} patch={patch} palette="default" pickLine={() => {}} />
  </div>
  <div style={{ height: 600 }} />
</virtual-list>, { title: 'Diff wheel axes', width: 500, height: 500, focus: false })
