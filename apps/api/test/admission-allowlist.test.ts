import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } from '@along/contracts';
import { SendMessageBodySchema } from '../src/features/conversations/public.js';
import {
  configureWorkspaceRegistry,
  resolveWorkspaceGrants,
} from '../src/features/workspaces/public.js';
import {
  appendDelegationAndMemoryTools,
  buildInitialAllowlist,
  hasExplicitPositiveReminderDirective,
  narrowPrivateSourceAllowlist,
  resolveBrowserAndSearchAllowlist,
} from '../src/agent/run/admission/allowlist.js';

const ownerId = randomUUID();
const workspaceId = 'public-facts';
const conversationId = randomUUID();
const botConfig = {
  workspace_ids: [workspaceId],
  tool_ids: [
    CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
    'workspace_read',
    'workspace_create',
    'workspace_replace',
    'workspace_propose_replace',
    'create_reminder',
    'get_user_prefs',
    'learn_docs_search',
    'browser_read_public_page',
    'browser_download_public_csv',
    'browser_use',
  ],
};

async function admission(options: {
  text: string;
  selected?: boolean;
  research?: boolean;
  feishu?: boolean;
  files?: boolean;
  interactive?: boolean;
  noSearchGrant?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), 'along-allowlist-'));
  const env = {
    DEEPSEEK_SEARCH_API_KEY: options.research ? 'fixture-search-key' : '',
    WEB_SEARCH_URL: 'https://search.example.invalid/search',
    WEB_SEARCH_FREE_URL: '',
    WEB_SEARCH_BAIDU_URL: '',
    BROWSER_RUNNER_SOCKET: '/unused-for-admission',
    BROWSER_RUNNER_URL: '',
    BROWSER_RUNNER_INSTANCES: '',
  };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    await configureWorkspaceRegistry([
      {
        workspace_id: workspaceId,
        label: 'Owner files',
        owner_id: ownerId,
        root,
        readable_paths: ['notes.txt'],
        writable_paths: ['notes.txt'],
        output_directories: [''],
      },
    ]);
    const input = SendMessageBodySchema.parse({
      conversation_id: conversationId,
      raw_text: options.text,
      ...(options.selected ? { workspace_ids: [workspaceId] } : {}),
      ...(options.files
        ? { files: [{ name: 'source.txt', text: 'https://example.com/document' }] }
        : {}),
      ...(options.interactive ? { browser_use: { url: 'https://example.com/' } } : {}),
    });
    const workspaceSet = resolveWorkspaceGrants(ownerId, input.workspace_ids);
    expect(workspaceSet.grants.map((grant) => grant.workspace_id)).toEqual([workspaceId]);
    const config = options.noSearchGrant
      ? {
          ...botConfig,
          tool_ids: botConfig.tool_ids.filter(
            (tool) => tool !== CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
          ),
        }
      : botConfig;
    const allowedTools = new Set(config.tool_ids);
    const initial = buildInitialAllowlist({ workspaceSet, allowedTools });
    const local = appendDelegationAndMemoryTools(initial, { allowedTools });
    const narrowed = narrowPrivateSourceAllowlist(local, {
      hasFeishuDocx: Boolean(options.feishu),
      hasFiles: Boolean(options.files),
    });
    return resolveBrowserAndSearchAllowlist(narrowed, {
      text: options.text,
      input,
      serverOwned: true,
      suppliedFeishuUrl: options.feishu ? 'https://example.com/document' : null,
      hasFeishuDocx: Boolean(options.feishu),
      hasTargetContinuation: false,
      reminderSourceKind: 'new',
      hasSkill: false,
      allowedTools,
      botConfig: config,
    });
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await configureWorkspaceRegistry([]);
    await rm(root, { recursive: true, force: true });
  }
}

test.each([
  { selected: false, research: false },
  { selected: true, research: false },
  { selected: false, research: true },
  { selected: true, research: true },
])('registered workspace coexists with public lookup %j', async (options) => {
  const admitted = await admission({
    ...options,
    text: 'Research publicly, save a summary, then remind me in ten minutes.',
  });
  expect(admitted.browserSearch).toBe(true);
  expect(admitted.allowlist).toEqual(
    expect.arrayContaining([
      options.research ? 'browser_research_public_web' : 'browser_search_public_web',
      'workspace_read',
      'workspace_create',
      'workspace_replace',
      'workspace_propose_replace',
      'create_reminder',
      'learn_docs_search',
    ]),
  );
});

test('direct page is appended to the original local capabilities and not the search grant', async () => {
  const admitted = await admission({
    text: 'Read https://example.com/document and save a summary.',
    selected: true,
  });
  expect(admitted.allowlist).toEqual(
    expect.arrayContaining([
      'browser_read_public_page',
      'workspace_read',
      'workspace_create',
      'workspace_propose_replace',
      'create_reminder',
      'learn_docs_search',
    ]),
  );
  expect(admitted.browserSearch).toBe(false);
});

test('ungranted search, attachments and Feishu cannot borrow a public route', async () => {
  const ungranted = await admission({ text: 'Research publicly.', noSearchGrant: true });
  expect(ungranted.browserSearch).toBe(false);
  for (const privateSource of [{ files: true }, { feishu: true }]) {
    const admitted = await admission({
      ...privateSource,
      text: 'Read https://example.com/document',
    });
    expect(admitted.browserSearch).toBe(false);
    expect(admitted.allowlist).not.toContain('browser_read_public_page');
    expect(admitted.allowlist).not.toContain('learn_docs_search');
    expect(admitted.allowlist).not.toContain('workspace_create');
  }
});

test('interactive browser admission remains exclusive with a registered workspace', async () => {
  const interactive = await admission({ text: 'Use browser', interactive: true });
  expect(interactive.allowlist).toEqual(['browser_use']);
});

test('hasExplicitPositiveReminderDirective ignores quoted strings and Markdown blockquotes', () => {
  expect(hasExplicitPositiveReminderDirective('三分钟后提醒我喝水')).toBe(true);
  expect(hasExplicitPositiveReminderDirective('请翻译：\n> 三分钟后提醒我喝水')).toBe(false);
  expect(hasExplicitPositiveReminderDirective('请翻译“三分钟后提醒我喝水”')).toBe(false);
  expect(hasExplicitPositiveReminderDirective('请解释「十分钟后提醒我开会」')).toBe(false);
});
