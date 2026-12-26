import React, { createContext, useContext, useEffect, useState } from 'react';
import type { ReasoningEffort } from './types';

export type Locale = 'zh-CN' | 'en-US';

export const TWO_HOURS_MS = 2 * 3600 * 1000;

export const HERO_HEADLINES_ZH: readonly string[] = [
  '接下来做什么？',
  '今天想构建什么？',
  '从哪一步开始推进？',
  '把棘手的问题交给我。',
  '准备就绪，随时开始。',
  '有什么想法想落地？',
  '今天攻克哪个难题？',
  '下一步，先解决什么？',
  '从一个清晰的目标开始。',
  '需要一起梳理什么？',
];

export const HERO_HEADLINES_EN: readonly string[] = [
  "What's next?",
  'What shall we build today?',
  'Where would you like to start?',
  'Ready when you are.',
  'What are we solving next?',
  'Turn an idea into reality.',
  "Pick a goal, let's ship it.",
  'What should we tackle first?',
  'Start with a clear objective.',
  "What's on your mind today?",
];

function hashBucketIndex(bucket: number, length: number): number {
  const mixed = (Math.imul(bucket ^ 0x9e3779b9, 2654435761) >>> 0) % length;
  return mixed;
}

/**
 * Deterministic 2-hour window pseudo-random hero headline selector.
 * Guarantees stable display within each 2-hour window and guarantees a fresh
 * headline whenever the 2-hour window rolls over (never repeating the prior window).
 */
export function getRotatingHeroHeadline(locale: Locale, nowMs = Date.now()): string {
  const pool = locale === 'en-US' ? HERO_HEADLINES_EN : HERO_HEADLINES_ZH;
  const bucket = Math.floor(nowMs / TWO_HOURS_MS);
  let idx = hashBucketIndex(bucket, pool.length);
  const prevIdx = hashBucketIndex(bucket - 1, pool.length);
  if (idx === prevIdx && pool.length > 1) {
    idx = (idx + 1) % pool.length;
  }
  return pool[idx] ?? pool[0]!;
}

export function useRotatingHeroHeadline(locale: Locale): string {
  const [bucket, setBucket] = useState(() => Math.floor(Date.now() / TWO_HOURS_MS));

  useEffect(() => {
    const now = Date.now();
    const currentBucket = Math.floor(now / TWO_HOURS_MS);
    if (currentBucket !== bucket) {
      setBucket(currentBucket);
    }
    const msUntilNext = (currentBucket + 1) * TWO_HOURS_MS - now + 60;
    const timer = setTimeout(() => {
      setBucket(Math.floor(Date.now() / TWO_HOURS_MS));
    }, Math.max(1000, msUntilNext));
    return () => clearTimeout(timer);
  }, [bucket]);

  return getRotatingHeroHeadline(locale, bucket * TWO_HOURS_MS);
}

const zhCN = {
  appName: 'Lite Agent',
  newTask: '新建',
  tasks: '任务',
  historySearch: '历史搜索',
  searchPlaceholder: '搜索',
  memoryAndSkills: '记忆与技能',
  collapseSidebar: '折叠侧边栏',
  expandSidebar: '展开侧边栏',
  noFolder: '无文件夹',
  emptyHistory: '暂无历史任务，在右侧输入内容开始新对话。',
  searchResults: '搜索结果',
  noSearchHits: '未找到匹配的历史记录。',
  deleteSessionTooltip: '删除会话',

  // Account & Auth
  notSignedIn: '未登录',
  signIn: '点击登录',
  signOut: '退出登录',
  signInTitle: '登录账户',
  signInNameLabel: '昵称',
  signInNamePlaceholder: '输入你的称呼',
  signInEmailLabel: '邮箱',
  signInEmailPlaceholder: 'name@example.com',
  signInConfirm: '登录',

  // Menus
  settings: '设置',
  theme: '主题',
  themeLight: '浅色',
  themeDark: '深色',
  themeSystem: '跟随系统',
  themeLightMode: '浅色模式',
  themeDarkMode: '暗黑模式',
  language: '语言',
  langZh: '简体中文',
  langEn: 'English',

  // Window controls & Inspector
  toggleInspectorOpen: '打开详情面板',
  toggleInspectorClose: '隐藏详情面板',
  minimize: '最小化',
  maximize: '最大化 / 还原',
  close: '关闭',

  // Main Canvas & Prompt Composer
  heroHeadline: '接下来做什么？',
  composerPlaceholder: '输入任务目标、粘贴代码或提问，Enter 发送，Shift+Enter 换行',
  composerRunningPlaceholder: '运行中：输入追加排队消息，或按 Alt+Enter 立即纠偏',
  addAttachment: '添加附件',
  steerNow: '插队纠偏',
  stopRun: '中止运行',
  send: '发送',
  queuedFollowup: '排队',
  queuedSteer: '纠偏',
  cancelQueued: '取消排队消息',
  selectModelPlaceholder: '请选择模型',
  noModelError: '尚未配置或选择模型，请先在「设置 → 模型」中添加模型提供商并选择模型。',
  goConfigureModel: '前往配置',

  // Workspace Popover
  workspaceTitle: '本地工作区路径',
  workspacePlaceholder: '例如 C:\\Users\\jeff\\project',
  confirm: '确认',
  cancel: '取消',
  clearWorkspace: '清除工作区',

  // Model Selector Popover
  model: '模型',
  reasoningLevel: '推理等级',
  multiAgent: '多智能体',
  noConfiguredModels: '尚未添加模型提供商',
  addModelInSettings: '添加模型提供商',
  scanModels: '刷新可用模型',

  // Reasoning efforts (100% localized in zh-CN!)
  effort_off: '关闭',
  effort_minimal: '极简',
  effort_low: '低',
  effort_medium: '中',
  effort_high: '高',
  effort_xhigh: '超高',
  effort_max: '最高',

  // Permission Mode Chip & Review
  permissionReview: '请求审查',
  permissionFull: '完全权限',
  approvalTitle: '需要审查批准',
  approvalSubagentBadge: '子代理',
  approvalDeny: '拒绝',
  approvalAllowOnce: '允许本次',
  approvalAllowSession: '本会话允许',
  approvalDeniedReason: '用户拒绝执行',

  // Tool cards, Timeline & Reasoning disclosure
  thinkingLabel: '思考',
  actionThinking: '思考',
  actionRead: '读取',
  actionRunCommand: '执行命令',
  actionEditFile: '修改文件',
  actionGeneric: '调用工具',
  masterStepsDone: '已完成 {count} 步操作',
  masterStepsRunning: '正在执行 · 第 {count} 步',
  actionCopy: '复制',
  actionCopied: '已复制',
  actionEdit: '修改并重发',
  actionRecall: '撤回此轮',
  jumpToBottom: '回到底部',
  loadMoreLines: '显示更多',
  timerElapsed: '已耗时',
  timerFinished: '总耗时',
  filePreviewTitle: '文件预览',
  previewLoading: '正在加载预览...',
  previewUnsupportedDesc: '该文件类型暂不支持在侧边栏直接渲染预览。',
  openInFileExplorer: '在文件资源管理器中打开',
  copyCode: '复制',
  copiedCode: '已复制',
  interruptedNote: '已由用户中止',
  toolRunning: '执行中',
  toolDenied: '已拒绝',
  toolError: '失败',
  toolDone: '完成',
  noOutput: '无输出',

  // Delete Session Destructive Dialog
  deleteDialogTitle: '删除会话？',
  deleteDialogWarning: '这个会话将被永久删除。此操作无法撤消。',
  deleteDialogFilesTitle: '将同步删除以下关联文件：',
  deleteDialogNoFiles: '无额外关联文件。',
  fileKindSessionLog: '会话日志',
  fileKindSpill: '溢写缓存',
  fileKindAttachment: '会话附件',

  // Inspector & Context Usage Ring
  inspectorPanelTitle: '详情面板',
  inspectorContext: '上下文用量',
  usageInputWindow: '输入 Token / 总窗口',
  usageOutputTokens: '输出 Token',
  subagentStatusTooltip: '活跃子代理状态',
  diffDrawerTitle: '代码变更审查',
  diffExpandLines: '展开 +{count} 行未修改代码',
  diffEmpty: '暂无代码差异',
  openDiffDrawerTooltip: '在右侧代码审查抽屉中查看 Diff',
  inspectorInput: '输入',
  inspectorOutput: '输出',
  inspectorCacheHit: '缓存命中',
  inspectorCompactions: '压缩次数',
  inspectorSubagents: '子代理',
  inspectorFork: '并行分支',
  inspectorNoSubagents: '暂无活跃子代理',
  inspectorTodos: '待办清单',
  inspectorNoTodos: '暂无待办项',
  inspectorDiffs: '文件变更',
  inspectorNoDiffs: '本次会话暂无文件改动',

  // Memory & Skills View
  memoryHeading: '长期记忆与技能',
  memoryAutoDream: '执行记忆蒸馏',
  memoryAutoDreamRunning: '正在执行记忆蒸馏...',
  memoryAutoDreamDone: '记忆蒸馏已完成',
  memoryCatUser: '用户偏好',
  memoryCatFeedback: '行为纠偏',
  memoryCatProject: '项目背景',
  memoryCatReference: '外部参考',
  memoryTitlePlaceholder: '记忆标题',
  memoryBodyPlaceholder: '记忆内容',
  memoryAdd: '新增记忆',
  memoryListHeading: '长期记忆库',
  memoryEmpty: '暂无记忆条目。',
  skillsListHeading: '技能列表',
  scopeGlobal: '全局',
  scopeProject: '项目',
  scopeAgent: '代理',

  // Settings Modal (pruned & localized)
  settingsAccount: '账号',
  settingsAppearance: '外观与常规',
  settingsModels: '模型',
  settingsTools: '工具与编排',
  settingsMemory: '记忆与技能',
  settingsFilterResults: '筛选结果',
  settingsNoMatches: '未找到匹配的设置项。',
  settingAvatar: '头像',
  settingAvatarHelp: '用于侧边栏账户区显示，仅保存在本地。',
  settingCallAs: 'Lite Agent 应该如何称呼你?',
  settingCallAsPlaceholder: '输入你的称呼',
  settingEmail: '账户邮箱',
  settingNotifications: '审批与任务完成桌面提醒',
  settingLanguage: '界面语言',
  settingTheme: '外观主题',
  settingFontSize: '文字密度',
  fontCompact: '紧凑',
  fontDefault: '标准',
  fontComfortable: '舒适',
  settingShowThinking: '展示推理过程',
  settingAutoInspector: '启动时默认展开右侧详情面板',
  settingMultiAgent: '多智能体编排开关',
  settingParallelLimit: '最大并行只读工具数',
  parallelSuffix: '并发',
  settingDefaultTerminal: '调用终端',
  settingDefaultTerminalHelp: '自动探测本机可用终端并全局绑定命令执行器，系统提示词会同步匹配目标终端语法。',
  terminalAutoOption: '自动推荐',
  terminalRecommendedTag: '推荐',
  settingAutoExtractMem: '回合结束后台提取长期记忆',
  settingAutoDream: '空闲周期自动运行记忆蒸馏',
  settingFastPrefetch: '启用双轨快模型预取',

  // Settings -> Models (Zero-preset dynamic provider onboarding)
  addProviderBtn: '添加模型提供商',
  configuredProvidersEmpty: '尚未配置任何模型提供商，点击下方按钮按需添加。',
  tabThirdParty: '第三方提供商',
  tabCustomApi: '自定义模型 API',
  providerSelectLabel: '选择平台',
  providerNameLabel: '提供商名称',
  providerNamePlaceholder: '例如 我的中转网关',
  providerProtocolLabel: '接口协议',
  protocolOpenAI: 'OpenAI 兼容接口',
  protocolAnthropic: 'Anthropic 接口',
  providerBaseUrlLabel: '接口地址 (Base URL)',
  providerBaseUrlPlaceholder: 'https://api.example.com/v1',
  providerApiKeyLabel: 'API 密钥',
  providerApiKeyPlaceholder: 'sk-...',
  providerModelsLabel: '模型标识',
  providerModelsPlaceholder: '输入模型 ID，多个用逗号分隔',
  probeModelsBtn: '拉取模型',
  probingModels: '拉取中...',
  probeFailed: '拉取失败',
  probeSuccess: '已获取',
  saveProviderBtn: '确认添加',
  removeProviderBtn: '移除',
  editProviderBtn: '编辑',
  collapseEditorBtn: '收起',
  saveChangesBtn: '保存修改',
  deleteProviderBtn: '删除提供商',
  apiKeySectionTitle: 'API 密钥',
  modelsSectionTitle: '模型管理',
  apiKeyUpdatePlaceholder: '输入新密钥以更新（留空保持不变）',
  addModelPlaceholder: '输入模型 ID',
  addModelBtn: '添加模型',
  modelIdField: '模型 ID',
  modelDisplayNameField: '显示名称',
  contextWindowField: '上下文窗口',
  maxOutputTokensField: '最大输出 token 数',
  inputModalitiesField: '输入类型',
  modalityText: '文本',
  modalityImage: '图片',
  keyConfigured: '已配置密钥',
  keyNotSet: '未设密钥',
  modeThirdPartyBadge: '第三方',
  modeCustomBadge: '自定义',
} as const;

export type I18nKey = keyof typeof zhCN;

const enUS: Record<I18nKey, string> = {
  appName: 'Lite Agent',
  newTask: 'New Task',
  tasks: 'Tasks',
  historySearch: 'Search History',
  searchPlaceholder: 'Search',
  memoryAndSkills: 'Memory & Skills',
  collapseSidebar: 'Collapse sidebar',
  expandSidebar: 'Expand sidebar',
  noFolder: 'No folder',
  emptyHistory: 'No tasks yet. Type a prompt on the right to start.',
  searchResults: 'Results',
  noSearchHits: 'No matching history found.',
  deleteSessionTooltip: 'Delete session',

  notSignedIn: 'Not signed in',
  signIn: 'Sign in',
  signOut: 'Sign out',
  signInTitle: 'Sign in',
  signInNameLabel: 'Display name',
  signInNamePlaceholder: 'Enter your name',
  signInEmailLabel: 'Email',
  signInEmailPlaceholder: 'name@example.com',
  signInConfirm: 'Sign in',

  settings: 'Settings',
  theme: 'Theme',
  themeLight: 'Light',
  themeDark: 'Dark',
  themeSystem: 'System',
  themeLightMode: 'Light Mode',
  themeDarkMode: 'Dark Mode',
  language: 'Language',
  langZh: '简体中文',
  langEn: 'English',

  toggleInspectorOpen: 'Show inspector',
  toggleInspectorClose: 'Hide inspector',
  minimize: 'Minimize',
  maximize: 'Maximize / Restore',
  close: 'Close',

  heroHeadline: "What's next?",
  composerPlaceholder: 'Describe a task, paste code, or ask a question. Enter to send, Shift+Enter for newline',
  composerRunningPlaceholder: 'Running: type to queue a follow-up, or Alt+Enter to steer immediately',
  addAttachment: 'Add attachment',
  steerNow: 'Steer',
  stopRun: 'Stop',
  send: 'Send',
  queuedFollowup: 'Queued',
  queuedSteer: 'Steer',
  cancelQueued: 'Cancel queued message',
  selectModelPlaceholder: 'Select model',
  noModelError: 'No model configured or selected. Add a provider and select a model in Settings -> Models first.',
  goConfigureModel: 'Configure',

  workspaceTitle: 'Workspace Folder Path',
  workspacePlaceholder: 'e.g. C:\\Users\\jeff\\project',
  confirm: 'Confirm',
  cancel: 'Cancel',
  clearWorkspace: 'Clear workspace',

  model: 'Model',
  reasoningLevel: 'Reasoning',
  multiAgent: 'Multi-Agent',
  noConfiguredModels: 'No model providers added yet',
  addModelInSettings: 'Add Model Provider',
  scanModels: 'Refresh models',

  effort_off: 'Off',
  effort_minimal: 'Minimal',
  effort_low: 'Low',
  effort_medium: 'Medium',
  effort_high: 'High',
  effort_xhigh: 'Extra High',
  effort_max: 'Max',

  permissionReview: 'Ask to review',
  permissionFull: 'Full access',
  approvalTitle: 'Approval Required',
  approvalSubagentBadge: 'Subagent',
  approvalDeny: 'Deny',
  approvalAllowOnce: 'Allow once',
  approvalAllowSession: 'Allow for session',
  approvalDeniedReason: 'Denied by user',

  thinkingLabel: 'Thinking',
  actionThinking: 'Thinking',
  actionRead: 'Read',
  actionRunCommand: 'Run command',
  actionEditFile: 'Edit file',
  actionGeneric: 'Run tool',
  masterStepsDone: 'Completed {count} steps',
  masterStepsRunning: 'Running · Step {count}',
  actionCopy: 'Copy',
  actionCopied: 'Copied',
  actionEdit: 'Edit & resend',
  actionRecall: 'Recall turn',
  jumpToBottom: 'Jump to bottom',
  loadMoreLines: 'Show more',
  timerElapsed: 'Elapsed',
  timerFinished: 'Duration',
  filePreviewTitle: 'File Preview',
  previewLoading: 'Loading preview...',
  previewUnsupportedDesc: 'This file type cannot be rendered directly in the preview drawer.',
  openInFileExplorer: 'Open in File Explorer',
  copyCode: 'Copy',
  copiedCode: 'Copied',
  interruptedNote: 'Stopped by user',
  toolRunning: 'Running',
  toolDenied: 'Denied',
  toolError: 'Failed',
  toolDone: 'Done',
  noOutput: 'No output',

  deleteDialogTitle: 'Delete session?',
  deleteDialogWarning: 'This session will be permanently deleted. This action cannot be undone.',
  deleteDialogFilesTitle: 'Associated files to be deleted:',
  deleteDialogNoFiles: 'No additional associated files.',
  fileKindSessionLog: 'Session log',
  fileKindSpill: 'Spill cache',
  fileKindAttachment: 'Attachment',

  inspectorPanelTitle: 'Inspector',
  inspectorContext: 'Context Usage',
  usageInputWindow: 'Input / Context Window',
  usageOutputTokens: 'Output Tokens',
  subagentStatusTooltip: 'Active subagents',
  diffDrawerTitle: 'Code Diff Review',
  diffExpandLines: 'Expand +{count} unchanged lines',
  diffEmpty: 'No code changes',
  openDiffDrawerTooltip: 'Review changes in slide-out diff drawer',
  inspectorInput: 'Input',
  inspectorOutput: 'Output',
  inspectorCacheHit: 'Cache Hit',
  inspectorCompactions: 'Compactions',
  inspectorSubagents: 'Subagents',
  inspectorFork: 'Parallel Fork',
  inspectorNoSubagents: 'No active subagents',
  inspectorTodos: 'Todo List',
  inspectorNoTodos: 'No todo items',
  inspectorDiffs: 'File Changes',
  inspectorNoDiffs: 'No file changes in this session',

  memoryHeading: 'Long-Term Memory & Skills',
  memoryAutoDream: 'Distill Memories',
  memoryAutoDreamRunning: 'Distilling memories...',
  memoryAutoDreamDone: 'Memory distillation complete',
  memoryCatUser: 'User',
  memoryCatFeedback: 'Feedback',
  memoryCatProject: 'Project',
  memoryCatReference: 'Reference',
  memoryTitlePlaceholder: 'Memory title',
  memoryBodyPlaceholder: 'Memory content',
  memoryAdd: 'Add Memory',
  memoryListHeading: 'Memories',
  memoryEmpty: 'No memories stored yet.',
  skillsListHeading: 'Skills',
  scopeGlobal: 'Global',
  scopeProject: 'Project',
  scopeAgent: 'Agent',

  settingsAccount: 'Account',
  settingsAppearance: 'Appearance',
  settingsModels: 'Models',
  settingsTools: 'Tools & Agents',
  settingsMemory: 'Memory & Skills',
  settingsFilterResults: 'Matching Settings',
  settingsNoMatches: 'No matching settings found.',
  settingAvatar: 'Avatar',
  settingAvatarHelp: 'Shown in the sidebar profile bar and stored locally only.',
  settingCallAs: 'What should Lite Agent call you?',
  settingCallAsPlaceholder: 'Enter your name',
  settingEmail: 'Email',
  settingNotifications: 'Desktop notifications for approvals & completion',
  settingLanguage: 'Language',
  settingTheme: 'Theme',
  settingFontSize: 'Text density',
  fontCompact: 'Compact',
  fontDefault: 'Default',
  fontComfortable: 'Comfortable',
  settingShowThinking: 'Show reasoning trace',
  settingAutoInspector: 'Open inspector panel on startup',
  settingMultiAgent: 'Enable multi-agent orchestration',
  settingParallelLimit: 'Max parallel read-only tools',
  parallelSuffix: 'parallel',
  settingDefaultTerminal: 'Default Execution Terminal',
  settingDefaultTerminalHelp: 'Auto-discovers local shells and routes all shell tool executions with synchronized prompt syntax.',
  terminalAutoOption: 'Auto',
  terminalRecommendedTag: 'Recommended',
  settingAutoExtractMem: 'Extract long-term memories after turns',
  settingAutoDream: 'Auto-distill memories during idle cycles',
  settingFastPrefetch: 'Enable fast-model memory prefetch',

  addProviderBtn: 'Add Model Provider',
  configuredProvidersEmpty: 'No model providers configured yet. Add one below to get started.',
  tabThirdParty: 'Third-Party Provider',
  tabCustomApi: 'Custom Model API',
  providerSelectLabel: 'Provider',
  providerNameLabel: 'Display Name',
  providerNamePlaceholder: 'e.g. My Gateway',
  providerProtocolLabel: 'Protocol',
  protocolOpenAI: 'OpenAI-Compatible',
  protocolAnthropic: 'Anthropic',
  providerBaseUrlLabel: 'Base URL',
  providerBaseUrlPlaceholder: 'https://api.example.com/v1',
  providerApiKeyLabel: 'API Key',
  providerApiKeyPlaceholder: 'sk-...',
  providerModelsLabel: 'Model IDs',
  providerModelsPlaceholder: 'Model IDs separated by commas',
  probeModelsBtn: 'Fetch Models',
  probingModels: 'Fetching...',
  probeFailed: 'Fetch failed',
  probeSuccess: 'Loaded',
  saveProviderBtn: 'Add Provider',
  removeProviderBtn: 'Remove',
  editProviderBtn: 'Edit',
  collapseEditorBtn: 'Collapse',
  saveChangesBtn: 'Save Changes',
  deleteProviderBtn: 'Delete Provider',
  apiKeySectionTitle: 'API Key',
  modelsSectionTitle: 'Models',
  apiKeyUpdatePlaceholder: 'Enter new API key (leave blank to keep)',
  addModelPlaceholder: 'Enter model ID',
  addModelBtn: 'Add Model',
  modelIdField: 'Model ID',
  modelDisplayNameField: 'Display Name',
  contextWindowField: 'Context Window',
  maxOutputTokensField: 'Max Output Tokens',
  inputModalitiesField: 'Input Modalities',
  modalityText: 'Text',
  modalityImage: 'Image',
  keyConfigured: 'Key saved',
  keyNotSet: 'No key',
  modeThirdPartyBadge: 'Third-Party',
  modeCustomBadge: 'Custom',
};

const DICTS: Record<Locale, Record<I18nKey, string>> = {
  'zh-CN': zhCN,
  'en-US': enUS,
};

interface I18nContextValue {
  locale: Locale;
  t: (key: I18nKey) => string;
  effortLabel: (effort: ReasoningEffort) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'zh-CN',
  t: (k) => zhCN[k],
  effortLabel: (e) => zhCN[`effort_${e}` as I18nKey] ?? e,
});

export const I18nProvider: React.FC<{ locale: Locale; children: React.ReactNode }> = ({
  locale,
  children,
}) => {
  const safeLocale: Locale = locale === 'en-US' ? 'en-US' : 'zh-CN';
  useEffect(() => {
    document.documentElement.lang = safeLocale;
  }, [safeLocale]);

  const dict = DICTS[safeLocale];
  const value: I18nContextValue = {
    locale: safeLocale,
    t: (key) => dict[key] ?? zhCN[key],
    effortLabel: (effort) => dict[`effort_${effort}` as I18nKey] ?? effort,
  };

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
