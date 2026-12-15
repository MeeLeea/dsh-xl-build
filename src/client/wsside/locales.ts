/**
 * Typed locale dictionaries for the ws-side client surfaces. Copy lives here,
 * never inline in components.
 */

/** Dictionary namespace owned by this plugin. */
export const NS = 'ws-side'

/** Simplified Chinese dictionary (the key-set source of truth). */
const zh = {
  'guide.title': '工作区对话',
  'guide.description': '挑一个工作区，在右侧边栏和它对话；主面板保持不变。',
  'picker.heading': '工作区',
  'picker.hint': '选择一个工作区，在右侧边栏开启新对话；主面板不会切换。',
  'picker.loading': '正在加载工作区…',
  'picker.error': '工作区列表加载失败',
  'picker.unavailable': '当前会话没有工作区服务，无法列出工作区。',
  'picker.empty': '还没有任何工作区。',
  'picker.retry': '重试',
  'picker.sessionCount': '{count} 个会话',
  'picker.creating': '正在创建会话…',
  'picker.createFailed': '创建会话失败：{reason}',
  'picker.openAria': '在工作区 {title} 开启侧边对话',
  'chat.tabTitle': '工作区对话',
} as const

/** English dictionary. */
const en = {
  'guide.title': 'Workspace chat',
  'guide.description': 'Pick a workspace and talk to it in the right sidebar; the main panel stays put.',
  'picker.heading': 'Workspaces',
  'picker.hint': 'Pick a workspace to start a sidebar conversation; the main panel never switches.',
  'picker.loading': 'Loading workspaces…',
  'picker.error': 'Failed to load workspaces',
  'picker.unavailable': 'No workspaces service in this session; cannot list workspaces.',
  'picker.empty': 'No workspaces yet.',
  'picker.retry': 'Retry',
  'picker.sessionCount': '{count} sessions',
  'picker.creating': 'Creating session…',
  'picker.createFailed': 'Failed to create a session: {reason}',
  'picker.openAria': 'Open a sidebar conversation in workspace {title}',
  'chat.tabTitle': 'Workspace chat',
} as const

/** Bilingual keys of the ws-side namespace. */
export type WsSideKey = keyof typeof zh & keyof typeof en

export { en, zh }
