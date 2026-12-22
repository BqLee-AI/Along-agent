import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { PLAN_CATALOG, type WorkspaceSummary } from '@along/contracts';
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
    const result = intercept?.(url, init);
    if (result) return result;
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
          extensionTokens: 0,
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

async function mountPanel(dom: TestDomHarness) {
  // Base UI detects document support for dialog portals at module initialization.
  const { CloudWorkspacesPanel } =
    await import('../src/features/materials/view/cloud-workspaces-panel');
  return dom.mount(createElement(CloudWorkspacesPanel));
}

async function choose(container: HTMLElement, target: File = file) {
  const input = container.querySelector<HTMLInputElement>('#cloud-upload-file')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [target] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function clickLabel(label: string) {
  const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button || button.disabled) throw new Error(`Unavailable button: ${label}`);
  await act(async () => {
    button.click();
  });
}

describe('bounded SHA-256', () => {
  for (const length of [0, 55, 56, 63, 64, 2 * 1024 ** 2 + 59]) {
    it(`matches Web Crypto across padding and chunk boundaries (${length} bytes)`, async () => {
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
          value: (start: number, end: number) => {
            reads.push(end - start);
            return slice(start, end);
          },
        },
      });
      expect(await sha256HexFromFile(target)).toBe(Buffer.from(expected).toString('hex'));
      if (length > 1024 ** 2) expect(reads).toEqual([1024 ** 2, 1024 ** 2, 59]);
    });
  }

  it('aborts between chunks without requesting the next slice', async () => {
    const target = new File([new Uint8Array(3 * 1024 ** 2)], 'large');
    const controller = new AbortController();
    const slice = target.slice.bind(target);
    const offsets: number[] = [];
    Object.defineProperty(target, 'slice', {
      value: (start: number, end: number) => {
        offsets.push(start);
        if (start > 0) controller.abort();
        return slice(start, end);
      },
    });
    await expect(sha256HexFromFile(target, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(offsets).toEqual([0, 1024 ** 2]);
  });
});

describe('cloud workspace reads and recovery', () => {
  for (const status of [500, 503]) {
    it(`offers an actionable retry after initial HTTP ${status} and keeps local tools accessible`, async () => {
      let broken = true;
      const api = cloudApi((url) =>
        url === workspaces && broken
          ? errorEnvelope(status, status === 503 ? 'NOT_READY' : 'INTERNAL')
          : undefined,
      );
      await withTestDom(api, async ({ dom }) => {
        const { default: MaterialsPage } = await import('../src/app/materials/page');
        const { container } = await dom.mount(createElement(MaterialsPage));
        expect(container.querySelector('a[href="/account?section=workspace"]')).not.toBeNull();
        expect(container.textContent).toContain('本地办公工具箱');
        expect(container.querySelector('input[type=file]')).toBeNull();
        expect(container.textContent).not.toContain('正在读取云端资料');
        const alert = container.querySelector('[role=alert]')!;
        expect(alert.textContent).toContain(status === 503 ? '云端资料暂不可用' : '暂时无法读取');
        broken = false;
        await clickButtonByText(alert, status === 503 ? '重新检查' : '重试');
        expect(container.textContent).toContain(workspace.label);
        expect(container.querySelector('[role=alert]')).toBeNull();
        expect(container.querySelector<HTMLInputElement>('#cloud-upload-file')?.disabled).toBe(
          false,
        );
      });
    });
  }

  it('distinguishes identical hybrid path shapes by source and falls back only for legacy summaries', async () => {
    const api = cloudApi();
    api.state.workspaces = [
      { ...workspace, workspace_id: objectId, source: 'local', label: '本机资料' },
      workspace,
      { ...workspace, workspace_id: 'cloud-id', output_directories: [], label: '显式云端' },
      {
        ...workspace,
        source: undefined,
        workspace_id: '33333333-3333-4333-8333-333333333333',
        label: '旧版云端',
      },
      { ...workspace, source: undefined, workspace_id: 'local-docs', label: '旧版本机' },
    ];
    await withTestDom(api, async ({ dom }) => {
      const { container } = await mountPanel(dom);
      const tabs = container.querySelector('[aria-label=可选工作区]')!;
      expect(tabs.textContent).toContain(workspace.label);
      expect(tabs.textContent).toContain('显式云端');
      expect(tabs.textContent).toContain('旧版云端');
      expect(tabs.textContent).not.toContain('本机');
      expect(api.calls.filter((call) => call.endsWith('/files'))).toEqual([`GET ${files}`]);
    });
  });

  it('distinguishes committed storage, reservations, workspace count and the workspace upload cap', async () => {
    const api = cloudApi();
    await withTestDom(api, async ({ dom }) => {
      const { container } = await mountPanel(dom);
      expect(container.textContent).toContain('已用 1 KiB');
      expect(container.textContent).toContain('待入账预留 512 B');
      expect(container.textContent).toContain('活跃工作区 1 / 1');
      expect(container.textContent).toContain('工作区单文件上限 5 GiB');
      expect(container.textContent).not.toContain('5 MiB');
      const large = new File([], 'large.bin');
      Object.defineProperty(large, 'size', { configurable: true, value: MAX_WORKSPACE_FILE_BYTES });
      await choose(container, large);
      const submit = container.querySelector<HTMLButtonElement>('button[type=submit]')!;
      expect(submit.disabled).toBe(false);
      Object.defineProperty(large, 'size', { value: MAX_WORKSPACE_FILE_BYTES + 1 });
      await clickLabel('取消选择');
      await choose(container, large);
      expect(container.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(
        true,
      );
      await expect(uploadCloudFile(workspaceId, large, 'csrf', () => {})).rejects.toThrow('上限');
      expect(api.calls).not.toContain(`POST ${uploads}`);
    });
  });

  it('keeps local registrations out of cloud writes and links to billing for a capped create', async () => {
    const api = cloudApi((url, init) =>
      url === workspaces && init.method === 'POST'
        ? errorEnvelope(429, 'BUDGET_EXCEEDED')
        : undefined,
    );
    api.state.workspaces = [{ ...workspace, source: 'local', label: '本机资料' }];
    await withTestDom(api, async ({ dom, page }) => {
      const { container } = await mountPanel(dom);
      expect(container.querySelector('[aria-label=可选工作区]')).toBeNull();
      await setControlValue(
        page,
        container.querySelector<HTMLInputElement>('#cloud-workspace-label')!,
        '文档',
      );
      await clickButtonByText(container, '创建工作区');
      expect(api.calls).toContain(`POST ${workspaces}`);
      expect(api.calls).not.toContain(`GET ${files}`);
      expect(container.querySelector('[role=alert] a')?.getAttribute('href')).toBe('/billing');
    });
  });

  it('recovers a failed files read without an endless loading indicator', async () => {
    let failed = true;
    const api = cloudApi((url) =>
      failed && url === files ? errorEnvelope(403, 'FORBIDDEN') : undefined,
    );
    api.state.files = [entry];
    await withTestDom(api, async ({ dom }) => {
      const { container } = await mountPanel(dom);
      expect(container.textContent).not.toContain('正在读取文件');
      expect(container.querySelector('#cloud-upload-file')).toBeNull();
      failed = false;
      await clickButtonByText(container, '重试');
      expect(container.textContent).toContain(path);
    });
  });

  for (const failedRead of [workspaces, files]) {
    it(`preserves the snapshot and retries only reads after a successful upload but failed ${failedRead}`, async () => {
      let failed = false;
      const api = cloudApi((url, init) => {
        if (url === files && init.method === 'POST') failed = true;
        if (failed && url === failedRead && !init.method) return errorEnvelope(500, 'INTERNAL');
      });
      await withTestDom(api, async ({ dom }) => {
        const { container } = await mountPanel(dom);
        await choose(container);
        await clickButtonByText(container, '确认上传');
        expect(container.querySelector('[role=alert]')?.textContent).toContain('操作已完成');
        expect(container.textContent).toContain(workspace.label);
        expect(
          container.querySelector<HTMLButtonElement>('[aria-label=刷新云端资料]')?.disabled,
        ).toBe(false);
        failed = false;
        await clickButtonByText(container, '重试');
        expect(container.querySelector('[role=alert]')).toBeNull();
        expect(container.querySelector('[aria-label="查看 notes.txt"]')).not.toBeNull();
        expect(api.calls.filter((call) => call === `POST ${files}`)).toHaveLength(1);
      });
    });
  }
});

describe('signed cloud transfers', () => {
  it('sends the original File with signed headers, commits, binds and deletes the exact path', async () => {
    const stages: number[] = [];
    const api = cloudApi((url, init) => {
      const headers = new Headers(init.headers);
      if (url === storage) {
        expect(init.body).toBe(file);
        expect(init.credentials).toBe('omit');
        expect(init.redirect).toBe('error');
        expect(init.referrerPolicy).toBe('no-referrer');
        expect(headers.has('x-csrf-token')).toBe(false);
        for (const [name, value] of Object.entries(reservation.headers))
          expect(headers.get(name)).toBe(value);
      } else {
        expect(headers.get('x-csrf-token')).toBe('csrf-test');
      }
      if (url === uploads)
        expect(JSON.parse(String(init.body))).toEqual({
          category: 'workspace_file',
          filename: 'a+b & c.txt',
          content_type: 'text/plain',
          byte_size: 3,
          sha256,
        });
      if (url === files)
        expect(JSON.parse(String(init.body))).toEqual({ relative_path: path, object_id: objectId });
      return undefined;
    });
    await withTestDom(api, async () => {
      const uploaded = await uploadCloudFile(
        workspaceId,
        file,
        'csrf-test',
        (stage) => stages.push(stage),
        path,
      );
      expect(uploaded).toEqual(entry);
      await deleteCloudFile(workspaceId, path, 'csrf-test');
      expect(stages).toEqual([1, 2, 3]);
      expect(api.calls.slice(0, 4)).toEqual([
        `POST ${uploads}`,
        `PUT ${storage}`,
        `POST ${commit}`,
        `POST ${files}`,
      ]);
      const target = new URL(api.calls[4].slice('DELETE '.length), 'https://web.test');
      expect(target.pathname).toBe(files);
      expect(target.searchParams.get('relative_path')).toBe(path);
    });
  });

  it('never commits on failed PUT and requests orphan cleanup only after a binding failure', async () => {
    let failPut = true;
    const api = cloudApi((url) => {
      if (url === storage && failPut) return new Response(null, { status: 403 });
      if (url === files) return errorEnvelope(409, 'CONFLICT');
    });
    await withTestDom(api, async () => {
      const stages: number[] = [];
      await expect(
        uploadCloudFile(workspaceId, file, 'csrf', (stage) => stages.push(stage)),
      ).rejects.toThrow();
      expect(stages).toEqual([1, 2]);
      expect(api.calls).toEqual([`POST ${uploads}`, `PUT ${storage}`]);
      failPut = false;
      await expect(uploadCloudFile(workspaceId, file, 'csrf', () => {})).rejects.toThrow();
      expect(api.calls.slice(-3)).toEqual([`POST ${commit}`, `POST ${files}`, `DELETE ${object}`]);
    });
  });

  it('clears a pending selection and aborts a running digest before reserving bytes', async () => {
    const read = Promise.withResolvers<ArrayBuffer>();
    const target = new File(['abc'], 'pending.txt');
    Object.defineProperty(target, 'slice', { value: () => ({ arrayBuffer: () => read.promise }) });
    const api = cloudApi();
    await withTestDom(api, async ({ dom }) => {
      const { container } = await mountPanel(dom);
      await choose(container);
      await clickLabel('取消选择');
      expect(container.querySelector('#cloud-upload-path')).toBeNull();
      await choose(container, target);
      await clickButtonByText(container, '确认上传');
      expect(container.querySelector('[aria-label=取消选择]')).toBeNull();
      await clickButtonByText(container, '中止上传');
      await act(async () => {
        read.resolve(new ArrayBuffer(3));
      });
      expect(container.textContent).toContain('已中止上传');
      expect(api.calls.some((call) => call.startsWith('POST') || call.startsWith('PUT'))).toBe(
        false,
      );
    });
  });

  for (const [step, response] of [
    [uploads, () => okEnvelope(reservation)],
    [storage, () => new Response(null)],
    [commit, () => okEnvelope({ object_id: objectId, status: 'committed' })],
    [files, () => okEnvelope(entry)],
  ] as const) {
    it(`aborts ${step}, reconciles and never continues a late response`, async () => {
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
        expect(signals[0].aborted).toBe(false);
        if (step === files) api.state.files = [entry];
        await clickButtonByText(container, '中止上传');
        expect(signals[0].aborted).toBe(true);
        expect(api.calls.filter((call) => call === `GET ${files}`)).toHaveLength(2);
        if (step === files) expect(container.textContent).toContain(path);
        // Simulate a transport whose successful response was already queued at abort time.
        await act(async () => {
          blocked.resolve(response());
        });
        const writes = [`POST ${uploads}`, `PUT ${storage}`, `POST ${commit}`, `POST ${files}`];
        expect(api.calls.filter((call) => writes.includes(call))).toEqual(
          writes.slice(0, writes.findIndex((call) => call.endsWith(step)) + 1),
        );
        expect(container.textContent).not.toContain('文件已上传并保存');
        expect(container.textContent).toContain(
          step === commit || step === files
            ? '已停止等待，但服务端提交结果未确认，请核对文件列表'
            : '已中止上传',
        );
        if (step === commit) expect(api.calls).toContain(`DELETE ${object}`);
      });
    });
  }

  it('downloads with a signed URL, then deletes and archives only after confirmation', async () => {
    const api = cloudApi();
    api.state.files = [entry];
    await withTestDom(api, async ({ dom, page }) => {
      const clicks: string[][] = [];
      const anchor = page.HTMLAnchorElement.prototype;
      const original = anchor.click;
      anchor.click = function () {
        clicks.push([this.href, this.download, this.referrerPolicy]);
      };
      const { container } = await mountPanel(dom);
      try {
        await clickLabel(`下载 ${path}`);
        expect(clicks).toEqual([[download, 'a+b & c.txt', 'no-referrer']]);
      } finally {
        anchor.click = original;
      }
      await clickLabel(`删除 ${path}`);
      expect(api.calls.some((call) => call.startsWith('DELETE'))).toBe(false);
      await clickButtonByText(document.body, '确认删除');
      expect(container.textContent).toContain('这个工作区还没有文件');
      await clickButtonByText(container, '归档');
      expect(api.calls.some((call) => call.endsWith('/archive'))).toBe(false);
      await clickButtonByText(document.body, '确认归档');
      expect(api.calls).toContain(`POST ${workspaces}/${workspaceId}/archive`);
      expect(container.querySelector('#cloud-workspace-label')).not.toBeNull();
      expect(container.querySelector('#cloud-upload-file')).toBeNull();
    });
  });

  it('shows clipboard failures, retries, and resets feedback when the preview changes', async () => {
    const api = cloudApi((url, init) => {
      if (url === `/api/v1/storage/objects/${workspaceId}/download-url`)
        return okEnvelope({ download_url: download });
      if (url === download && init.credentials !== 'omit')
        return new Response(null, { status: 403 });
    });
    api.state.files = [entry, { ...entry, relative_path: 'other.txt', object_id: workspaceId }];
    const copied: string[] = [];
    await withTestDom(api, async ({ dom }) => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          async writeText(text: string) {
            copied.push(text);
            if (copied.length === 1) throw new Error('Denied');
          },
        },
      });
      await mountPanel(dom);
      await clickLabel(`查看 ${path}`);
      await clickButtonByText(document.body, '复制内容');
      expect(document.querySelector('[role=alert]')?.textContent).toContain('复制失败');
      await clickButtonByText(document.body, '复制失败，请重试');
      expect(copied).toEqual(['abc', 'abc']);
      expect(document.body.textContent).toContain('已复制');
      await clickLabel('关闭文件预览');
      await clickLabel('查看 other.txt');
      expect(document.body.textContent).not.toContain('已复制');
      expect(document.body.textContent).toContain('复制内容');
    });
  });
});
