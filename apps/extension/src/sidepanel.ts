import './chrome-types.js';
import {
  isAllowedPageContextUrl,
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
  });

  // Mount persistent DOM containers ONCE so typing, IME composition, and SSE deltas
  // never destroy or blur input elements.
  root.textContent = '';

  const shell = el('div', { class: 'along-panel' });

  // --- Header ---
  const subtitleEl = el('p', { class: 'along-subtitle' }, ['按需携带网页上下文 · 零静默采集']);
  const disconnectBtn = el(
    'button',
    { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-label': '断开配对', hidden: true },
    ['断开'],
  );
  disconnectBtn.addEventListener('click', () => void controller.disconnect());

  const header = el('header', { class: 'along-header' }, [
    el('div', { class: 'along-brand' }, [
      el('span', { class: 'along-logo', 'aria-hidden': 'true' }, ['A']),
      el('div', { class: 'along-brand-text' }, [
        el('h1', { class: 'along-title' }, ['Along 侧栏']),
        subtitleEl,
      ]),
    ]),
    disconnectBtn,
  ]);

  // --- Alerts & History Retry ---
  const errorBox = el('div', { class: 'alert alert-error', role: 'alert', hidden: true });
  const errorTextEl = el('span');
  const retryHistoryBtn = el(
    'button',
    { type: 'button', class: 'btn btn-ghost btn-xs', hidden: true },
    ['重新读取历史'],
  );
  retryHistoryBtn.addEventListener('click', () => void controller.retryRefreshHistory());
  errorBox.append(errorTextEl, retryHistoryBtn);

  const noticeBox = el('div', { class: 'alert alert-info', role: 'status', hidden: true });

  // --- Pairing View (persistent form & inputs) ---
  const pairingForm = el('form', { class: 'card pairing-form' });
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
    placeholder: 'along_ext_...',
    autocomplete: 'off',
    required: true,
  });
  const pairSubmitBtn = el('button', { type: 'submit', class: 'btn btn-primary' }, ['连接并配对']);
  const openDevicesBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, [
    '打开 Along「设备」页面签发令牌',
  ]);
  openDevicesBtn.addEventListener('click', () => {
    const base = (originInput.value || DEFAULT_INSTANCE_ORIGIN).trim().replace(/\/+$/, '');
    if (isAllowedPageContextUrl(base)) {
      void (customDeps?.openTab ?? openBrowserTab)(`${base}/devices`);
    }
  });

  const advancedApiDetails = el('details', { class: 'advanced-origin' }, [
    el('summary', { class: 'field-label' }, ['高级设置：分离 API 地址（本地直连 3000 时使用）']),
    el('label', { for: 'along-api-origin', class: 'field-label' }, ['独立 API 地址（可选）']),
    apiOriginInput,
  ]);

  pairingForm.append(
    el('p', { class: 'muted' }, [
      '请在 Along Web「设置 → 设备」中生成命名配对令牌后粘贴到此处。扩展仅在您点击后读取当前页，不会采集浏览历史。',
    ]),
    el('label', { for: 'along-origin', class: 'field-label' }, ['Along Web 地址']),
    originInput,
    advancedApiDetails,
    el('label', { for: 'along-token', class: 'field-label' }, ['配对令牌']),
    tokenInput,
    el('div', { class: 'row-actions' }, [pairSubmitBtn, openDevicesBtn]),
  );
  pairingForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller.pair(originInput.value, tokenInput.value, true, apiOriginInput.value);
  });

  // --- Workspace View (persistent toolbar, timeline, preview, composer) ---
  const workspaceView = el('div', { class: 'along-workspace', hidden: true });

  const botSelect = el('select', { class: 'select', 'aria-label': '选择个人 Bot' });
  botSelect.addEventListener('change', () => controller.selectBot(botSelect.value));

  const newChatBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['新会话']);
  newChatBtn.addEventListener('click', () => controller.startNewConversation());

  const openWebBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', hidden: true }, [
    '在 Web 续聊',
  ]);
  openWebBtn.addEventListener('click', () => {
    const { conversationId, instanceOrigin } = controller.state;
    if (!conversationId) return;
    void (customDeps?.openTab ?? openBrowserTab)(
      buildWebConversationUrl(instanceOrigin, conversationId),
    );
  });

  const toolbar = el('div', { class: 'toolbar' }, [botSelect, newChatBtn, openWebBtn]);

  const timeline = el('main', { class: 'timeline', 'aria-label': '对话记录' });
  const emptyHintEl = el('div', { class: 'empty-hint' }, [
    el('p', {}, ['可以直接发消息，或先点击下方「带上当前页」/「带上选中内容」再提问。']),
    el('p', { class: 'muted' }, ['切换标签页或浏览网页不会向服务端发送任何页面内容。']),
  ]);
  const messageListEl = el('div', { class: 'message-list' });
  const streamingBodyEl = el('div', { class: 'msg-body' });
  const streamingBubbleEl = el(
    'article',
    { class: 'msg msg-assistant msg-streaming', 'aria-busy': 'true', hidden: true },
    [streamingBodyEl],
  );
  timeline.append(emptyHintEl, messageListEl, streamingBubbleEl);

  // --- Context bar & preview ---
  const attachPageBtn = el('button', { type: 'button', class: 'btn btn-secondary btn-sm' }, [
    '带上当前页',
  ]);
  attachPageBtn.addEventListener('click', () => void controller.attachContext('page'));

  const attachSelBtn = el('button', { type: 'button', class: 'btn btn-secondary btn-sm' }, [
    '带上选中内容',
  ]);
  attachSelBtn.addEventListener('click', () => void controller.attachContext('selection'));

  const contextBar = el('div', { class: 'context-bar' }, [attachPageBtn, attachSelBtn]);
  const previewContainer = el('div', { class: 'preview-slot', hidden: true });

  // --- Composer (textarea stays mounted permanently) ---
  const composer = el('form', { class: 'composer' });
  const textarea = el('textarea', {
    id: 'along-draft',
    class: 'textarea',
    rows: '3',
    placeholder: '输入问题或指令…（Shift+Enter 换行，Enter 发送）',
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

  const sendBtn = el('button', { type: 'submit', class: 'btn btn-primary' }, ['发送']);
  const stopBtn = el('button', { type: 'button', class: 'btn btn-danger', hidden: true }, [
    '停止生成',
  ]);
  stopBtn.addEventListener('click', () => void controller.stopStreaming());

  composer.append(textarea, el('div', { class: 'composer-actions' }, [sendBtn, stopBtn]));
  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    void controller.sendMessage();
  });

  workspaceView.append(toolbar, timeline, contextBar, previewContainer, composer);
  shell.append(header, errorBox, noticeBox, pairingForm, workspaceView);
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
    botSelect.textContent = '';
    for (const bot of bots) {
      const opt = el('option', { value: bot.id }, [bot.name]);
      opt.selected = bot.id === selectedBotId;
      botSelect.append(opt);
    }
    botSelect.value = selectedBotId ?? '';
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
          { type: 'button', class: 'btn btn-ghost btn-xs', disabled: Boolean(receipt) },
          [receipt ? `已存记忆 v${receipt.revision}` : '保存到个人记忆'],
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

        const standingBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-xs' }, [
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
    const removeBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-xs' }, ['移除']);
    removeBtn.addEventListener('click', () => controller.removeAttachedPage());

    const pageMemKey = pageSnapshotKey(page);
    const pageReceipt = state.memoryReceipts[pageMemKey];
    const savePageMemBtn = el(
      'button',
      { type: 'button', class: 'btn btn-ghost btn-xs', disabled: Boolean(pageReceipt) },
      [pageReceipt ? `已存记忆 v${pageReceipt.revision}` : '保存此页要点'],
    );
    savePageMemBtn.addEventListener('click', () => {
      void controller.saveAttachedPageToMemory();
    });

    const pageStandingBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-xs' }, [
      '基于此页预填常事',
    ]);
    pageStandingBtn.addEventListener('click', () => {
      void controller.openStandingPrefillFromPage();
    });

    const excerpt = truncateCodePointsSafe(page.content, 180);
    const previewCard = el('section', { class: 'preview-card', 'aria-label': '已附带网页预览' }, [
      el('div', { class: 'preview-head' }, [
        el('div', { class: 'source-meta' }, [
          el('span', { class: 'badge' }, [
            page.mode === 'selection' ? '已附带选区' : '已附带当前页',
          ]),
          ...(page.truncated ? [el('span', { class: 'badge badge-warn' }, ['已截断'])] : []),
        ]),
        removeBtn,
      ]),
      el('p', { class: 'preview-title' }, [page.title]),
      el('p', { class: 'preview-url' }, [page.url]),
      el('p', { class: 'preview-excerpt' }, [
        excerpt.truncated ? `${excerpt.text}…` : excerpt.text,
      ]),
      el('div', { class: 'msg-actions' }, [savePageMemBtn, pageStandingBtn]),
    ]);
    previewContainer.append(previewCard);
  }

  function render(state: SidepanelState) {
    const isReady = state.status === 'ready';

    // Header
    subtitleEl.textContent =
      isReady && state.user
        ? `${state.user.displayName} · ${state.instanceOrigin}`
        : '按需携带网页上下文 · 零静默采集';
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

    // Immediate token input wipe on any 401, disconnect, or successful pair (P1-9)
    if (state.tokenClearNonce !== lastTokenClearNonce) {
      lastTokenClearNonce = state.tokenClearNonce;
      tokenInput.value = '';
    }

    // Sync persisted origins only when state origin itself changes (never overwrite user typing)
    if (state.instanceOrigin !== lastOriginSynced) {
      lastOriginSynced = state.instanceOrigin;
      if (document.activeElement !== originInput) {
        originInput.value = state.instanceOrigin;
      }
    }
    if (state.apiOrigin !== lastApiOriginSynced) {
      lastApiOriginSynced = state.apiOrigin;
      if (document.activeElement !== apiOriginInput) {
        apiOriginInput.value = state.apiOrigin ?? '';
      }
    }

    // View visibility toggle (never destroys inputs!)
    pairingForm.hidden = isReady;
    workspaceView.hidden = !isReady;
    pairSubmitBtn.disabled = state.status === 'connecting';
    pairSubmitBtn.textContent = state.status === 'connecting' ? '正在校验配对…' : '连接并配对';

    if (!isReady) {
      // Wipe all hidden workspace DOM nodes immediately on 401/disconnect so no prior
      // account's draft, messages, page preview, or bot list can remain in DOM memory.
      textarea.value = '';
      textarea.disabled = false;
      botSelect.textContent = '';
      messageListEl.textContent = '';
      streamingBubbleEl.hidden = true;
      streamingBodyEl.textContent = '';
      previewContainer.textContent = '';
      previewContainer.hidden = true;
      lastBots = null;
      lastSelectedBotId = null;
      lastMessages = null;
      lastMemoryReceipts = null;
      lastAttachedPage = undefined;
      return;
    }

    // Bots
    if (state.bots !== lastBots || state.selectedBotId !== lastSelectedBotId) {
      lastBots = state.bots;
      lastSelectedBotId = state.selectedBotId;
      renderBots(state.bots, state.selectedBotId);
    }
    openWebBtn.hidden = !state.conversationId;

    // Timeline messages
    if (state.messages !== lastMessages || state.memoryReceipts !== lastMemoryReceipts) {
      lastMessages = state.messages;
      renderMessages(state);
    }
    emptyHintEl.hidden = state.messages.length > 0 || Boolean(state.streaming);

    // Streaming bubble (in-place text update only)
    if (state.streaming) {
      streamingBubbleEl.hidden = false;
      streamingBodyEl.textContent = state.streaming.text || '正在思考…';
    } else {
      streamingBubbleEl.hidden = true;
      streamingBodyEl.textContent = '';
    }

    // Context buttons & preview
    const busy = Boolean(state.streaming);
    attachPageBtn.disabled = busy;
    attachSelBtn.disabled = busy;
    if (state.attachedPage !== lastAttachedPage || state.memoryReceipts !== lastMemoryReceipts) {
      lastAttachedPage = state.attachedPage;
      lastMemoryReceipts = state.memoryReceipts;
      renderPreview(state);
    }

    // Composer: sync value ONLY when programmatic change diverges from DOM (never disrupt typing/IME!)
    if (textarea.value !== state.draftText) {
      textarea.value = state.draftText;
    }
    textarea.disabled = busy;
    sendBtn.hidden = busy;
    sendBtn.disabled = !state.draftText.trim() || !state.selectedBotId;
    stopBtn.hidden = !busy;
    stopBtn.disabled = Boolean(state.streaming?.stopping);
    stopBtn.textContent = state.streaming?.stopping ? '正在停止…' : '停止生成';
  }

  controller.subscribe(render);
  void controller.initialize();
  return controller;
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('app') ?? document.getElementById('root');
  if (root) {
    mountSidepanel(root);
  }
}
