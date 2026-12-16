import { afterEach, describe, expect, it } from 'bun:test';

const originalChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');

afterEach(() => {
  if (originalChrome) Object.defineProperty(globalThis, 'chrome', originalChrome);
  else Reflect.deleteProperty(globalThis, 'chrome');
});

async function loadBackgroundFresh(tag: string) {
  await import(`../src/background.ts?case=${tag}`);
}

describe('extension background entrypoint', () => {
  it('opens the native side panel on toolbar action click without registering passive listeners', async () => {
    const calls: unknown[] = [];
    const unexpectedListener = () => {
      throw new Error('background must not register passive browsing listeners');
    };
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        sidePanel: {
          setPanelBehavior: async (options: unknown) => {
            calls.push(options);
          },
        },
        tabs: {
          onUpdated: { addListener: unexpectedListener },
          onActivated: { addListener: unexpectedListener },
        },
        webNavigation: {
          onCompleted: { addListener: unexpectedListener },
        },
      },
    });

    await loadBackgroundFresh('action-click');
    expect(calls).toEqual([{ openPanelOnActionClick: true }]);
  });

  it('degrades safely without ReferenceError when the chrome global binding is absent', async () => {
    Reflect.deleteProperty(globalThis, 'chrome');
    expect('chrome' in globalThis).toBe(false);
    await expect(loadBackgroundFresh('absent-chrome-global')).resolves.toBeUndefined();
  });

  it.each([
    {
      label: 'chrome global is explicitly undefined',
      chromeValue: undefined,
    },
    {
      label: 'sidePanel API is unavailable',
      chromeValue: {},
    },
    {
      label: 'setPanelBehavior rejects',
      chromeValue: {
        sidePanel: {
          setPanelBehavior: () => Promise.reject(new Error('unsupported browser version')),
        },
      },
    },
  ])('degrades safely without unhandled rejection when $label', async ({ label, chromeValue }) => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: chromeValue,
    });
    await expect(loadBackgroundFresh(encodeURIComponent(label))).resolves.toBeUndefined();
  });
});
