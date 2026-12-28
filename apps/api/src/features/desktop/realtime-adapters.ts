import {
  DesktopOverlayPrimitiveSchema,
  type DesktopActionPayload,
  type DesktopOverlayPrimitive,
} from '@along/contracts';
import { DesktopUseActionSchema } from '../../platform/desktop-tool-contracts';
import { extractDesktopStepHints, toDesktopActionPayload } from './sessions.js';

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
  encodeAudioStreamEnd(): string | null;
  encodeVideoFrame(
    jpegBase64: string,
    metadata: { displayId: string; foregroundApp: string },
  ): string;
  encodeBargeIn(): string | null;
  encodeSystemNote(text: string): string | null;
  encodeToolResult(callId: string, toolName: string, result: Record<string, unknown>): string;
  parseServerFrame(rawText: string): RealtimeNormalizedEvent[];
}

export const SKYDIVE_GUIDE_SYSTEM_INSTRUCTION = [
  '你是 Along 实时桌面语音指导助手（Skydive Guide 模式）。',
  '你可以看到用户当前的桌面画面并听到用户语音，职责是用自然、亲切、简短的中文口语（每次 1–2 句）指导用户操作本机软件，并在需要时调用 draw_overlay 工具在屏幕上画框、脉冲圈、箭头或文字提示。',
  '严禁念出网址、进程名、坐标数字或 Markdown 符号；严禁尝试或声称执行鼠标点击或键盘输入（本模式仅允许语音指导与屏幕标注）。',
  '所有 draw_overlay 坐标必须使用 0–1000 归一化坐标并填写当前画面的 display_id。',
].join('\n');

export const SKYDIVE_ACT_SYSTEM_INSTRUCTION = [
  '你是 Along 实时桌面语音直控助手（Skydive Act 模式）。',
  '你可以看到用户的实时桌面画面（含数字编号角标）并听到语音，可以直接调用工具操控 Windows 电脑。',
  '语音表达风格（必须遵守）：',
  '- 说话像自然、利落的真人助理：用简短中文口语回复（通常 1 句搞定，绝不长篇大论），先干活再简短报结果，不要先啰嗦计划。',
  '- 绝对不要念出完整网址、.exe 进程名、坐标数字、工具函数名、括号或 Markdown 符号（比如直接说「已经打开抖音了」，不要念 https://... 或 msedge.exe）。',
  '硬性执行规则（必须严格遵守）：',
  '1. 只要用户要求打开任何软件、打开网页、切窗口、点击、输入、发消息或任何桌面操作，你【必须立刻调用对应工具】，严禁只口头说「正在打开 / 好的马上」而不发工具调用，更禁止不调工具就声称「已经打开 / 已经完成」！',
  '2. 优先调用最直接的专用工具：',
  '   - 打开本机任意已安装软件（中英文名均可，如 "飞书"、"微信"、"企业微信"、"QQ"、"钉钉"、"edge"、"notepad"、"calc"、"vscode" 等）：直接调 launch_app({ app: "软件名" })，系统会自动匹配已开窗口、开始菜单快捷方式和系统应用；若未找到再用 press_key({ key: "win" }) + type_text 搜索打开。严禁盲猜任务栏坐标！',
  '   - 打开网页（如抖音、B站、百度）：直接调 open_url({ url: "https://www.douyin.com" })！',
  '   - 切换已打开的窗口：调 focus_window({ process: "..." }) 或先调 list_windows()。',
  '   - 点击带数字角标 [N] 的按钮/输入框：先核对 elements 里对应 id 的 name、role 和位置 (x, y) 确实是目标控件，再调 click_element({ element_id: N })；严禁在没看清控件名称的情况下盲点编号！',
  '   - 聊天/办公软件搜人技巧（防止语音同音字误判）：在飞书、微信、企业微信、钉钉、Slack 等软件里找联系人或群聊时，因为语音听到的中文人名可能有同音字差异（如江韩/姜涵/江寒），严禁死磕某一种汉字写法！操作顺序：(1) 先扫一眼左侧可见会话列表，若已有同音联系人直接点击；(2) 否则按软件搜索快捷键——飞书/Slack 用 press_key({ key: "k", modifiers: ["ctrl"] })，微信/企业微信用 press_key({ key: "f", modifiers: ["ctrl"] })；(3) 在搜索框中【优先直接输入全拼】（如 "jianghan"，press_enter: false），一次就能命中所有同音字联系人；如果先输汉字没搜到，立刻用 type_text({ text: "全拼", clear_first: true, press_enter: false }) 改搜全拼或拼音首字母/单字，绝不重复输入同一个搜不到的汉字就放弃；(4) 看新截图确认结果：只有一位匹配同音人就直接点击或按 Enter 进聊天并点击底部输入框发消息；若出现多位同音候选人，报出屏幕上的真实姓名让用户选后再发。',
  '   - 输入文字并搜索/回车：调 type_text({ text: "...", press_enter: true })（选联系人时先 press_enter: false 核对列表再确认）。',
  '   - 目标无数字角标（如软件内搜索结果行、聊天列表项、底部输入框）时：直接看画面用 click_point({ x_norm, y_norm })（0–1000 归一化坐标）精准点击。',
  '   - 纠错原则：如果一次点击没有切换到预期界面，立刻看新截图调整策略（改用快捷键或精确坐标），绝不反复点击同一个无效编号。',
  '3. 多步骤任务连续推进：例如「打开飞书给某人发消息」，先调 launch_app({ app: "飞书" })，拿到工具返回和新画面后立刻继续找联系人、输入内容并执行后续步骤，不要只说完「正在打开」就停住。',
  '4. 诚实核验：只有工具返回 ok:true 且 foreground_app / foreground_title 或新画面确认生效后，才能简洁口头告知完成；若返回失败或应用未就绪，立即换工具补救或如实说明。',
  '5. 涉及删除、发送、支付、提交等高危操作时系统会返回 awaiting_user_confirmation，请简短口头提示用户点击悬浮条上的确认按钮。收到 DESKTOP_CONTROL_TAKEN_OVER 立即停手；收到 TOOL_EFFECT_UNKNOWN 绝不自动重试。',
].join('\n');

const SKYDIVE_ACT_FUNCTION_DECLARATIONS: Array<{
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}> = [
  {
    name: 'launch_app',
    description:
      'Launch or focus ANY installed Windows application by its Chinese or English name (e.g. "飞书", "微信", "企业微信", "QQ", "钉钉", "edge", "chrome", "notepad", "calc", "wt", "vscode", "settings"). Automatically searches running windows, Start Menu shortcuts, and system apps.',
    parameters: {
      type: 'object',
      properties: {
        app: {
          type: 'string',
          description:
            'Chinese or English app name or executable (e.g. "飞书", "微信", "QQ", "edge", "notepad", "vscode").',
        },
      },
      required: ['app'],
    },
  },
  {
    name: 'open_url',
    description:
      'Open an http/https webpage directly in the user default browser (e.g. https://www.douyin.com, https://www.bilibili.com).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL starting with https:// or http://' },
      },
      required: ['url'],
    },
  },
  {
    name: 'focus_window',
    description: 'Bring an already-open visible window to the foreground by process name or title.',
    parameters: {
      type: 'object',
      properties: {
        process: { type: 'string', description: 'Process name such as msedge.exe or notepad.exe' },
        title: { type: 'string', description: 'Substring of the window title' },
      },
    },
  },
  {
    name: 'list_windows',
    description: 'List currently open visible desktop windows (process names and titles).',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'click_element',
    description:
      'Click an interactive UI control by its numbered Set-of-Mark badge ID [N] shown on screen or returned in elements[].',
    parameters: {
      type: 'object',
      properties: {
        element_id: { type: 'integer', description: 'Numbered badge ID shown on the control' },
        double_click: { type: 'boolean', description: 'Set true to double-click instead of click' },
        target_label: { type: 'string', description: 'Short label of the button being clicked' },
      },
      required: ['element_id'],
    },
  },
  {
    name: 'click_point',
    description:
      'Click a screen position using 0-1000 normalized coordinates (use only when target has no numbered badge).',
    parameters: {
      type: 'object',
      properties: {
        x_norm: { type: 'number', description: 'Normalized X coordinate from 0 to 1000' },
        y_norm: { type: 'number', description: 'Normalized Y coordinate from 0 to 1000' },
        click_type: { type: 'string', enum: ['click', 'double_click', 'right_click'] },
        target_label: { type: 'string' },
      },
      required: ['x_norm', 'y_norm'],
    },
  },
  {
    name: 'type_text',
    description:
      'Type Unicode text (or pinyin for Chinese contact search) into the currently focused input box. Can optionally clear existing text first and/or press Enter.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
        clear_first: {
          type: 'boolean',
          description:
            'Set true to select-all and clear existing text (Ctrl+A + Backspace) before typing',
        },
        press_enter: {
          type: 'boolean',
          description: 'Set true to press Enter immediately after typing',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'press_key',
    description:
      'Press a keyboard key or shortcut combination (e.g. enter, escape, ctrl+l, alt+tab).',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Main key such as enter, tab, escape, l, f5' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['ctrl', 'alt', 'shift', 'win'] },
        },
      },
      required: ['key'],
    },
  },
  {
    name: 'scroll_screen',
    description: 'Scroll vertically at the center of the screen (negative delta_y scrolls down).',
    parameters: {
      type: 'object',
      properties: {
        delta_y: { type: 'integer', description: 'Scroll wheel delta (e.g. -480 down, 480 up)' },
        x_norm: { type: 'number' },
        y_norm: { type: 'number' },
      },
      required: ['delta_y'],
    },
  },
  {
    name: 'desktop_action',
    description:
      'Fallback low-level desktop action (observe, drag, move, wait) when dedicated tools do not apply.',
    parameters: {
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
        x_norm: { type: 'number' },
        y_norm: { type: 'number' },
        from_x_norm: { type: 'number' },
        from_y_norm: { type: 'number' },
        to_x_norm: { type: 'number' },
        to_y_norm: { type: 'number' },
        delta_x: { type: 'integer' },
        delta_y: { type: 'integer' },
        text: { type: 'string' },
        key: { type: 'string' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['ctrl', 'alt', 'shift', 'win'] },
        },
        ms: { type: 'integer' },
        target_label: { type: 'string' },
        risk_hint: { type: 'string', enum: ['normal', 'high'] },
      },
      required: ['type'],
    },
  },
];

const SKYDIVE_ACT_DEDICATED_TOOL_NAMES = new Set(
  SKYDIVE_ACT_FUNCTION_DECLARATIONS.map((decl) => decl.name),
);

export function isSkydiveActToolName(name: string): boolean {
  return SKYDIVE_ACT_DEDICATED_TOOL_NAMES.has(name);
}

export type ParsedDesktopActionToolCall =
  | {
      kind: 'observe';
      displayId?: string;
      crop?: { x_norm: number; y_norm: number; width_norm: number; height_norm: number };
    }
  | {
      kind: 'action';
      payload: DesktopActionPayload;
      targetLabel?: string;
      riskHint?: 'normal' | 'high';
      stepHints?: Array<{ targetLabel?: string; riskHint?: 'normal' | 'high' }>;
    };

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function finiteNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim().length > 0) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Normalizes dedicated Skydive Act tool calls (`launch_app`, `open_url`, `focus_window`,
 * `list_windows`, `click_element`, `click_point`, `type_text`, `press_key`, `scroll_screen`)
 * as well as polymorphic `desktop_action` calls into a validated `ParsedDesktopActionToolCall`.
 * Strips extraneous null/empty fields that audio-first realtime models sometimes emit.
 */
export function parseSkydiveActToolCall(
  toolName: string,
  rawArgs: unknown,
): ParsedDesktopActionToolCall | null {
  const obj =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};

  if (toolName === 'launch_app') {
    const app = nonEmptyString(obj.app);
    if (!app) return null;
    return parseDesktopActionToolArgs({ type: 'launch_app', app });
  }
  if (toolName === 'open_url') {
    let url = nonEmptyString(obj.url);
    if (!url) return null;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    return parseDesktopActionToolArgs({ type: 'open_url', url });
  }
  if (toolName === 'list_windows') {
    return parseDesktopActionToolArgs({ type: 'list_windows' });
  }
  if (toolName === 'focus_window') {
    const proc = nonEmptyString(obj.process);
    const title = nonEmptyString(obj.title);
    if (!proc && !title) return null;
    return parseDesktopActionToolArgs({
      type: 'focus_window',
      ...(proc ? { process: proc } : {}),
      ...(title ? { title } : {}),
    });
  }
  if (toolName === 'click_element') {
    const id = finiteNumber(obj.element_id);
    if (id === undefined) return null;
    const label = nonEmptyString(obj.target_label);
    return parseDesktopActionToolArgs({
      type: obj.double_click === true ? 'double_click_element' : 'click_element',
      element_id: Math.round(id),
      ...(label ? { target_label: label } : {}),
    });
  }
  if (toolName === 'click_point') {
    const x = finiteNumber(obj.x_norm);
    const y = finiteNumber(obj.y_norm);
    if (x === undefined || y === undefined) return null;
    const kind =
      obj.click_type === 'double_click' || obj.click_type === 'right_click'
        ? obj.click_type
        : 'click';
    const label = nonEmptyString(obj.target_label);
    return parseDesktopActionToolArgs({
      type: kind,
      display_id: nonEmptyString(obj.display_id) ?? 'DISPLAY1',
      x_norm: Math.max(0, Math.min(1000, x)),
      y_norm: Math.max(0, Math.min(1000, y)),
      ...(label ? { target_label: label } : {}),
    });
  }
  if (toolName === 'type_text') {
    const text = typeof obj.text === 'string' && obj.text.length > 0 ? obj.text : undefined;
    if (!text) return null;
    const clearFirst = obj.clear_first === true;
    const pressEnter = obj.press_enter === true;
    if (clearFirst || pressEnter) {
      const steps: Array<Record<string, unknown>> = [];
      if (clearFirst) {
        steps.push({ type: 'press_key', key: 'a', modifiers: ['ctrl'] });
        steps.push({ type: 'press_key', key: 'backspace', modifiers: [] });
      }
      steps.push({ type: 'type_text', text });
      if (pressEnter) {
        steps.push({ type: 'press_key', key: 'enter', modifiers: [] });
      }
      return parseDesktopActionToolArgs({
        type: 'batch',
        steps,
      });
    }
    return parseDesktopActionToolArgs({ type: 'type_text', text });
  }
  if (toolName === 'press_key') {
    const key = nonEmptyString(obj.key);
    if (!key) return null;
    const mods = Array.isArray(obj.modifiers)
      ? obj.modifiers.filter((m): m is 'ctrl' | 'alt' | 'shift' | 'win' =>
          ['ctrl', 'alt', 'shift', 'win'].includes(String(m).toLowerCase()),
        )
      : [];
    return parseDesktopActionToolArgs({ type: 'press_key', key, modifiers: mods });
  }
  if (toolName === 'scroll_screen') {
    const dy = finiteNumber(obj.delta_y);
    if (dy === undefined) return null;
    const x = finiteNumber(obj.x_norm) ?? 500;
    const y = finiteNumber(obj.y_norm) ?? 500;
    return parseDesktopActionToolArgs({
      type: 'scroll',
      display_id: 'DISPLAY1',
      x_norm: Math.max(0, Math.min(1000, x)),
      y_norm: Math.max(0, Math.min(1000, y)),
      delta_x: 0,
      delta_y: Math.max(-5000, Math.min(5000, Math.round(dy))),
    });
  }
  return parseDesktopActionToolArgs(rawArgs);
}

/**
 * Validates raw realtime model `desktop_action` arguments against the shared
 * normalized `DesktopUseActionSchema` so malformed coordinates or unsupported
 * actions never reach the Windows companion.
 */
export function parseDesktopActionToolArgs(args: unknown): ParsedDesktopActionToolCall | null {
  const cleaned =
    args && typeof args === 'object' && !Array.isArray(args)
      ? Object.fromEntries(
          Object.entries(args as Record<string, unknown>).filter(
            ([, v]) => v !== undefined && v !== null && v !== '',
          ),
        )
      : args;
  const parsed = DesktopUseActionSchema.safeParse(cleaned);
  if (!parsed.success || parsed.data.type === 'release') return null;
  if (parsed.data.type === 'observe') {
    return {
      kind: 'observe',
      ...(parsed.data.display_id ? { displayId: parsed.data.display_id } : {}),
    };
  }
  if (parsed.data.type === 'zoom') {
    return {
      kind: 'observe',
      ...(parsed.data.display_id ? { displayId: parsed.data.display_id } : {}),
      crop: {
        x_norm: parsed.data.x_norm,
        y_norm: parsed.data.y_norm,
        width_norm: parsed.data.width_norm,
        height_norm: parsed.data.height_norm,
      },
    };
  }
  const payload = toDesktopActionPayload(parsed.data);
  if (!payload) return null;
  const targetLabel = 'target_label' in parsed.data ? parsed.data.target_label : undefined;
  const riskHint = 'risk_hint' in parsed.data ? parsed.data.risk_hint : undefined;
  const stepHints =
    parsed.data.type === 'batch' ? extractDesktopStepHints(parsed.data.steps) : undefined;
  return {
    kind: 'action',
    payload,
    ...(targetLabel ? { targetLabel } : {}),
    ...(riskHint ? { riskHint } : {}),
    ...(stepHints ? { stepHints } : {}),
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
        for (const decl of SKYDIVE_ACT_FUNCTION_DECLARATIONS) {
          tools.push({
            type: 'function',
            name: decl.name,
            description: decl.description,
            parameters: decl.parameters,
          });
        }
      }
      return [
        JSON.stringify({
          type: 'session.update',
          session: {
            modalities: ['audio', 'text'],
            voice: 'coral',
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

    encodeAudioStreamEnd() {
      // OpenAI Realtime server_vad triggers end-of-turn from trailing silence automatically.
      return null;
    },

    encodeSystemNote(text) {
      return JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
        },
      });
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
        for (const decl of SKYDIVE_ACT_FUNCTION_DECLARATIONS) {
          functionDeclarations.push(decl);
        }
      }
      return [
        JSON.stringify({
          setup: {
            model: modelPath,
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: 'Aoede',
                  },
                },
              },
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

    encodeAudioStreamEnd() {
      return JSON.stringify({
        realtimeInput: {
          audioStreamEnd: true,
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

    encodeSystemNote(text) {
      return JSON.stringify({
        clientContent: {
          turns: [
            {
              role: 'user',
              parts: [{ text }],
            },
          ],
          turnComplete: false,
        },
      });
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
            turnComplete?: boolean;
            generationComplete?: boolean;
            inputTranscription?: { text?: string };
            outputTranscription?: { text?: string };
            modelTurn?: {
              parts?: Array<{
                thought?: boolean;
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
          text: serverContent.inputTranscription.text,
          final: true,
        });
      }
      const hasOutputTranscription =
        typeof serverContent?.outputTranscription?.text === 'string' &&
        serverContent.outputTranscription.text.trim().length > 0;
      if (hasOutputTranscription) {
        events.push({
          kind: 'transcript',
          role: 'assistant',
          text: serverContent!.outputTranscription!.text!,
          final: Boolean(serverContent?.turnComplete),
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
          // Skip Gemini 2.5 native-audio internal reasoning/thought text so English planning
          // notes never pollute the user's spoken Chinese subtitles.
          if (
            !hasOutputTranscription &&
            part.thought !== true &&
            typeof part.text === 'string' &&
            part.text.trim().length > 0 &&
            !/^\s*\*\*[A-Za-z]/u.test(part.text)
          ) {
            events.push({
              kind: 'transcript',
              role: 'assistant',
              text: part.text,
              final: Boolean(serverContent?.turnComplete),
            });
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
