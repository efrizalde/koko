import { IconButton, type IconButtonProps } from '../kit/IconButton.tsx'
import { Tip } from '../nav/overlay.tsx'

export function MessageAction(props: IconButtonProps) {
  return <Tip label={props.label}><IconButton {...props} /></Tip>
}
