// Animated icons: bespoke transform-only micro-motion per action, in the
// spirit of the AnimateIcons Huge set (MIT) but ported to GPUIX paintTransform:
// no React render, layout or SVG repaint per frame, one icon moves at a time
// (hover / focus / active state), nothing loops, and Reduce Motion rests.
// One action owns one glyph and one distinct pose across sidebar, nav,
// composer and transcript: the same action keeps its identity everywhere,
// and no two different actions share a pose (iconMotion.test.ts enforces it).
import type { PaintTransformProps, PaintTransformValue } from '@gpuix/native/host'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { REDUCED_MOTION } from '../platform/reducedMotion.ts'
import { DURATION, EASE } from './tokens.ts'

export type IconMotion = 'folderAdd' | 'filter' | 'newThread' | 'bell' | 'archive' | 'dismiss' |
  'edit' | 'remove' | 'bolt' | 'spark' | 'search' | 'resume' | 'notifications' | 'mentionJump' |
  'dismissMentions' | 'dismissAll' | 'addRepository' | 'addGroup' | 'coordinator' |
  'markAllRead' | 'pin' | 'settle' | 'reopen' | 'projectsView' | 'activityView' | 'tagFilter' |
  'rename' | 'repositories' | 'moveUp' | 'moveDown' | 'provision' | 'removeProject' | 'tags' |
  'markUnread' | 'copyReference' | 'exportThread' | 'handoff' | 'forkMachine' |
  'continueMachine' | 'splitRight' | 'splitDown' | 'removeWorktree' | 'branchInfo' |
  'openParent' | 'stop' | 'snooze' | 'snoozeCustom' | 'wake' | 'home' | 'notes' | 'tasks' |
  'schedules' | 'pulls' | 'usage' | 'settings' | 'toggleSidebar' | 'toggleDock' | 'back' |
  'forward' | 'threadActions' | 'zoomIn' | 'zoomOut' | 'actualSize' | 'commands' |
  'reloadAgents' | 'agentSettings' | 'about' | 'refreshContext' | 'closePane' | 'recap' |
  'findInThread' | 'forkThread' | 'refreshSessions' | 'appMenu' | 'add' | 'attachFiles' |
  'addFolder' | 'stashPrompt' | 'stashList' | 'closeStash' | 'deleteStash' | 'send' |
  'stopGeneration' | 'resetDefaults' | 'copyPreview' | 'removeTask' | 'branchPicker' |
  'checkoutPicker' | 'folderPicker' | 'repoPicker' | 'envFile' | 'addProvider' |
  'permissionPicker' | 'interactionPicker' | 'machinePicker' | 'modelPicker' | 'copyMessage' |
  'saveNote' | 'editFromHere' | 'regenerate' | 'forkHere' | 'quote' | 'newChatSelection' |
  'sideChat' | 'discardedToggle' | 'exitFullscreen' | 'openDiagram' | 'copyImage' |
  'diagramSource' | 'copySource' | 'fullscreen' | 'pinMessage' | 'openBrowser' |
  'insertTerminal' | 'runTerminal' | 'shareImage' | 'prevPage' | 'nextPage' | 'openPicture' |
  'openTab' | 'reloadVisual' | 'visualMore' | 'closeVisual' | 'wrapLines' | 'copyOutput' |
  'expandOutput' | 'revealFile' | 'openFileExternal' | 'showExplorer' | 'openDiff' |
  'copyTable' | 'scrollBottom' | 'undoEdited' | 'rotationEdit' | 'memberAlert' |
  'fileActions' | 'openChangesTab' | 'copyCode' | 'machineFilter' | 'signIn'

/** The hover pose per action: transform fields only, never layout or paint. */
export const ICON_POSES: Record<IconMotion, PaintTransformValue> = {
  folderAdd: { scale: 1.08, translateY: -1 },
  filter: { rotate: -8, scale: 1.06 },
  newThread: { rotate: 90, scale: 1.08 },
  bell: { rotate: 14 },
  archive: { scale: 0.94, translateY: 1.5 },
  dismiss: { rotate: 90, scale: 1.05 },
  edit: { rotate: -10, translateX: 1 },
  remove: { scale: 0.88 },
  bolt: { rotate: -6, scale: 1.14 },
  spark: { rotate: 12, scale: 1.16 },
  search: { rotate: 10, scale: 1.09, translateX: 0.5 },
  resume: { rotate: -24, scale: 1.07 },
  notifications: { rotate: -14, scale: 1.05 },
  mentionJump: { rotate: 7, scale: 1.06, translateX: 1.5 },
  dismissMentions: { rotate: 16, scale: 0.96, translateY: 0.5 },
  dismissAll: { rotate: -18, scale: 0.93, translateY: 1 },
  addRepository: { rotate: -5, scale: 1.06, translateY: -1.5 },
  addGroup: { rotate: 5, scale: 1.1, translateY: -0.5 },
  coordinator: { rotate: -4, scale: 1.11 },
  markAllRead: { rotate: 6, scale: 1.12, translateY: -0.5 },
  pin: { rotate: -12, scale: 1.05, translateY: 1 },
  settle: { rotate: 4, scale: 0.97, translateY: 1.2 },
  reopen: { rotate: -9, scale: 1.04, translateX: -1.5 },
  projectsView: { rotate: 3, scale: 1.07, translateX: -0.5 },
  activityView: { rotate: -7, scale: 1.09, translateY: -1 },
  tagFilter: { rotate: 13, scale: 1.04, translateX: 0.5 },
  rename: { rotate: -13, scale: 1.05, translateX: 0.5 },
  repositories: { rotate: -3, scale: 1.05, translateY: 0.5 },
  moveUp: { scale: 1.06, translateY: -2 },
  moveDown: { scale: 1.06, translateY: 2 },
  provision: { rotate: 4, scale: 1.09, translateY: -1.2 },
  removeProject: { rotate: -6, scale: 0.9, translateY: 1.8 },
  tags: { rotate: -15, scale: 1.08, translateY: -0.5 },
  markUnread: { rotate: 9, scale: 1.1 },
  copyReference: { rotate: 3, scale: 1.05, translateX: 1, translateY: -1 },
  exportThread: { rotate: -4, scale: 1.07, translateY: 1.6 },
  handoff: { scale: 1.05, translateX: 2 },
  forkMachine: { rotate: 8, scale: 1.06, translateX: 1.4, translateY: -1 },
  continueMachine: { rotate: -5, scale: 1.08, translateX: 1.8 },
  splitRight: { rotate: 2, scale: 1.09, translateX: 1.2 },
  splitDown: { rotate: -2, scale: 1.09, translateY: 1.2 },
  removeWorktree: { rotate: 11, scale: 0.92, translateY: 0.8 },
  branchInfo: { rotate: -6, scale: 1.1, translateX: -0.5 },
  openParent: { rotate: 6, scale: 1.05, translateX: -2 },
  stop: { rotate: 8, scale: 0.9 },
  snooze: { rotate: -16, scale: 1.03, translateY: 0.6 },
  snoozeCustom: { rotate: 20, scale: 1.04, translateX: -0.6 },
  wake: { rotate: 17, scale: 1.09, translateY: -1 },
  home: { rotate: 2, scale: 1.07, translateY: -1.4 },
  notes: { rotate: -7, scale: 1.08, translateY: -0.6 },
  tasks: { rotate: 5, scale: 1.06, translateX: 0.6 },
  schedules: { rotate: 26, scale: 1.05 },
  pulls: { rotate: -8, scale: 1.06, translateY: -1.6 },
  usage: { rotate: 3, scale: 1.13, translateY: -0.4 },
  settings: { rotate: 32, scale: 1.06 },
  toggleSidebar: { rotate: -3, scale: 1.07, translateX: -1.2 },
  toggleDock: { rotate: 3, scale: 1.07, translateX: 1.2 },
  back: { scale: 1.08, translateX: -2 },
  forward: { rotate: 1, scale: 1.08, translateX: 2 },
  threadActions: { rotate: -3, scale: 1.15 },
  zoomIn: { rotate: 6, scale: 1.18 },
  zoomOut: { rotate: -6, scale: 0.86 },
  actualSize: { rotate: 45, scale: 1.02 },
  commands: { rotate: -11, scale: 1.1 },
  reloadAgents: { rotate: 38, scale: 1.05 },
  agentSettings: { rotate: -28, scale: 1.07 },
  about: { rotate: 10, scale: 1.12, translateY: -0.8 },
  refreshContext: { rotate: -38, scale: 1.04 },
  closePane: { rotate: 90, scale: 0.94 },
  recap: { rotate: -20, scale: 1.08, translateX: 0.4 },
  findInThread: { rotate: -11, scale: 1.11, translateY: 0.4 },
  forkThread: { rotate: 9, scale: 1.12, translateY: -0.7 },
  refreshSessions: { rotate: 52, scale: 1.03 },
  appMenu: { rotate: -9, scale: 1.06, translateY: -0.9 },
  add: { rotate: 90, scale: 1.12 },
  attachFiles: { rotate: -18, scale: 1.09, translateY: -0.5 },
  addFolder: { rotate: 6, scale: 1.07, translateY: -1.1 },
  stashPrompt: { rotate: 5, scale: 0.95, translateY: 1.4 },
  stashList: { rotate: -6, scale: 1.1, translateY: -0.8 },
  closeStash: { rotate: 90, scale: 0.97 },
  deleteStash: { rotate: 7, scale: 0.91, translateY: 1.7 },
  send: { scale: 1.1, translateY: -2 },
  stopGeneration: { rotate: -8, scale: 0.89 },
  resetDefaults: { rotate: -52, scale: 1.05 },
  copyPreview: { rotate: -3, scale: 1.08, translateX: 0.8, translateY: -0.8 },
  removeTask: { rotate: 12, scale: 0.87 },
  branchPicker: { rotate: 7, scale: 1.09, translateX: 0.7 },
  checkoutPicker: { rotate: 4, scale: 1.08, translateX: -1.1 },
  folderPicker: { rotate: -4, scale: 1.05, translateY: -0.9 },
  repoPicker: { rotate: 11, scale: 1.08, translateY: 0.3 },
  envFile: { rotate: -9, scale: 1.06, translateX: -0.7 },
  addProvider: { rotate: 90, scale: 1.09, translateY: -0.6 },
  permissionPicker: { rotate: -14, scale: 1.09 },
  interactionPicker: { rotate: 15, scale: 1.07, translateX: 0.3 },
  machinePicker: { rotate: 8, scale: 1.06, translateY: -1.3 },
  modelPicker: { rotate: -5, scale: 1.1, translateY: -0.3 },
  copyMessage: { scale: 1.06, translateX: 1.1, translateY: -1.1 },
  saveNote: { rotate: -5, scale: 1.07, translateY: 1.1 },
  editFromHere: { rotate: -12, scale: 1.04, translateX: 1.2 },
  regenerate: { rotate: -64, scale: 1.06 },
  forkHere: { rotate: 12, scale: 1.1, translateX: 0.8 },
  quote: { rotate: -7, scale: 1.12, translateY: -0.6 },
  newChatSelection: { rotate: 14, scale: 1.09, translateX: 0.6 },
  sideChat: { rotate: -9, scale: 1.07, translateX: 1.6 },
  discardedToggle: { rotate: 6, scale: 1.12, translateY: 0.6 },
  exitFullscreen: { rotate: -10, scale: 0.92 },
  openDiagram: { rotate: 8, scale: 1.13, translateY: -0.5 },
  copyImage: { rotate: 4, scale: 1.09, translateX: 0.9, translateY: -0.9 },
  diagramSource: { rotate: -13, scale: 1.08, translateX: -0.4 },
  copySource: { rotate: -6, scale: 1.04, translateX: 1.3, translateY: -0.7 },
  fullscreen: { rotate: -4, scale: 1.17 },
  pinMessage: { rotate: 12, scale: 1.04, translateY: 1.3 },
  openBrowser: { scale: 1.07, translateX: 1.5, translateY: -1.5 },
  insertTerminal: { rotate: -7, scale: 1.06, translateX: -1.4 },
  runTerminal: { rotate: 5, scale: 1.09, translateX: 1.7 },
  shareImage: { rotate: 6, scale: 1.08, translateY: -1.7 },
  prevPage: { rotate: -4, scale: 1.05, translateX: -1.9 },
  nextPage: { rotate: 4, scale: 1.05, translateX: 1.9 },
  openPicture: { rotate: -8, scale: 1.14, translateY: -0.4 },
  openTab: { scale: 1.1, translateX: 1.4, translateY: -1.4 },
  reloadVisual: { rotate: 64, scale: 1.04 },
  visualMore: { rotate: 4, scale: 1.16 },
  closeVisual: { rotate: 90, scale: 1.0, translateY: 0.5 },
  wrapLines: { rotate: 6, scale: 1.1, translateX: -0.8 },
  copyOutput: { rotate: 7, scale: 1.07, translateX: 1, translateY: -1.2 },
  expandOutput: { rotate: 10, scale: 1.15 },
  revealFile: { rotate: -10, scale: 1.09, translateY: -1 },
  openFileExternal: { rotate: -3, scale: 1.05, translateX: 1.6, translateY: -1.2 },
  showExplorer: { rotate: 13, scale: 1.11 },
  openDiff: { rotate: -17, scale: 1.08, translateX: 0.5 },
  copyTable: { rotate: -8, scale: 1.1, translateX: 0.7, translateY: -1.3 },
  scrollBottom: { scale: 1.09, translateY: 2 },
  undoEdited: { rotate: -30, scale: 1.07, translateX: -0.8 },
  rotationEdit: { rotate: -14, scale: 1.06, translateX: 0.9 },
  memberAlert: { rotate: 16, scale: 1.13 },
  fileActions: { rotate: -4, scale: 1.14, translateY: 0.4 },
  openChangesTab: { rotate: 8, scale: 1.08, translateX: 1.3 },
  copyCode: { rotate: -5, scale: 1.11, translateX: 0.6 },
  machineFilter: { rotate: -6, scale: 1.12, translateY: -0.6 },
  signIn: { rotate: 6, scale: 1.13, translateX: 0.8 },
}

const REST: PaintTransformValue = { rotate: 0, scale: 1, translateX: 0, translateY: 0 }

/**
 * The glyph's paintTransform while its button is hovered/focused/active.
 * Undefined at rest under Reduce Motion or the stock addon, so the glyph
 * simply sits still; the button's own press squash still applies outside.
 */
export function iconMotionTransform(motion: IconMotion | undefined, lit: boolean): PaintTransformProps | undefined {
  if (!motion || !PATCHED_NATIVE || REDUCED_MOTION) return undefined
  return {
    initial: false,
    animate: lit ? ICON_POSES[motion] : REST,
    transition: { duration: DURATION.quick, ease: [...EASE.out] },
    ...(motion === 'bell' || motion === 'notifications' || motion === 'wake' ? { origin: [0.5, 0] as [number, number] } : {}),
  }
}
