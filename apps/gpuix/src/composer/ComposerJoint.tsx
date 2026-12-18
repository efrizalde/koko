const joint = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><path fill="currentColor" d="M0 0H14V14A14 14 0 0 0 0 0Z"/></svg>'

type Edge = { size: number; border: string }

// The footer splits the editor's bottom edge at the model tab, even when the tab resizes.
export function EditorTop({ size, border }: Edge) {
  return <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: size, pointerEvents: 'none',
    borderColor: border, borderTopWidth: 1, borderLeftWidth: 1, borderRightWidth: 1, borderTopLeftRadius: size, borderTopRightRadius: size }} />
}

export function EditorBottom({ size, border }: Edge) {
  const radius = size - 0.5
  const corner = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><path fill="none" stroke="currentColor" d="M.5 0A${radius} ${radius} 0 0 0 ${size} ${radius}"/></svg>`
  return <>
    <svg source={corner} style={{ position: 'absolute', top: -size, left: 0, width: size, height: size, color: border, pointerEvents: 'none' }} />
    <div style={{ position: 'absolute', top: -1, left: size, right: 0, height: 1, backgroundColor: border, pointerEvents: 'none' }} />
  </>
}

export function ComposerJoint({ size, fill, border }: Edge & { fill: string }) {
  // Extend the stroke one pixel into each surface to meet the editor and tab edges.
  const extent = size + 1
  const radius = size + 0.5
  const outline = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${extent} ${extent}"><path fill="none" stroke="currentColor" d="M0 .5A${radius} ${radius} 0 0 1 ${radius} ${extent}"/></svg>`
  return <>
    <svg source={joint} style={{ position: 'absolute', top: 0, left: -size, width: size, height: size, color: fill, pointerEvents: 'none' }} />
    <svg source={outline} style={{ position: 'absolute', top: -1, left: -size, width: extent, height: extent, color: border, pointerEvents: 'none' }} />
    <div style={{ position: 'absolute', top: -size, right: 0, height: size * 2, width: 1, backgroundColor: border, pointerEvents: 'none' }} />
    <div style={{ position: 'absolute', top: size, left: 0, right: 0, bottom: 0, borderColor: border,
      borderLeftWidth: 1, borderRightWidth: 1, borderBottomWidth: 1, borderBottomLeftRadius: size, borderBottomRightRadius: size, pointerEvents: 'none' }} />
  </>
}
