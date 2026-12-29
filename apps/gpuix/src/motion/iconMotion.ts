// Animated icons: bespoke transform-only micro-motion per action, in the
// spirit of the AnimateIcons Huge set (MIT) but ported to GPUIX paintTransform:
// no React render, layout or SVG repaint per frame, one icon moves at a time
// (hover / focus state), nothing loops except loaders, and Reduce Motion
// rests. Every action maps to one of 17 crisp semantic motion archetypes
// matched to its glyph shape (so asymmetric bubbles, folders, and menus never
// tip sideways, while "Use animation" remains lively across every button).
// A control without a pinned named pose derives a clean verb-family pose
// from its action label, so silence never means static.
import type { PaintTransformProps, PaintTransformValue } from '@gpuix/native/host'
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { REDUCED_MOTION } from '../platform/reducedMotion.ts'
import { DURATION, EASE } from './tokens.ts'

const KEY = 'motion.iconAnimation'
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setIconAnimation(enabled: boolean) {
  writePref(KEY, enabled)
  for (const listener of listeners) listener()
}

// Keep the saved choice independent of the system's Reduce Motion override.
export function useIconAnimation() {
  return useSyncExternalStore(subscribe, () => readPref<unknown>(KEY, true) !== false)
}

// Subscribe once per control, including controls that render several glyphs.
export function useIconMotion() {
  return useIconAnimation() ? iconMotionTransform : undefined
}

export type IconMotion =
  'folderAdd' | 'filter' | 'newThread' | 'bell' | 'archive' | 'dismiss' |
  'edit' | 'remove' | 'bolt' | 'spark' | 'backgroundTask' | 'stopTask' |
  'agentsToggle' | 'diffDisplay' | 'addPanel' | 'collapsePanel' | 'fileActions' | 'findPrev' |
  'findNext' | 'closeFind' | 'toggleReplace' | 'quoteFile' | 'commentFile' | 'removeItem' | 'addItem' |
  'removeProperty' | 'addProperty' | 'refreshLinks' | 'rebuildMap' | 'showOutline' | 'collapseHeadings' |
  'expandHeadings' | 'hideOutline' | 'newNote' | 'openNotes' | 'newTask' | 'lineage' |
  'panelLineage' | 'panelSwarm' | 'panelSideChat' | 'panelProject' | 'panelMap' | 'panelActivity' | 'panelChanges' |
  'panelReview' | 'panelLinks' | 'panelDevices' | 'panelAgentBrowser' | 'panelArtifacts' | 'panelExplorer' | 'panelNotes' |
  'panelTasks' | 'panelBrowser' | 'panelTerminal' | 'bold' | 'italic' | 'strike' |
  'codeInline' | 'addLink' | 'linkBack' | 'checklist' | 'bulletList' | 'codeBlock' |
  'quoteBlock' | 'addImage' | 'outlineToggle' | 'settingsGeneral' | 'settingsAppearance' | 'settingsNotifications' |
  'settingsKeyboard' | 'settingsAgents' | 'settingsAccounts' | 'settingsIntegrations' | 'settingsTools' | 'settingsSkills' |
  'settingsPlugins' | 'settingsProjects' | 'settingsComputer' | 'settingsBrowser' | 'settingsMachines' | 'settingsDevices' | 'settingsRemote' | 'settingsBackground' |
  'settingsStorage' | 'settingsAbout' | 'settingsBack' | 'addAccount' | 'machineMenu' | 'agentMenu' |
  'deleteComputerNote' | 'renameMachine' | 'checkTailscale' | 'getTailscale' | 'addConnector' | 'refreshIntegrations' |
  'addAgent' | 'backPulls' | 'openBrowser' | 'menuPull' | 'refreshPulls' | 'runWorkflow' |
  'refreshActions' | 'repoFilter' | 'backRuns' | 'openJob' | 'menuRun' | 'treeView' |
  'listView' | 'wrapLines' | 'openFileForge' | 'renameTitle' | 'copyCommit' | 'backIssues' |
  'menuIssue' | 'openGithub' | 'startThread' | 'refreshIssues' | 'menuPrRow' | 'projectFilter' |
  'reviewPull' | 'cancelRun' | 'openLiveLog' | 'sendAgent' | 'addressFeedback' | 'verdictPrimary' |
  'filterLabels' | 'filterAssignee' | 'batchTasks' | 'openDownstream' | 'removeFromRun' | 'hideTasksDock' |
  'prevTask' | 'nextTask' | 'menuTask' | 'clearSelection' | 'deleteTasks' | 'addCriterion' |
  'linkNote' | 'addTask' | 'addProjectTasks' | 'displayTasks' | 'taskListView' | 'taskBoardView' |
  'pinNote' | 'shareNote' | 'menuNote' | 'displayNotes' | 'filterProjectNotes' |
  'previewBack' | 'previewForward' | 'previewBrowser' | 'pickElement' | 'devicePreview' | 'floatPreview' |
  'menuPreview' | 'zoomOut' | 'zoomIn' | 'zoomReset' | 'reloadPreview' | 'stopLoading' |
  'closePortForward' | 'dismissNotice' | 'removeRecent' | 'bookmarkPage' | 'hideDeviceBar' | 'returnTab' | 'closePreview' |
  'recordPreview' | 'dismissRecording' | 'installMachine' | 'accessMachine' | 'retryMachine' | 'search' | 'revealCurrent' |
  'resume' | 'notifications' | 'mentionJump' | 'dismissMentions' | 'dismissAll' | 'addRepository' | 'cloneRepository' |
  'keyboardShortcuts' | 'openFullDiff' | 'prevHunk' | 'nextHunk' |
  'addGroup' | 'coordinator' | 'markAllRead' | 'pin' | 'settle' | 'reopen' |
  'projectsView' | 'activityView' | 'tagFilter' | 'rename' | 'repositories' | 'moveUp' |
  'moveDown' | 'provision' | 'removeProject' | 'tags' | 'markUnread' | 'copyReference' |
  'exportThread' | 'handoff' | 'migrateThread' | 'neverSettle' | 'forkMachine' | 'continueMachine' | 'splitRight' | 'splitDown' |
  'removeWorktree' | 'mergeBranch' | 'branchInfo' | 'openParent' | 'stop' | 'snooze' | 'snoozeCustom' |
  'wake' | 'home' | 'notes' | 'tasks' | 'schedules' | 'pulls' |
  'usage' | 'settings' | 'toggleSidebar' | 'toggleDock' | 'back' | 'forward' |
  'threadActions' | 'actualSize' | 'commands' | 'reloadAgents' | 'agentSettings' | 'about' |
  'refreshContext' | 'threadGoal' | 'closePane' | 'recap' | 'findInThread' | 'forkThread' | 'refreshSessions' |
  'appMenu' | 'add' | 'attachFiles' | 'addFolder' | 'stashPrompt' | 'stashList' |
  'closeStash' | 'deleteStash' | 'send' | 'stopGeneration' | 'resetDefaults' | 'copyPreview' |
  'removeTask' | 'branchPicker' | 'checkoutPicker' | 'folderPicker' | 'repoPicker' | 'envFile' |
  'addProvider' | 'permissionPicker' | 'interactionPicker' | 'machinePicker' | 'modelPicker' | 'copyMessage' |
  'saveNote' | 'editFromHere' | 'regenerate' | 'forkHere' | 'quote' | 'newChatSelection' |
  'sideChat' | 'discardedToggle' | 'exitFullscreen' | 'openDiagram' | 'copyImage' | 'diagramSource' |
  'copySource' | 'fullscreen' | 'pinMessage' | 'insertTerminal' | 'runTerminal' | 'shareImage' |
  'prevPage' | 'nextPage' | 'openPicture' | 'openTab' | 'reloadVisual' | 'visualMore' |
  'closeVisual' | 'copyOutput' | 'expandOutput' | 'revealFile' | 'openFileExternal' | 'showExplorer' |
  'openDiff' | 'copyTable' | 'scrollBottom' | 'undoEdited' | 'rotationEdit' | 'memberAlert' |
  'openChangesTab' | 'copyCode' | 'copyFile' | 'machineFilter' | 'signIn' | 'parentFolder' | 'homeFolder' | 'browseFolders' | 'foldersPicker' | 'mainFolder'

/** Shared, physics-matched micro-motion archetypes: every action stays visibly alive. */
const ARCHETYPES = {
  pop: { scale: 1.12 },
  zoomPop: { scale: 1.16 },
  press: { scale: 0.9 },
  lift: { translateY: -1.5, scale: 1.06 },
  sink: { translateY: 1.5, scale: 0.96 },
  nudgeLeft: { translateX: -2, scale: 1.04 },
  nudgeRight: { translateX: 2, scale: 1.04 },
  nudgeUp: { translateY: -2, scale: 1.05 },
  nudgeDown: { translateY: 2, scale: 1.05 },
  nudgeDiag: { translateX: 1.5, translateY: -1.5, scale: 1.06 },
  plusTurn: { rotate: 90, scale: 1.12 },
  xTurn: { rotate: 90, scale: 1.04 },
  spinCW: { rotate: 180, scale: 1.05 },
  spinCCW: { rotate: -180, scale: 1.05 },
  gearTurn: { rotate: 45, scale: 1.08 },
  bellSwing: { rotate: 14, scale: 1.04 },
  gentleRock: { rotate: -8, scale: 1.06 },
} as const satisfies Record<string, PaintTransformValue>

const BELL_ORIGIN_MOTIONS = new Set<IconMotion>([
  'bell', 'notifications', 'wake', 'memberAlert', 'settingsNotifications',
])

/** The hover pose per action: transform fields only, never layout or paint. */
export const ICON_POSES: Record<IconMotion, PaintTransformValue> = {
  folderAdd: ARCHETYPES.lift,
  filter: ARCHETYPES.gentleRock,
  newThread: ARCHETYPES.lift,
  bell: ARCHETYPES.bellSwing,
  archive: ARCHETYPES.sink,
  dismiss: ARCHETYPES.xTurn,
  edit: ARCHETYPES.gentleRock,
  remove: ARCHETYPES.press,
  bolt: ARCHETYPES.zoomPop,
  spark: ARCHETYPES.zoomPop,
  backgroundTask: ARCHETYPES.lift,
  stopTask: ARCHETYPES.press,
  agentsToggle: ARCHETYPES.nudgeDown,
  diffDisplay: ARCHETYPES.pop,
  addPanel: ARCHETYPES.plusTurn,
  collapsePanel: ARCHETYPES.nudgeLeft,
  fileActions: ARCHETYPES.pop,
  findPrev: ARCHETYPES.nudgeUp,
  findNext: ARCHETYPES.nudgeDown,
  closeFind: ARCHETYPES.xTurn,
  toggleReplace: ARCHETYPES.pop,
  quoteFile: ARCHETYPES.lift,
  commentFile: ARCHETYPES.lift,
  removeItem: ARCHETYPES.press,
  addItem: ARCHETYPES.plusTurn,
  removeProperty: ARCHETYPES.gentleRock,
  addProperty: ARCHETYPES.pop,
  refreshLinks: ARCHETYPES.spinCW,
  rebuildMap: ARCHETYPES.spinCW,
  showOutline: ARCHETYPES.nudgeLeft,
  collapseHeadings: ARCHETYPES.nudgeDown,
  expandHeadings: ARCHETYPES.nudgeUp,
  hideOutline: ARCHETYPES.nudgeRight,
  newNote: ARCHETYPES.lift,
  openNotes: ARCHETYPES.nudgeDiag,
  newTask: ARCHETYPES.lift,
  lineage: ARCHETYPES.pop,
  panelLineage: ARCHETYPES.pop,
  panelSwarm: ARCHETYPES.pop,
  panelSideChat: ARCHETYPES.pop,
  panelProject: ARCHETYPES.pop,
  panelMap: ARCHETYPES.pop,
  panelActivity: ARCHETYPES.pop,
  panelChanges: ARCHETYPES.pop,
  panelReview: ARCHETYPES.pop,
  panelLinks: ARCHETYPES.pop,
  panelDevices: ARCHETYPES.pop,
  panelAgentBrowser: ARCHETYPES.pop,
  panelArtifacts: ARCHETYPES.lift,
  panelExplorer: ARCHETYPES.pop,
  panelNotes: ARCHETYPES.lift,
  panelTasks: ARCHETYPES.pop,
  panelBrowser: ARCHETYPES.pop,
  panelTerminal: ARCHETYPES.pop,
  bold: ARCHETYPES.pop,
  italic: ARCHETYPES.pop,
  strike: ARCHETYPES.nudgeRight,
  codeInline: ARCHETYPES.pop,
  addLink: ARCHETYPES.lift,
  linkBack: ARCHETYPES.nudgeLeft,
  checklist: ARCHETYPES.pop,
  bulletList: ARCHETYPES.pop,
  codeBlock: ARCHETYPES.pop,
  quoteBlock: ARCHETYPES.pop,
  addImage: ARCHETYPES.lift,
  outlineToggle: ARCHETYPES.pop,
  settingsGeneral: ARCHETYPES.gearTurn,
  settingsAppearance: ARCHETYPES.pop,
  settingsNotifications: ARCHETYPES.bellSwing,
  settingsKeyboard: ARCHETYPES.pop,
  settingsAgents: ARCHETYPES.pop,
  settingsAccounts: ARCHETYPES.pop,
  settingsIntegrations: ARCHETYPES.pop,
  settingsTools: ARCHETYPES.gentleRock,
  settingsSkills: ARCHETYPES.pop,
  settingsPlugins: ARCHETYPES.pop,
  settingsProjects: ARCHETYPES.lift,
  settingsComputer: ARCHETYPES.pop,
  settingsBrowser: ARCHETYPES.pop,
  settingsMachines: ARCHETYPES.pop,
  settingsDevices: ARCHETYPES.pop,
  settingsRemote: ARCHETYPES.pop,
  settingsBackground: ARCHETYPES.pop,
  settingsStorage: ARCHETYPES.pop,
  settingsAbout: ARCHETYPES.pop,
  settingsBack: ARCHETYPES.nudgeLeft,
  addAccount: ARCHETYPES.lift,
  machineMenu: ARCHETYPES.pop,
  agentMenu: ARCHETYPES.pop,
  deleteComputerNote: ARCHETYPES.gentleRock,
  renameMachine: ARCHETYPES.gentleRock,
  checkTailscale: ARCHETYPES.lift,
  getTailscale: ARCHETYPES.sink,
  addConnector: ARCHETYPES.pop,
  refreshIntegrations: ARCHETYPES.spinCW,
  addAgent: ARCHETYPES.lift,
  backPulls: ARCHETYPES.nudgeLeft,
  openBrowser: ARCHETYPES.nudgeDiag,
  menuPull: ARCHETYPES.pop,
  refreshPulls: ARCHETYPES.spinCW,
  runWorkflow: ARCHETYPES.nudgeRight,
  refreshActions: ARCHETYPES.spinCW,
  repoFilter: ARCHETYPES.gentleRock,
  backRuns: ARCHETYPES.nudgeLeft,
  openJob: ARCHETYPES.nudgeDiag,
  menuRun: ARCHETYPES.pop,
  treeView: ARCHETYPES.pop,
  listView: ARCHETYPES.pop,
  wrapLines: ARCHETYPES.pop,
  openFileForge: ARCHETYPES.nudgeDiag,
  renameTitle: ARCHETYPES.gentleRock,
  copyCommit: ARCHETYPES.nudgeDiag,
  backIssues: ARCHETYPES.nudgeLeft,
  menuIssue: ARCHETYPES.pop,
  openGithub: ARCHETYPES.nudgeDiag,
  startThread: ARCHETYPES.nudgeRight,
  refreshIssues: ARCHETYPES.spinCW,
  menuPrRow: ARCHETYPES.pop,
  projectFilter: ARCHETYPES.gentleRock,
  reviewPull: ARCHETYPES.pop,
  cancelRun: ARCHETYPES.press,
  openLiveLog: ARCHETYPES.nudgeDiag,
  sendAgent: ARCHETYPES.nudgeRight,
  addressFeedback: ARCHETYPES.pop,
  verdictPrimary: ARCHETYPES.zoomPop,
  filterLabels: ARCHETYPES.gentleRock,
  filterAssignee: ARCHETYPES.gentleRock,
  batchTasks: ARCHETYPES.pop,
  openDownstream: ARCHETYPES.nudgeDiag,
  removeFromRun: ARCHETYPES.press,
  hideTasksDock: ARCHETYPES.nudgeDown,
  prevTask: ARCHETYPES.nudgeUp,
  nextTask: ARCHETYPES.nudgeDown,
  menuTask: ARCHETYPES.pop,
  clearSelection: ARCHETYPES.press,
  deleteTasks: ARCHETYPES.gentleRock,
  addCriterion: ARCHETYPES.lift,
  linkNote: ARCHETYPES.lift,
  addTask: ARCHETYPES.lift,
  addProjectTasks: ARCHETYPES.lift,
  displayTasks: ARCHETYPES.pop,
  taskListView: ARCHETYPES.pop,
  taskBoardView: ARCHETYPES.pop,
  pinNote: ARCHETYPES.gentleRock,
  shareNote: ARCHETYPES.lift,
  menuNote: ARCHETYPES.pop,
  displayNotes: ARCHETYPES.pop,
  filterProjectNotes: ARCHETYPES.gentleRock,
  previewBack: ARCHETYPES.nudgeLeft,
  previewForward: ARCHETYPES.nudgeRight,
  previewBrowser: ARCHETYPES.nudgeDiag,
  pickElement: ARCHETYPES.zoomPop,
  devicePreview: ARCHETYPES.pop,
  floatPreview: ARCHETYPES.nudgeDiag,
  menuPreview: ARCHETYPES.pop,
  zoomOut: ARCHETYPES.press,
  zoomIn: ARCHETYPES.zoomPop,
  zoomReset: ARCHETYPES.spinCCW,
  reloadPreview: ARCHETYPES.spinCW,
  stopLoading: ARCHETYPES.press,
  closePortForward: ARCHETYPES.xTurn,
  dismissNotice: ARCHETYPES.press,
  removeRecent: ARCHETYPES.press,
  bookmarkPage: ARCHETYPES.lift,
  hideDeviceBar: ARCHETYPES.nudgeDown,
  returnTab: ARCHETYPES.nudgeLeft,
  closePreview: ARCHETYPES.xTurn,
  recordPreview: ARCHETYPES.zoomPop,
  dismissRecording: ARCHETYPES.press,
  installMachine: ARCHETYPES.sink,
  accessMachine: ARCHETYPES.pop,
  retryMachine: ARCHETYPES.spinCW,
  search: ARCHETYPES.zoomPop,
  revealCurrent: ARCHETYPES.zoomPop,
  resume: ARCHETYPES.nudgeLeft,
  notifications: ARCHETYPES.bellSwing,
  mentionJump: ARCHETYPES.nudgeRight,
  keyboardShortcuts: ARCHETYPES.pop,
  openFullDiff: ARCHETYPES.zoomPop,
  prevHunk: ARCHETYPES.nudgeUp,
  nextHunk: ARCHETYPES.nudgeDown,
  dismissMentions: ARCHETYPES.pop,
  dismissAll: ARCHETYPES.press,
  addRepository: ARCHETYPES.lift,
  cloneRepository: ARCHETYPES.nudgeDown,
  addGroup: ARCHETYPES.lift,
  coordinator: ARCHETYPES.pop,
  markAllRead: ARCHETYPES.zoomPop,
  pin: ARCHETYPES.gentleRock,
  settle: ARCHETYPES.sink,
  reopen: ARCHETYPES.nudgeLeft,
  projectsView: ARCHETYPES.lift,
  activityView: ARCHETYPES.pop,
  tagFilter: ARCHETYPES.gentleRock,
  rename: ARCHETYPES.gentleRock,
  repositories: ARCHETYPES.pop,
  moveUp: ARCHETYPES.nudgeUp,
  moveDown: ARCHETYPES.nudgeDown,
  provision: ARCHETYPES.lift,
  removeProject: ARCHETYPES.press,
  tags: ARCHETYPES.gentleRock,
  markUnread: ARCHETYPES.pop,
  copyReference: ARCHETYPES.nudgeDiag,
  exportThread: ARCHETYPES.sink,
  handoff: ARCHETYPES.nudgeRight,
  migrateThread: ARCHETYPES.nudgeDiag,
  neverSettle: ARCHETYPES.gentleRock,
  forkMachine: ARCHETYPES.nudgeDiag,
  continueMachine: ARCHETYPES.nudgeRight,
  splitRight: ARCHETYPES.nudgeRight,
  splitDown: ARCHETYPES.nudgeDown,
  removeWorktree: ARCHETYPES.gentleRock,
  mergeBranch: ARCHETYPES.nudgeRight,
  branchInfo: ARCHETYPES.pop,
  openParent: ARCHETYPES.nudgeLeft,
  stop: ARCHETYPES.press,
  snooze: ARCHETYPES.sink,
  snoozeCustom: ARCHETYPES.pop,
  wake: ARCHETYPES.bellSwing,
  home: ARCHETYPES.lift,
  notes: ARCHETYPES.gentleRock,
  tasks: ARCHETYPES.pop,
  schedules: ARCHETYPES.pop,
  pulls: ARCHETYPES.lift,
  usage: ARCHETYPES.pop,
  settings: ARCHETYPES.gearTurn,
  toggleSidebar: ARCHETYPES.nudgeLeft,
  toggleDock: ARCHETYPES.nudgeRight,
  back: ARCHETYPES.nudgeLeft,
  forward: ARCHETYPES.nudgeRight,
  threadActions: ARCHETYPES.pop,
  actualSize: ARCHETYPES.zoomPop,
  commands: ARCHETYPES.pop,
  reloadAgents: ARCHETYPES.spinCW,
  agentSettings: ARCHETYPES.pop,
  about: ARCHETYPES.pop,
  refreshContext: ARCHETYPES.spinCW,
  threadGoal: ARCHETYPES.zoomPop,
  closePane: ARCHETYPES.xTurn,
  recap: ARCHETYPES.spinCCW,
  findInThread: ARCHETYPES.zoomPop,
  forkThread: ARCHETYPES.lift,
  refreshSessions: ARCHETYPES.spinCW,
  appMenu: ARCHETYPES.pop,
  add: ARCHETYPES.plusTurn,
  attachFiles: ARCHETYPES.gentleRock,
  addFolder: ARCHETYPES.lift,
  stashPrompt: ARCHETYPES.sink,
  stashList: ARCHETYPES.lift,
  closeStash: ARCHETYPES.xTurn,
  deleteStash: ARCHETYPES.gentleRock,
  send: ARCHETYPES.nudgeUp,
  stopGeneration: ARCHETYPES.press,
  resetDefaults: ARCHETYPES.spinCCW,
  copyPreview: ARCHETYPES.nudgeDiag,
  removeTask: ARCHETYPES.press,
  branchPicker: ARCHETYPES.pop,
  checkoutPicker: ARCHETYPES.nudgeLeft,
  folderPicker: ARCHETYPES.lift,
  repoPicker: ARCHETYPES.pop,
  envFile: ARCHETYPES.lift,
  addProvider: ARCHETYPES.plusTurn,
  permissionPicker: ARCHETYPES.pop,
  interactionPicker: ARCHETYPES.pop,
  machinePicker: ARCHETYPES.lift,
  modelPicker: ARCHETYPES.pop,
  copyMessage: ARCHETYPES.nudgeDiag,
  saveNote: ARCHETYPES.sink,
  editFromHere: ARCHETYPES.gentleRock,
  regenerate: ARCHETYPES.spinCCW,
  forkHere: ARCHETYPES.lift,
  quote: ARCHETYPES.lift,
  newChatSelection: ARCHETYPES.lift,
  sideChat: ARCHETYPES.nudgeRight,
  discardedToggle: ARCHETYPES.nudgeUp,
  exitFullscreen: ARCHETYPES.press,
  openDiagram: ARCHETYPES.zoomPop,
  copyImage: ARCHETYPES.nudgeDiag,
  diagramSource: ARCHETYPES.pop,
  copySource: ARCHETYPES.nudgeDiag,
  fullscreen: ARCHETYPES.zoomPop,
  pinMessage: ARCHETYPES.gentleRock,
  insertTerminal: ARCHETYPES.nudgeLeft,
  runTerminal: ARCHETYPES.nudgeRight,
  shareImage: ARCHETYPES.lift,
  prevPage: ARCHETYPES.nudgeLeft,
  nextPage: ARCHETYPES.nudgeRight,
  openPicture: ARCHETYPES.zoomPop,
  openTab: ARCHETYPES.nudgeDiag,
  reloadVisual: ARCHETYPES.spinCW,
  visualMore: ARCHETYPES.pop,
  closeVisual: ARCHETYPES.xTurn,
  copyOutput: ARCHETYPES.nudgeDiag,
  expandOutput: ARCHETYPES.zoomPop,
  revealFile: ARCHETYPES.pop,
  openFileExternal: ARCHETYPES.nudgeDiag,
  showExplorer: ARCHETYPES.pop,
  openDiff: ARCHETYPES.pop,
  copyTable: ARCHETYPES.nudgeDiag,
  scrollBottom: ARCHETYPES.nudgeDown,
  undoEdited: ARCHETYPES.spinCCW,
  rotationEdit: ARCHETYPES.gentleRock,
  memberAlert: ARCHETYPES.bellSwing,
  openChangesTab: ARCHETYPES.nudgeRight,
  copyCode: ARCHETYPES.pop,
  copyFile: ARCHETYPES.nudgeDiag,
  machineFilter: ARCHETYPES.gentleRock,
  signIn: ARCHETYPES.nudgeRight,
  parentFolder: ARCHETYPES.nudgeUp,
  homeFolder: ARCHETYPES.lift,
  browseFolders: ARCHETYPES.lift,
  foldersPicker: ARCHETYPES.lift,
  mainFolder: ARCHETYPES.lift,
}

const REST: PaintTransformValue = { rotate: 0, scale: 1, translateX: 0, translateY: 0 }

/**
 * Verb families map unlabeled controls to a clean, predictable archetype
 * without random hash jitter or accidental 90°/120° rotations on non-cross icons.
 */
const FAMILIES: readonly (readonly [RegExp, PaintTransformValue, (readonly [number, number])?])[] = [
  [/\b(collapse|hide)\b/, ARCHETYPES.nudgeLeft],
  [/\b(close|dismiss|clear|cancel)\b/, ARCHETYPES.press],
  [/\b(remove|delete|trash|disconnect|unpin|unstar|unfavorite|revoke)\b/, ARCHETYPES.gentleRock],
  [/\b(add|new|create|compose)\b/, ARCHETYPES.lift],
  [/\b(back|previous|prev|return)\b/, ARCHETYPES.nudgeLeft],
  [/\b(undo|reset)\b/, ARCHETYPES.spinCCW],
  [/\b(next|forward|redo|continue)\b/, ARCHETYPES.nudgeRight],
  [/\b(open|expand|external|go)\b/, ARCHETYPES.nudgeDiag],
  [/\b(refresh|reload|retry|restart|sync|reconnect)\b/, ARCHETYPES.spinCW],
  [/\b(search|find|zoom|focus|preview|view|show|eye)\b/, ARCHETYPES.zoomPop],
  [/\b(copy|duplicate|clone|fork)\b/, ARCHETYPES.nudgeDiag],
  [/\b(edit|rename|write|comment|reply|quote)\b/, ARCHETYPES.gentleRock],
  [/\b(pin|star|favorite|favourite|bookmark)\b/, ARCHETYPES.gentleRock],
  [/\b(archive|download|install|import|save)\b/, ARCHETYPES.sink],
  [/\b(upload|share|send|export|publish|post)\b/, ARCHETYPES.lift],
  [/\b(settings|configure)\b/, ARCHETYPES.gearTurn],
  [/\b(filter)\b/, ARCHETYPES.gentleRock],
  [/\b(sort|more|options|actions|menu)\b/, ARCHETYPES.pop],
  [/\b(play|run|start|resume)\b/, ARCHETYPES.nudgeRight],
  [/\b(pause|stop|halt|snooze|sleep)\b/, ARCHETYPES.press],
  [/\b(check|approve|accept|confirm|done|apply)\b/, ARCHETYPES.zoomPop],
  [/\b(bell|notify|notification|alert|remind|wake)\b/, ARCHETYPES.bellSwing, [0.5, 0]],
  [/\b(lock|unlock|secure|permission)\b/, ARCHETYPES.pop],
  [/\b(folder|file|note|document|attach)\b/, ARCHETYPES.lift],
  [/\b(terminal|console|code|command|shell)\b/, ARCHETYPES.pop],
  [/\b(chevron|disclosure|toggle|switch)\b/, ARCHETYPES.pop],
]

/** Deterministic archetype pose for an action label (never static, never jittery). */
export function iconPoseForAction(label: string): { pose: PaintTransformValue; origin?: readonly [number, number] } {
  const key = label.trim().toLowerCase().replace(/\s+/g, ' ')
  const family = FAMILIES.find(([re]) => re.test(key))
  if (!family) return { pose: ARCHETYPES.pop }
  return family[2] ? { pose: family[1], origin: family[2] } : { pose: family[1] }
}

/**
 * The glyph's paintTransform while its button is hovered/focused.
 * `motion` pins a named pose, `false` opts out, and omitting it derives the
 * pose from the action `label`. Undefined under Reduce Motion or
 * the stock addon, so the glyph simply sits still; the button's own press
 * squash still applies outside.
 */
export function iconMotionTransform(
  motion: IconMotion | false | undefined,
  lit: boolean,
  label?: string,
): PaintTransformProps | undefined {
  if (motion === false || !PATCHED_NATIVE || REDUCED_MOTION) return undefined
  if (!motion && !label) return undefined
  const named = motion ? ICON_POSES[motion] : undefined
  const auto = named ? undefined : iconPoseForAction(label!)
  const origin = motion && BELL_ORIGIN_MOTIONS.has(motion) ? [0.5, 0] : auto?.origin
  return {
    initial: false,
    animate: lit ? (named ?? auto!.pose) : REST,
    transition: { duration: DURATION.quick, ease: [...EASE.out] },
    ...(origin ? { origin: origin as [number, number] } : {}),
  }
}
