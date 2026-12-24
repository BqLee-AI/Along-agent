import './chrome-types.js';
import {
  isAllowedPageContextUrl,
  type LocalBrowserApprovalMode,
  type MessageHistoryItem,
  type PageContext,
} from '@along/contracts';
import {
  buildWebConversationUrl,
  type PersonalBotOption,
  type SavedMemoryReceipt,
} from './api-client.js';
import { createChromeConfigStorage, DEFAULT_INSTANCE_ORIGIN } from './config.js';
import { captureActiveTabContext, truncateCodePointsSafe } from './page-context.js';
import {
  pageSnapshotKey,
  SidepanelController,
  type SidepanelControllerDeps,
  type SidepanelState,
} from './state.js';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  children: Array<Node | string> = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/** Create a crisp vector icon in real browsers, falling back gracefully in minimal test DOMs. */
function svgIcon(paths: string[], fallbackText: string, size = 15): Node {
  if (typeof document.createElementNS !== 'function') {
    return document.createTextNode(fallbackText);
  }
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

async function openBrowserTab(url: string): Promise<void> {
  if (chrome?.tabs?.create) {
    await chrome.tabs.create({ url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export function mountSidepanel(
  root: HTMLElement,
  customDeps?: Partial<SidepanelControllerDeps>,
): SidepanelController {
  const controller = new SidepanelController({
    storage: customDeps?.storage ?? createChromeConfigStorage(),
    capturePage: customDeps?.capturePage ?? captureActiveTabContext,
    openTab: customDeps?.openTab ?? openBrowserTab,
    fetchImpl: customDeps?.fetchImpl,
    uuid: customDeps?.uuid,
    localBrowser: customDeps?.localBrowser,
  });

  // Mount persistent DOM containers ONCE so typing, IME composition, and SSE deltas
  // never destroy or blur input elements.
  root.textContent = '';

  const shell = el('div', { class: 'along-panel' });

  // --- Unified 44px Top Header (Custom Along Bot Picker + Icon Actions) ---
  const brandTitleEl = el('span', { class: 'along-title' }, ['Along']);

  let botMenuOpen = false;
  let createSheetOpen = false;

  const botTriggerLabel = el('span', { class: 'bot-trigger-label' }, ['选择 Bot']);
  const botTriggerChevron = el('span', { class: 'bot-trigger-chevron', 'aria-hidden': 'true' }, [
    svgIcon(['M6 9l6 6 6-6'], '▾', 14),
  ]);
  const botTriggerBtn = el(
    'button',
    {
      id: 'along-bot-trigger',
      type: 'button',
      class: 'bot-trigger',
      'aria-label': '选择个人 Bot',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
    },
    [botTriggerLabel, botTriggerChevron],
  );
  const botListEl = el('div', {
    id: 'along-bot-list',
    class: 'bot-menu-list',
    role: 'listbox',
    'aria-label': '个人 Bot 列表',
  });
  const menuCreateBotBtn = el('button', { type: 'button', class: 'bot-menu-create' }, [
    svgIcon(['M12 5v14', 'M5 12h14'], '+', 14),
    el('span', {}, ['新建个人 Bot']),
  ]);
  const botMenuEl = el('div', { id: 'along-bot-menu', class: 'bot-menu', hidden: true }, [
    botListEl,
    el('div', { class: 'bot-menu-divider', 'aria-hidden': 'true' }),
    menuCreateBotBtn,
  ]);
  const botPickerEl = el('div', { id: 'along-bot-picker', class: 'bot-picker', hidden: true }, [
    botTriggerBtn,
    botMenuEl,
  ]);

  function setBotMenuOpen(open: boolean) {
    botMenuOpen = open;
    botMenuEl.hidden = !open;
    botTriggerBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    botPickerEl.className = open ? 'bot-picker bot-picker-open' : 'bot-picker';
  }

  botTriggerBtn.addEventListener('click', (event) => {
    event.stopPropagation?.();
    if (botTriggerBtn.disabled) return;
    setBotMenuOpen(!botMenuOpen);
  });

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', (event) => {
      if (!botMenuOpen) return;
      const target = event.target as Node | null;
      if (target && typeof botPickerEl.contains === 'function' && botPickerEl.contains(target)) {
        return;
      }
      setBotMenuOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (botMenuOpen) setBotMenuOpen(false);
        if (createSheetOpen) setCreateSheetOpen(false);
      }
    });
  }

  const newChatBtn = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      'aria-label': '新会话',
      title: '新会话',
      hidden: true,
    },
    [svgIcon(['M12 5v14', 'M5 12h14'], '+')],
  );
  newChatBtn.addEventListener('click', () => controller.startNewConversation());

  const openWebBtn = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      'aria-label': '在 Web 续聊',
      title: '在 Web 续聊',
      hidden: true,
    },
    [svgIcon(['M7 17L17 7', 'M7 7h10v10'], '↗')],
  );
  openWebBtn.addEventListener('click', () => {
    const { conversationId, instanceOrigin } = controller.state;
    if (!conversationId) return;
    void (customDeps?.openTab ?? openBrowserTab)(
      buildWebConversationUrl(instanceOrigin, conversationId),
    );
  });

  const disconnectBtn = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      'aria-label': '断开配对',
      title: '断开配对',
      hidden: true,
    },
    [svgIcon(['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9'], '断开')],
  );
  disconnectBtn.addEventListener('click', () => void controller.disconnect());

  const header = el('header', { class: 'along-header' }, [
    el('div', { class: 'along-brand' }, [
      el('span', { class: 'along-logo', 'aria-hidden': 'true' }, ['A']),
      brandTitleEl,
      botPickerEl,
    ]),
    el('div', { class: 'header-actions' }, [newChatBtn, openWebBtn, disconnectBtn]),
  ]);

  // --- Inline Create Bot Popover Sheet (triggered from Bot picker dropdown) ---
  const newBotNameInput = el('input', {
    id: 'along-new-bot-name',
    type: 'text',
    class: 'input input-sm',
    maxlength: '200',
    placeholder: '助手名称，例如：网页阅读助手',
    required: true,
  });
  const newBotRoleInput = el('input', {
    id: 'along-new-bot-role',
    type: 'text',
    class: 'input input-sm',
    maxlength: '400',
    placeholder: '可选：擅长做什么（如提炼要点、翻译校对）',
  });
  const newBotCancelBtn = el('button', { type: 'button', class: 'btn-ghost btn-sm' }, ['取消']);
  const newBotSubmitBtn = el('button', { type: 'submit', class: 'btn btn-brand btn-sm' }, [
    '创建并切换',
  ]);
  const newBotForm = el('form', { class: 'create-bot-form' }, [
    el('div', { class: 'create-bot-head' }, [
      el('span', { class: 'create-bot-title' }, ['新建个人 Bot']),
      el('span', { class: 'create-bot-tag' }, ['对话助手']),
    ]),
    newBotNameInput,
    newBotRoleInput,
    el('div', { class: 'create-bot-actions' }, [newBotCancelBtn, newBotSubmitBtn]),
  ]);
  const createBotSheet = el(
    'div',
    { id: 'along-new-bot-sheet', class: 'create-bot-sheet', hidden: true },
    [newBotForm],
  );

  function setCreateSheetOpen(open: boolean) {
    createSheetOpen = open;
    createBotSheet.hidden = !open;
    if (open) {
      setBotMenuOpen(false);
      newBotNameInput.focus();
    } else {
      newBotNameInput.value = '';
      newBotRoleInput.value = '';
    }
  }

  menuCreateBotBtn.addEventListener('click', () => setCreateSheetOpen(true));
  newBotCancelBtn.addEventListener('click', () => setCreateSheetOpen(false));
  newBotForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller
      .createPersonalBot({ name: newBotNameInput.value, role: newBotRoleInput.value })
      .then((ok) => {
        if (ok) setCreateSheetOpen(false);
      });
  });

  // --- Inline Alerts ---
  const errorBox = el('div', { class: 'alert alert-error', role: 'alert', hidden: true });
  const errorTextEl = el('span');
  const retryHistoryBtn = el(
    'button',
    { type: 'button', class: 'chip-btn chip-btn-xs', hidden: true },
    ['重试'],
  );
  retryHistoryBtn.addEventListener('click', () => void controller.retryRefreshHistory());
  errorBox.append(errorTextEl, retryHistoryBtn);

  const noticeBox = el('div', { class: 'alert alert-info', role: 'status', hidden: true });

  // --- Pairing View (Single-focus calm welcome, zero raw URL clutter) ---
  const pairingView = el('div', { class: 'pairing-shell' });
  const pairingForm = el('form', { class: 'pairing-card' });

  const originInput = el('input', {
    id: 'along-origin',
    type: 'url',
    class: 'input',
    value: DEFAULT_INSTANCE_ORIGIN,
    placeholder: DEFAULT_INSTANCE_ORIGIN,
    required: true,
  });
  const apiOriginInput = el('input', {
    id: 'along-api-origin',
    type: 'url',
    class: 'input',
    value: '',
    placeholder: '可选：独立 API 地址（默认与 Web 地址一致）',
  });
  const tokenInput = el('input', {
    id: 'along-token',
    type: 'password',
    class: 'input',
    value: '',
    placeholder: '粘贴配对码（along_ext_…）',
    autocomplete: 'off',
    required: true,
  });
  const pairSubmitBtn = el('button', { type: 'submit', class: 'btn btn-brand' }, ['立即连接']);
  const openConnectorsBtn = el('button', { type: 'button', class: 'link-btn' }, [
    '还没有配对码？去 Along「连接应用」获取 ↗',
  ]);
  openConnectorsBtn.addEventListener('click', () => {
    const base = (originInput.value || DEFAULT_INSTANCE_ORIGIN).trim().replace(/\/+$/, '');
    if (isAllowedPageContextUrl(base)) {
      void (customDeps?.openTab ?? openBrowserTab)(`${base}/connectors?app=extension`);
    }
  });

  const advancedSummaryEl = el('summary', { class: 'advanced-summary' }, [
    `连接目标：${DEFAULT_INSTANCE_ORIGIN}`,
  ]);
  function updateTargetSummary() {
    const activeTarget =
      (apiOriginInput.value || '').trim() ||
      (originInput.value || '').trim() ||
      DEFAULT_INSTANCE_ORIGIN;
    advancedSummaryEl.textContent = `连接目标：${activeTarget}`;
  }
  originInput.addEventListener('input', () => {
    // Switching Web instance clears any stale standalone API override so tokens are never sent to a previous host.
    if (apiOriginInput.value !== '') apiOriginInput.value = '';
    updateTargetSummary();
  });
  apiOriginInput.addEventListener('input', updateTargetSummary);

  const advancedApiDetails = el('details', { class: 'advanced-origin' }, [
    advancedSummaryEl,
    el('div', { class: 'advanced-fields' }, [
      el('label', { for: 'along-origin', class: 'field-label' }, ['Along Web 地址']),
      originInput,
      el('label', { for: 'along-api-origin', class: 'field-label' }, ['独立 API 地址（可选）']),
      apiOriginInput,
    ]),
  ]);

  pairingForm.append(
    el('div', { class: 'pairing-hero' }, [
      el('span', { class: 'pairing-logo', 'aria-hidden': 'true' }, ['A']),
      el('h1', { class: 'pairing-heading' }, ['连接 Along 侧栏']),
      el('p', { class: 'muted' }, ['浏览网页时随时提问，仅在你主动点击时读取当前页。']),
    ]),
    el('div', { class: 'pairing-field' }, [
      el('label', { for: 'along-token', class: 'sr-only' }, ['配对码']),
      tokenInput,
    ]),
    pairSubmitBtn,
    openConnectorsBtn,
    advancedApiDetails,
  );
  pairingForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller.pair(originInput.value, tokenInput.value, true, apiOriginInput.value);
  });
  pairingView.append(pairingForm);

  // --- Workspace View (Copilot / Codex clean thread + unified floating composer) ---
  const workspaceView = el('div', { class: 'along-workspace', hidden: true });

  const timeline = el('main', { class: 'timeline', 'aria-label': '对话记录' });

  const quickSummarizeBtn = el('button', { type: 'button', class: 'starter-chip' }, [
    '总结当前页要点',
  ]);
  const quickExtractBtn = el('button', { type: 'button', class: 'starter-chip' }, [
    '提取待办与关键日期',
  ]);

  const emptyHintEl = el('div', { class: 'empty-hint' }, [
    el('span', { class: 'welcome-logo', 'aria-hidden': 'true' }, ['A']),
    el('p', { class: 'welcome-title' }, ['想聊聊当前网页，还是直接提问？']),
    el('p', { class: 'muted' }, ['浏览时不会采集任何页面；点下方「当前页」才会附带正文。']),
    el('div', { class: 'starter-list' }, [quickSummarizeBtn, quickExtractBtn]),
  ]);

  const firstBotNameInput = el('input', {
    id: 'along-first-bot-name',
    type: 'text',
    class: 'input',
    value: '网页阅读助手',
    maxlength: '200',
    placeholder: '给你的侧栏助手起个名字',
    required: true,
  });
  const firstBotSubmitBtn = el('button', { type: 'submit', class: 'btn btn-brand' }, [
    '创建并开始使用',
  ]);
  const firstBotForm = el('form', { class: 'first-bot-form' }, [
    el('label', { for: 'along-first-bot-name', class: 'sr-only' }, ['助手名称']),
    firstBotNameInput,
    firstBotSubmitBtn,
  ]);
  firstBotForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller.createPersonalBot({
      name: firstBotNameInput.value || '网页阅读助手',
      role: '网页阅读与信息整理',
    });
  });
  const noBotHintEl = el('div', { id: 'along-empty-no-bot', class: 'empty-hint', hidden: true }, [
    el('span', { class: 'welcome-logo', 'aria-hidden': 'true' }, ['A']),
    el('p', { class: 'welcome-title' }, ['先建一个侧栏助手']),
    el('p', { class: 'muted' }, ['无需离开当前网页，一键创建个人对话 Bot 即可开始提问。']),
    firstBotForm,
  ]);

  const messageListEl = el('div', { class: 'message-list' });
  const streamingBodyEl = el('div', { class: 'msg-body' });
  const streamingBubbleEl = el(
    'article',
    { class: 'msg msg-assistant msg-streaming', 'aria-busy': 'true', hidden: true },
    [streamingBodyEl],
  );
  timeline.append(noBotHintEl, emptyHintEl, messageListEl, streamingBubbleEl);

  // --- Local Browser Tab Takeover Control Bar (above composer, independent of page-context pills) ---
  const localModeOptionHigh = el('option', { value: 'high_impact' }, ['高风险动作前确认']);
  const localModeOptionEvery = el('option', { value: 'every_action' }, ['每步操作都确认']);
  const localModeSelect = el(
    'select',
    {
      id: 'along-local-mode-select',
      class: 'local-mode-select',
      'aria-label': '本机接管确认模式',
    },
    [localModeOptionHigh, localModeOptionEvery],
  );
  localModeSelect.addEventListener('change', () => {
    const mode: LocalBrowserApprovalMode =
      localModeSelect.value === 'every_action' ? 'every_action' : 'high_impact';
    controller.setLocalBrowserApprovalMode(mode);
  });

  const localTakeoverBtn = el(
    'button',
    {
      id: 'along-local-takeover-btn',
      type: 'button',
      class: 'local-btn local-btn-brand',
    },
    ['接管当前标签页'],
  );
  localTakeoverBtn.addEventListener('click', () => {
    void controller.startLocalBrowserTakeover();
  });

  const localIdleRow = el('div', { id: 'along-local-idle-row', class: 'local-bar-row' }, [
    el('div', { class: 'local-bar-heading' }, [
      el('span', { class: 'local-bar-title' }, ['本机标签页接管']),
      localModeSelect,
    ]),
    localTakeoverBtn,
  ]);

  const localOriginBadge = el('span', {
    id: 'along-local-origin',
    class: 'badge badge-brand local-origin-badge',
  });
  const localActivityEl = el('span', {
    id: 'along-local-activity',
    class: 'local-activity-text',
  });
  const localStopBtn = el(
    'button',
    {
      id: 'along-local-stop-btn',
      type: 'button',
      class: 'local-btn local-btn-danger',
    },
    ['停止控制'],
  );
  localStopBtn.addEventListener('click', () => {
    void controller.stopLocalBrowserTakeover('user_stopped');
  });

  const localActiveRow = el(
    'div',
    { id: 'along-local-active-row', class: 'local-bar-row local-bar-active', hidden: true },
    [
      el('div', { class: 'local-active-meta' }, [
        el('div', { class: 'local-active-top' }, [
          el('span', { class: 'local-live-dot', 'aria-hidden': 'true' }),
          localOriginBadge,
        ]),
        localActivityEl,
      ]),
      localStopBtn,
    ],
  );

  const localOriginPromptText = el('div', {
    id: 'along-local-origin-prompt-text',
    class: 'local-prompt-text',
  });
  const localGrantOriginBtn = el(
    'button',
    {
      id: 'along-local-grant-origin-btn',
      type: 'button',
      class: 'local-btn local-btn-brand',
    },
    ['允许继续控制此站点'],
  );
  localGrantOriginBtn.addEventListener('click', () => {
    void controller.grantLocalBrowserOrigin();
  });
  const localOriginCard = el(
    'div',
    { id: 'along-local-origin-card', class: 'local-prompt-card local-prompt-warn', hidden: true },
    [localOriginPromptText, el('div', { class: 'local-prompt-actions' }, [localGrantOriginBtn])],
  );

  const localApprovalSummary = el('div', {
    id: 'along-local-approval-summary',
    class: 'local-approval-summary',
  });
  const localApprovalTarget = el('div', {
    id: 'along-local-approval-target',
    class: 'local-approval-meta',
  });
  const localApprovalUrl = el('div', {
    id: 'along-local-approval-url',
    class: 'local-approval-meta local-approval-url',
  });
  const localApprovalReason = el('div', {
    id: 'along-local-approval-reason',
    class: 'local-approval-reason',
  });
  const localApproveBtn = el(
    'button',
    {
      id: 'along-local-approve-btn',
      type: 'button',
      class: 'local-btn local-btn-brand',
    },
    ['批准并继续'],
  );
  localApproveBtn.addEventListener('click', () => {
    void controller.decideLocalBrowserPendingAction('approve');
  });
  const localDenyBtn = el(
    'button',
    {
      id: 'along-local-deny-btn',
      type: 'button',
      class: 'local-btn local-btn-ghost',
    },
    ['拒绝'],
  );
  localDenyBtn.addEventListener('click', () => {
    void controller.decideLocalBrowserPendingAction('deny');
  });
  const localApprovalCard = el(
    'div',
    {
      id: 'along-local-approval-card',
      class: 'local-prompt-card local-prompt-danger',
      hidden: true,
    },
    [
      el('div', { class: 'local-approval-badge' }, ['高风险动作确认']),
      localApprovalSummary,
      localApprovalTarget,
      localApprovalUrl,
      localApprovalReason,
      el('div', { class: 'local-prompt-actions' }, [localDenyBtn, localApproveBtn]),
    ],
  );

  const localFeedbackEl = el('div', {
    id: 'along-local-feedback',
    class: 'local-feedback',
    hidden: true,
  });

  const localBrowserBar = el(
    'section',
    {
      id: 'along-local-browser-bar',
      class: 'local-browser-bar',
      'aria-label': '本机标签页接管控制条',
    },
    [localIdleRow, localActiveRow, localOriginCard, localApprovalCard, localFeedbackEl],
  );

  // --- Unified Floating Composer Card ---
  const composerDock = el('div', { class: 'composer-dock' });
  const composer = el('form', { class: 'composer-box' });
  const previewContainer = el('div', { class: 'preview-slot', hidden: true });

  const textarea = el('textarea', {
    id: 'along-draft',
    class: 'composer-textarea',
    rows: '2',
    placeholder: '向 Along 提问…（Enter 发送，Shift+Enter 换行）',
  });
  let composing = false;
  textarea.addEventListener('compositionstart', () => {
    composing = true;
  });
  textarea.addEventListener('compositionend', () => {
    composing = false;
    controller.setDraftText(textarea.value);
  });
  textarea.addEventListener('input', () => {
    controller.setDraftText(textarea.value);
  });
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !composing && !event.isComposing) {
      event.preventDefault();
      void controller.sendMessage();
    }
  });

  function applyQuickStarter(prompt: string) {
    textarea.value = prompt;
    controller.setDraftText(prompt);
    void controller.attachContext('page');
    textarea.focus();
  }
  quickSummarizeBtn.addEventListener('click', () =>
    applyQuickStarter('请帮我总结这篇网页的核心要点'),
  );
  quickExtractBtn.addEventListener('click', () =>
    applyQuickStarter('请从当前网页中提取待办事项和关键时间点'),
  );

  const attachPageBtn = el('button', { type: 'button', class: 'tool-pill' }, [
    svgIcon(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'], '+', 13),
    el('span', {}, ['当前页']),
  ]);
  attachPageBtn.addEventListener('click', () => void controller.attachContext('page'));

  const attachSelBtn = el('button', { type: 'button', class: 'tool-pill' }, [
    svgIcon(['M4 7h16', 'M4 12h10', 'M4 17h13'], '”', 13),
    el('span', {}, ['选中内容']),
  ]);
  attachSelBtn.addEventListener('click', () => void controller.attachContext('selection'));

  const sendBtn = el(
    'button',
    { type: 'submit', class: 'send-circle', 'aria-label': '发送', title: '发送' },
    [svgIcon(['M12 19V5', 'M5 12l7-7 7 7'], '↑', 15)],
  );
  const stopBtn = el(
    'button',
    {
      type: 'button',
      class: 'send-circle stop-circle',
      'aria-label': '停止生成',
      title: '停止生成',
      hidden: true,
    },
    [svgIcon(['M6 6h12v12H6z'], '■', 12)],
  );
  stopBtn.addEventListener('click', () => void controller.stopStreaming());

  const composerFooter = el('div', { class: 'composer-footer' }, [
    el('div', { class: 'composer-tools' }, [attachPageBtn, attachSelBtn]),
    el('div', { class: 'composer-submit' }, [sendBtn, stopBtn]),
  ]);

  composer.append(previewContainer, textarea, composerFooter);
  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller.sendMessage();
  });
  composerDock.append(localBrowserBar, composer);

  workspaceView.append(createBotSheet, timeline, composerDock);
  shell.append(header, errorBox, noticeBox, pairingView, workspaceView);
  root.append(shell);

  // Track previous slices so we only touch DOM nodes that actually changed.
  let lastBots: PersonalBotOption[] | null = null;
  let lastSelectedBotId: string | null = null;
  let lastMessages: MessageHistoryItem[] | null = null;
  let lastMemoryReceipts: Record<string, SavedMemoryReceipt> | null = null;
  let lastAttachedPage: PageContext | null | undefined = undefined;
  let lastTokenClearNonce = -1;
  let lastOriginSynced = '';
  let lastApiOriginSynced: string | null | undefined = undefined;

  function renderBots(bots: PersonalBotOption[], selectedBotId: string | null) {
    botListEl.textContent = '';
    const activeBot = bots.find((b) => b.id === selectedBotId) ?? bots[0] ?? null;
    botTriggerLabel.textContent = activeBot ? activeBot.name : '创建个人 Bot';
    if (bots.length === 0) {
      botListEl.append(el('div', { class: 'bot-menu-empty' }, ['当前还没有个人 Bot']));
      return;
    }
    for (const bot of bots) {
      const selected = bot.id === selectedBotId;
      const optionBtn = el(
        'button',
        {
          type: 'button',
          role: 'option',
          class: selected ? 'bot-menu-item bot-menu-item-active' : 'bot-menu-item',
          'aria-selected': selected ? 'true' : 'false',
          'data-bot-id': bot.id,
        },
        [
          el('div', { class: 'bot-menu-item-text' }, [
            el('span', { class: 'bot-menu-item-name' }, [bot.name]),
            ...(bot.role ? [el('span', { class: 'bot-menu-item-role' }, [bot.role])] : []),
          ]),
          ...(selected
            ? [
                el('span', { class: 'bot-menu-check', 'aria-hidden': 'true' }, [
                  svgIcon(['M20 6L9 17l-5-5'], '✓', 14),
                ]),
              ]
            : []),
        ],
      );
      optionBtn.addEventListener('click', () => {
        setBotMenuOpen(false);
        controller.selectBot(bot.id);
      });
      botListEl.append(optionBtn);
    }
  }

  function renderMessages(state: SidepanelState) {
    messageListEl.textContent = '';
    for (const msg of state.messages) {
      const bubble = el('article', {
        class: `msg msg-${msg.role}`,
        'data-message-id': msg.message_id,
      });
      if (msg.role === 'user' && msg.page_context) {
        const badgeRow = el('div', { class: 'source-meta' }, [
          el('span', { class: 'badge' }, [
            msg.page_context.mode === 'selection' ? '选中内容' : '当前页',
          ]),
          ...(msg.page_context.truncated
            ? [el('span', { class: 'badge badge-warn' }, ['已截断'])]
            : []),
        ]);
        const titleEl = isAllowedPageContextUrl(msg.page_context.url)
          ? el(
              'a',
              {
                class: 'source-link',
                href: msg.page_context.url,
                target: '_blank',
                rel: 'noopener noreferrer',
              },
              [msg.page_context.title],
            )
          : el('span', { class: 'source-link' }, [msg.page_context.title]);
        bubble.append(el('div', { class: 'source-card' }, [badgeRow, titleEl]));
      }
      bubble.append(el('div', { class: 'msg-body' }, [msg.content]));
      const isDurableReply =
        msg.role === 'assistant' &&
        msg.content.trim() &&
        !msg.message_id.startsWith('local-') &&
        Boolean(state.conversationId);
      if (isDurableReply) {
        const memKey = `reply:${msg.message_id}`;
        const receipt = state.memoryReceipts[memKey];
        const saveMemBtn = el(
          'button',
          { type: 'button', class: 'chip-btn chip-btn-xs', disabled: Boolean(receipt) },
          [receipt ? `已存记忆 v${receipt.revision}` : '存入记忆'],
        );
        saveMemBtn.addEventListener('click', () => {
          const firstLine = msg.content.split('\n')[0] ?? '';
          const title = truncateCodePointsSafe(firstLine, 80).text || '侧栏协作要点';
          const convId = controller.state.conversationId;
          void controller.saveToPersonalMemory({
            key: memKey,
            title,
            summary: msg.content,
            scope: `侧栏会话 ${convId ?? ''}`.trim(),
            ...(convId
              ? {
                  source: {
                    kind: 'chat' as const,
                    conversationId: convId,
                    messageId: msg.message_id,
                  },
                }
              : {}),
          });
        });

        const standingBtn = el('button', { type: 'button', class: 'chip-btn chip-btn-xs' }, [
          '转为常事',
        ]);
        standingBtn.addEventListener('click', () => {
          void controller.openStandingPrefillFromReply(msg.message_id);
        });
        bubble.append(el('div', { class: 'msg-actions' }, [saveMemBtn, standingBtn]));
      }
      messageListEl.append(bubble);
    }
  }

  function renderPreview(state: SidepanelState) {
    const page = state.attachedPage;
    previewContainer.textContent = '';
    if (!page) {
      previewContainer.hidden = true;
      return;
    }
    previewContainer.hidden = false;
    const removeBtn = el(
      'button',
      { type: 'button', class: 'preview-remove', 'aria-label': '移除附带网页', title: '移除' },
      ['×'],
    );
    removeBtn.addEventListener('click', () => controller.removeAttachedPage());

    const pageMemKey = pageSnapshotKey(page);
    const pageReceipt = state.memoryReceipts[pageMemKey];
    const savePageMemBtn = el(
      'button',
      { type: 'button', class: 'chip-btn chip-btn-xs', disabled: Boolean(pageReceipt) },
      [pageReceipt ? `已存 v${pageReceipt.revision}` : '存记忆'],
    );
    savePageMemBtn.addEventListener('click', () => {
      void controller.saveAttachedPageToMemory();
    });

    const pageStandingBtn = el('button', { type: 'button', class: 'chip-btn chip-btn-xs' }, [
      '转常事',
    ]);
    pageStandingBtn.addEventListener('click', () => {
      void controller.openStandingPrefillFromPage();
    });

    const snippet = truncateCodePointsSafe(page.content.replace(/\s+/g, ' ').trim(), 160);
    const previewChip = el('section', { class: 'attached-pill', 'aria-label': '已附带网页预览' }, [
      el('div', { class: 'attached-top' }, [
        el('div', { class: 'attached-info' }, [
          el('span', { class: 'badge badge-brand' }, [
            page.mode === 'selection' ? '选中' : '当前页',
          ]),
          el('span', { class: 'attached-title', title: page.url }, [page.title]),
          ...(page.truncated ? [el('span', { class: 'badge badge-warn' }, ['截断'])] : []),
        ]),
        removeBtn,
      ]),
      el('p', { class: 'attached-snippet' }, [
        snippet.truncated ? `${snippet.text}…` : snippet.text,
      ]),
      el('div', { class: 'attached-actions' }, [savePageMemBtn, pageStandingBtn]),
    ]);
    previewContainer.append(previewChip);
  }

  function render(state: SidepanelState) {
    const isReady = state.status === 'ready';

    // Header
    brandTitleEl.hidden = isReady;
    botPickerEl.hidden = !isReady;
    newChatBtn.hidden = !isReady || state.bots.length === 0;
    openWebBtn.hidden = !isReady || !state.conversationId;
    disconnectBtn.hidden = !isReady;

    // Alerts
    if (state.error) {
      errorBox.hidden = false;
      errorTextEl.textContent = state.error;
      retryHistoryBtn.hidden = !state.pendingHistoryRefresh;
    } else {
      errorBox.hidden = true;
      retryHistoryBtn.hidden = true;
    }
    if (state.notice) {
      noticeBox.hidden = false;
      noticeBox.textContent = state.notice;
    } else {
      noticeBox.hidden = true;
    }

    // Always honor token-clear events immediately (including right after successful pairing).
    if (state.tokenClearNonce !== lastTokenClearNonce) {
      lastTokenClearNonce = state.tokenClearNonce;
      tokenInput.value = '';
    }

    // Pairing view vs workspace view
    pairingView.hidden = isReady;
    workspaceView.hidden = !isReady;

    if (!isReady) {
      if (state.instanceOrigin !== lastOriginSynced) {
        lastOriginSynced = state.instanceOrigin;
        originInput.value = state.instanceOrigin;
      }
      if (state.apiOrigin !== lastApiOriginSynced) {
        lastApiOriginSynced = state.apiOrigin;
        apiOriginInput.value = state.apiOrigin ?? '';
      }
      updateTargetSummary();
      pairSubmitBtn.disabled = state.status === 'connecting';
      pairSubmitBtn.textContent = state.status === 'connecting' ? '正在连接…' : '立即连接';

      // Immediately wipe hidden workspace DOM nodes so sensitive drafts/history never linger after 401/disconnect.
      if (textarea.value !== '') textarea.value = '';
      if (firstBotNameInput.value !== '网页阅读助手') firstBotNameInput.value = '网页阅读助手';
      if (lastMessages === null || lastMessages.length > 0) {
        messageListEl.textContent = '';
        lastMessages = [];
      }
      streamingBubbleEl.hidden = true;
      streamingBodyEl.textContent = '';
      if (lastAttachedPage !== null) {
        previewContainer.textContent = '';
        previewContainer.hidden = true;
        lastAttachedPage = null;
      }
      if (lastBots === null || lastBots.length > 0 || lastSelectedBotId !== null) {
        botListEl.textContent = '';
        botTriggerLabel.textContent = '选择 Bot';
        lastBots = [];
        lastSelectedBotId = null;
      }
      setBotMenuOpen(false);
      setCreateSheetOpen(false);
      localIdleRow.hidden = false;
      localActiveRow.hidden = true;
      localOriginCard.hidden = true;
      localApprovalCard.hidden = true;
      localFeedbackEl.hidden = true;
      localFeedbackEl.textContent = '';
      lastMemoryReceipts = null;
      return;
    }

    const isStreaming = Boolean(state.streaming);
    const isBusy = isStreaming || state.capturingPage || state.creatingBot;
    const hasBots = state.bots.length > 0;

    // Bots
    if (state.bots !== lastBots || state.selectedBotId !== lastSelectedBotId) {
      renderBots(state.bots, state.selectedBotId);
      lastBots = state.bots;
      lastSelectedBotId = state.selectedBotId;
    }
    botTriggerBtn.disabled = isStreaming || state.creatingBot;
    menuCreateBotBtn.disabled = isStreaming || state.creatingBot;
    newChatBtn.disabled = isStreaming || state.creatingBot;
    firstBotNameInput.disabled = state.creatingBot;
    firstBotSubmitBtn.disabled = state.creatingBot;
    firstBotSubmitBtn.textContent = state.creatingBot ? '正在创建…' : '创建并开始使用';
    newBotNameInput.disabled = isStreaming || state.creatingBot;
    newBotRoleInput.disabled = isStreaming || state.creatingBot;
    newBotSubmitBtn.disabled = isStreaming || state.creatingBot;
    newBotSubmitBtn.textContent = state.creatingBot ? '创建中…' : '创建并切换';

    // Empty hint vs Zero-Bot quick create
    noBotHintEl.hidden = hasBots;
    emptyHintEl.hidden = !hasBots || state.messages.length > 0 || isStreaming;
    quickSummarizeBtn.disabled = isBusy || !hasBots;
    quickExtractBtn.disabled = isBusy || !hasBots;
    composerDock.hidden = !hasBots;

    // Messages
    if (state.messages !== lastMessages || state.memoryReceipts !== lastMemoryReceipts) {
      renderMessages(state);
      lastMessages = state.messages;
    }

    // Streaming delta
    if (state.streaming) {
      streamingBubbleEl.hidden = false;
      streamingBodyEl.textContent =
        state.streaming.text ||
        (state.streaming.stopping ? '正在停止…' : state.streaming.goalStatus || '正在思考…');
    } else {
      streamingBubbleEl.hidden = true;
      streamingBodyEl.textContent = '';
    }

    // Attached page preview inside composer
    if (state.attachedPage !== lastAttachedPage || state.memoryReceipts !== lastMemoryReceipts) {
      renderPreview(state);
      lastAttachedPage = state.attachedPage;
    }
    lastMemoryReceipts = state.memoryReceipts;

    // Context pill active state
    attachPageBtn.disabled = isBusy;
    attachSelBtn.disabled = isBusy;
    attachPageBtn.className =
      state.attachedPage?.mode === 'page' ? 'tool-pill tool-pill-active' : 'tool-pill';
    attachSelBtn.className =
      state.attachedPage?.mode === 'selection' ? 'tool-pill tool-pill-active' : 'tool-pill';

    // Local browser single-tab takeover bar
    const lb = state.localBrowser;
    const lbActive = lb.phase === 'active' || lb.phase === 'stopping';
    localIdleRow.hidden = lbActive;
    localActiveRow.hidden = !lbActive;
    localModeSelect.value = lb.approvalMode;
    localModeSelect.disabled = lb.phase !== 'idle';
    localTakeoverBtn.disabled = lb.phase !== 'idle';
    localTakeoverBtn.textContent = lb.phase === 'requesting' ? '正在授权…' : '接管当前标签页';

    if (lbActive && lb.lease) {
      let currentOrigin = lb.lease.initial_origin;
      try {
        currentOrigin = new URL(lb.lease.current_url).origin;
      } catch {
        currentOrigin = lb.lease.initial_origin;
      }
      localOriginBadge.textContent = currentOrigin;
      localActivityEl.textContent = lb.activityLabel || '已接管当前标签页';
      localStopBtn.disabled = lb.phase === 'stopping';
      localStopBtn.textContent = lb.phase === 'stopping' ? '正在停止…' : '停止控制';
    }

    if (lbActive && lb.originPrompt) {
      localOriginCard.hidden = false;
      localOriginPromptText.textContent = `页面已跳转到新站点：${lb.originPrompt.origin}`;
      localGrantOriginBtn.disabled = lb.grantingOrigin;
      localGrantOriginBtn.textContent = lb.grantingOrigin ? '正在放行…' : '允许继续控制此站点';
    } else {
      localOriginCard.hidden = true;
    }

    if (lbActive && lb.pendingAction) {
      localApprovalCard.hidden = false;
      localApprovalSummary.textContent = lb.pendingAction.summary;
      localApprovalTarget.textContent = `目标控件：${lb.pendingAction.target_label || lb.pendingAction.action_type}（${lb.pendingAction.action_type}）`;
      localApprovalUrl.textContent = `页面：${lb.pendingAction.target_url}`;
      localApprovalReason.textContent = `原因：${lb.pendingAction.risk_reason}`;
      localApproveBtn.disabled = lb.decidingApproval;
      localDenyBtn.disabled = lb.decidingApproval;
      localApproveBtn.textContent = lb.decidingApproval ? '提交中…' : '批准并继续';
    } else {
      localApprovalCard.hidden = true;
    }

    if (lb.error) {
      localFeedbackEl.hidden = false;
      localFeedbackEl.className = 'local-feedback local-feedback-error';
      localFeedbackEl.textContent = lb.error;
    } else if (lb.notice) {
      localFeedbackEl.hidden = false;
      localFeedbackEl.className = 'local-feedback local-feedback-info';
      localFeedbackEl.textContent = lb.notice;
    } else {
      localFeedbackEl.hidden = true;
      localFeedbackEl.textContent = '';
    }

    // Sync textarea only when controller cleared or replaced draft programmatically
    if (textarea.value !== state.draftText && !composing) {
      textarea.value = state.draftText;
    }
    textarea.disabled = isStreaming;

    sendBtn.hidden = isStreaming;
    sendBtn.disabled =
      isBusy || !state.selectedBotId || (!state.draftText.trim() && !state.attachedPage);
    stopBtn.hidden = !isStreaming;
    stopBtn.disabled = Boolean(state.streaming?.stopping);
  }

  controller.subscribe(render);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', () => {
      void controller.stopLocalBrowserTakeover('panel_closed');
    });
  }
  void controller.initialize();
  return controller;
}

if (typeof document !== 'undefined') {
  const mountEl = document.getElementById('app');
  if (mountEl) {
    mountSidepanel(mountEl);
  }
}
