// A block that holds the place of content on its first load, breathing like the phone's `LoadingPlaceholder`
// (`apps/mobile/src/ui/MagicLoading.tsx`). A native paint loop: no React commit or layout per frame. It holds still while
// hidden and under Reduce Motion.
import type { StyleDesc } from '@gpuix/react'
import { NATIVE_PAINT_ANIMATIONS } from '../MatrixLoader.tsx'
import { useLoopRunning } from '../native/loop-visibility.ts'
import { ink, REDUCED_MOTION, useTheme } from '../ui.tsx'

export interface SkeletonProps {
  width?: number | `${number}%`
  height?: number
  /** Corner radius (pass `height / 2` for a full round). */
  radius?: number
  /** Hold it still (tests). */
  still?: boolean
  testId?: string
  style?: StyleDesc
}

export function Skeleton({ width = '100%', height = 16, radius = 6, still = false, testId, style }: SkeletonProps) {
  const t = useTheme()
  const loop = useLoopRunning(!still && !REDUCED_MOTION)
  return <div ref={loop.ref} testId={testId} {...(NATIVE_PAINT_ANIMATIONS && loop.running ? { paintAnimation: { kind: 'breathe', cycleMs: 1700 } } : {})} style={{ width, height, flexShrink: 0, borderRadius: radius, backgroundColor: ink(t, 0.1), ...style }} />
}
