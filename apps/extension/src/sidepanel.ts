import './chrome-types.js';
import { isAllowedPageContextUrl } from '@along/contracts';
import { buildWebConversationUrl } from './api-client.js';
import { createChromeConfigStorage, DEFAULT_INSTANCE_ORIGIN } from './config.js';
import { captureActiveTabContext } from './page-context.js';
import { SidepanelController, type SidepanelState } from './state.js';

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

export function mountSidepanel(root: HTMLElement): SidepanelController {
  const controller = new SidepanelController({
    storage: createChromeConfigStorage(),
    capturePage: captureActiveTabContext,
    openTab: openBrowserTab,
  });

  let instanceInputValue = DEFAULT_INSTANCE_ORIGIN;
  let tokenInputValue = '';

  function render(state: SidepanelState) {
    root.textContent = '';

    const shell = el('div', { class: 'along-panel' });
    const header = el('header', { class: 'along-header' }, [
      el('div', { class: 'along-brand' }, [
        el('span', { class: 'along-logo', 'aria-hidden': 'true' }, ['A']),
        el('div', { class: 'along-brand-text' }, [
          el('h1', { class: 'along-title' }, ['Along 侧栏']),
          el('p', { class: 'along-subtitle' }, [
            state.status === 'ready' && state.user
              ? `${state.user.displayName} · ${state.instanceOrigin}`
              : '按需携带网页上下文 · 零静默采集',
          ]),
        ]),
      ]),
    ]);

    if (state.status === 'ready') {
      const disconnectBtn = el(
        'button',
        { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-label': '断开配对' },
        ['断开'],
      );
      disconnectBtn.addEventListener('click', () => void controller.disconnect());
      header.append(disconnectBtn);
    }
    shell.append(header);

    if (state.error) {
      shell.append(el('div', { class: 'alert alert-error', role: 'alert' }, [state.error]));
    }
    if (state.notice) {
      shell.append(el('div', { class: 'alert alert-info', role: 'status' }, [state.notice]));
    }

    if (state.status !== 'ready') {
      const form = el('form', { class: 'card pairing-form' });
      const intro = el('p', { class: 'muted' }, [
        '请在 Along Web「设置 → 设备」中生成命名配对令牌后粘贴到此处。扩展仅在您点击后读取当前页，不会采集浏览历史。',
      ]);

      const originInput = el('input', {
        id: 'along-origin',
        type: 'url',
        class: 'input',
        value: state.instanceOrigin || instanceInputValue,
        placeholder: DEFAULT_INSTANCE_ORIGIN,
        required: true,
      });
      originInput.addEventListener('input', () => {
        instanceInputValue = originInput.value;
      });

      const tokenInput = el('input', {
        id: 'along-token',
        type: 'password',
        class: 'input',
        value: tokenInputValue,
        placeholder: 'along_ext_...',
        autocomplete: 'off',
        required: true,
      });
      tokenInput.addEventListener('input', () => {
        tokenInputValue = tokenInput.value;
      });

      const submitBtn = el(
        'button',
        {
          type: 'submit',
          class: 'btn btn-primary',
          disabled: state.status === 'connecting',
        },
        [state.status === 'connecting' ? '正在校验配对…' : '连接并配对'],
      );

      const openDevicesBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, [
        '打开 Along「设备」页面签发令牌',
      ]);
      openDevicesBtn.addEventListener('click', () => {
        const base = (originInput.value || DEFAULT_INSTANCE_ORIGIN).trim().replace(/\/+$/, '');
        if (isAllowedPageContextUrl(base)) {
          void openBrowserTab(`${base}/devices`);
        }
      });

      form.append(
        intro,
        el('label', { for: 'along-origin', class: 'field-label' }, ['Along 实例地址']),
        originInput,
        el('label', { for: 'along-token', class: 'field-label' }, ['配对令牌']),
        tokenInput,
        el('div', { class: 'row-actions' }, [submitBtn, openDevicesBtn]),
      );
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        void controller.pair(originInput.value, tokenInput.value, true).then((ok) => {
          if (ok) tokenInputValue = '';
        });
      });
      shell.append(form);
      root.append(shell);
      return;
    }

    // Toolbar: bot picker + new chat + open in web
    const botSelect = el('select', { class: 'select', 'aria-label': '选择个人 Bot' });
    for (const bot of state.bots) {
      const opt = el(
        'option',
        {
          value: bot.id,
          selected: bot.id === state.selectedBotId,
        },
        [bot.name],
      );
      botSelect.append(opt);
    }
    botSelect.addEventListener('change', () => controller.selectBot(botSelect.value));

    const newChatBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['新会话']);
    newChatBtn.addEventListener('click', () => controller.startNewConversation());

    const toolbar = el('div', { class: 'toolbar' }, [botSelect, newChatBtn]);
    if (state.conversationId) {
      const openWebBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, [
        '在 Web 续聊',
      ]);
      openWebBtn.addEventListener('click', () => {
        if (!state.conversationId) return;
        void openBrowserTab(buildWebConversationUrl(state.instanceOrigin, state.conversationId));
      });
      toolbar.append(openWebBtn);
    }
    shell.append(toolbar);

    // Conversation timeline
    const timeline = el('main', { class: 'timeline', 'aria-label': '对话记录' });
    if (state.messages.length === 0 && !state.streaming) {
      timeline.append(
        el('div', { class: 'empty-hint' }, [
          el('p', {}, ['可以直接发消息，或先点击下方「带上当前页」/「带上选中内容」再提问。']),
          el('p', { class: 'muted' }, ['切换标签页或浏览网页不会向服务端发送任何页面内容。']),
        ]),
      );
    }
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
      if (msg.role === 'assistant' && msg.content.trim()) {
        const memKey = `reply:${msg.message_id}`;
        const receipt = state.memoryReceipts[memKey];
        const saveMemBtn = el(
          'button',
          { type: 'button', class: 'btn btn-ghost btn-xs', disabled: Boolean(receipt) },
          [receipt ? `已存记忆 v${receipt.revision}` : '保存到个人记忆'],
        );
        saveMemBtn.addEventListener('click', () => {
          const title = msg.content.split('\n')[0]?.slice(0, 80) || '侧栏协作要点';
          void controller.saveToPersonalMemory({
            key: memKey,
            title,
            summary: msg.content,
            scope: `侧栏会话 ${state.conversationId ?? ''}`.trim(),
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
      timeline.append(bubble);
    }

    if (state.streaming) {
      timeline.append(
        el('article', { class: 'msg msg-assistant msg-streaming', 'aria-busy': 'true' }, [
          el('div', { class: 'msg-body' }, [state.streaming.text || '正在思考…']),
        ]),
      );
    }
    shell.append(timeline);

    // Explicit context toolbar & preview card
    const footer = el('footer', { class: 'composer-area' });
    const contextBar = el('div', { class: 'context-bar' });
    const attachPageBtn = el(
      'button',
      { type: 'button', class: 'btn btn-secondary btn-sm', disabled: Boolean(state.streaming) },
      ['带上当前页'],
    );
    attachPageBtn.addEventListener('click', () => void controller.attachContext('page'));

    const attachSelBtn = el(
      'button',
      { type: 'button', class: 'btn btn-secondary btn-sm', disabled: Boolean(state.streaming) },
      ['带上选中内容'],
    );
    attachSelBtn.addEventListener('click', () => void controller.attachContext('selection'));

    contextBar.append(attachPageBtn, attachSelBtn);
    footer.append(contextBar);

    if (state.attachedPage) {
      const page = state.attachedPage;
      const previewText =
        page.content.length > 220 ? `${page.content.slice(0, 220)}…` : page.content;
      const removeBtn = el(
        'button',
        { type: 'button', class: 'btn btn-ghost btn-xs', 'aria-label': '移除附带网页' },
        ['移除'],
      );
      removeBtn.addEventListener('click', () => controller.removeAttachedPage());

      const pageMemKey = `page:${page.mode}:${page.url}:${page.content.slice(0, 40)}`;
      const pageReceipt = state.memoryReceipts[pageMemKey];
      const savePageMemBtn = el(
        'button',
        { type: 'button', class: 'btn btn-ghost btn-xs', disabled: Boolean(pageReceipt) },
        [pageReceipt ? `已存记忆 v${pageReceipt.revision}` : '存要点到记忆'],
      );
      savePageMemBtn.addEventListener('click', () => {
        void controller.saveToPersonalMemory({
          key: pageMemKey,
          title: page.title,
          summary: `${page.title}\n来源：${page.url}\n${page.content}`,
          scope: page.url,
        });
      });

      const pageStandingBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-xs' }, [
        '转为常事草稿',
      ]);
      pageStandingBtn.addEventListener('click', () => {
        void controller.openStandingPrefillFromPage();
      });

      const preview = el('div', { class: 'preview-card', 'data-testid': 'attached-page-preview' }, [
        el('div', { class: 'preview-header' }, [
          el('div', { class: 'source-meta' }, [
            el('span', { class: 'badge' }, [
              page.mode === 'selection' ? '已附带选中内容' : '已附带当前页',
            ]),
            ...(page.truncated ? [el('span', { class: 'badge badge-warn' }, ['已截断'])] : []),
          ]),
          removeBtn,
        ]),
        el('div', { class: 'preview-title' }, [page.title]),
        el('div', { class: 'preview-url' }, [page.url]),
        el('p', { class: 'preview-excerpt' }, [previewText]),
        el('div', { class: 'msg-actions' }, [savePageMemBtn, pageStandingBtn]),
      ]);
      footer.append(preview);
    }

    const composerForm = el('form', { class: 'composer-form' });
    const textarea = el('textarea', {
      class: 'textarea',
      rows: '3',
      placeholder: '输入消息（Enter 发送，Shift+Enter 换行）…',
      disabled: Boolean(state.streaming),
    });
    textarea.value = state.draftText;
    textarea.addEventListener('input', () => controller.setDraftText(textarea.value));
    textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void controller.sendMessage();
      }
    });

    const sendOrStopBtn = state.streaming
      ? el('button', { type: 'button', class: 'btn btn-danger' }, ['停止生成'])
      : el(
          'button',
          {
            type: 'submit',
            class: 'btn btn-primary',
            disabled: !state.draftText.trim() || !state.selectedBotId,
          },
          ['发送'],
        );
    if (state.streaming) {
      sendOrStopBtn.addEventListener('click', () => void controller.stopStreaming());
    }

    composerForm.append(textarea, sendOrStopBtn);
    composerForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void controller.sendMessage();
    });
    footer.append(composerForm);
    shell.append(footer);
    root.append(shell);
  }

  controller.subscribe(render);
  void controller.initialize();
  return controller;
}

if (typeof document !== 'undefined') {
  const container = document.getElementById('app');
  if (container) mountSidepanel(container);
}
