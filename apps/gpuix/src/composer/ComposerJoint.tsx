const joint = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><path fill="currentColor" d="M0 0H14V14A14 14 0 0 0 0 0Z"/></svg>'
const outline = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><path fill="none" stroke="currentColor" d="M0 0A14 14 0 0 1 14 14"/></svg>'

export function ComposerJoint({ size, fill, border }: { size: number; fill: string; border: string }) {
  // Position the curve outside the tab's one-pixel left border.
  return <div style={{ position: 'absolute', top: 0, left: -size - 1, width: size, height: size, pointerEvents: 'none' }}>
    <svg source={joint} style={{ width: size, height: size, color: fill }} />
    <svg source={outline} style={{ position: 'absolute', top: 0, left: 0, width: size, height: size, color: border }} />
  </div>
}
