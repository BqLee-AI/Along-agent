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
});
