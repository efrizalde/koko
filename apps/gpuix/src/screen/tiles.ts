// The picture as a grid of native images, one per tile, so a change on the other screen redraws only its own tiles.
// Bytes go straight to the images and never through React; the grid keeps the latest of each for images mounted later.
import type { ScreenPicture } from '../../../../packages/koko-client/src/types.ts'

/** `SCREEN_TILE` of the protocol: tiles sit on this grid from the top left. */
export const TILE = 192

export interface Cell { key: string; left: number; top: number; width: number; height: number }

/** The grid of a picture shown at `width` by `height`. Edges land on whole device pixels, so no line shows between tiles. */
export function cells(picture: { width: number; height: number }, shown: { width: number; height: number }, density: number): Cell[] {
  const x = edges(picture.width, shown.width, density), y = edges(picture.height, shown.height, density)
  const grid: Cell[] = []
  for (let row = 0; row + 1 < y.length; row++) {
    for (let column = 0; column + 1 < x.length; column++) {
      grid.push({ key: `${column * TILE},${row * TILE}`, left: x[column]!, top: y[row]!, width: x[column + 1]! - x[column]!, height: y[row + 1]! - y[row]! })
    }
  }
  return grid
}

function edges(pixels: number, shown: number, density: number): number[] {
  const at: number[] = []
  for (let edge = 0; edge < pixels; edge += TILE) at.push(edge)
  at.push(pixels)
  return at.map((edge) => Math.round(edge / pixels * shown * density) / density)
}

type Draw = (elementId: number, bytes: Buffer) => void

export class TileBoard {
  private bytes = new Map<string, Buffer>()
  private images = new Map<string, number>()
  private size = ''
  private draw: Draw
  constructor(draw: Draw) { this.draw = draw }

  show(picture: ScreenPicture) {
    const size = `${picture.display}:${picture.width}x${picture.height}`
    // Tiles of another size or display belong to a grid that is about to go.
    if (picture.whole || size !== this.size) this.bytes.clear()
    this.size = size
    for (const tile of picture.tiles) {
      const key = `${tile.x},${tile.y}`, bytes = Buffer.from(tile.data, 'base64')
      this.bytes.set(key, bytes)
      const image = this.images.get(key)
      if (image !== undefined) this.put(image, bytes)
    }
  }

  /** The image for a tile appeared; the answer is for when it goes. */
  mount(key: string, elementId: number): () => void {
    this.images.set(key, elementId)
    const bytes = this.bytes.get(key)
    if (bytes) this.put(elementId, bytes)
    return () => { if (this.images.get(key) === elementId) this.images.delete(key) }
  }

  private put(elementId: number, bytes: Buffer) {
    // A tile that arrived broken leaves the last one: the next change or the sharp picture replaces it.
    try { this.draw(elementId, bytes) } catch {}
  }
}
