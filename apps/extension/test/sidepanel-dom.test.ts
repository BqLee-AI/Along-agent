import { describe, expect, test } from 'bun:test';
import { mountSidepanel } from '../src/sidepanel.js';

const VALID_TOKEN = `along_ext_${'a'.repeat(43)}`;
const REVOKED_TOKEN = `along_ext_${'r'.repeat(43)}`;
const BOT_ID = '11111111-1111-4111-8111-111111111111';

class FakeEvent {
  defaultPrevented = false;
  isComposing = false;
  key = '';
  shiftKey = false;
  constructor(
    readonly type: string,
    init?: { key?: string; shiftKey?: boolean; isComposing?: boolean },
  ) {
    if (init?.key) this.key = init.key;
    if (init?.shiftKey) this.shiftKey = init.shiftKey;
    if (init?.isComposing) this.isComposing = init.isComposing;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
}

class FakeNode {
  parentNode: FakeElement | null = null;
  constructor(public _text = '') {}
  get textContent() {
    return this._text;
  }
  set textContent(v: string) {
    this._text = v;
  }
}

class FakeElement extends FakeNode {
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();
  value = '';
  disabled = false;
  hidden = false;
  selected = false;

  constructor(
    readonly tagName: string,
    private readonly doc: FakeDocument,
  ) {
    super('');
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
    if (name === 'value') this.value = value;
    if (name === 'disabled') this.disabled = true;
    if (name === 'hidden') this.hidden = true;
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  get id() {
    return this.attrs.get('id') ?? '';
  }

  append(...nodes: Array<FakeNode | string>) {
    for (const n of nodes) {
      const child = typeof n === 'string' ? new FakeNode(n) : n;
      child.parentNode = this;
      this.children.push(child);
    }
  }

  override get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }

  override set textContent(v: string) {
    for (const child of this.children) {
      child.parentNode = null;
      if (this.doc.activeElement === child) this.doc.activeElement = null;
    }
    this.children.length = 0;
    if (v) this.append(new FakeNode(v));
  }

  focus() {
    this.doc.activeElement = this;
  }

  addEventListener(type: string, fn: (event: FakeEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: FakeEvent) {
    for (const fn of this.listeners.get(event.type) ?? []) {
      fn(event);
    }
  }

  findById(id: string): FakeElement | null {
    if (this.id === id) return this;
    for (const child of this.children) {
      if (child instanceof FakeElement) {
        const hit = child.findById(id);
        if (hit) return hit;
      }
    }
    return null;
  }

  findByTag(tag: string): FakeElement | null {
    if (this.tagName === tag) return this;
    for (const child of this.children) {
      if (child instanceof FakeElement) {
        const hit = child.findByTag(tag);
        if (hit) return hit;
      }
    }
    return null;
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string) {
    return new FakeNode(text);
  }
  getElementById() {
    return null;
  }
}

describe('Sidepanel DOM stability (P0-5) & manual 401 token input wipe (P1-9)', () => {
  test('typing continuous text and IME composition never tears down textarea or loses focus', async () => {
    const doc = new FakeDocument();
    const prevDoc = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: doc,
    });
    try {
      const root = doc.createElement('div');
      const controller = mountSidepanel(root as unknown as HTMLElement, {
        storage: {
          async load() {
            return { instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN };
          },
          async save() {},
          async clearToken() {},
        },
        capturePage: async () => ({ ok: false, reason: 'unused' }),
        fetchImpl: async (url) => {
          if (url.endsWith('/api/v1/me')) {
            return Response.json({
              code: 0,
              data: {
                user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
                csrf_token: null,
                confirmed_timezone: 'Asia/Shanghai',
              },
              msg: 'ok',
              error: null,
              request_id: 'r1',
            });
          }
          if (url.includes('/api/v1/bots?')) {
            return Response.json({
              code: 0,
              data: { items: [{ id: BOT_ID, config: { name: 'Bot', role: 'general' } }] },
              msg: 'ok',
              error: null,
              request_id: 'r2',
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      });

      // Wait for initialize() pair to complete
      await new Promise((r) => setTimeout(r, 15));
      expect(controller.state.status).toBe('ready');

      const textarea = root.findById('along-draft')!;
      expect(textarea).toBeTruthy();
      textarea.focus();

      // Simulate typing 'a', 'b', 'c' character by character (the exact Edge 158 repro!)
      for (const ch of ['a', 'b', 'c']) {
        textarea.value += ch;
        textarea.dispatchEvent(new FakeEvent('input'));
      }
      expect(root.findById('along-draft')).toBe(textarea);
      expect(doc.activeElement).toBe(textarea);
      expect(textarea.value).toBe('abc');
      expect(controller.state.draftText).toBe('abc');

      // Simulate Chinese IME composition (Enter during composition must NOT submit)
      textarea.dispatchEvent(new FakeEvent('compositionstart'));
      textarea.value += 'zh';
      textarea.dispatchEvent(new FakeEvent('input'));
      const enterDuringIme = new FakeEvent('keydown', { key: 'Enter', isComposing: true });
      textarea.dispatchEvent(enterDuringIme);
      expect(enterDuringIme.defaultPrevented).toBe(false);
      textarea.value = 'abc中文';
      textarea.dispatchEvent(new FakeEvent('compositionend'));

      expect(root.findById('along-draft')).toBe(textarea);
      expect(doc.activeElement).toBe(textarea);
      expect(textarea.value).toBe('abc中文');
      expect(controller.state.draftText).toBe('abc中文');
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: prevDoc,
      });
    }
  });

  test('P1-9: manual pairing returning 401 immediately clears token input DOM value', async () => {
    const doc = new FakeDocument();
    const prevDoc = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: doc,
    });
    try {
      const root = doc.createElement('div');
      mountSidepanel(root as unknown as HTMLElement, {
        storage: {
          async load() {
            return null;
          },
          async save() {},
          async clearToken() {},
        },
        capturePage: async () => ({ ok: false, reason: 'unused' }),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              code: 401,
              data: null,
              msg: 'unauthorized',
              error: { code: 'UNAUTHENTICATED', message: 'revoked', request_id: 'r1' },
              request_id: 'r1',
            }),
            { status: 401, headers: { 'cache-control': 'no-store' } },
          ),
      });

      await new Promise((r) => setTimeout(r, 10));
      const tokenInput = root.findById('along-token')!;
      const form = root.findByTag('form')!;
      tokenInput.value = REVOKED_TOKEN;
      expect(tokenInput.value.length).toBe(53);

      form.dispatchEvent(new FakeEvent('submit'));
      await new Promise((r) => setTimeout(r, 15));

      // Token input is immediately wiped (zero 53-char residue)
      expect(tokenInput.value).toBe('');
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: prevDoc,
      });
    }
  });

  test('wipes draft textarea, message list, preview, and bot selector DOM nodes immediately when transitioning to unpaired/401', async () => {
    const doc = new FakeDocument();
    const prevDoc = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: doc,
    });
    try {
      const root = doc.createElement('div');
      const controller = mountSidepanel(root as unknown as HTMLElement, {
        storage: {
          async load() {
            return { instanceOrigin: 'http://127.0.0.1:3100', apiOrigin: null, token: VALID_TOKEN };
          },
          async save() {},
          async clearToken() {},
        },
        capturePage: async () => ({ ok: false, reason: 'unused' }),
        fetchImpl: async (url) => {
          if (url.includes('/api/v1/me')) {
            return Response.json({
              code: 0,
              data: {
                user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Alice' },
                csrf_token: null,
                confirmed_timezone: 'Asia/Shanghai',
              },
              msg: 'ok',
              error: null,
              request_id: 'r1',
            });
          }
          if (url.includes('/api/v1/bots')) {
            return Response.json({
              code: 0,
              data: { items: [{ id: BOT_ID, config: { name: 'Bot A', role: 'general' } }] },
              msg: 'ok',
              error: null,
              request_id: 'r2',
            });
          }
          return new Response(
            JSON.stringify({
              code: 401,
              data: null,
              msg: 'unauthorized',
              error: { code: 'UNAUTHENTICATED', message: 'revoked', request_id: 'r3' },
              request_id: 'r3',
            }),
            {
              status: 401,
              headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
            },
          );
        },
      });

      await new Promise((r) => setTimeout(r, 20));
      const textarea = root.findById('along-draft')!;
      const firstBotInput = root.findById('along-first-bot-name')!;
      textarea.value = '敏感草稿内容';
      textarea.dispatchEvent(new FakeEvent('input'));
      firstBotInput.value = '账号A私有助手';
      expect(textarea.value).toBe('敏感草稿内容');

      await controller.disconnect();
      // Even though workspaceView is hidden, the hidden textarea, first-bot draft, and bot list DOM must be wiped immediately.
      expect(textarea.value).toBe('');
      expect(firstBotInput.value).toBe('网页阅读助手');
      expect(root.findById('along-bot-list')!.children.length).toBe(0);
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: prevDoc,
      });
    }
  });
});
