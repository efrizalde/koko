// Animated icons: bespoke transform-only micro-motion per action, in the
// spirit of the AnimateIcons Huge set (MIT) but ported to GPUIX paintTransform:
// no React render, layout or SVG repaint per frame, one icon moves at a time
// (hover / focus / active state), nothing loops except loaders, and Reduce
// Motion rests. One action owns one glyph shape and one distinct pose on
// every desktop surface: the same action keeps its identity everywhere, and
// no two different actions share a glyph or a pose (iconMotion.test.ts and
// glyphAudit.test.ts enforce it). A control without a pinned named pose
// derives one from its action label, so silence never means static.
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
  'findNext' | 'closeFind' | 'quoteFile' | 'commentFile' | 'removeItem' | 'addItem' |
  'removeProperty' | 'addProperty' | 'refreshLinks' | 'rebuildMap' | 'showOutline' | 'collapseHeadings' |
  'expandHeadings' | 'hideOutline' | 'newNote' | 'openNotes' | 'newTask' | 'lineage' |
  'panelLineage' | 'panelSideChat' | 'panelProject' | 'panelMap' | 'panelActivity' | 'panelChanges' |
  'panelReview' | 'panelLinks' | 'panelDevices' | 'panelArtifacts' | 'panelExplorer' | 'panelNotes' |
  'panelTasks' | 'panelBrowser' | 'panelTerminal' | 'bold' | 'italic' | 'strike' |
  'codeInline' | 'addLink' | 'linkBack' | 'checklist' | 'bulletList' | 'codeBlock' |
  'quoteBlock' | 'addImage' | 'outlineToggle' | 'settingsGeneral' | 'settingsAppearance' | 'settingsNotifications' |
  'settingsKeyboard' | 'settingsAgents' | 'settingsAccounts' | 'settingsIntegrations' | 'settingsTools' | 'settingsSkills' |
  'settingsPlugins' | 'settingsProjects' | 'settingsComputer' | 'settingsMachines' | 'settingsDevices' | 'settingsBackground' |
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
  'backNotes' | 'pinNote' | 'shareNote' | 'menuNote' | 'displayNotes' | 'filterProjectNotes' |
  'previewBack' | 'previewForward' | 'previewBrowser' | 'pickElement' | 'devicePreview' | 'floatPreview' |
  'menuPreview' | 'zoomOut' | 'zoomIn' | 'zoomReset' | 'reloadPreview' | 'stopLoading' |
  'closePortForward' | 'dismissNotice' | 'removeRecent' | 'bookmarkPage' | 'hideDeviceBar' | 'returnTab' | 'closePreview' |
  'recordPreview' | 'dismissRecording' | 'installMachine' | 'accessMachine' | 'retryMachine' | 'search' |
  'resume' | 'notifications' | 'mentionJump' | 'dismissMentions' | 'dismissAll' | 'addRepository' |
  'keyboardShortcuts' | 'openFullDiff' | 'prevHunk' | 'nextHunk' |
  'addGroup' | 'coordinator' | 'markAllRead' | 'pin' | 'settle' | 'reopen' |
  'projectsView' | 'activityView' | 'tagFilter' | 'rename' | 'repositories' | 'moveUp' |
  'moveDown' | 'provision' | 'removeProject' | 'tags' | 'markUnread' | 'copyReference' |
  'exportThread' | 'handoff' | 'forkMachine' | 'continueMachine' | 'splitRight' | 'splitDown' |
  'removeWorktree' | 'branchInfo' | 'openParent' | 'stop' | 'snooze' | 'snoozeCustom' |
  'wake' | 'home' | 'notes' | 'tasks' | 'schedules' | 'pulls' |
  'usage' | 'settings' | 'toggleSidebar' | 'toggleDock' | 'back' | 'forward' |
  'threadActions' | 'actualSize' | 'commands' | 'reloadAgents' | 'agentSettings' | 'about' |
  'refreshContext' | 'closePane' | 'recap' | 'findInThread' | 'forkThread' | 'refreshSessions' |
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
  'openChangesTab' | 'copyCode' | 'machineFilter' | 'signIn' | 'parentFolder' | 'homeFolder' | 'browseFolders' | 'foldersPicker' | 'mainFolder'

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
  backgroundTask: { rotate: -2, scale: 1.07, translateX: 0.5, translateY: -1 },
  stopTask: { scale: 0.9 },
  agentsToggle: { rotate: 180, scale: 1.04 },
  diffDisplay: { rotate: -10, scale: 0.99, translateX: -1, translateY: 2 },
  addPanel: { rotate: 90, scale: 1.1 },
  collapsePanel: { scale: 1.05, translateX: -2.2 },
  fileActions: { rotate: -4, scale: 1.14, translateY: 0.4 },
  findPrev: { rotate: -6, scale: 1.05, translateY: -2 },
  findNext: { rotate: 6, scale: 1.05, translateY: 2 },
  closeFind: { rotate: 90, scale: 0.96 },
  quoteFile: { rotate: 10, scale: 1.03, translateX: -1.5 },
  commentFile: { rotate: -12, scale: 1.06, translateX: 1, translateY: 1 },
  removeItem: { rotate: -5, scale: 1.09, translateX: -1, translateY: 2 },
  addItem: { rotate: 2, scale: 0.95, translateX: 1.5, translateY: -1.5 },
  removeProperty: { rotate: 9, scale: 0.98, translateX: -0.5, translateY: -0.5 },
  addProperty: { rotate: -13, scale: 1.01, translateX: 2, translateY: 0.5 },
  refreshLinks: { rotate: -30, scale: 1.06 },
  rebuildMap: { rotate: -42, scale: 1.05 },
  showOutline: { scale: 1.04, translateX: -1.5 },
  collapseHeadings: { scale: 0.94, translateY: 1 },
  expandHeadings: { scale: 1.09, translateY: -1 },
  hideOutline: { scale: 1.04, translateX: 1.5 },
  newNote: { rotate: -8, scale: 1.1, translateY: -1 },
  openNotes: { scale: 1.08, translateX: 1.5, translateY: -1.5 },
  newTask: { rotate: 8, scale: 1.1, translateY: -1 },
  lineage: { rotate: -1, scale: 0.97, translateY: 1.5 },
  panelLineage: { rotate: 6, translateX: -2, translateY: -2 },
  panelSideChat: { rotate: 13, scale: 1.03, translateX: 0.5, translateY: -1 },
  panelProject: { rotate: -9, scale: 1.06, translateX: -1.5 },
  panelMap: { rotate: -2, scale: 1.09, translateX: 1, translateY: 1 },
  panelActivity: { rotate: 5, scale: 0.95, translateX: -1, translateY: 2 },
  panelChanges: { rotate: 12, scale: 0.98, translateX: 1.5, translateY: -1.5 },
  panelReview: { rotate: -10, scale: 1.01, translateX: -0.5, translateY: -0.5 },
  panelLinks: { rotate: -3, scale: 1.04, translateX: 2, translateY: 0.5 },
  panelDevices: { rotate: 4, scale: 1.07, translateY: 1.5 },
  panelArtifacts: { rotate: 11, scale: 1.1, translateX: -2, translateY: -2 },
  panelExplorer: { rotate: -11, scale: 0.96, translateX: 0.5, translateY: -1 },
  panelNotes: { rotate: -4, scale: 0.99, translateX: -1.5 },
  panelTasks: { rotate: 3, scale: 1.02, translateX: 1, translateY: 1 },
  panelBrowser: { rotate: 10, scale: 1.05, translateX: -1, translateY: 2 },
  panelTerminal: { rotate: -12, scale: 1.08, translateX: 1.5, translateY: -1.5 },
  bold: { scale: 1.13 },
  italic: { rotate: -14, scale: 1.06, translateX: 0.5 },
  strike: { scale: 1.04, translateX: 1 },
  codeInline: { rotate: -13, scale: 1.03, translateX: -2, translateY: -2 },
  addLink: { rotate: -6, scale: 1.06, translateX: 0.5, translateY: -1 },
  linkBack: { rotate: -13, scale: 1.04, translateX: -1.5 },
  checklist: { rotate: 8, scale: 0.95, translateX: 1, translateY: 1 },
  bulletList: { rotate: -14, scale: 0.98, translateX: -1, translateY: 2 },
  codeBlock: { rotate: -7, scale: 1.01, translateX: 1.5, translateY: -1.5 },
  quoteBlock: { scale: 1.04, translateX: -0.5, translateY: -0.5 },
  addImage: { rotate: 7, scale: 1.07, translateX: 2, translateY: 0.5 },
  outlineToggle: { rotate: 14, scale: 1.1, translateY: 1.5 },
  settingsGeneral: { rotate: -8, scale: 0.96, translateX: -2, translateY: -2 },
  settingsAppearance: { rotate: -1, scale: 0.99, translateX: 0.5, translateY: -1 },
  settingsNotifications: { rotate: 6, scale: 1.02, translateX: -1.5 },
  settingsKeyboard: { rotate: 13, scale: 1.05, translateX: 1, translateY: 1 },
  settingsAgents: { rotate: -9, scale: 1.08, translateX: -1, translateY: 2 },
  settingsAccounts: { rotate: -2, scale: 0.94, translateX: 1.5, translateY: -1.5 },
  settingsIntegrations: { rotate: 5, scale: 0.97, translateX: -0.5, translateY: -0.5 },
  settingsTools: { rotate: 12, translateX: 2, translateY: 0.5 },
  settingsSkills: { rotate: -10, scale: 1.03, translateY: 1.5 },
  settingsPlugins: { rotate: -3, scale: 1.06, translateX: -2, translateY: -2 },
  settingsProjects: { rotate: 4, scale: 1.09, translateX: 0.5, translateY: -1 },
  settingsComputer: { rotate: 11, scale: 0.95, translateX: -1.5 },
  settingsMachines: { rotate: -11, scale: 0.98, translateX: 1, translateY: 1 },
  settingsDevices: { rotate: -4, scale: 1.01, translateX: -1, translateY: 2 },
  settingsBackground: { rotate: 3, scale: 1.04, translateX: 1.5, translateY: -1.5 },
  settingsStorage: { rotate: 10, scale: 1.07, translateX: -0.5, translateY: -0.5 },
  settingsAbout: { rotate: -12, scale: 1.1, translateX: 2, translateY: 0.5 },
  settingsBack: { rotate: -15, scale: 1.03, translateX: -2 },
  addAccount: { rotate: 2, scale: 0.99, translateX: -2, translateY: -2 },
  machineMenu: { rotate: 9, scale: 1.02, translateX: 0.5, translateY: -1 },
  agentMenu: { rotate: -13, scale: 1.05, translateX: -1.5 },
  deleteComputerNote: { rotate: -6, scale: 1.08, translateX: 1, translateY: 1 },
  renameMachine: { rotate: 1, scale: 0.94, translateX: -1, translateY: 2 },
  checkTailscale: { scale: 1.1, translateY: -1 },
  getTailscale: { rotate: -14, translateX: -0.5, translateY: -0.5 },
  addConnector: { rotate: -7, scale: 1.03, translateX: 2, translateY: 0.5 },
  refreshIntegrations: { rotate: 34, scale: 1.03 },
  addAgent: { rotate: 7, scale: 1.09, translateX: -2, translateY: -2 },
  backPulls: { rotate: -5, scale: 1.05, translateX: -2 },
  openBrowser: { scale: 1.07, translateX: 1.5, translateY: -1.5 },
  menuPull: { rotate: -1, scale: 1.01, translateX: 1, translateY: 1 },
  refreshPulls: { rotate: 38, scale: 1.04 },
  runWorkflow: { scale: 1.12, translateX: 1 },
  refreshActions: { rotate: 44, scale: 1.06 },
  repoFilter: { rotate: -2, scale: 0.96, translateX: 2, translateY: 0.5 },
  backRuns: { rotate: -7, scale: 1.04, translateX: -2, translateY: 0.5 },
  openJob: { rotate: -6, scale: 1.08, translateX: 1, translateY: -1 },
  menuRun: { rotate: -10, scale: 1.05, translateX: 0.5, translateY: -1 },
  treeView: { rotate: -3, scale: 1.08, translateX: -1.5 },
  listView: { rotate: 4, scale: 0.94, translateX: 1, translateY: 1 },
  wrapLines: { rotate: 6, scale: 1.1, translateX: -0.8 },
  openFileForge: { rotate: -11, translateX: 1.5, translateY: -1.5 },
  renameTitle: { rotate: -4, scale: 1.03, translateX: -0.5, translateY: -0.5 },
  copyCommit: { rotate: -6, scale: 1.1, translateX: 0.5, translateY: -0.5 },
  backIssues: { rotate: -3, scale: 1.06, translateX: -2, translateY: -0.5 },
  menuIssue: { rotate: -12, scale: 0.95, translateX: -2, translateY: -2 },
  openGithub: { rotate: 6, scale: 1.08, translateX: 1, translateY: -1 },
  startThread: { rotate: 2, scale: 1.01, translateX: -1.5 },
  refreshIssues: { rotate: 30, scale: 1.06 },
  menuPrRow: { rotate: -13, scale: 1.07, translateX: -1, translateY: 2 },
  projectFilter: { rotate: -6, scale: 1.1, translateX: 1.5, translateY: -1.5 },
  reviewPull: { rotate: 1, scale: 0.96, translateX: -0.5, translateY: -0.5 },
  cancelRun: { rotate: 8, scale: 0.99, translateX: 2, translateY: 0.5 },
  openLiveLog: { rotate: -14, scale: 1.02, translateY: 1.5 },
  sendAgent: { rotate: 18, scale: 1.09, translateX: 1 },
  addressFeedback: { rotate: -18, scale: 1.09, translateX: -1 },
  verdictPrimary: { rotate: 9, scale: 1.12, translateY: -0.5 },
  filterLabels: { rotate: -21, scale: 1.07, translateY: -0.5 },
  filterAssignee: { rotate: 21, scale: 1.07, translateY: -0.5 },
  batchTasks: { rotate: 4, scale: 1.11, translateX: 0.5 },
  openDownstream: { rotate: -7, scale: 1.05, translateX: -2, translateY: -2 },
  removeFromRun: { scale: 0.94, translateX: -1.5 },
  hideTasksDock: { scale: 0.98, translateY: 1 },
  prevTask: { rotate: -4, scale: 1.04, translateY: -2 },
  nextTask: { rotate: 4, scale: 1.04, translateY: 2 },
  menuTask: { rotate: -1, scale: 1.03, translateX: 1.5, translateY: -1.5 },
  clearSelection: { rotate: -12, scale: 0.96, translateX: -1 },
  deleteTasks: { rotate: 8, scale: 0.94, translateY: 1 },
  addCriterion: { rotate: -9, scale: 0.95, translateY: 1.5 },
  linkNote: { rotate: -2, scale: 0.98, translateX: -2, translateY: -2 },
  addTask: { rotate: 12, scale: 1.08, translateY: -0.5 },
  addProjectTasks: { rotate: 12, scale: 1.04, translateX: -1.5 },
  displayTasks: { rotate: -10, scale: 1.07, translateX: 1, translateY: 1 },
  taskListView: { rotate: -3, scale: 1.1, translateX: -1, translateY: 2 },
  taskBoardView: { rotate: 4, scale: 0.96, translateX: 1.5, translateY: -1.5 },
  backNotes: { rotate: -9, scale: 1.03, translateX: -2 },
  pinNote: { rotate: -16, scale: 1.08, translateY: 1 },
  shareNote: { scale: 1.1, translateY: -1.5 },
  menuNote: { rotate: 3, scale: 1.08, translateX: -2, translateY: -2 },
  displayNotes: { rotate: 10, scale: 0.94, translateX: 0.5, translateY: -1 },
  filterProjectNotes: { rotate: -12, scale: 0.97, translateX: -1.5 },
  previewBack: { rotate: -11, scale: 1.05, translateX: -2 },
  previewForward: { rotate: 11, scale: 1.05, translateX: 2 },
  previewBrowser: { rotate: 9, scale: 1.06, translateX: 1.5, translateY: -1.5 },
  pickElement: { rotate: -10, scale: 1.1, translateX: -0.5, translateY: 0.5 },
  devicePreview: { rotate: 8, scale: 1.06 },
  floatPreview: { scale: 1.09, translateX: 1, translateY: -1 },
  menuPreview: { rotate: 8, scale: 1.01, translateX: -2, translateY: -2 },
  zoomOut: { rotate: -6, scale: 0.86 },
  zoomIn: { rotate: 6, scale: 1.18 },
  zoomReset: { rotate: -45, scale: 1.03 },
  reloadPreview: { rotate: 42, scale: 1.05 },
  stopLoading: { scale: 0.92 },
  closePortForward: { rotate: 90, scale: 0.92 },
  dismissNotice: { rotate: 45, scale: 0.96 },
  removeRecent: { rotate: 10, scale: 0.94, translateY: 0.5 },
  bookmarkPage: { rotate: 18, scale: 1.16 },
  hideDeviceBar: { scale: 0.96, translateY: 1.5 },
  returnTab: { scale: 1.06, translateX: -2 },
  closePreview: { rotate: 90, scale: 1.02 },
  recordPreview: { scale: 1.14 },
  dismissRecording: { rotate: -45, scale: 0.96 },
  installMachine: { rotate: -10, scale: 1.09, translateX: 1.5, translateY: -1.5 },
  accessMachine: { rotate: -3, scale: 0.95, translateX: -0.5, translateY: -0.5 },
  retryMachine: { rotate: -34, scale: 1.07 },
  search: { rotate: 10, scale: 1.09, translateX: 0.5 },
  resume: { rotate: -24, scale: 1.07 },
  notifications: { rotate: -14, scale: 1.05 },
  mentionJump: { rotate: 7, scale: 1.06, translateX: 1.5 },
  keyboardShortcuts: { rotate: -3, scale: 1.07, translateY: -0.5 },
  openFullDiff: { rotate: 8, scale: 1.13, translateX: 0.5 },
  prevHunk: { rotate: -7, scale: 1.05, translateY: -1.5 },
  nextHunk: { rotate: 7, scale: 1.05, translateY: 1.5 },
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
  parentFolder: { rotate: -3, scale: 1.06, translateY: -1.6 },
  homeFolder: { rotate: 3, scale: 1.05, translateY: -1.2 },
  browseFolders: { rotate: -5, scale: 1.07, translateY: -0.8 },
  foldersPicker: { rotate: 5, scale: 1.06, translateY: -0.9 },
  mainFolder: { rotate: -4, scale: 1.08, translateY: -0.7 },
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
  openChangesTab: { rotate: 8, scale: 1.08, translateX: 1.3 },
  copyCode: { rotate: -5, scale: 1.11, translateX: 0.6 },
  machineFilter: { rotate: -6, scale: 1.12, translateY: -0.6 },
  signIn: { rotate: 6, scale: 1.13, translateX: 0.8 },
}

const REST: PaintTransformValue = { rotate: 0, scale: 1, translateX: 0, translateY: 0 }

/**
 * Verb families: the direction an action's glyph leans while lit. The family
 * gives the motion its meaning (back slides left, refresh turns, a bell
 * swings from its crown); the per-action variation below keeps every
 * distinct action's pose its own within the family.
 */
const FAMILIES: readonly (readonly [RegExp, PaintTransformValue, (readonly [number, number])?])[] = [
  [/\b(close|dismiss|hide|collapse|clear|cancel)\b/, { rotate: 90, scale: 1.05 }],
  [/\b(remove|delete|trash|disconnect|unpin|unstar|unfavorite|revoke)\b/, { scale: 0.88, rotate: -6 }],
  [/\b(add|new|create|compose)\b/, { rotate: -6, scale: 1.12, translateY: -1 }],
  [/\b(back|undo|previous|prev|return)\b/, { translateX: -1.5, scale: 1.04 }],
  [/\b(next|forward|redo|open|expand|external|go|continue)\b/, { translateX: 1.5, scale: 1.04 }],
  [/\b(refresh|reload|retry|restart|sync|reset|reconnect)\b/, { rotate: 120, scale: 1.05 }],
  [/\b(search|find|zoom|focus|preview|view|show|eye)\b/, { scale: 1.12, translateX: 0.5, translateY: -0.5 }],
  [/\b(copy|duplicate|clone|fork)\b/, { translateX: 1, translateY: -1, scale: 1.05 }],
  [/\b(edit|rename|write|comment|reply|quote)\b/, { rotate: -10, translateX: 1 }],
  [/\b(pin|star|favorite|favourite|bookmark|save)\b/, { scale: 1.16, rotate: 8, translateY: -0.5 }],
  [/\b(archive|download|install|import)\b/, { translateY: 1.5, scale: 0.94 }],
  [/\b(upload|share|send|export|publish|post)\b/, { translateY: -1.5, scale: 1.06 }],
  [/\b(filter|sort|settings|configure|more|options|actions|menu)\b/, { rotate: -8, scale: 1.06 }],
  [/\b(play|run|start|resume|wake)\b/, { translateX: 1, scale: 1.1 }],
  [/\b(pause|stop|halt|snooze|sleep)\b/, { scale: 0.92, translateY: 0.5 }],
  [/\b(check|approve|accept|confirm|done|apply)\b/, { scale: 1.14, rotate: -4, translateY: -0.5 }],
  [/\b(bell|notify|notification|alert|remind)\b/, { rotate: 14 }, [0.5, 0]],
  [/\b(lock|unlock|secure|permission)\b/, { rotate: -7, scale: 1.07, translateY: 0.5 }],
  [/\b(folder|file|note|document|attach)\b/, { translateY: -1, scale: 1.08 }],
  [/\b(terminal|console|code|command|shell)\b/, { translateX: 0.5, scale: 1.07, rotate: 3 }],
  [/\b(chevron|disclosure|toggle|switch)\b/, { rotate: 12, scale: 1.06 }],
]

/** Stable 32-bit hash of the action label (FNV-1a); same label, same pose. */
function hash(label: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places

/**
 * The automatic pose for an action label. The verb family sets the lean;
 * hash-derived variation (rotate in half degrees, scale in hundredths,
 * travel in tenths) makes each distinct action's pose unique while staying
 * inside the family's readable bounds. Labels with no known verb still get
 * a small hash pose, so no IconButton is left static by omission.
 */
export function iconPoseForAction(label: string): { pose: PaintTransformValue; origin?: readonly [number, number] } {
  const key = label.trim().toLowerCase().replace(/\s+/g, ' ')
  const h = hash(key)
  const family = FAMILIES.find(([re]) => re.test(key))
  const base: PaintTransformValue = family ? family[1] : { scale: 1.08, rotate: (h % 2 ? 1 : -1) * 6 }
  // Variation never flips a family's direction: it only deepens or softens it.
  const pose: PaintTransformValue = {
    rotate: round((base.rotate ?? 0) + ((h >>> 3) % 13 - 6) * 0.5, 1),
    scale: round((base.scale ?? 1) + ((h >>> 7) % 9 - 4) * 0.01, 2),
    translateX: round((base.translateX ?? 0) + ((h >>> 11) % 7 - 3) * 0.1, 1),
    translateY: round((base.translateY ?? 0) + ((h >>> 15) % 7 - 3) * 0.1, 1),
  }
  return family?.[2] ? { pose, origin: family[2] } : { pose }
}

/**
 * The glyph's paintTransform while its button is hovered/focused/active.
 * `motion` pins a named pose, `false` opts out, and omitting it derives the
 * pose from the action `label`. Undefined at rest under Reduce Motion or
 * the stock addon, so the glyph simply sits still; the button's own press
 * squash still applies outside. Press is the same transform easing to the
 * pose under the squash, never a second animation loop.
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
  return {
    initial: false,
    animate: lit ? (named ?? auto!.pose) : REST,
    transition: { duration: DURATION.quick, ease: [...EASE.out] },
    ...(motion === 'bell' || motion === 'notifications' || motion === 'wake' || auto?.origin
      ? { origin: (auto?.origin ?? [0.5, 0]) as [number, number] }
      : {}),
  }
}
