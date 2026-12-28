'use client';

import { useEffect, useRef, useState } from 'react';
import { useAsyncAction } from '@/shared/http/use-action';
import {
  officeLearningApi,
  type Purpose,
  type RootKind,
  type RootPage,
} from '../model/office-learning';
import { readOfficeOAuthNotice, useOfficeDevice } from './use-office-device';
import { useOfficeLearningStatus } from './use-office-learning-status';

export const purposeLabel = { documents: '办公资料', calendar: '飞书主日历' };

export type OfficePickerLocation = { kind: RootKind; path: { id: string; title: string }[] };
export type OfficePicker = OfficePickerLocation & { page: RootPage };
type Confirmation =
  | { type: 'disconnect'; purpose: Purpose }
  | { type: 'remove'; id: string; title: string };

export function useOfficeLearning() {
  const {
    status,
    error: statusError,
    loading: statusLoading,
    statusEpoch,
    refresh,
  } = useOfficeLearningStatus(true);
  const action = useAsyncAction();
  const [picker, setPicker] = useState<OfficePicker>();
  const [browseTarget, setBrowseTarget] = useState<OfficePickerLocation & { more: boolean }>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const canBrowse = status?.configured && status.connections.documents.state === 'connected';
  const browseGeneration = useRef(0);

  const { device, start, stop } = useOfficeDevice((message, connected) => {
    action.setNotice(message);
    if (connected) refresh();
  });

  useEffect(() => {
    const resultNotice = readOfficeOAuthNotice();
    if (resultNotice) action.setNotice(resultNotice);
    // Run once on mount to capture OAuth query feedback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (canBrowse) return;
    browseGeneration.current++;
    setPicker(undefined);
    setBrowseTarget(undefined);
  }, [canBrowse]);

  function browse({ kind, path }: OfficePickerLocation, after?: string) {
    void action.run(
      async (signal) => {
        const generation = browseGeneration.current;
        setBrowseTarget({ kind, path, more: Boolean(after) });
        try {
          const next = await officeLearningApi.browse(kind, path.at(-1)?.id, after);
          if (signal.aborted || generation !== browseGeneration.current) return;
          setPicker((previous) => {
            if (!after || !previous) return { kind, path, page: next };
            const seen = new Set(previous.page.items.map(({ id }) => id));
            return {
              kind,
              path,
              page: {
                items: [...previous.page.items, ...next.items.filter(({ id }) => !seen.has(id))],
                next: next.next,
              },
            };
          });
        } finally {
          if (!signal.aborted) setBrowseTarget(undefined);
        }
      },
      { preserveFeedback: true },
    );
  }

  function add(candidate: RootPage['items'][number]) {
    void action.run(async (signal) => {
      await officeLearningApi.add(candidate.selection);
      if (signal.aborted) return;
      action.setNotice(`已选择「${candidate.title}」，后台将检查此范围。`);
      refresh();
    });
  }

  function confirm(change: Confirmation) {
    void action.run(async (signal) => {
      if (change.type === 'disconnect') {
        if (device?.purpose === change.purpose) stop();
        const result = await officeLearningApi.disconnect(change.purpose);
        if (signal.aborted) return;
        if (change.purpose === 'documents') setPicker(undefined);
        action.setNotice(
          result.upstreamRevoked === false
            ? 'Along 已断开并停止使用此来源，但未能确认飞书端撤销。若要撤销飞书侧授权，请在飞书授权管理中操作。'
            : `已断开${purposeLabel[change.purpose]}。`,
        );
      } else {
        await officeLearningApi.remove(change.id);
        if (signal.aborted) return;
        action.setNotice(`已移出「${change.title}」，不再使用仅由此范围支持的资料。`);
      }
      setConfirmation(undefined);
      refresh();
    });
  }

  function startDevice(purpose: Purpose) {
    action.clearFeedback();
    void start(purpose);
  }

  function cancelDevice() {
    stop();
    action.setNotice('已取消等待验证码授权。');
  }

  function authorize(purpose: Purpose) {
    void action.run(async (signal) => {
      stop();
      const { authorizationUrl } = await officeLearningApi.authorize(purpose);
      if (!signal.aborted) window.location.assign(authorizationUrl);
    });
  }

  return {
    status,
    statusError,
    statusLoading,
    statusEpoch,
    refresh,
    operationError: action.error ?? '',
    notice: action.notice ?? '',
    busy: action.busy,
    device,
    startDevice,
    cancelDevice,
    authorize,
    picker,
    browseTarget,
    browse,
    add,
    closePicker: () => setPicker(undefined),
    confirmation,
    setConfirmation,
    confirm,
  };
}
