// Bespoke transform-only micro-motion per action, in the spirit of the
// AnimateIcons Huge set (MIT) but ported to GPUIX paintTransform: no React
// render, layout or SVG repaint per frame, one icon moves at a time
// (hover / focus / active state), nothing loops, and Reduce Motion rests.
// Each action owns a distinct pose so no two actions move the same way; the
// same action reuses its pose wherever it appears. Foundation from the
// animated-icon proof (PR #1039), extended over the dock, editor, settings,
// pulls, tasks, notes, preview and machines surfaces.
import type { PaintTransformProps, PaintTransformValue } from '@gpuix/native/host'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { REDUCED_MOTION } from '../platform/reducedMotion.ts'
import { DURATION, EASE } from './tokens.ts'

export type IconMotion =
  // proof (PR #1039)
  | 'folderAdd' | 'filter' | 'newThread' | 'bell' | 'archive' | 'dismiss' | 'edit' | 'remove' | 'bolt'
   | 'spark'
  // dock
  | 'backgroundTask' | 'stopTask' | 'agentsToggle' | 'diffDisplay' | 'addPanel' | 'collapsePanel'
   | 'fileActions' | 'findPrev' | 'findNext' | 'closeFind' | 'quoteFile' | 'commentFile' | 'removeItem'
   | 'addItem' | 'removeProperty' | 'addProperty' | 'refreshLinks' | 'rebuildMap' | 'showOutline'
   | 'collapseHeadings' | 'expandHeadings' | 'hideOutline' | 'newNote' | 'openNotes' | 'newTask'
   | 'lineage' | 'panelLineage' | 'panelSideChat' | 'panelProject' | 'panelMap' | 'panelActivity'
   | 'panelChanges' | 'panelReview' | 'panelLinks' | 'panelDevices' | 'panelArtifacts' | 'panelExplorer'
   | 'panelNotes' | 'panelTasks' | 'panelBrowser' | 'panelTerminal'
  // editor and notes formatting
  | 'bold' | 'italic' | 'strike' | 'codeInline' | 'addLink' | 'linkBack' | 'checklist' | 'bulletList'
   | 'codeBlock' | 'quoteBlock' | 'addImage' | 'outlineToggle'
  // settings
  | 'settingsGeneral' | 'settingsAppearance' | 'settingsNotifications' | 'settingsKeyboard'
   | 'settingsAgents' | 'settingsAccounts' | 'settingsIntegrations' | 'settingsTools' | 'settingsSkills'
   | 'settingsPlugins' | 'settingsProjects' | 'settingsComputer' | 'settingsMachines' | 'settingsDevices'
   | 'settingsBackground' | 'settingsStorage' | 'settingsAbout' | 'settingsBack' | 'addAccount'
   | 'machineMenu' | 'agentMenu' | 'deleteComputerNote' | 'renameMachine' | 'checkTailscale'
   | 'getTailscale' | 'addConnector' | 'refreshIntegrations' | 'addAgent'
  // pulls
  | 'backPulls' | 'openBrowser' | 'menuPull' | 'refreshPulls' | 'runWorkflow' | 'refreshActions'
   | 'repoFilter' | 'backRuns' | 'openJob' | 'menuRun' | 'treeView' | 'listView' | 'wrapLines'
   | 'openFileForge' | 'renameTitle' | 'copyCommit' | 'backIssues' | 'menuIssue' | 'openGithub'
   | 'startThread' | 'refreshIssues' | 'menuPrRow' | 'projectFilter' | 'reviewPull' | 'cancelRun'
   | 'openLiveLog' | 'openDownstream' | 'sendAgent' | 'addressFeedback' | 'verdictPrimary' | 'filterLabels' | 'filterAssignee' | 'batchTasks'
  // tasks
  | 'removeFromRun' | 'hideTasksDock' | 'prevTask' | 'nextTask' | 'menuTask' | 'clearSelection'
   | 'deleteTasks' | 'addCriterion' | 'linkNote' | 'addTask' | 'addProjectTasks' | 'displayTasks'
   | 'taskListView' | 'taskBoardView'
  // notes
  | 'backNotes' | 'pinNote' | 'shareNote' | 'menuNote' | 'displayNotes' | 'filterProjectNotes'
  // preview
  | 'previewBack' | 'previewForward' | 'previewBrowser' | 'pickElement' | 'devicePreview' | 'floatPreview'
   | 'menuPreview' | 'zoomOut' | 'zoomIn' | 'zoomReset' | 'reloadPreview' | 'stopLoading'
   | 'closePortForward' | 'dismissNotice' | 'removeRecent' | 'hideDeviceBar' | 'returnTab' | 'closePreview'
   | 'recordPreview' | 'dismissRecording'
  // machines
  | 'installMachine' | 'accessMachine' | 'retryMachine'
/** The hover pose per action: transform fields only, never layout or paint. */
export const ICON_POSES: Record<IconMotion, PaintTransformValue> = {
  // proof (PR #1039)
  folderAdd: { translateY: -1, scale: 1.08 },
  filter: { rotate: -8, scale: 1.06 },
  newThread: { rotate: 90, scale: 1.08 },
  bell: { rotate: 14 },
  archive: { translateY: 1.5, scale: 0.94 },
  dismiss: { rotate: 90, scale: 1.05 },
  edit: { rotate: -10, translateX: 1 },
  remove: { scale: 0.88 },
  bolt: { scale: 1.14, rotate: -6 },
  spark: { scale: 1.16, rotate: 12 },
  // dock
  backgroundTask: { rotate: -2, scale: 1.07, translateX: 0.5, translateY: -1 },
  stopTask: { scale: 0.9 },
  agentsToggle: { rotate: 180, scale: 1.04 },
  diffDisplay: { rotate: -10, scale: 0.99, translateX: -1, translateY: 2 },
  addPanel: { rotate: 90, scale: 1.1 },
  collapsePanel: { scale: 1.05, translateX: 2 },
  fileActions: { rotate: 11, scale: 1.08, translateX: 2, translateY: 0.5 },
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
  // editor and notes formatting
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
  // settings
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
  // pulls
  backPulls: { rotate: -5, scale: 1.05, translateX: -2 },
  openBrowser: { scale: 1.08, translateX: 1, translateY: -1 },
  menuPull: { rotate: -1, scale: 1.01, translateX: 1, translateY: 1 },
  refreshPulls: { rotate: 38, scale: 1.04 },
  runWorkflow: { scale: 1.12, translateX: 1 },
  refreshActions: { rotate: -38, scale: 1.04 },
  repoFilter: { rotate: -2, scale: 0.96, translateX: 2, translateY: 0.5 },
  backRuns: { rotate: -7, scale: 1.04, translateX: -2, translateY: 0.5 },
  openJob: { rotate: -6, scale: 1.08, translateX: 1, translateY: -1 },
  menuRun: { rotate: -10, scale: 1.05, translateX: 0.5, translateY: -1 },
  treeView: { rotate: -3, scale: 1.08, translateX: -1.5 },
  listView: { rotate: 4, scale: 0.94, translateX: 1, translateY: 1 },
  wrapLines: { rotate: 11, scale: 0.97, translateX: -1, translateY: 2 },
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
  // tasks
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
  // notes
  backNotes: { rotate: -9, scale: 1.03, translateX: -2 },
  pinNote: { rotate: -16, scale: 1.08, translateY: 1 },
  shareNote: { scale: 1.1, translateY: -1.5 },
  menuNote: { rotate: 3, scale: 1.08, translateX: -2, translateY: -2 },
  displayNotes: { rotate: 10, scale: 0.94, translateX: 0.5, translateY: -1 },
  filterProjectNotes: { rotate: -12, scale: 0.97, translateX: -1.5 },
  // preview
  previewBack: { rotate: -11, scale: 1.05, translateX: -2 },
  previewForward: { rotate: 11, scale: 1.05, translateX: 2 },
  previewBrowser: { rotate: 9, scale: 1.06, translateX: 1.5, translateY: -1.5 },
  pickElement: { rotate: -10, scale: 1.1, translateX: -0.5, translateY: 0.5 },
  devicePreview: { rotate: 8, scale: 1.06 },
  floatPreview: { scale: 1.09, translateX: 1, translateY: -1 },
  menuPreview: { rotate: 8, scale: 1.01, translateX: -2, translateY: -2 },
  zoomOut: { scale: 0.84 },
  zoomIn: { scale: 1.18 },
  zoomReset: { rotate: 45, scale: 1.02 },
  reloadPreview: { rotate: 42, scale: 1.05 },
  stopLoading: { scale: 0.92 },
  closePortForward: { rotate: 90, scale: 0.92 },
  dismissNotice: { rotate: 45, scale: 0.96 },
  removeRecent: { rotate: 10, scale: 0.94, translateY: 0.5 },
  hideDeviceBar: { scale: 0.96, translateY: 1.5 },
  returnTab: { scale: 1.06, translateX: -2 },
  closePreview: { rotate: 90, scale: 1.02 },
  recordPreview: { scale: 1.14 },
  dismissRecording: { rotate: -45, scale: 0.96 },
  // machines
  installMachine: { rotate: -10, scale: 1.09, translateX: 1.5, translateY: -1.5 },
  accessMachine: { rotate: -3, scale: 0.95, translateX: -0.5, translateY: -0.5 },
  retryMachine: { rotate: -34, scale: 1.07 },
}

const REST: PaintTransformValue = { rotate: 0, scale: 1, translateX: 0, translateY: 0 }

/**
 * The glyph's paintTransform while its control is hovered/focused/active.
 * Undefined under Reduce Motion or the stock addon, so the glyph simply sits
 * still; the control's own press squash still applies outside.
 */
export function iconMotionTransform(motion: IconMotion | undefined, lit: boolean): PaintTransformProps | undefined {
  if (!motion || !PATCHED_NATIVE || REDUCED_MOTION) return undefined
  return {
    initial: false,
    animate: lit ? ICON_POSES[motion] : REST,
    transition: { duration: DURATION.quick, ease: [...EASE.out] },
    ...(motion === 'bell' || motion === 'pinNote' ? { origin: [0.5, 0] as [number, number] } : {}),
  }
}
