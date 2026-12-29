'use client';

import { useCallback, useEffect, useState } from 'react';
import { ApiReadError } from '@/shared/http/client';
import { useAsyncAction } from '@/shared/http/use-action';
import {
  listWechatBots,
  pairWechat,
  pollWechat,
  readNewsCsrf,
  readWechat,
  readWechatInbound,
  readWechatPreferences,
  testWechat,
  unbindWechat,
  writeWechatInbound,
  writeWechatPreference,
  type WechatBotOption,
  type WechatChannelPreferences,
  type WechatInboundState,
  type WechatPair,
  type WechatPoll,
  type WechatTestStatus,
} from '@/features/news/model/news-api';

export type WechatPairing = WechatPair & { csrf: string };
export type PairStatus = Exclude<WechatPoll['status'], 'bound'>;
export type WechatStep = 'intro' | 'scan' | 'activate' | 'done';

const TEST_LABELS: Record<WechatTestStatus, string> = {
  accepted: '测试消息已发出，请在微信查看。',
  failed: '发送失败，请稍后重试。',
  unknown: '状态暂未确认，请先在微信查看。',
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请重新读取连接状态。');
const isConflict = (e: unknown) =>
  e instanceof ApiReadError && (e.status === 409 || e.code === 'STATE_CONFLICT');

export function useWechatConnector() {
  const [bindingId, setBindingId] = useState<string | null>();
  const [preferences, setPreferences] = useState<WechatChannelPreferences | null>(null);
  const [inbound, setInbound] = useState<WechatInboundState | null>(null);
  const [bots, setBots] = useState<WechatBotOption[]>([]);
  const [selectedBotId, setSelectedBotId] = useState('');
  const [revision, setRevision] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<'onboard' | 'manage'>('onboard');
  const [step, setStep] = useState<WechatStep>('intro');
  const [pairing, setPairing] = useState<WechatPairing | null>(null);
  const [pairStatus, setPairStatus] = useState<PairStatus>('waiting');
  const [pin, setPin] = useState('');
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [pollError, setPollError] = useState('');

  const action = useAsyncAction({ formatError: errMsg });
  const { setError, setNotice } = action;

  const syncState = useCallback(async (signal: AbortSignal, withBots: boolean) => {
    const { binding_id } = await readWechat(signal);
    if (signal.aborted) return;
    setBindingId(binding_id);
    if (!binding_id) {
      setPreferences(null);
      setInbound(null);
      setSelectedBotId('');
      return;
    }
    const [prefs, inboundState, botList] = await Promise.all([
      readWechatPreferences(signal),
      readWechatInbound(signal),
      withBots ? listWechatBots(signal) : Promise.resolve(null),
    ]);
    if (signal.aborted) return;
    setPreferences(prefs);
    setInbound(inboundState);
    if (botList) {
      setBots(botList);
      setSelectedBotId((prev) =>
        inboundState.default_bot_id && botList.some((b) => b.id === inboundState.default_bot_id)
          ? inboundState.default_bot_id
          : prev && botList.some((b) => b.id === prev)
            ? prev
            : (botList[0]?.id ?? ''),
      );
    } else {
      setSelectedBotId(inboundState.default_bot_id ?? '');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void syncState(controller.signal, true).catch((e) => {
      if (!controller.signal.aborted) setError(errMsg(e));
    });
    return () => controller.abort();
  }, [revision, syncState, setError]);

  const applyPoll = useCallback(
    (result: WechatPoll) => {
      if (result.status === 'bound') {
        if (result.binding_id) setBindingId(result.binding_id);
        else {
          setBindingId(undefined);
          setRevision((v) => v + 1);
        }
        setPairing(null);
        setPin('');
        setNotice('微信已绑定。');
        setStep('done');
        return;
      }
      setPairStatus(result.status);
      if (result.status === 'activation_required') setStep('activate');
      else if (result.status === 'expired') {
        setPairing(null);
        setPin('');
        setStep('scan');
      }
    },
    [setNotice],
  );

  const polling = Boolean(
    dialogOpen &&
    dialogMode === 'onboard' &&
    (step === 'scan' || step === 'activate') &&
    pairing &&
    !pollError &&
    pairStatus !== 'expired' &&
    pairStatus !== 'pin_required',
  );

  useEffect(() => {
    if (!pairing || !polling) return;
    const { pair_id, csrf } = pairing;
    const controller = new AbortController();
    let timer = window.setTimeout(tick, 2000);
    async function tick() {
      try {
        const result = await pollWechat(pair_id, csrf, controller.signal);
        if (controller.signal.aborted) return;
        applyPoll(result);
        if (
          result.status !== 'bound' &&
          result.status !== 'expired' &&
          result.status !== 'pin_required'
        ) {
          timer = window.setTimeout(tick, 2000);
        }
      } catch (e) {
        if (!controller.signal.aborted) setPollError(errMsg(e));
      }
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [applyPoll, pairing, polling]);

  const resetPairing = () => {
    action.abort();
    setPairing(null);
    setPin('');
    setPollError('');
    action.setError(null);
  };

  const startPairing = () =>
    void action.run(async (signal) => {
      const csrf = await readNewsCsrf(signal);
      const result = await pairWechat(csrf, signal);
      if (signal.aborted) return;
      setPollError('');
      setPin('');
      setPairStatus('waiting');
      setPairing({ ...result, csrf });
    });

  const openDialog = (mode: 'onboard' | 'manage') => {
    setDialogMode(mode);
    if (mode === 'onboard') {
      setStep('intro');
      setPollError('');
    }
    action.clearStatus();
    setConfirmUnbind(false);
    setDialogOpen(true);
  };

  const handleDialogOpenChange = (open: boolean) => {
    setDialogOpen(open);
    if (open) return;
    resetPairing();
    setConfirmUnbind(false);
    setRevision((v) => v + 1);
  };

  const submitPin = () => {
    if (!pairing) return;
    void action.run(async (signal) => {
      const result = await pollWechat(pairing.pair_id, pairing.csrf, signal, pin);
      if (signal.aborted) return;
      setPin('');
      applyPoll(result);
      if (result.status === 'pin_required') action.setError('验证码未通过验证，请检查后重试。');
    });
  };

  const sendTest = () =>
    void action.run(async (signal) => {
      const { status } = await testWechat(await readNewsCsrf(signal), signal);
      if (!signal.aborted) action.setNotice(TEST_LABELS[status]);
    });

  const togglePreference = (sourceKind: 'reminder' | 'approval_notice', enabled: boolean) => {
    if (enabled && !bindingId)
      return action.setError('当前未检测到有效的微信绑定，请刷新状态后重试。');
    void action.run(async (signal) => {
      try {
        const saved = await writeWechatPreference(
          enabled
            ? { source_kind: sourceKind, enabled: true, binding_id: bindingId! }
            : { source_kind: sourceKind, enabled: false },
          await readNewsCsrf(signal),
          signal,
        );
        if (signal.aborted) return;
        setPreferences((prev) => ({
          binding_id: saved.binding_id ?? prev?.binding_id ?? bindingId ?? null,
          reminder: sourceKind === 'reminder' ? saved.enabled : (prev?.reminder ?? false),
          approval_notice:
            sourceKind === 'approval_notice' ? saved.enabled : (prev?.approval_notice ?? false),
        }));
        const label = sourceKind === 'reminder' ? '到点提醒' : '审批通知';
        action.setNotice(saved.enabled ? `已开启${label}。` : `已关闭${label}。`);
      } catch (e) {
        if (signal.aborted) return;
        if (isConflict(e)) {
          await syncState(signal, false).catch(() => setRevision((v) => v + 1));
          return action.setError('微信绑定已变更，已刷新最新连接与开关状态，请确认后重试。');
        }
        throw e;
      }
    });
  };

  const updateInbound = (enabled: boolean, botId?: string) => {
    const targetBotId = botId ?? selectedBotId;
    if (!bindingId) return action.setError('当前未检测到有效的微信绑定，请刷新状态后重试。');
    if (enabled && !targetBotId)
      return action.setError('开启双向微信对话前，请选择一个可用的默认助手并确认当前微信绑定。');
    const previousBotId = inbound?.default_bot_id ?? selectedBotId;
    void action.run(async (signal) => {
      try {
        const saved = await writeWechatInbound(
          enabled
            ? { enabled: true, binding_id: bindingId, default_bot_id: targetBotId }
            : { enabled: false, binding_id: bindingId },
          await readNewsCsrf(signal),
          signal,
        );
        if (signal.aborted) return;
        setInbound(saved);
        if (saved.default_bot_id) setSelectedBotId(saved.default_bot_id);
        action.setNotice(saved.enabled ? '已开启微信聊天。' : '已关闭微信聊天。');
      } catch (e) {
        if (signal.aborted) return;
        if (isConflict(e)) {
          await syncState(signal, false).catch(() => setRevision((v) => v + 1));
          return action.setError('微信绑定或授权状态已变更，已刷新最新状态，请确认后重试。');
        }
        if (previousBotId) setSelectedBotId(previousBotId);
        throw e;
      }
    });
  };

  const unbind = () =>
    void action.run(
      async (signal) => {
        const result = await unbindWechat(await readNewsCsrf(signal), signal);
        if (signal.aborted) return;
        setBindingId(result.binding_id);
        setPreferences(null);
        setInbound(null);
        setConfirmUnbind(false);
        setDialogOpen(false);
      },
      { notice: '微信已解绑。' },
    );

  return {
    bindingId,
    preferences,
    inbound,
    bots,
    selectedBotId,
    dialogOpen,
    dialogMode,
    step,
    pairing,
    pairStatus,
    pin,
    setPin,
    busy: action.busy,
    error: action.error,
    notice: action.notice,
    pollError,
    clearPollError: () => setPollError(''),
    confirmUnbind,
    setConfirmUnbind,
    openOnboarding: () => openDialog('onboard'),
    openManage: () => openDialog('manage'),
    handleDialogOpenChange,
    proceedToScan: () => {
      setStep('scan');
      startPairing();
    },
    backToIntro: () => {
      resetPairing();
      setStep('intro');
    },
    startPairing,
    submitPin,
    sendTest,
    togglePreference,
    updateInbound,
    unbind,
    selectDefaultBot: (id: string | null) => {
      if (!id) return;
      if (inbound?.enabled) updateInbound(true, id);
      else setSelectedBotId(id);
    },
    readStatusAgain: () => {
      setBindingId(undefined);
      action.setError(null);
      setRevision((v) => v + 1);
    },
  };
}
