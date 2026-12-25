import {
  DesktopOverlayPrimitiveSchema,
  DesktopUseActionSchema,
  type DesktopActionPayload,
  type DesktopOverlayPrimitive,
} from '@along/contracts';
import { toDesktopActionPayload } from './sessions.js';

export type RealtimeProtocolKind = 'openai_realtime_ws' | 'gemini_live_ws';
export type SkydiveSessionMode = 'skydive_guide' | 'skydive_act';

export type RealtimeNormalizedEvent =
  | { kind: 'ready' }
  | { kind: 'audio_out'; pcm16Base64: string; sampleRate: 16000 | 24000 }
  | { kind: 'transcript'; role: 'user' | 'assistant'; text: string; final: boolean }
  | { kind: 'barge_in' }
  | { kind: 'tool_call'; callId: string; name: string; args: unknown }
  | { kind: 'error'; message: string };

export interface RealtimeUpstreamAdapter {
  readonly protocol: RealtimeProtocolKind;
  buildInitialFrames(config: {
    model: string;
    systemInstruction: string;
    mode?: SkydiveSessionMode;
    resumeSummary?: string;
  }): string[];
  encodeAudioIn(pcm16Base64: string, sampleRate: number): string;
  encodeVideoFrame(
    jpegBase64: string,
    metadata: { displayId: string; foregroundApp: string },
  ): string;
  encodeBargeIn(): string | null;
  encodeToolResult(callId: string, toolName: string, result: Record<string, unknown>): string;
  parseServerFrame(rawText: string): RealtimeNormalizedEvent[];
}

export const SKYDIVE_GUIDE_SYSTEM_INSTRUCTION = [
  '你是 Along 实时桌面语音指导助手（Skydive Guide 模式）。',
  '你可以看到用户当前的桌面画面并听到用户语音，职责是用清晰简短的中文口语指导用户操作本机软件，并在需要时调用 draw_overlay 工具在屏幕上画框、脉冲圈、箭头或文字提示。',
  '严禁尝试或声称执行鼠标点击或键盘输入（本模式仅允许语音指导与屏幕标注）。',
  '所有 draw_overlay 坐标必须使用 0–1000 归一化坐标并填写当前画面的 display_id。',
].join('\n');

export const SKYDIVE_ACT_SYSTEM_INSTRUCTION = [
  '你是 Along 实时桌面语音直控助手（Skydive Act 模式）。',
  '你可以看到用户的桌面画面并听到语音，可以调用 draw_overlay 画屏幕标注，也可以调用 desktop_action 在用户授权范围内直接操作 Windows 桌面软件。',
  '所有坐标必须使用 0–1000 归一化坐标并填写当前画面的 display_id；涉及删除、发送、支付、提交或切换应用等高危动作时，系统会自动暂停等待用户口头或按钮确认，收到 awaiting_user_confirmation 时请语音向用户复述待确认操作并等待确认，切勿绕过或重复提交。',
  '若用户随时打断改向或物理移动鼠标夺权（DESKTOP_CONTROL_TAKEN_OVER），请立即停手听从新指示；若返回 TOOL_EFFECT_UNKNOWN，绝不自动重发点击，应先口头确认当前画面状态。',
].join('\n');

const DESKTOP_ACTION_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: [
        'observe',
        'click',
        'double_click',
        'right_click',
        'move',
        'drag',
        'scroll',
        'type_text',
        'press_key',
        'wait',
      ],
    },
    display_id: { type: 'string' },
    capture_id: { type: 'string' },
    x_norm: { type: 'number' },
    y_norm: { type: 'number' },
    from_x_norm: { type: 'number' },
    from_y_norm: { type: 'number' },
    to_x_norm: { type: 'number' },
    to_y_norm: { type: 'number' },
    delta_x: { type: 'number' },
    delta_y: { type: 'number' },
    text: { type: 'string' },
    key: { type: 'string' },
    modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'alt', 'shift', 'win'] } },
    ms: { type: 'integer' },
    target_label: { type: 'string' },
    risk_hint: { type: 'string', enum: ['normal', 'high'] },
  },
  required: ['type'],
};

export type ParsedDesktopActionToolCall =
  | { kind: 'observe'; displayId?: string }
  | {
      kind: 'action';
      payload: DesktopActionPayload;
      targetLabel?: string;
      riskHint?: 'normal' | 'high';
    };

/**
 * Validates raw realtime model `desktop_action` arguments against the shared
 * normalized `DesktopUseActionSchema` so malformed coordinates or unsupported
 * actions never reach the Windows companion.
 */
export function parseDesktopActionToolArgs(args: unknown): ParsedDesktopActionToolCall | null {
  const parsed = DesktopUseActionSchema.safeParse(args);
  if (!parsed.success || parsed.data.type === 'release') return null;
  if (parsed.data.type === 'observe') {
    return {
      kind: 'observe',
      ...(parsed.data.display_id ? { displayId: parsed.data.display_id } : {}),
    };
  }
  const payload = toDesktopActionPayload(parsed.data);
  if (!payload) return null;
  const targetLabel = 'target_label' in parsed.data ? parsed.data.target_label : undefined;
  const riskHint = 'risk_hint' in parsed.data ? parsed.data.risk_hint : undefined;
  return {
    kind: 'action',
    payload,
    ...(targetLabel ? { targetLabel } : {}),
    ...(riskHint ? { riskHint } : {}),
  };
}

const DRAW_OVERLAY_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    primitives: {
      type: 'array',
      description: 'Declarative 0-1000 normalized overlay primitives to draw on the user display.',
      items: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['highlight_box', 'pulse_ring', 'arrow', 'callout', 'clear'],
          },
          display_id: { type: 'string' },
          x_norm: { type: 'number' },
          y_norm: { type: 'number' },
          width_norm: { type: 'number' },
          height_norm: { type: 'number' },
          radius_norm: { type: 'number' },
          from_x_norm: { type: 'number' },
          from_y_norm: { type: 'number' },
          to_x_norm: { type: 'number' },
          to_y_norm: { type: 'number' },
          label: { type: 'string' },
          text: { type: 'string' },
          color: { type: 'string', enum: ['accent', 'warning', 'danger', 'success'] },
          ttl_ms: { type: 'integer' },
        },
        required: ['kind'],
      },
    },
  },
  required: ['primitives'],
};

/**
 * Validates raw model `draw_overlay` arguments against the closed declarative
 * overlay schema so malformed or out-of-range coordinates never reach the desktop.
 */
export function parseDrawOverlayArgs(args: unknown): DesktopOverlayPrimitive[] | null {
  if (!args || typeof args !== 'object') return null;
  const candidate =
    'primitives' in args && Array.isArray((args as { primitives: unknown }).primitives)
      ? (args as { primitives: unknown[] }).primitives
      : [args];
  if (candidate.length === 0 || candidate.length > 16) return null;
  const validated: DesktopOverlayPrimitive[] = [];
  for (const item of candidate) {
    const parsed = DesktopOverlayPrimitiveSchema.safeParse(item);
    if (!parsed.success) return null;
    validated.push(parsed.data);
  }
  return validated;
}

function buildEffectiveInstructions(base: string, resumeSummary?: string): string {
  if (!resumeSummary?.trim()) return base;
  return `${base}\n\n[重连上下文摘要，仅用于无缝延续对话]\n${resumeSummary.trim().slice(0, 2000)}`;
}

function createOpenAIRealtimeAdapter(): RealtimeUpstreamAdapter {
  return {
    protocol: 'openai_realtime_ws',

    buildInitialFrames({ systemInstruction, mode = 'skydive_guide', resumeSummary }) {
      const instructions = buildEffectiveInstructions(systemInstruction, resumeSummary);
      const tools: Array<Record<string, unknown>> = [
        {
          type: 'function',
          name: 'draw_overlay',
          description:
            'Draw transparent click-through visual annotations (highlight_box, pulse_ring, arrow, callout, clear) on the user desktop.',
          parameters: DRAW_OVERLAY_TOOL_PARAMETERS,
        },
      ];
      if (mode === 'skydive_act') {
        tools.push({
          type: 'function',
          name: 'desktop_action',
          description:
            'Observe or perform a single normalized 0-1000 desktop action (click, double_click, right_click, move, drag, scroll, type_text, press_key, wait, observe) on the user Windows desktop.',
          parameters: DESKTOP_ACTION_TOOL_PARAMETERS,
        });
      }
      return [
        JSON.stringify({
          type: 'session.update',
          session: {
            modalities: ['audio', 'text'],
            instructions,
            input_audio_format: 'pcm16',
            output_audio_format: 'pcm16',
            input_audio_transcription: { model: 'whisper-1' },
            turn_detection: {
              type: 'server_vad',
              interrupt_response: true,
              create_response: true,
            },
            tools,
            tool_choice: 'auto',
          },
        }),
      ];
    },

    encodeAudioIn(pcm16Base64) {
      return JSON.stringify({
        type: 'input_audio_buffer.append',
        audio: pcm16Base64,
      });
    },

    encodeVideoFrame(jpegBase64, { displayId, foregroundApp }) {
      return JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: `[desktop_frame display_id=${displayId} foreground_app=${foregroundApp}]`,
            },
            {
              type: 'input_image',
              image_url: `data:image/jpeg;base64,${jpegBase64}`,
            },
          ],
        },
      });
    },

    encodeBargeIn() {
      return JSON.stringify({ type: 'response.cancel' });
    },

    encodeToolResult(callId, _toolName, result) {
      return JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'function_call_output',
          call_id: callId,
          output: JSON.stringify(result),
        },
      });
    },

    parseServerFrame(rawText) {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return [];
      }
      const type = msg.type;
      if (type === 'session.created' || type === 'session.updated') {
        return [{ kind: 'ready' }];
      }
      if (type === 'response.audio.delta' && typeof msg.delta === 'string' && msg.delta.length) {
        return [{ kind: 'audio_out', pcm16Base64: msg.delta, sampleRate: 24000 }];
      }
      if (
        (type === 'response.audio_transcript.delta' || type === 'response.text.delta') &&
        typeof msg.delta === 'string' &&
        msg.delta.length
      ) {
        return [{ kind: 'transcript', role: 'assistant', text: msg.delta, final: false }];
      }
      if (
        (type === 'response.audio_transcript.done' || type === 'response.text.done') &&
        typeof (msg.transcript ?? msg.text) === 'string'
      ) {
        const text = String(msg.transcript ?? msg.text);
        if (text.length) return [{ kind: 'transcript', role: 'assistant', text, final: true }];
      }
      if (
        type === 'conversation.item.input_audio_transcription.completed' &&
        typeof msg.transcript === 'string' &&
        msg.transcript.trim().length
      ) {
        return [{ kind: 'transcript', role: 'user', text: msg.transcript.trim(), final: true }];
      }
      if (type === 'input_audio_buffer.speech_started') {
        return [{ kind: 'barge_in' }];
      }
      if (
        type === 'response.function_call_arguments.done' &&
        typeof msg.call_id === 'string' &&
        typeof msg.name === 'string'
      ) {
        let parsedArgs: unknown = null;
        if (typeof msg.arguments === 'string') {
          try {
            parsedArgs = JSON.parse(msg.arguments);
          } catch {
            parsedArgs = null;
          }
        }
        return [{ kind: 'tool_call', callId: msg.call_id, name: msg.name, args: parsedArgs }];
      }
      if (type === 'error') {
        const errObj = msg.error as { message?: unknown } | undefined;
        return [{ kind: 'error', message: String(errObj?.message ?? 'openai_realtime_error') }];
      }
      return [];
    },
  };
}

function createGeminiLiveAdapter(): RealtimeUpstreamAdapter {
  return {
    protocol: 'gemini_live_ws',

    buildInitialFrames({ model, systemInstruction, mode = 'skydive_guide', resumeSummary }) {
      const modelPath = model.startsWith('models/') ? model : `models/${model}`;
      const instructions = buildEffectiveInstructions(systemInstruction, resumeSummary);
      const functionDeclarations: Array<Record<string, unknown>> = [
        {
          name: 'draw_overlay',
          description: 'Draw transparent click-through visual annotations on the user desktop.',
          parameters: DRAW_OVERLAY_TOOL_PARAMETERS,
        },
      ];
      if (mode === 'skydive_act') {
        functionDeclarations.push({
          name: 'desktop_action',
          description:
            'Observe or execute a single 0-1000 normalized Windows desktop action under user safety guardrails.',
          parameters: DESKTOP_ACTION_TOOL_PARAMETERS,
        });
      }
      return [
        JSON.stringify({
          setup: {
            model: modelPath,
            generationConfig: {
              responseModalities: ['AUDIO'],
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            systemInstruction: {
              parts: [{ text: instructions }],
            },
            tools: [{ functionDeclarations }],
          },
        }),
      ];
    },

    encodeAudioIn(pcm16Base64, sampleRate) {
      return JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: `audio/pcm;rate=${sampleRate}`,
              data: pcm16Base64,
            },
          ],
        },
      });
    },

    encodeVideoFrame(jpegBase64) {
      return JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: 'image/jpeg',
              data: jpegBase64,
            },
          ],
        },
      });
    },

    encodeBargeIn() {
      // Gemini Live handles barge-in natively when user audio resumes.
      return null;
    },

    encodeToolResult(callId, toolName, result) {
      return JSON.stringify({
        toolResponse: {
          functionResponses: [
            {
              id: callId,
              name: toolName,
              response: result,
            },
          ],
        },
      });
    },

    parseServerFrame(rawText) {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return [];
      }
      const events: RealtimeNormalizedEvent[] = [];
      if ('setupComplete' in msg) {
        events.push({ kind: 'ready' });
      }
      if ('error' in msg && msg.error && typeof msg.error === 'object') {
        const err = msg.error as { message?: unknown };
        events.push({ kind: 'error', message: String(err.message ?? 'gemini_live_error') });
      }
      const serverContent = msg.serverContent as
        | {
            interrupted?: boolean;
            inputTranscription?: { text?: string };
            outputTranscription?: { text?: string };
            modelTurn?: {
              parts?: Array<{
                text?: string;
                inlineData?: { mimeType?: string; data?: string };
              }>;
            };
          }
        | undefined;
      if (serverContent?.interrupted) {
        events.push({ kind: 'barge_in' });
      }
      if (
        typeof serverContent?.inputTranscription?.text === 'string' &&
        serverContent.inputTranscription.text.trim().length > 0
      ) {
        events.push({
          kind: 'transcript',
          role: 'user',
          text: serverContent.inputTranscription.text.trim(),
          final: true,
        });
      }
      if (
        typeof serverContent?.outputTranscription?.text === 'string' &&
        serverContent.outputTranscription.text.trim().length > 0
      ) {
        events.push({
          kind: 'transcript',
          role: 'assistant',
          text: serverContent.outputTranscription.text.trim(),
          final: false,
        });
      }
      const parts = serverContent?.modelTurn?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (
            part.inlineData?.data &&
            (!part.inlineData.mimeType || part.inlineData.mimeType.startsWith('audio/pcm'))
          ) {
            events.push({
              kind: 'audio_out',
              pcm16Base64: part.inlineData.data,
              sampleRate: 24000,
            });
          }
          if (typeof part.text === 'string' && part.text.length > 0) {
            events.push({ kind: 'transcript', role: 'assistant', text: part.text, final: false });
          }
        }
      }
      const toolCall = msg.toolCall as
        | { functionCalls?: Array<{ id?: string; name?: string; args?: unknown }> }
        | undefined;
      if (Array.isArray(toolCall?.functionCalls)) {
        for (const fn of toolCall.functionCalls) {
          if (typeof fn.name === 'string') {
            events.push({
              kind: 'tool_call',
              callId: typeof fn.id === 'string' && fn.id ? fn.id : fn.name,
              name: fn.name,
              args: fn.args,
            });
          }
        }
      }
      return events;
    },
  };
}

export function createRealtimeUpstreamAdapter(
  protocol: RealtimeProtocolKind,
): RealtimeUpstreamAdapter {
  return protocol === 'openai_realtime_ws'
    ? createOpenAIRealtimeAdapter()
    : createGeminiLiveAdapter();
}
