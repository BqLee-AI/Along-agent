import { expect, it } from 'bun:test';
import { PersonalBotConfigSchema } from '../src/features/bots/schemas.js';

const config = {
  name: 'Test Bot',
  introduction: '',
  role: '',
  instructions: '',
  model_selection: null,
  tool_ids: [],
  workspace_ids: [],
};

it('accepts legacy Bot configurations and restricts custom avatars to bounded JPEG images', () => {
  expect(PersonalBotConfigSchema.parse(config)).toEqual(config);
  const avatar = 'data:image/jpeg;base64,/9j/2Q==';
  expect(PersonalBotConfigSchema.parse({ ...config, avatar })).toMatchObject({ avatar });
  for (const invalid of [
    'https://example.com/avatar.jpg',
    'data:image/svg+xml;base64,PHN2Zy8+',
    `data:image/jpeg;base64,/9j/${'AAAA'.repeat(16_384)}`,
  ]) {
    expect(PersonalBotConfigSchema.safeParse({ ...config, avatar: invalid }).success).toBe(false);
  }
});
