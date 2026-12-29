import { describe, expect, it } from 'bun:test';
import { act, createElement, type ReactElement } from 'react';
import { PLAN_CATALOG, type WorkspaceSummary } from '@along/contracts';
import { focusManager } from '@tanstack/react-query';
import { useEntitlements } from '../src/features/billing/viewmodel/use-entitlements';
import {
  MAX_WORKSPACE_FILE_BYTES,
  deleteCloudFile,
  uploadCloudFile,
  type CloudFile,
} from '../src/features/materials/model/cloud-workspaces';
import { sha256HexFromFile } from '../src/features/materials/model/sha256';
import {
  clickButtonByText,
  setControlValue,
  withTestDom,
  type TestDomHarness,
} from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const objectId = '22222222-2222-4222-8222-222222222222';
const workspace: WorkspaceSummary = {
  workspace_id: workspaceId,
  source: 'cloud',
  label: '项目资料',
  readable_paths: [],
  writable_paths: [],
  output_directories: [''],
};
const path = '资料/a+b & c.txt';
const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const file = new File(['abc'], 'notes.txt', { type: 'text/plain' });
const entry: CloudFile = {
  relative_path: path,
  object_id: objectId,
  byte_size: 3,
  revision: 1,
  version_sha256: sha256,
};
const storage = 'https://storage.example.test/upload';
const download = 'https://storage.example.test/download';
const uploads = '/api/v1/storage/uploads';
const commit = `${uploads}/${objectId}/commit`;
const object = `/api/v1/storage/objects/${objectId}`;
const workspaces = '/api/v1/workspaces';
const files = `${workspaces}/${workspaceId}/files`;
const reservation = {
  object_id: objectId,
  upload_url: storage,
  method: 'PUT',
  headers: {
    'content-length': '3',
    'content-type': 'text/plain',
    'x-amz-content-sha256': sha256,
    'x-amz-checksum-sha256': 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=',
  },
};

function cloudApi(
  intercept?: (url: string, init: RequestInit) => Response | Promise<Response> | undefined,
) {
  const calls: string[] = [];
  const state = { workspaces: [workspace], files: [] as CloudFile[] };
  async function fetch(input: RequestInfo | URL, init: RequestInit = {}) {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const hit = intercept?.(url, init);
    if (hit) return hit;
    if (url === '/api/v1/me') return meEnvelope();
    if (url === '/api/v1/me/entitlements')
      return okEnvelope({
        planCode: 'free',
        billingStatus: 'active',
        inGracePeriod: false,
        limits: PLAN_CATALOG.free,
        usage: {
          personalBots: 4,
          personalSkills: 2,
          standingTasks: 1,
          feishuLearningRoots: 0,
          emailConnections: 0,
          mcpServers: 0,
          concurrentRuns: 0,
          storageBytesUsed: 1536,
          cloudWorkspacesCount: state.workspaces.length,
          browserSessionsThisMonth: 2,
          webSearchesToday: 4,
        },
      });
    if (url === '/api/v1/storage/usage')
      return okEnvelope({ committed_bytes: 1024, pending_bytes: 512, object_count: 1 });
    if (url === workspaces && method === 'GET') return okEnvelope({ items: state.workspaces });
    if (url === files && method === 'GET') return okEnvelope({ items: state.files });
    if (url === uploads) return okEnvelope(reservation);
    if (url === storage) return new Response(null);
    if (url === commit) return okEnvelope({ object_id: objectId, status: 'committed' });
    if (url === files && method === 'POST') {
      const bound = { ...entry, relative_path: JSON.parse(String(init.body)).relative_path };
      state.files = [bound];
      return okEnvelope(bound);
    }
    if (url === `${object}/download-url`) return okEnvelope({ download_url: download });
    if (url === download) return new Response('abc');
    if (url === object && method === 'DELETE') return okEnvelope({ status: 'deleted' });
    if (url.startsWith(`${files}?`) && method === 'DELETE') {
      state.files = [];
      return okEnvelope({ relative_path: path, status: 'deleted' });
    }
    if (url === `${workspaces}/${workspaceId}/archive` && method === 'POST') {
      state.workspaces = [];
      return okEnvelope({ workspace_id: workspaceId, status: 'archived' });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  }
  return { calls, state, fetch };
}

async function mountPanel(dom: TestDomHarness, sibling?: ReactElement) {
  // The dialog primitives detect the DOM on import; load them after withTestDom installs it.
  const { CloudWorkspacesPanel } =
    await import('../src/features/materials/view/cloud-workspaces-panel');
  return dom.mount(createElement('div', null, sibling, createElement(CloudWorkspacesPanel)));
}
async function choose(container: HTMLElement, target: File = file) {
  const input = container.querySelector<HTMLInputElement>('#cloud-upload-file')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [target] });
  await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
}
async function clickLabel(label: string) {
  const btn = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!btn || btn.disabled) throw new Error(`Unavailable button: ${label}`);
  await act(async () => void btn.click());
}

describe('bounded SHA-256 and cloud workspace reads', () => {
  it.each([0, 55, 64, 2 * 1024 ** 2 + 59])(
    'matches Web Crypto across chunk boundaries (%i bytes)',
    async (length) => {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) bytes[i] = (i * 31 + (i >>> 16)) & 255;
      const expected = await crypto.subtle.digest('SHA-256', bytes);
      const target = new File([bytes], 'binary');
      const slice = target.slice.bind(target);
      const reads: number[] = [];
      Object.defineProperties(target, {
        arrayBuffer: {
          value: () => {
            throw new Error('Whole-file read');
          },
        },
        slice: {
          value: (s: number, e: number) => {
            reads.push(e - s);
            return slice(s, e);
          },
        },
      });
      expect(await sha256HexFromFile(target)).toBe(Buffer.from(expected).toString('hex'));
      if (length > 1024 ** 2) expect(reads).toEqual([1024 ** 2, 1024 ** 2, 59]);
    },
  );

  it('aborts SHA-256 between chunks without reading next slice', async () => {
    const target = new File([new Uint8Array(3 * 1024 ** 2)], 'large');
    const controller = new AbortController();
    const slice = target.slice.bind(target);
    const offsets: number[] = [];
    Object.defineProperty(target, 'slice', {
      value: (s: number, e: number) => {
        offsets.push(s);
        if (s > 0) controller.abort();
        return slice(s, e);
      },
    });
    await expect(sha256HexFromFile(target, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(offsets).toEqual([0, 1024 ** 2]);
  });

  it.each([
    [500, 'INTERNAL', '暂时无法读取', '重试'],
    [503, 'NOT_READY', '云端资料暂不可用', '重新检查'],
  ] as const)(
    'recovers after initial HTTP %i while keeping local tools accessible',
    async (status, code, msg, retry) => {
      let broken = true;
      const api = cloudApi((url) =>
        url === workspaces && broken ? errorEnvelope(status, code) : undefined,
      );
      await withTestDom(api, async ({ dom }) => {
        const { default: MaterialsPage } = await import('../src/app/materials/page');
        const { container } = await dom.mount(createElement(MaterialsPage));
        expect(container.textContent).toContain('本地办公工具箱');
        const alert = container.querySelector('[role=alert]')!;
        expect(alert.textContent).toContain(msg);
        broken = false;
        await clickButtonByText(alert, retry);
        expect(container.textContent).toContain(workspace.label);
        expect(container.querySelector('[role=alert]')).toBeNull();
      });
    },
  );

  it('filters cloud workspaces, enforces 5 GiB cap, links /billing on 429, and retries reads after upload', async () => {
    let failRefresh = false;
    const api = cloudApi((url, init) => {
      if (url === workspaces && init.method === 'POST')
        return errorEnvelope(429, 'BUDGET_EXCEEDED');
      if (url === files && init.method === 'POST') failRefresh = true;
      if (failRefresh && url === files && !init.method) return errorEnvelope(500, 'INTERNAL');
    });
    api.state.workspaces = [
      { ...workspace, workspace_id: objectId, source: 'local', label: '本机资料' },
      workspace,
    ];
    await withTestDom(api, async ({ dom }) => {
      const { container } = await mountPanel(dom);
      expect(container.querySelector('[aria-label=可选工作区]')?.textContent).not.toContain('本机');
      expect(container.textContent).toContain('工作区单文件上限 5 GiB');
      const large = new File([], 'large.bin');
      Object.defineProperty(large, 'size', {
        configurable: true,
        value: MAX_WORKSPACE_FILE_BYTES + 1,
      });
      await choose(container, large);
      expect(container.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(
        true,
      );
      await expect(uploadCloudFile(workspaceId, large, 'csrf', () => {})).rejects.toThrow('上限');
      await clickLabel('取消选择');
      await choose(container);
      await clickButtonByText(container, '确认上传');
      expect(container.querySelector('[role=alert]')?.textContent).toContain('操作已完成');
      failRefresh = false;
      await clickButtonByText(container, '重试');
      expect(api.calls.filter((c) => c === `POST ${files}`)).toHaveLength(1);
    });

    api.state.workspaces = [{ ...workspace, source: 'local', label: '本机资料' }];
    await withTestDom(api, async ({ dom, page }) => {
      const { container } = await mountPanel(dom);
      await setControlValue(
        page,
        container.querySelector<HTMLInputElement>('#cloud-workspace-label')!,
        '文档',
      );
      await clickButtonByText(container, '创建工作区');
      expect(container.querySelector('[role=alert] a')?.getAttribute('href')).toBe('/billing');
    });
  });
});

it('shares the entitlement read and reconciles workspace count after archive despite an in-flight read', async () => {
  const beforeArchive = Promise.withResolvers<Response>();
  let entitlementReads = 0;
  let entitlementFailed = false;
  const api = cloudApi((url) => {
    if (url === '/api/v1/me/entitlements') {
      if (++entitlementReads === 2) return beforeArchive.promise;
      if (entitlementFailed) return errorEnvelope(503, 'NOT_READY');
    }
  });
  function SharedCount() {
    const { data } = useEntitlements();
    return createElement('output', null, data?.usage.cloudWorkspacesCount);
  }
  await withTestDom(api, async ({ dom }) => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    const { container } = await mountPanel(dom, createElement(SharedCount));
    const sharedCount = () => container.querySelector('output')?.textContent;
    expect(entitlementReads).toBe(1);
    expect(sharedCount()).toBe('1');
    expect(container.textContent).toContain('活跃工作区 1 / 1');

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(entitlementReads).toBe(2);
    await clickButtonByText(container, '归档');
    await clickButtonByText(document.body, '确认归档');
    expect(entitlementReads).toBe(3);
    expect(container.textContent).toContain('活跃工作区 0 / 1');
    expect(sharedCount()).toBe('0');

    await act(
      async () =>
        void beforeArchive.resolve(
          okEnvelope({
            limits: PLAN_CATALOG.free,
            usage: { cloudWorkspacesCount: 1 },
          }),
        ),
    );
    expect(container.textContent).toContain('活跃工作区 0 / 1');
    expect(sharedCount()).toBe('0');

    entitlementFailed = true;
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(container.textContent).toContain('工作区和存储额度暂不可用');
    expect(container.textContent).not.toContain('活跃工作区 0 / 1');
    expect(sharedCount()).toBe('');
  }).finally(() => focusManager.setFocused(undefined));
});

describe('signed cloud transfers, abort, and orphan cleanup', () => {
  it('runs presigned PUT with signed headers, commits, binds, deletes exact path, and cleans orphans only on bind failure', async () => {
    const stages: number[] = [];
    const api = cloudApi((url, init) => {
      const headers = new Headers(init.headers);
      if (url === storage) {
        expect(init.body).toBe(file);
        expect(init.credentials).toBe('omit');
        expect(init.redirect).toBe('error');
        expect(init.referrerPolicy).toBe('no-referrer');
        expect(headers.has('x-csrf-token')).toBe(false);
      } else {
        expect(headers.get('x-csrf-token')).toBe('csrf-test');
      }
      return undefined;
    });
    await withTestDom(api, async () => {
      expect(
        await uploadCloudFile(workspaceId, file, 'csrf-test', (s) => stages.push(s), path),
      ).toEqual(entry);
      await deleteCloudFile(workspaceId, path, 'csrf-test');
      expect(stages).toEqual([1, 2, 3]);
      expect(api.calls.slice(0, 4)).toEqual([
        `POST ${uploads}`,
        `PUT ${storage}`,
        `POST ${commit}`,
        `POST ${files}`,
      ]);
      expect(
        new URL(api.calls[4]!.slice('DELETE '.length), 'https://web.test').searchParams.get(
          'relative_path',
        ),
      ).toBe(path);
    });

    let failPut = true;
    const errApi = cloudApi((url) =>
      url === storage && failPut
        ? new Response(null, { status: 403 })
        : url === files
          ? errorEnvelope(409, 'CONFLICT')
          : undefined,
    );
    await withTestDom(errApi, async () => {
      await expect(uploadCloudFile(workspaceId, file, 'csrf', () => {})).rejects.toThrow();
      expect(errApi.calls).toEqual([`POST ${uploads}`, `PUT ${storage}`]);
      failPut = false;
      await expect(uploadCloudFile(workspaceId, file, 'csrf', () => {})).rejects.toThrow();
      expect(errApi.calls.slice(-3)).toEqual([
        `POST ${commit}`,
        `POST ${files}`,
        `DELETE ${object}`,
      ]);
    });
  });

  it.each([
    [uploads, () => okEnvelope(reservation)],
    [storage, () => new Response(null)],
    [commit, () => okEnvelope({ object_id: objectId, status: 'committed' })],
    [files, () => okEnvelope(entry)],
  ] as const)(
    'aborts %s, reconciles, ignores late response, and cleans orphan on commit abort',
    async (step, response) => {
      const blocked = Promise.withResolvers<Response>();
      const signals: AbortSignal[] = [];
      const api = cloudApi((url, init) => {
        if (url === step && (init.method === 'PUT' || init.method === 'POST')) {
          signals.push(init.signal!);
          return blocked.promise;
        }
      });
      await withTestDom(api, async ({ dom }) => {
        const { container } = await mountPanel(dom);
        await choose(container);
        await clickButtonByText(container, '确认上传');
        if (step === files) api.state.files = [entry];
        await clickButtonByText(container, '中止上传');
        expect(signals[0]!.aborted).toBe(true);
        await act(async () => void blocked.resolve(response()));
        const writes = [`POST ${uploads}`, `PUT ${storage}`, `POST ${commit}`, `POST ${files}`];
        expect(api.calls.filter((c) => writes.includes(c))).toEqual(
          writes.slice(0, writes.findIndex((c) => c.endsWith(step)) + 1),
        );
        expect(container.textContent).toContain(
          step === commit || step === files
            ? '已停止等待，但服务端提交结果未确认，请核对文件列表'
            : '已中止上传',
        );
        if (step === commit) expect(api.calls).toContain(`DELETE ${object}`);
      });
    },
  );

  it('aborts digest before reserve, downloads with no-referrer, confirms delete/archive, and retries clipboard', async () => {
    const read = Promise.withResolvers<ArrayBuffer>();
    const pending = new File(['abc'], 'pending.txt');
    Object.defineProperty(pending, 'slice', { value: () => ({ arrayBuffer: () => read.promise }) });
    const api = cloudApi();
    await withTestDom(api, async ({ dom }) => {
      const { container } = await mountPanel(dom);
      await choose(container, pending);
      await clickButtonByText(container, '确认上传');
      await clickButtonByText(container, '中止上传');
      await act(async () => void read.resolve(new ArrayBuffer(3)));
      expect(api.calls.some((c) => c.startsWith('POST') || c.startsWith('PUT'))).toBe(false);
    });

    const api2 = cloudApi();
    api2.state.files = [entry];
    const copied: string[] = [];
    await withTestDom(api2, async ({ dom, page }) => {
      const clicks: string[][] = [];
      const origClick = page.HTMLAnchorElement.prototype.click;
      page.HTMLAnchorElement.prototype.click = function () {
        clicks.push([this.href, this.download, this.referrerPolicy]);
      };
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          async writeText(t: string) {
            copied.push(t);
            if (copied.length === 1) throw new Error('Denied');
          },
        },
      });
      const { container } = await mountPanel(dom);
      try {
        await clickLabel(`下载 ${path}`);
        expect(clicks).toEqual([[download, 'a+b & c.txt', 'no-referrer']]);
      } finally {
        page.HTMLAnchorElement.prototype.click = origClick;
      }
      await clickLabel(`查看 ${path}`);
      await clickButtonByText(document.body, '复制内容');
      await clickButtonByText(document.body, '复制失败，请重试');
      expect(copied).toEqual(['abc', 'abc']);
      await clickLabel('关闭文件预览');
      await clickLabel(`删除 ${path}`);
      expect(api2.calls.some((c) => c.startsWith('DELETE'))).toBe(false);
      await clickButtonByText(document.body, '确认删除');
      await clickButtonByText(container, '归档');
      expect(api2.calls.some((c) => c.endsWith('/archive'))).toBe(false);
      await clickButtonByText(document.body, '确认归档');
      expect(api2.calls).toContain(`POST ${workspaces}/${workspaceId}/archive`);
    });
  });
});
