/**
 * How far a finger must travel sideways before a row's swipe actions claim
 * the gesture (ReanimatedSwipeable's drag offsets).
 *
 * Android's scroll view only intercepts a touch once vertical travel passes
 * its touch slop (about 8pt), so the library default of 10pt lets a mostly
 * vertical scroll with slight sideways drift reach the swipe boundary first
 * and steal the gesture from the list. Requiring 16pt on Android means the
 * sideways travel must be roughly twice the vertical travel before the swipe
 * can win, so vertical movement takes the gesture early while a deliberate
 * horizontal swipe still activates well before the 37pt open threshold.
 * Other platforms keep the library default and their current feel.
 */
export function swipeDragOffsets(platform: string): {
  fromLeft: number;
  fromRight: number;
} {
  const offset = platform === "android" ? 16 : 10;
  return { fromLeft: offset, fromRight: -offset };
}
