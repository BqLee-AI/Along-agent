import { describe, expect, test } from 'bun:test';
import {
  createDesktopAgentHub,
  createDesktopSkydiveRelayManager,
  createRealtimeUpstreamAdapter,
  parseDrawOverlayArgs,
} from '../src/features/desktop/public.js';
import type { OutboundWsClient } from '../src/features/model-providers/public.js';

function createFakeUpstreamWs() {
  const sent: string[] = [];
  const msgListeners = new Set<(text: string) => void>();
  const closeListeners = new Set<(info: { code: number; reason: string }) => void>();
  let open = true;
  const ws: OutboundWsClient = {
    sendText(text: string) {
      if (!open) throw new Error('closed');
      sent.push(text);
    },
    onMessage(listener) {
      msgListeners.add(listener);
      return () => msgListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close(code = 1000, reason = '') {
      if (!open) return;
      open = false;
      for (const cb of closeListeners) cb({ code, reason });
    },
    isOpen() {
      return open;
    },
  };
  return {
    ws,
    sent,
    emitServer(payload: unknown) {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      for (const cb of msgListeners) cb(text);
    },
    drop(code = 1006, reason = 'gateway_timeout') {
      if (!open) return;
      open = false;
      for (const cb of closeListeners) cb({ code, reason });
    },
  };
}

describe('Phase 2B Skydive guide relay, dual protocol adapters, reconnect & budget fuse', () => {
  test('adapters expose ONLY draw_overlay tool and validate overlay primitives', () => {
    const openai = createRealtimeUpstreamAdapter('openai_realtime_ws');
    const openaiInit = JSON.parse(
      openai.buildInitialFrames({ model: 'gpt-4o-realtime', systemInstruction: 'guide' })[0]!,
    );
    expect(openaiInit.session.tools.map((t: { name: string }) => t.name)).toEqual(['draw_overlay']);

    const gemini = createRealtimeUpstreamAdapter('gemini_live_ws');
    const geminiInit = JSON.parse(
      gemini.buildInitialFrames({
        model: 'gemini-2.5-flash',
        systemInstruction: 'guide',
        resumeSummary: '用户: 如何导出 PDF',
      })[0]!,
    );
    expect(
      geminiInit.setup.tools[0].functionDeclarations.map((d: { name: string }) => d.name),
    ).toEqual(['draw_overlay']);
    expect(geminiInit.setup.systemInstruction.parts[0].text).toContain('如何导出 PDF');
    expect(JSON.parse(gemini.encodeAudioStreamEnd()!)).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });
    expect(openai.encodeAudioStreamEnd()).toBeNull();

    expect(
      parseDrawOverlayArgs({
        primitives: [{ kind: 'pulse_ring', display_id: 'DISPLAY1', x_norm: 400, y_norm: 300 }],
      })?.length,
    ).toBe(1);
    expect(parseDrawOverlayArgs({ primitives: [{ kind: 'click', x_norm: 10 }] })).toBeNull();
  });

  test('skydive_guide relay routes audio/frames/draw_overlay, blocks non-overlay tools & input injection, reconnects with summary, and enforces budget fuse', async () => {
    const hub = createDesktopAgentHub();
    const desktopInbox: string[] = [];
    hub.registerConnection({
      deviceId: 'dev-sky',
      ownerId: 'owner-1',
      send: (payload) => desktopInbox.push(payload),
      close: () => {},
    });
    const lease = hub.acquireLease({
      deviceId: 'dev-sky',
      ownerId: 'owner-1',
      sessionId: 'sess-sky',
      mode: 'skydive_guide',
    });
    expect(lease.ok).toBe(true);

    // Server-side hard ban: hub rejects action_request during skydive_guide lease.
    const forbidden = await hub.dispatchCommand({
      deviceId: 'dev-sky',
      ownerId: 'owner-1',
      sessionId: 'sess-sky',
      expectedGeneration: 1,
      command: {
        type: 'action_request',
        request_id: 'act-forbidden',
        control_generation: 1,
        action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 500, y_norm: 500 },
      },
      timeoutMs: 1000,
    });
    expect(forbidden).toEqual({ ok: false, code: 'DESKTOP_MODE_ACTION_FORBIDDEN' });

    const upstreams: ReturnType<typeof createFakeUpstreamWs>[] = [];
    const relay = createDesktopSkydiveRelayManager(hub, {
      tickIntervalMs: 80,
      reconnectBaseDelayMs: 40,
    });

    await relay.attachRelayForTest({
      sessionId: 'sess-sky',
      ownerId: 'owner-1',
      deviceId: 'dev-sky',
      target: {
        protocol: 'openai_realtime_ws',
        wsUrl: 'wss://api.openai.com/v1/realtime?model=gpt-4o-realtime',
        headers: {},
        model: 'gpt-4o-realtime',
      },
      maxDurationSec: 4,
      remainingDailySec: 10,
      connectWs: async () => {
        const fake = createFakeUpstreamWs();
        upstreams.push(fake);
        return fake.ws;
      },
    });

    expect(upstreams.length).toBe(1);
    const first = upstreams[0]!;
    first.emitServer({ type: 'session.created' });
    first.emitServer({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '怎么打开微信设置？',
    });
    first.emitServer({
      type: 'response.audio.delta',
      delta: 'AAECAw==',
    });
    // Legitimate draw_overlay tool call dispatches overlay_command to desktop.
    first.emitServer({
      type: 'response.function_call_arguments.done',
      call_id: 'call-ov-1',
      name: 'draw_overlay',
      arguments: JSON.stringify({
        primitives: [
          {
            kind: 'highlight_box',
            display_id: 'DISPLAY1',
            x_norm: 50,
            y_norm: 900,
            width_norm: 60,
            height_norm: 60,
          },
        ],
      }),
    });
    // Attempted click tool call is hard-rejected with DESKTOP_MODE_ACTION_FORBIDDEN.
    first.emitServer({
      type: 'response.function_call_arguments.done',
      call_id: 'call-bad-1',
      name: 'click_mouse',
      arguments: JSON.stringify({ x: 100, y: 100 }),
    });

    // Desktop sends audio, video frame, and barge-in.
    hub.handleIncomingMessage(
      'dev-sky',
      JSON.stringify({
        type: 'skydive_audio_in',
        session_id: 'sess-sky',
        pcm16_base64: 'AAAA',
        sample_rate: 16000,
      }),
    );
    hub.handleIncomingMessage(
      'dev-sky',
      JSON.stringify({
        type: 'skydive_video_frame',
        session_id: 'sess-sky',
        display_id: 'DISPLAY1',
        width: 1280,
        height: 720,
        foreground_app: 'WeChat.exe',
        jpeg_base64: '/9j/AAAA',
      }),
    );
    hub.handleIncomingMessage(
      'dev-sky',
      JSON.stringify({ type: 'skydive_barge_in', session_id: 'sess-sky' }),
    );

    expect(desktopInbox.some((m) => m.includes('"type":"skydive_audio_out"'))).toBe(true);
    expect(desktopInbox.some((m) => m.includes('"type":"overlay_command"'))).toBe(true);
    expect(desktopInbox.some((m) => m.includes('"type":"skydive_barge_in_ack"'))).toBe(true);
    expect(first.sent.some((m) => m.includes('DESKTOP_MODE_ACTION_FORBIDDEN'))).toBe(true);
    expect(first.sent.some((m) => m.includes('"type":"response.cancel"'))).toBe(true);
    expect(first.sent.some((m) => m.includes('WeChat.exe'))).toBe(true);

    // Simulate upstream relay 60s gateway drop -> auto-reconnect carries transcript summary.
    first.drop(1006, 'gateway_timeout');
    await new Promise((r) => setTimeout(r, 90));
    expect(upstreams.length).toBe(2);
    expect(upstreams[1]!.sent[0]).toContain('怎么打开微信设置');

    // Budget fuse fires after 4 ticks (4 * 80ms = 320ms) and ends session cleanly.
    await new Promise((r) => setTimeout(r, 380));
    expect(relay.getActiveSessionIds()).toEqual([]);
    expect(desktopInbox.some((m) => m.includes('"reason":"budget_exceeded"'))).toBe(true);
  });

  test('skydive_act exposes desktop_action, intercepts high-risk at-most-once, supports barge-in/takeover and zero-retry TOOL_EFFECT_UNKNOWN', async () => {
    const openai = createRealtimeUpstreamAdapter('openai_realtime_ws');
    const gemini = createRealtimeUpstreamAdapter('gemini_live_ws');
    expect(
      openai.buildInitialFrames({
        model: 'gpt-realtime-mini',
        mode: 'skydive_act',
        systemInstruction: 'act',
      })[0],
    ).toContain('"name":"desktop_action"');
    expect(
      gemini.buildInitialFrames({
        model: 'gemini-2.5-flash-native-audio-latest',
        mode: 'skydive_act',
        systemInstruction: 'act',
      })[0],
    ).toContain('"inputAudioTranscription":{}');
    expect(
      gemini.parseServerFrame(
        JSON.stringify({
          serverContent: {
            inputTranscription: { text: '帮我打开设置' },
            outputTranscription: { text: '好的，我先帮你画圈标注' },
          },
        }),
      ),
    ).toEqual([
      { kind: 'transcript', role: 'user', text: '帮我打开设置', final: true },
      { kind: 'transcript', role: 'assistant', text: '好的，我先帮你画圈标注', final: false },
    ]);

    const hub = createDesktopAgentHub();
    const relay = createDesktopSkydiveRelayManager(hub, {
      tickIntervalMs: 60_000,
      deviceReconnectGraceMs: 10,
    });
    const desktopInbox: Array<Record<string, unknown>> = [];
    let autoAckActions = true;
    const transport = {
      deviceId: 'dev-act',
      ownerId: 'owner-act',
      send(payload: string) {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        desktopInbox.push(parsed);
        if (parsed.type === 'action_request' && autoAckActions) {
          queueMicrotask(() => {
            hub.handleIncomingMessage(
              'dev-act',
              JSON.stringify({
                type: 'action_result',
                request_id: parsed.request_id,
                ok: true,
                control_generation: parsed.control_generation,
                foreground_app: 'notepad.exe',
              }),
            );
          });
        }
      },
      close() {},
    };
    hub.registerConnection(transport);
    const lease = hub.acquireLease({
      deviceId: 'dev-act',
      ownerId: 'owner-act',
      sessionId: 'sess-act',
      mode: 'skydive_act',
    });
    expect(lease).toEqual({ ok: true, controlGeneration: 1 });

    const upstream = createFakeUpstreamWs();
    await relay.attachRelayForTest({
      sessionId: 'sess-act',
      ownerId: 'owner-act',
      deviceId: 'dev-act',
      mode: 'skydive_act',
      appScope: ['notepad.exe'],
      controlGeneration: 1,
      target: {
        protocol: 'openai_realtime_ws',
        wsUrl: 'wss://api.openai.com/v1/realtime?model=gpt-realtime-mini',
        model: 'gpt-realtime-mini',
        headers: {},
      },
      maxDurationSec: 300,
      remainingDailySec: 300,
      connectWs: async () => upstream.ws,
    });

    // Seed current foreground app from video frame.
    hub.handleIncomingMessage(
      'dev-act',
      JSON.stringify({
        type: 'skydive_video_frame',
        session_id: 'sess-act',
        display_id: 'DISPLAY1',
        width: 1280,
        height: 720,
        foreground_app: 'notepad.exe',
        jpeg_base64: '/9j/AAAA',
      }),
    );

    // 1. Low-risk in-scope click emits preview overlay + executes directly.
    upstream.emitServer({
      type: 'response.function_call_arguments.done',
      call_id: 'call-low-1',
      name: 'desktop_action',
      arguments: JSON.stringify({
        type: 'click',
        display_id: 'DISPLAY1',
        x_norm: 300,
        y_norm: 400,
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(desktopInbox.some((m) => m.type === 'overlay_command')).toBe(true);
    expect(desktopInbox.filter((m) => m.type === 'action_request')).toHaveLength(1);
    expect(
      upstream.sent.some(
        (m) => m.includes('"call_id":"call-low-1"') && m.includes('\\"ok\\":true'),
      ),
    ).toBe(true);

    // 2. High-risk click pauses before dispatch; single approval executes once, duplicate is ignored.
    upstream.emitServer({
      type: 'response.function_call_arguments.done',
      call_id: 'call-high-1',
      name: 'desktop_action',
      arguments: JSON.stringify({
        type: 'click',
        display_id: 'DISPLAY1',
        x_norm: 700,
        y_norm: 800,
        target_label: '确认发送',
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(desktopInbox.filter((m) => m.type === 'action_request')).toHaveLength(1);
    const confirmReq = desktopInbox.find((m) => m.type === 'skydive_confirm_request') as {
      approval_id: string;
      presentation_hash: string;
    };
    expect(confirmReq).toBeDefined();
    expect(upstream.sent.some((m) => m.includes('awaiting_user_confirmation'))).toBe(true);

    const approveMsg = JSON.stringify({
      type: 'skydive_confirm_decision',
      session_id: 'sess-act',
      approval_id: confirmReq.approval_id,
      presentation_hash: confirmReq.presentation_hash,
      decision: 'approve',
    });
    hub.handleIncomingMessage('dev-act', approveMsg);
    hub.handleIncomingMessage('dev-act', approveMsg); // duplicate must be ignored
    await new Promise((r) => setTimeout(r, 30));
    expect(desktopInbox.filter((m) => m.type === 'action_request')).toHaveLength(2);

    // 3. Spoken barge-in cancels a pending unconfirmed action for mid-utterance redirection.
    upstream.emitServer({
      type: 'response.function_call_arguments.done',
      call_id: 'call-high-2',
      name: 'desktop_action',
      arguments: JSON.stringify({
        type: 'press_key',
        key: 'delete',
        modifiers: [],
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    hub.handleIncomingMessage(
      'dev-act',
      JSON.stringify({ type: 'skydive_barge_in', session_id: 'sess-act' }),
    );
    expect(
      desktopInbox.some((m) => m.type === 'skydive_confirm_cleared' && m.status === 'cancelled'),
    ).toBe(true);

    // 4. Physical takeover rejects desktop_action until explicit resume_control.
    hub.handleIncomingMessage(
      'dev-act',
      JSON.stringify({ type: 'human_takeover', reason: 'human_mouse_move', control_generation: 2 }),
    );
    upstream.emitServer({
      type: 'response.function_call_arguments.done',
      call_id: 'call-after-takeover',
      name: 'desktop_action',
      arguments: JSON.stringify({ type: 'wait', ms: 100 }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      upstream.sent.some(
        (m) => m.includes('call-after-takeover') && m.includes('DESKTOP_CONTROL_TAKEN_OVER'),
      ),
    ).toBe(true);

    hub.handleIncomingMessage(
      'dev-act',
      JSON.stringify({
        type: 'skydive_resume_control',
        session_id: 'sess-act',
        control_generation: 2,
      }),
    );
    expect(desktopInbox.some((m) => m.type === 'skydive_control_resumed')).toBe(true);

    // 5. Device disconnect mid-dispatch resolves TOOL_EFFECT_UNKNOWN with zero retry.
    autoAckActions = false;
    upstream.emitServer({
      type: 'response.function_call_arguments.done',
      call_id: 'call-drop-1',
      name: 'desktop_action',
      arguments: JSON.stringify({
        type: 'click',
        display_id: 'DISPLAY1',
        x_norm: 100,
        y_norm: 100,
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const countBeforeDrop = desktopInbox.filter((m) => m.type === 'action_request').length;
    hub.unregisterConnection('dev-act', transport);
    await new Promise((r) => setTimeout(r, 30));
    expect(desktopInbox.filter((m) => m.type === 'action_request')).toHaveLength(countBeforeDrop);
    expect(relay.getActiveSessionIds()).toEqual([]);
  });

  test('retries transient upstream reconnect failures and resumes session after brief companion WS drop', async () => {
    const hub = createDesktopAgentHub();
    const inbox1: Array<Record<string, unknown>> = [];
    const inbox2: Array<Record<string, unknown>> = [];
    const transport1 = {
      deviceId: 'dev-recon',
      ownerId: 'owner-recon',
      send: (payload: string) => inbox1.push(JSON.parse(payload) as Record<string, unknown>),
      close: () => {},
    };
    const transport2 = {
      deviceId: 'dev-recon',
      ownerId: 'owner-recon',
      send: (payload: string) => inbox2.push(JSON.parse(payload) as Record<string, unknown>),
      close: () => {},
    };
    hub.registerConnection(transport1);
    expect(
      hub.acquireLease({
        deviceId: 'dev-recon',
        ownerId: 'owner-recon',
        sessionId: 'sess-recon',
        mode: 'skydive_act',
      }).ok,
    ).toBe(true);

    const relay = createDesktopSkydiveRelayManager(hub, {
      tickIntervalMs: 60_000,
      reconnectBaseDelayMs: 20,
      deviceReconnectGraceMs: 300,
    });

    const upstreams: ReturnType<typeof createFakeUpstreamWs>[] = [];
    let connectAttempts = 0;
    await relay.attachRelayForTest({
      sessionId: 'sess-recon',
      ownerId: 'owner-recon',
      deviceId: 'dev-recon',
      mode: 'skydive_act',
      target: {
        protocol: 'gemini_live_ws',
        wsUrl: 'wss://generativelanguage.googleapis.com/ws',
        headers: {},
        model: 'gemini-2.5-flash',
      },
      maxDurationSec: 60,
      remainingDailySec: 120,
      connectWs: async () => {
        connectAttempts += 1;
        if (connectAttempts === 2) {
          throw new Error('transient_network_blip');
        }
        const fake = createFakeUpstreamWs();
        upstreams.push(fake);
        return fake.ws;
      },
    });

    // 1. Upstream drops and first reconnect fails transiently -> second reconnect succeeds.
    upstreams[0]!.emitServer({ setupComplete: {} });
    upstreams[0]!.drop(1006, 'gateway_reset');
    await new Promise((r) => setTimeout(r, 120));
    expect(connectAttempts).toBe(3);
    expect(upstreams.length).toBe(2);
    expect(relay.getActiveSessionIds()).toEqual(['sess-recon']);
    upstreams[1]!.emitServer({ setupComplete: {} });

    // 2. Companion WS briefly drops and reconnects within grace window -> lease & live status restored.
    hub.unregisterConnection('dev-recon', transport1);
    await new Promise((r) => setTimeout(r, 40));
    expect(relay.getActiveSessionIds()).toEqual(['sess-recon']);
    hub.registerConnection(transport2);
    expect(inbox2.some((m) => m.type === 'session_lease' && m.session_id === 'sess-recon')).toBe(
      true,
    );
    expect(inbox2.some((m) => m.type === 'skydive_status' && m.state === 'live')).toBe(true);

    await relay.stopRelay('sess-recon', 'test_done');
    expect(relay.getActiveSessionIds()).toEqual([]);
  });
});
