import { describe, expect, test } from 'bun:test';
import {
  DESKTOP_SCREENSHOT_WINDOW_SIZE,
  sdkCallOptionsWithMeta,
} from '../src/features/model-providers/inference/sdk-context.js';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const JPEG_A =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARC';

function makeObsMessage(step: number, inlineScreenshot?: string) {
  const invocationId = `00000000-0000-4000-8000-00000000000${step}`;
  const obs = {
    view: 'full' as const,
    invocation_id: invocationId,
    tool_id: 'desktop_use',
    result: {
      status: 'ok' as const,
      result: {
        kind: 'desktop_use' as const,
        session_id: SESSION_ID,
        control_generation: 1,
        result: {
          kind: 'observation' as const,
          capture_id: `cap-${step}`,
          display_id: 'DISPLAY1',
          width: 1280,
          height: 720,
          scale_factor: 1.25,
          foreground_app: `app-${step}.exe`,
          foreground_title: `Window ${step}`,
          screenshot_captured: true,
          ...(inlineScreenshot ? { screenshot_base64: inlineScreenshot } : {}),
        },
      },
    },
  };
  return {
    invocationId,
    message: {
      role: 'tool' as const,
      tool_call_id: `call-${step}`,
      content: JSON.stringify(obs),
    },
    image: {
      invocationId,
      captureId: `cap-${step}`,
      displayId: 'DISPLAY1',
      foregroundApp: `app-${step}.exe`,
      foregroundTitle: `Window ${step}`,
      mediaType: 'image/jpeg' as const,
      data: `${JPEG_A}${step}`,
    },
  };
}

describe('desktop_use 1-screenshot sliding window in sdk-context', () => {
  test('retains only the latest full screenshot across 5 observations and degrades older ones to text summary', () => {
    expect(DESKTOP_SCREENSHOT_WINDOW_SIZE).toBe(1);
    const steps = [1, 2, 3, 4, 5].map((step) => makeObsMessage(step));
    const messages = [
      { role: 'system' as const, content: 'You control Windows desktop.' },
      { role: 'user' as const, content: '帮我操作记事本' },
      ...steps.flatMap((step) => [
        {
          role: 'assistant' as const,
          content: '',
          tool_calls: [
            {
              id: step.message.tool_call_id,
              type: 'function' as const,
              function: { name: 'desktop_use', arguments: '{"type":"observe"}' },
            },
          ],
        },
        step.message,
      ]),
    ];

    const { options, imageMeta } = sdkCallOptionsWithMeta(
      {
        type: 'measure_context',
        messages,
        remaining_tokens: 100_000,
        max_output_tokens: 1024,
        desktopImages: steps.map((s) => s.image),
      },
      [],
      true,
    );

    // Only the latest screenshot (step 5) is attached as a file image part.
    expect(imageMeta.imageCount).toBe(1);
    const imageParts = options.prompt.flatMap((msg) =>
      msg.role === 'user' && Array.isArray(msg.content)
        ? msg.content.filter((part) => part.type === 'file')
        : [],
    );
    expect(imageParts).toHaveLength(1);
    expect(imageParts[0]).toMatchObject({
      type: 'file',
      mediaType: 'image/jpeg',
      data: steps[4]!.image.data,
    });

    // Older observations (steps 1..4) are degraded to compact summaries without image bytes.
    const toolTexts = options.prompt
      .filter((msg) => msg.role === 'tool')
      .map((msg) => {
        const part = msg.content[0];
        return part && part.type === 'tool-result' && part.output.type === 'text'
          ? part.output.value
          : '';
      });
    expect(toolTexts).toHaveLength(5);
    expect(toolTexts[0]).toContain('"screenshot_omitted":true');
    expect(toolTexts[0]).toContain('app-1.exe');
    expect(toolTexts[1]).toContain('"screenshot_omitted":true');
    expect(toolTexts[2]).toContain('"screenshot_omitted":true');
    expect(toolTexts[3]).toContain('"screenshot_omitted":true');
    expect(toolTexts[4]).not.toContain('"screenshot_omitted":true');
  });

  test('attaches post-action observation screenshot and drops older UIA elements outside 1-frame window', () => {
    const obsStep = makeObsMessage(1);
    const actionInvId = '00000000-0000-4000-8000-000000000009';
    const actionMsg = {
      role: 'tool' as const,
      tool_call_id: 'call-action-2',
      content: JSON.stringify({
        view: 'full',
        invocation_id: actionInvId,
        tool_id: 'desktop_use',
        result: {
          status: 'ok',
          result: {
            kind: 'desktop_use',
            session_id: SESSION_ID,
            control_generation: 1,
            result: {
              kind: 'action',
              action: 'open_url',
              foreground_app: 'msedge.exe',
              observation: {
                capture_id: 'cap-post-action',
                display_id: 'DISPLAY1',
                width: 1280,
                height: 720,
                scale_factor: 1.25,
                foreground_app: 'msedge.exe',
                foreground_title: 'Douyin',
                screenshot_captured: true,
                elements: [{ id: 1, role: 'input', name: '搜索', x_norm: 500, y_norm: 100 }],
              },
            },
          },
        },
      }),
    };
    const actionImg = {
      invocationId: actionInvId,
      captureId: 'cap-post-action',
      displayId: 'DISPLAY1',
      foregroundApp: 'msedge.exe',
      foregroundTitle: 'Douyin',
      mediaType: 'image/jpeg' as const,
      data: `${JPEG_A}9`,
    };
    const { options, imageMeta } = sdkCallOptionsWithMeta(
      {
        type: 'measure_context',
        messages: [{ role: 'user', content: '打开抖音' }, obsStep.message, actionMsg],
        remaining_tokens: 100_000,
        max_output_tokens: 1024,
        desktopImages: [obsStep.image, actionImg],
      },
      [],
      true,
    );
    expect(imageMeta.imageCount).toBe(1);
    const imageParts = options.prompt.flatMap((msg) =>
      msg.role === 'user' && Array.isArray(msg.content)
        ? msg.content.filter((part) => part.type === 'file')
        : [],
    );
    expect(imageParts).toHaveLength(1);
    expect(imageParts[0]).toMatchObject({ type: 'file', data: actionImg.data });
  });

  test('strips defensive inline screenshot_base64 out of tool text into image part when vision is enabled', () => {
    const step = makeObsMessage(1, `${JPEG_A}9`);
    const { options, imageMeta } = sdkCallOptionsWithMeta(
      {
        type: 'measure_context',
        messages: [{ role: 'user', content: 'check' }, step.message],
        remaining_tokens: 100_000,
        max_output_tokens: 1024,
      },
      [],
      true,
    );
    expect(imageMeta.imageCount).toBe(1);
    const toolMsg = options.prompt.find((m) => m.role === 'tool');
    const toolText =
      toolMsg?.role === 'tool' &&
      toolMsg.content[0]?.type === 'tool-result' &&
      toolMsg.content[0].output.type === 'text'
        ? toolMsg.content[0].output.value
        : '';
    expect(toolText).not.toContain('screenshot_base64');
  });

  test('emits zero image parts when vision is disabled', () => {
    const step = makeObsMessage(1);
    const { imageMeta } = sdkCallOptionsWithMeta(
      {
        type: 'measure_context',
        messages: [{ role: 'user', content: 'hi' }, step.message],
        remaining_tokens: 100_000,
        max_output_tokens: 1024,
        desktopImages: [step.image],
      },
      [],
      false,
    );
    expect(imageMeta.imageCount).toBe(0);
    expect(imageMeta.imageBase64Bytes).toBe(0);
  });
});
