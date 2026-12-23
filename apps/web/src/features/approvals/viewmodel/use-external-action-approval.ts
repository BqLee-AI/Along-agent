'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ExternalActionApprovalDetailSchema,
  ExternalActionDecisionBodySchema,
  ExternalActionOperationReceiptSchema,
  ExternalActionReconciliationBodySchema,
  ExternalActionRevisionBodySchema,
  MAX_HTTP_BODY_BYTES,
  type ExternalAction,
  type ExternalActionApprovalDetail,
  type ExternalActionOperationReceipt,
} from '@along/contracts';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { MeSchema, type Me } from '@/shared/session/identity';

type Operation =
  | { action: 'confirm' | 'reject' }
  | { action: 'revise'; replacement: ExternalAction }
  | { action: 'reconcile'; basis: string; confirmed: boolean };

export function useExternalActionApproval(initial: ExternalActionApprovalDetail, identity: Me) {
  const [detail, setDetail] = useState(initial);
  const [me, setMe] = useState<Me | null>(identity);
  const [current, setCurrent] = useState(true);
  const [busy, setBusy] = useState<Operation['action'] | 'read' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ExternalActionOperationReceipt | null>(null);
  const lock = useRef<AbortController | null>(null);
  const previous = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => () => lock.current?.abort(), []);

  async function refresh() {
    if (lock.current) return;
    const controller = new AbortController();
    lock.current = controller;
    setBusy('read');
    setCurrent(false);
    setError(null);
    try {
      const options = { fetch: { signal: controller.signal } };
      const [result, identityResult] = await Promise.all([
        api.api.v1['external-action-approvals']({ id: initial.approval_id }).get(options),
        api.api.v1.me.get(options),
      ]);
      const next = ExternalActionApprovalDetailSchema.parse(await readEnvelope(result));
      const actor = MeSchema.parse(await readEnvelope(identityResult));
      controller.signal.throwIfAborted();
      if (next.approval_id !== initial.approval_id || actor.user.id !== identity.user.id) {
        setMe(null);
        setReceipt(null);
        throw new Error('身份或批准发生变化，请重新打开原页面。');
      }
      setMe(actor);
      setDetail(next);
      if (!next.preview) previous.current = null;
      setReceipt(null);
      setCurrent(true);
    } catch {
      if (!controller.signal.aborted)
        setError('无法核验当前批准及效果。已隐藏旧预览，请重新读取。');
    } finally {
      if (!controller.signal.aborted) setBusy(null);
      if (lock.current === controller) lock.current = null;
    }
  }

  async function submit(operation: Operation) {
    if (lock.current || !current || !me?.csrf_token) return;
    const { action } = operation;
    const { preview, presentation_hash, presentation_version, effect, action_correlation_key } =
      detail;
    const frozen =
      preview &&
      preview.action.kind === detail.action_kind &&
      presentation_hash &&
      presentation_version;
    let payload;
    if (operation.action === 'reconcile') {
      if (
        !detail.can_reconcile ||
        !effect.permit_id ||
        !action_correlation_key ||
        !operation.confirmed
      )
        return;
      payload = {
        permit_id: effect.permit_id,
        action_correlation_key,
        basis: operation.basis,
        confirmed_not_effective: true as const,
      };
    } else if (operation.action === 'revise') {
      if (!detail.can_revise || !frozen || operation.replacement.kind !== detail.action_kind)
        return;
      payload = { presentation_version, presentation_hash, replacement: operation.replacement };
    } else {
      if (!frozen || !(action === 'confirm' ? detail.can_confirm : detail.can_reject)) return;
      payload = { presentation_hash, seen_content: preview.body };
    }
    const fingerprint = JSON.stringify({ action, payload });
    const key =
      previous.current?.fingerprint === fingerprint ? previous.current.key : crypto.randomUUID();
    const request = { ...payload, idempotency_key: key };
    const validated =
      action === 'revise'
        ? ({ action, body: ExternalActionRevisionBodySchema.safeParse(request) } as const)
        : action === 'reconcile'
          ? ({ action, body: ExternalActionReconciliationBodySchema.safeParse(request) } as const)
          : ({ action, body: ExternalActionDecisionBodySchema.safeParse(request) } as const);
    if (
      !validated.body.success ||
      new TextEncoder().encode(JSON.stringify(validated.body.data)).length > MAX_HTTP_BODY_BYTES
    ) {
      setError('输入不符合动作约束，或完整请求超过大小限制；请检查后再提交。');
      return;
    }
    previous.current = { fingerprint, key };
    const controller = new AbortController();
    lock.current = controller;
    setBusy(action);
    setCurrent(false);
    setError(null);
    try {
      const actions = api.api.v1['external-action-approvals']({ id: initial.approval_id }).actions;
      const options = writeOptions(me.csrf_token, controller.signal);
      const response =
        validated.action === 'revise'
          ? await actions.revise.post(validated.body.data, options)
          : validated.action === 'reconcile'
            ? await actions.reconcile.post(validated.body.data, options)
            : validated.action === 'confirm'
              ? await actions.confirm.post(validated.body.data, options)
              : await actions.reject.post(validated.body.data, options);
      const result = ExternalActionOperationReceiptSchema.parse(await readEnvelope(response));
      controller.signal.throwIfAborted();
      const status =
        action === 'reject' ? 'rejected' : action === 'revise' ? 'superseded' : 'approved';
      if (
        result.approval_id !== initial.approval_id ||
        result.action !== (action === 'reconcile' ? 'resolve_not_effective' : action) ||
        result.status !== status ||
        (action === 'revise'
          ? !result.successor_approval_id || result.successor_approval_id === initial.approval_id
          : result.successor_approval_id !== null)
      ) {
        throw new Error('批准回执不一致');
      }
      setReceipt(result);
      previous.current = null;
      if (result.successor_approval_id) {
        window.location.assign(
          `/external-action-approvals/${result.successor_approval_id}${window.location.search}`,
        );
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(
          failure instanceof ApiReadError && failure.status < 500
            ? `请求未获接受（${failure.status}）。请重新读取原批准，核对当前资格。`
            : '未能核验操作回执。请先重新读取原批准；不会自动重放请求。',
        );
      }
    } finally {
      if (!controller.signal.aborted) setBusy(null);
      if (lock.current === controller) lock.current = null;
    }
  }

  return { detail, me, current, busy, error, receipt, refresh, submit };
}
