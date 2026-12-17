// The kit's keyboard focus outline. Most controls sit on a neutral fill, so
// the 2 px accent ring touches the shape (offset 0) and reads against both
// the fill and the surface. A checked switch and a primary button are the
// exception: their fill is the accent itself (solid on the switch, tinted
// on the button), so a touching accent ring merges into the fill and only
// its outer edge shows. Those controls push the same ring 2 px out, and the
// surface showing through the gap separates ring from fill in either theme
// and with a blue accent. Callers put this under `focusVisible`, so pointer
// focus stays silent exactly as before.

/** The `focusVisible` outline for a kit control; `accentFilled` is a checked switch or a primary button. */
export function focusVisibleOutline(focusColor: string, accentFilled: boolean) {
  return { outlineWidth: 2, outlineColor: focusColor, outlineOffset: accentFilled ? 2 : 0 }
}
