import { describe, expect, it } from 'bun:test';
import {
  AvatarDataUrlSchema,
  authAccountProfileSchema,
  authAccountProfileUpdateSchema,
} from '../src/index.js';

const prefix = 'data:image/jpeg;base64,/9j/';
const avatar = `${prefix}2Q==`;

describe('account profile avatar contract', () => {
  it('accepts a JPEG avatar or explicit removal, and retains older payloads', () => {
    const previous = { display_name: 'Along Tester', timezone_id: null };
    expect(authAccountProfileUpdateSchema.parse({ avatar })).toEqual({ avatar });
    expect(authAccountProfileUpdateSchema.parse({ avatar: null })).toEqual({ avatar: null });
    expect(authAccountProfileUpdateSchema.parse(previous)).toEqual(previous);
    expect(authAccountProfileUpdateSchema.safeParse({}).success).toBe(false);
    expect(authAccountProfileUpdateSchema.safeParse({ avatar, owner_id: 'other' }).success).toBe(
      false,
    );

    expect(authAccountProfileSchema.parse(previous)).toEqual(previous);
    expect(authAccountProfileSchema.parse({ ...previous, avatar })).toEqual({
      ...previous,
      avatar,
    });
    expect(authAccountProfileSchema.parse({ ...previous, avatar: null })).toEqual({
      ...previous,
      avatar: null,
    });
  });

  it('only accepts JPEG data URLs with the expected base64 shape and size', () => {
    const largest = `${prefix}${'AAAA'.repeat(Math.floor((65_536 - prefix.length) / 4))}`;
    expect(AvatarDataUrlSchema.parse(largest)).toBe(largest);
    for (const invalid of [
      `${largest}AAAA`,
      `${avatar}\n`,
      `${prefix}AAAA=`,
      'data:image/jpeg;base64,AAAA',
      'data:image/png;base64,/9j/2Q==',
      'https://example.com/avatar.jpg',
    ]) {
      expect(authAccountProfileUpdateSchema.safeParse({ avatar: invalid }).success).toBe(false);
    }
  });
});
