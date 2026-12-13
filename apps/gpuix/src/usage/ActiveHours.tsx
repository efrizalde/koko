import { useMemo, useState } from 'react'

import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { tokens } from '@/lib/format'
import { ink, Label, useTheme } from '../ui.tsx'
import { cellLevel, cellSummary, hourGrid } from './activeHours.ts'
import { column, row } from './controls.tsx'

const HOURS = [0, 6, 12, 18] as const
const dayName = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/**
 * When the work happened: one row per day, one cell per hour, in this machine's time. A cell's fill follows its
 * tokens; an hour whose turns reported no usage is outlined instead of filled, so unknown never reads as little.
 */
export function ActiveHours({ rows, days, now }: { rows: UsageRow[]; days: number; now: number }) {
  const t = useTheme()
  const grid = useMemo(() => hourGrid(rows, days, new Date(now)), [rows, days, now])
  const [active, setActive] = useState<string | null>(null)
  const busiest = grid.busiestHour === null ? null : `Busiest around ${String(grid.busiestHour).padStart(2, '0')}:00`
  const unknown = grid.unknownTurns ? `${grid.unknownTurns.toLocaleString()} ${grid.unknownTurns === 1 ? 'turn' : 'turns'} from an older Koko have no hour` : null
  const cellHeight = days > 7 ? 9 : 16
  return <div testId="usage-hours" style={{ ...column, gap: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}>
      <Label color={t.text} size={14} weight={600}>Active hours</Label>
      <Label color={t.textSecondary} size={12}>{active ?? [busiest, 'Your time'].filter(Boolean).join(' · ')}</Label>
    </div>
    <div style={{ ...column, gap: 2, marginTop: 6 }}>
      {grid.days.map((day, index) => <div key={day.day} style={{ ...row, gap: 2 }}>
        <div style={{ width: 52, flexShrink: 0 }}>{(index === 0 || index === grid.days.length - 1 || (days > 7 ? index % 7 === 0 : true)) && <Label color={t.textSecondary} size={10}>{dayName(day.day)}</Label>}</div>
        {day.cells.map(cell => {
          const level = cellLevel(cell, grid.maxTokens)
          const unknownOnly = cell.turns > 0 && level === 0
          return <div
            key={cell.key}
            testId={`usage-hour-${day.day}-${cell.hour}`}
            onMouseEnter={() => setActive(cellSummary(cell, dayName(day.day), tokens))}
            onMouseLeave={() => setActive(null)}
            style={{
              flexGrow: 1,
              flexBasis: 0,
              minWidth: 0,
              height: cellHeight,
              borderRadius: 2,
              backgroundColor: level > 0 ? ink(t, 0.08 + 0.72 * level) : ink(t, 0.05),
              ...(unknownOnly ? { borderWidth: 1, borderColor: ink(t, 0.45) } : {}),
            }}
          />
        })}
      </div>)}
      <div style={{ ...row, gap: 2 }}>
        <div style={{ width: 52, flexShrink: 0 }} />
        {Array.from({ length: 24 }, (_, hour) => <div key={hour} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>{(HOURS as readonly number[]).includes(hour) && <Label color={t.textSecondary} size={10}>{String(hour).padStart(2, '0')}</Label>}</div>)}
      </div>
    </div>
    {unknown && <Label color={t.textSecondary} size={12}>{unknown}</Label>}
  </div>
}
