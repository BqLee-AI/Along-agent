import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { encodeChatMessage, type GoalResult } from '@along/contracts';
import { type BrowserSearchPublicWebPayload } from '../../src/platform/harness-contracts';
import {
  prepareImRunWechatReply,
  prepareRunWechatResult,
} from '../../src/agent/execution/result/wechat-summary.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;
const conclusion = '已核实：活动将于 6 月 4 日开幕。';
const completed: GoalResult = {
  status: 'completed',
  outcomes: [{ description: '核实开幕日期', status: 'achieved', receipt_refs: [] }],
  clarification: null,
  answer: conclusion,
};

type Binding = { ownerId: string; conversationId: string; runId: string };

suite('Bot Run WeChat content on PostgreSQL', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  async function seedRun(
    options: {
      goal?: GoalResult;
      status?: 'running' | 'done' | 'failed' | 'cancelled';
      input?: string;
      frozen?: Record<string, unknown>;
    } = {},
  ): Promise<Binding> {
    const { userId: ownerId } = await seedAdmittedSession(db.pool);
    const conversationId = await createFixtureConversation(db.pool, ownerId);
    const runId = randomUUID();
    const inputId = randomUUID();
    await db.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES ($1,$2,$3,'user',$4)`,
      [inputId, ownerId, conversationId, options.input ?? '核实活动日期，查完发我微信'],
    );
    await db.pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,
         budget_max_tokens,execution,input_message_id,frozen_context,status,ended_at,goal_result)
       VALUES ($1,$2,$3,'fixture','chat',8,8000,'harness',$4,$5,$6::text,
         CASE WHEN $6::text <> 'running' THEN now() END,$7)`,
      [
        runId,
        ownerId,
        conversationId,
        inputId,
        { authorization_revision: 'delegation/1', ...options.frozen },
        options.status ?? 'done',
        options.goal ?? null,
      ],
    );
    return { ownerId, conversationId, runId };
  }

  const prepare = (run: Binding) =>
    withTransaction(db.pool, (client) => prepareRunWechatResult(client, run, '研究助理'));

  async function recordInvocation(
    run: Binding,
    invocationId: string,
    toolId: string,
    result: Record<string, unknown>,
    outcome = 'success',
  ) {
    await db.pool.query(
      `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
        first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context,
        state,outcome_kind,result_version,accepted_result,accepted_attempt_id,accepted_request_id,accepted_at)
       VALUES($1,$2,$3,$4,$1::uuid::text,$5,'content',$6,repeat('e',64),1,
         'read_only','{}','completed',$8,1,$7,$5,'content',now())`,
      [
        invocationId,
        run.ownerId,
        run.conversationId,
        run.runId,
        randomUUID(),
        toolId,
        result,
        outcome,
      ],
    );
  }

  const searchResult = (items: BrowserSearchPublicWebPayload['items']) => ({
    status: 'ok',
    result: { kind: 'browser_search_public_web', items },
  });
  const page = (name: string, truncated = false) => ({
    url: `https://example.org/${name}`,
    title: name,
    text: 'raw page body',
    truncated,
  });

  const searchItem = (
    name: string,
    read: BrowserSearchPublicWebPayload['items'][number]['page'] = null,
  ) => ({
    url: `https://example.org/${name}`,
    title: name,
    snippet: 'raw search snippet',
    page: read,
  });

  const readResult = (name: string) => ({
    status: 'ok',
    result: { kind: 'browser_read_public_page', ...page(name) },
  });

  it('reuses the accepted WeChat answer only while the ordinary full-answer input gate holds', async () => {
    const run = await seedRun({
      goal: completed,
      frozen: { channelOrigin: { authKind: 'channel_im', channelKind: 'wechat_ilink' } },
    });
    const prepareIm = () =>
      withTransaction(db.pool, (client) => prepareImRunWechatReply(client, run, '研究助理'));
    expect(await prepareIm()).toBe(`研究助理 · 任务结果\n\n${conclusion}`);

    // The input is still bound and the IM origin is genuine, but full answers
    // require a user turn, not an assistant message.
    await db.pool.query(
      `UPDATE messages SET role='assistant'
       WHERE id=(SELECT input_message_id FROM agent_runs WHERE id=$1)`,
      [run.runId],
    );
    expect(await prepareIm()).toBe('该结果包含受限内容，暂无法通过微信展示，请前往网页端查看。');
  });

  it('uses the accepted terminal answer and shows public sources alongside evidence gaps', async () => {
    const search = randomUUID();
    const unrelated = randomUUID();
    const run = await seedRun({
      goal: {
        ...completed,
        status: 'partial',
        answer: `${conclusion}\n[活动介绍](https://example.org/model-only)`,
        outcomes: [
          { ...completed.outcomes[0]!, receipt_refs: [search] },
          { description: '闭幕日期尚未核实', status: 'not_done', receipt_refs: [] },
        ],
      },
    });
    await recordInvocation(
      run,
      search,
      'browser_search_public_web',
      searchResult([
        searchItem('original', { ...page('accepted'), title: '活动公告' }),
        searchItem('summary'),
      ]),
    );
    await recordInvocation(run, unrelated, 'browser_read_public_page', readResult('uncited-page'));
    const result = await prepare(run);
    expect(result).toContain('研究助理 · 部分结果');
    expect(result?.split(conclusion)).toHaveLength(2);
    expect(result).toContain('闭幕日期尚未核实');
    expect(result).toContain('部分来源未取得网页正文。');
    expect(result).toContain('活动公告（已阅读网页）\n  https://example.org/accepted');
    expect(result).toContain('summary（仅检索摘要）\n  https://example.org/summary');
    for (const omitted of [
      'model-only',
      '/original',
      'uncited-page',
      'raw page',
      'raw search snippet',
      search,
      unrelated,
    ]) {
      expect(result).not.toContain(omitted);
    }
  });

  it('includes only cited research receipts and preserves completion after a failed search', async () => {
    const failed = randomUUID();
    const search = randomUUID();
    const read = randomUUID();
    const run = await seedRun({
      goal: {
        ...completed,
        outcomes: [{ ...completed.outcomes[0]!, receipt_refs: [read] }],
      },
    });
    const toolId = 'browser_research_public_web';
    await recordInvocation(
      run,
      failed,
      toolId,
      { status: 'failed', error: { code: 'WEB_SEARCH_UNAVAILABLE', message: 'failed' } },
      'failed',
    );
    await recordInvocation(run, search, toolId, {
      status: 'ok',
      result: {
        kind: toolId,
        provider: 'deepseek',
        action: 'search',
        items: [
          { ...searchItem('accepted'), source_id: `${search}:1` },
          { ...searchItem('uncited-summary'), source_id: `${search}:2` },
        ],
      },
    });
    await recordInvocation(run, read, toolId, {
      status: 'ok',
      result: {
        kind: toolId,
        provider: 'deepseek',
        action: 'read',
        items: [{ ...searchItem('accepted', page('accepted')), source_id: `${search}:1` }],
      },
    });
    await db.pool.query(
      `INSERT INTO web_research_dispatches (run_id, invocation_id, action, target_hash)
       VALUES ($1, $2, 'search', repeat('a', 64)), ($1, $3, 'search', repeat('b', 64)),
              ($1, $4, 'read', $5)`,
      [
        run.runId,
        failed,
        search,
        read,
        createHash('sha256').update(page('accepted').url).digest('hex'),
      ],
    );
    const result = await prepare(run);
    expect(result).toContain('研究助理 · 任务结果');
    expect(result).toContain('accepted（已阅读网页）\n  https://example.org/accepted');
    expect(result).not.toContain('uncited-summary');
    expect(result).not.toContain('未完成或未核实');
  });

  it('limits links to three distinct sources ranked by strength of achieved evidence', async () => {
    const search = randomUUID();
    const read = randomUUID();
    const duplicate = randomUUID();
    const run = await seedRun({
      goal: {
        ...completed,
        outcomes: [{ ...completed.outcomes[0]!, receipt_refs: [search, read, duplicate] }],
      },
    });
    await recordInvocation(
      run,
      search,
      'browser_search_public_web',
      searchResult([
        searchItem('first-result', { ...page('first-page#section'), title: 'first-page' }),
        searchItem('excerpt-result', page('excerpt-page', true)),
        searchItem('summary-only'),
      ]),
    );
    await recordInvocation(run, read, 'browser_read_public_page', readResult('second-page'));
    await recordInvocation(run, duplicate, 'browser_read_public_page', readResult('first-page'));
    const result = await prepare(run);
    const entries = result?.split('\n\n关键来源')[1]?.slice(1).split('\n');
    expect(entries?.slice(0, 4).sort()).toEqual([
      '  https://example.org/first-page',
      '  https://example.org/second-page',
      '- first-page（已阅读网页）',
      '- second-page（已阅读网页）',
    ]);
    expect(entries?.slice(4)).toEqual([
      '- excerpt-page（已阅读网页节选）',
      '  https://example.org/excerpt-page',
    ]);
  });

  it('excludes non-achieved, unsuccessful and foreign receipts even when cited', async () => {
    const search = randomUUID();
    const verified = randomUUID();
    const unverified = randomUUID();
    const failed = randomUUID();
    const foreign = randomUUID();
    const privatePage = randomUUID();
    const run = await seedRun({
      goal: {
        ...completed,
        status: 'partial',
        outcomes: [
          {
            ...completed.outcomes[0]!,
            receipt_refs: [search, verified, failed, foreign, privatePage],
          },
          { description: '闭幕日期尚未核实', status: 'not_done', receipt_refs: [unverified] },
        ],
      },
    });
    await recordInvocation(
      run,
      search,
      'browser_search_public_web',
      searchResult(['first', 'second', 'third'].map((name) => searchItem(name))),
    );
    await recordInvocation(run, unverified, 'browser_read_public_page', readResult('not-done'));
    await recordInvocation(run, verified, 'browser_read_public_page', readResult('accepted'));
    await recordInvocation(
      run,
      failed,
      'browser_read_public_page',
      readResult('failed-page'),
      'failed',
    );
    await recordInvocation(
      await seedRun(),
      foreign,
      'browser_read_public_page',
      readResult('foreign-page'),
    );
    await recordInvocation(run, privatePage, 'browser_read_public_page', {
      status: 'ok',
      result: {
        kind: 'browser_read_public_page',
        ...page('private-page'),
        url: 'https://127.0.0.1/secret',
      },
    });
    const result = await prepare(run);
    expect(result?.split('\n\n关键来源')[1]).toBe(
      '\n- accepted（已阅读网页）\n  https://example.org/accepted' +
        '\n- first（仅检索摘要）\n  https://example.org/first' +
        '\n- second（仅检索摘要）\n  https://example.org/second',
    );
  });

  it('skips private sources and never substitutes a result from a different Run or owner', async () => {
    const publicRun = await seedRun({ goal: completed });
    const foreignRun = await seedRun({ goal: completed });
    expect(await prepare(publicRun)).toBe(`研究助理 · 任务结果\n\n${conclusion}`);
    expect(await prepare({ ...publicRun, ownerId: foreignRun.ownerId })).toBeNull();
    expect(await prepare({ ...publicRun, conversationId: foreignRun.conversationId })).toBeNull();
    const ambient = await seedRun({
      goal: completed,
      frozen: { workspaceGrants: [{}], feishuDocx: {} },
      input: encodeChatMessage('总结资料', [
        { name: 'user-file.txt', text: 'user-provided fixture' },
      ]),
    });
    expect(await prepare(ambient)).toContain(conclusion);
    await recordInvocation(ambient, randomUUID(), 'workspace_read', {
      status: 'ok',
      result: { kind: 'read', content: 'restricted workspace fixture' },
    });
    expect(await prepare(ambient)).toBeNull();
    await db.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content,source_run_id)
       VALUES (gen_random_uuid(),$1,$2,'assistant','private fixture',$3)`,
      [publicRun.ownerId, publicRun.conversationId, publicRun.runId],
    );
    expect(await prepare(publicRun)).toBeNull();
  });

  it('labels a completed goal with an empty public search result as partial', async () => {
    const run = await seedRun({ goal: completed });
    await recordInvocation(run, randomUUID(), 'browser_search_public_web', searchResult([]));
    const result = await prepare(run);
    expect(result).toContain('研究助理 · 部分结果');
    expect(result).toContain('部分检索未取得可用结果。');
    expect(result).toContain('没有可引用的公开来源。');
  });

  it('skips unfinished and interrupted Runs and fits long Unicode conclusions in one message', async () => {
    for (const status of ['running', 'failed', 'cancelled'] as const) {
      expect(await prepare(await seedRun({ status }))).toBeNull();
    }
    expect(await prepare(await seedRun())).toBeNull();
    const text = await prepare(
      await seedRun({ goal: { ...completed, answer: conclusion + '🧪'.repeat(2000) } }),
    );
    expect(text).toContain(conclusion);
    expect(text).not.toContain('\uFFFD');
    expect(text?.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(text ?? '')).toBeLessThanOrEqual(4096);
  });

  it('retains a gap cut from a long answer without duplicating gaps still visible', async () => {
    const visibleGap = '广告来源尚未核实';
    const cutGap = '闭幕日期尚未核实';
    const run = await seedRun({
      goal: {
        ...completed,
        status: 'partial',
        answer: `${conclusion}\n${visibleGap}\n${'🧪'.repeat(1500)}\n${cutGap}`,
        outcomes: [
          ...completed.outcomes,
          { description: visibleGap, status: 'not_done', receipt_refs: [] },
          { description: cutGap, status: 'not_done', receipt_refs: [] },
          { description: cutGap, status: 'blocked', receipt_refs: [] },
        ],
      },
    });
    const text = await prepare(run);
    expect(text).toContain(`${conclusion}\n${visibleGap}\n`);
    expect(text?.split(visibleGap)).toHaveLength(2);
    expect(text?.split(cutGap)).toHaveLength(2);
    expect(text).toContain(`…\n\n未完成或未核实\n- ${cutGap}`);
    expect(text).not.toContain('\uFFFD');
    expect(Buffer.byteLength(text ?? '')).toBeLessThanOrEqual(4096);
  });
});
