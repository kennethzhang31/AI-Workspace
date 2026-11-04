// Stageshow kit (MIT, Benji Taylor): the parts the AI Workspace stages use.
// Trimmed from the skill's full barrel; see LICENSE beside this file.

// The stage: the canvas, the script, the cursor, measuring and playback
export { Stage } from './stage'
export type { StageProps, Play } from './stage'
export type { Act, Script } from './act'
export type { Point, Rect, Target } from './measure'
export type { CursorKind, CursorStyle } from './cursor'

// Frames
export { Window, Bar, Text } from './window'
export type { WindowProps, BarProps, TextProps } from './window'

// Motion
export { Collapse } from './motion/Collapse'
export { Count } from './motion/Count'
export { Stream } from './motion/Stream'
export { States } from './motion/States'
export { Swap } from './motion/Swap'

// Small parts
export { Avatar } from './parts/Avatar'
export type { AvatarProps } from './parts/Avatar'
export { Icon } from './parts/Icon'
export type { IconName } from './parts/Icon'
export { Row } from './parts/Row'
export type { RowProps } from './parts/Row'
