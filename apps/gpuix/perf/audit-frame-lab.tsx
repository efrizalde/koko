import '../src/native/local-build.ts'
import { render } from '@gpuix/react'
import { useState } from 'react'
import { MatrixLoader } from '../src/MatrixLoader.tsx'
import { modelChoices } from '../../../packages/koko-client/src/models.ts'

const catalog = Array.from({ length: 2000 }, (_, i) => ({
  id: 'vendor/model-' + i, display_name: (i % 10 ? 'Model ' : 'Modèl ') + i, provider: 'openrouter', default_effort: '',
}))
const queries = ['m', 'mo', 'mod', 'mode', 'model', 'model open']

function Lab() {
  const [n, setN] = useState(0)
  const { models } = modelChoices(catalog, null, n ? queries[(n - 1) % queries.length] : '')
  return <div testId="ready" onKeyDown={() => setN(v => v + 1)} style={{ display: 'flex', width: 500, height: 180, backgroundColor: '#222222' }}>
    {(['orbit', 'pulse', 'scan', 'twinkle'] as const).map(variant =>
      <MatrixLoader key={variant} variant={variant} dot={5} gap={5} alpha={.9} rgb={[240, 240, 240]} />)}
    <text testId={'counter-' + n} style={{ color: '#eeeeee' }}>{String(models.length)}</text>
  </div>
}
render(<Lab />, { title: 'Koko frame sample', width: 520, height: 200, focus: false })
