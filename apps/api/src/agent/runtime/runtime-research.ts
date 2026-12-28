import type { GoalResult } from '@along/contracts';
import type {
  BrowserResearchPublicWebPayload,
  HarnessObservation,
} from '../../platform/harness-contracts';
import { ApplicationError } from '../../platform/errors.js';
import type { RunToolPolicyContext, ToolResult } from '../tools/contracts.js';
import { researchToolRole } from '../tools/outcome-policy.js';

type Item = BrowserResearchPublicWebPayload['items'][number];
type Purpose = NonNullable<BrowserResearchPublicWebPayload['purpose']>;
type ResearchArguments = { query: string; purpose?: Purpose } | { sources: string[] };
type FullObservation = Extract<HarnessObservation, { view: 'full' }>;

function protocolError(message: string): never {
  throw new ApplicationError(502, 'HARNESS_PROTOCOL_ERROR', message);
}

export class RuntimeResearch {
  private started = false;
  private mixed = false;
  private purpose: Purpose | undefined;
  private readonly sources = new Map<string, Item>();
  private readonly sourceUrls = new Set<string>();
  private readonly readUrls = new Set<string>();
  private readonly sourceReceipts = new Set<string>();
  private readonly pageReceipts = new Set<string>();

  constructor(private readonly toolPolicyContext: RunToolPolicyContext | null = null) {}

  get active(): boolean {
    return this.started;
  }

  arguments(raw: string): ResearchArguments | null {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

    if ('query' in value) {
      const purpose = 'purpose' in value ? value.purpose : undefined;
      if (
        Object.keys(value).length !== (purpose === undefined ? 1 : 2) ||
        (purpose !== undefined && purpose !== 'find_sources' && purpose !== 'verify_facts') ||
        typeof value.query !== 'string'
      )
        return null;
      // The gateway applies its public-query policy separately. Preserve the raw
      // argument for reservation/replay rather than normalizing it here.
      if (!/^.{1,128}$/su.test(value.query.trim())) return null;
      return purpose === undefined ? { query: value.query } : { query: value.query, purpose };
    }

    if (!('sources' in value) || Object.keys(value).length !== 1 || !Array.isArray(value.sources))
      return null;
    const sources: unknown[] = value.sources;
    if (sources.length < 1 || sources.length > 6) return null;
    const seen = new Set<string>();
    for (const id of sources) {
      if (typeof id !== 'string' || seen.has(id) || !this.sources.has(id)) return null;
      seen.add(id);
    }
    return { sources: value.sources };
  }

  restore(observation: HarnessObservation): void {
    if (!this.recordTool(observation.tool_id)) return;
    if (observation.view !== 'full')
      protocolError('a research receipt must be a full same-Run observation');
    this.accept(observation.invocation_id, observation.result);
  }

  recordTool(toolId: string): boolean {
    const role = researchToolRole(this.toolPolicyContext, toolId);
    if (role === null) protocolError('unresolved tool policy in Run observation');
    if (role === 'business') this.mixed = true;
    return role === 'research';
  }

  accept(
    id: string,
    outcome: ToolResult | FullObservation['result'],
    args?: Record<string, unknown>,
  ): void {
    if (outcome.status === 'ok') {
      const payload = outcome.result;
      if (payload.kind !== 'browser_research_public_web')
        protocolError('research returned an unexpected tool result');
      const { action, items, purpose } = payload;
      const search = action === 'search';
      const requested = args?.sources;
      if (args && (search !== 'query' in args || purpose !== args.purpose))
        protocolError('research result does not match its requested action or purpose');
      if (!search && args && (!Array.isArray(requested) || requested.length !== items.length))
        protocolError('research read result does not match the requested sources');

      if (search) {
        for (const [index, item] of items.entries()) {
          if (item.source_id !== `${id}:${index + 1}`)
            protocolError('research search result has invalid source identity');
        }
        this.purpose ??= purpose ?? 'verify_facts';
        for (const item of items) {
          this.sources.set(item.source_id, item);
          this.sourceUrls.add(item.url);
        }
      } else {
        for (const [index, item] of items.entries()) {
          const source = this.sources.get(item.source_id);
          if (
            (Array.isArray(requested) && item.source_id !== requested[index]) ||
            !source ||
            item.url !== source.url ||
            item.title !== source.title ||
            item.snippet !== source.snippet
          )
            protocolError('research read result does not match its accepted search source');
        }
        for (const item of items) {
          this.readUrls.add(item.url);
          if (item.page?.text.trim()) this.pageReceipts.add(id);
        }
      }
      if (items.length) this.sourceReceipts.add(id);
    }
    this.started = true;
  }

  missingEvidence(goal: GoalResult): string | null {
    if (!this.active || goal.status !== 'completed') return null;
    const findingSources = !this.mixed && this.purpose === 'find_sources';
    const evidence = findingSources ? this.sourceReceipts : this.pageReceipts;
    for (const { receipt_refs } of goal.outcomes) {
      for (const id of receipt_refs) if (evidence.has(id)) return null;
    }
    return findingSources
      ? 'Completed source discovery must reference an accepted receipt that returned sources.'
      : 'Completed verification must reference an accepted read receipt with actual page text.';
  }

  finishGuidance(researchAvailable = true): string {
    const limits =
      'If evidence is insufficient or the budget or tool availability prevents another useful action, call finish_goal with partial coverage, or blocked if nothing requested was achieved. State what was read, what is only a search summary, and what remains unverified.';
    if (!this.mixed && this.purpose === 'find_sources') {
      return `Pure source discovery can finish with accepted receipts that returned sources. ${limits}`;
    }
    if (researchAvailable && this.readUrls.size < 6 && this.readUrls.size < this.sourceUrls.size) {
      const read =
        'If material facts still need verification and another useful action is available, read relevant unread candidates with browser_research_public_web using accepted source IDs.';
      if (!this.pageReceipts.size) return `Verification still needs page text. ${read} ${limits}`;
      return `${read} Otherwise continue authorized remaining steps or call finish_goal using the accepted page receipts, which only support the facts they cover. ${limits}`;
    }
    const followup =
      researchAvailable && this.readUrls.size < 6 && !this.pageReceipts.size
        ? ' If search and page attempts remain, use a targeted public follow-up query to locate another useful source, then read it.'
        : '';
    return `Continue authorized remaining steps or call finish_goal using the actual research receipts. A completed verification or mixed research goal must reference page text that supports the verified facts; search summaries and unsuccessful reads are not verified facts.${followup} ${limits}`;
  }
}
