import '../src/native/local-build.ts'
import { render } from '@gpuix/react'

// A virtual list of focusable 40 px rows in a 300 px viewport: `focus-reveal-check.ts` focuses rows on and off screen.
const light = process.env.KOKO_APPEARANCE === 'light'
const fg = light ? '#202020' : '#eeeeee'

function Lab() {
  return <div testId="ready" style={{ width: '100%', height: '100%', padding: 20, backgroundColor: light ? '#fafafa' : '#202020' }}>
    <div testId="viewport" style={{ position: 'relative', width: 320, height: 300, borderWidth: 1, borderColor: '#888888' }}>
      <virtual-list testId="list" estimatedItemHeight={40} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}>
        {Array.from({ length: 60 }, (_, i) => <div key={i} testId={`row-${i}`} tabIndex={0}
          style={{ height: 40, paddingLeft: 12, justifyContent: 'center', backgroundColor: i % 2 ? (light ? '#eeeeee' : '#2a2a2a') : 'transparent' }}>
          <text style={{ color: fg }}>{`Row ${i}`}</text>
        </div>)}
      </virtual-list>
    </div>
  </div>
}
render(<Lab />, { title: 'Focus reveal in a virtual list', width: 380, height: 360, focus: false })
