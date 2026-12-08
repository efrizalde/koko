import '../src/native/local-build.ts'
import { render } from '@gpuix/react'
import { useState } from 'react'

// The floating composer over the transcript: a painted card (no pointerEvents, like Composer.tsx's) over a virtual list of
// Markdown replies whose words are all links. Even rows are single-run text, odd rows an inline flow (inline code splits
// them into pieces), so both of the native link hit tests sit under the card. `occluded-link-check.ts` drives it.
const light = process.env.KOKO_APPEARANCE === 'light'
const fg = light ? '#202020' : '#eeeeee'
const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau'

function Lab() {
  const [clicked, setClicked] = useState<string[]>([])
  const [card, setCard] = useState(0)
  const rows = Array.from({ length: 40 }, (_, i) => i % 2 === 0
    ? `[${words}](https://example.com/row-${i})`
    : `\`row${i}\` [${words}](https://example.com/row-${i})`)
  return <div testId="ready" style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', backgroundColor: light ? '#fafafa' : '#202020' }}>
    <text testId="clicked" style={{ color: fg, height: 20 }}>{clicked.length ? clicked.join(' ') : 'none'}</text>
    <text testId="card-clicks" style={{ color: fg, height: 20 }}>{`card ${card}`}</text>
    <div testId="viewport" style={{ position: 'relative', flexGrow: 1, minHeight: 0 }}>
      <virtual-list testId="list" estimatedItemHeight={48} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}>
        {rows.map((source, i) => <div key={i} testId={`row-${i}`} style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}>
          <markdown source={source} onLinkClick={e => { if (e.value) setClicked(list => [...list, e.value!.replace('https://example.com/', '')]) }} style={{ color: fg }} />
        </div>)}
      </virtual-list>
      <div testId="card" onClick={() => setCard(n => n + 1)} style={{ position: 'absolute', left: 16, right: 16, bottom: 16, height: 140, borderRadius: 16, padding: 12, backgroundColor: light ? '#e6e6e6' : '#333333' }}>
        <text style={{ color: fg }}>Composer</text>
      </div>
    </div>
  </div>
}
render(<Lab />, { title: 'Links under a painted card', width: 520, height: 480, focus: false })
