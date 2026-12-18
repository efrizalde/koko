import { IconButton, type IconButtonProps } from '../kit/IconButton.tsx'
import { Tip } from '../nav/overlay.tsx'

export function MessageAction({ tipLabel, ...props }: IconButtonProps & { tipLabel?: string }) {
  return <Tip label={tipLabel ?? props.label} side="top" size={24}><IconButton {...props} /></Tip>
}
