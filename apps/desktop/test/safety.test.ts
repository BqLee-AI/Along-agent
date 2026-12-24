import { describe, expect, test } from 'bun:test';
import {
  CaptureRegistry,
  evaluateWindowSafety,
  isHardBlockedWindow,
  mapNormalizedToPhysical,
  type DisplayGeometry,
} from '../src/safety.js';

describe('desktop local safety boundaries and multi-DPI coordinate mapping', () => {
  test('hard blacklist blocks password managers, Windows credential UI, and Along key pages', () => {
    expect(isHardBlockedWindow('1Password.exe', 'Vault')).toBe(true);
    expect(isHardBlockedWindow('Bitwarden.exe', 'Unlock')).toBe(true);
    expect(isHardBlockedWindow('KeePassXC.exe', 'Passwords.kdbx')).toBe(true);
    expect(isHardBlockedWindow('CredentialUIBroker.exe', 'Windows Security')).toBe(true);
    expect(isHardBlockedWindow('consent.exe', 'User Account Control')).toBe(true);
    expect(isHardBlockedWindow('msedge.exe', 'Along - 模型接入与 API Key 设置')).toBe(true);
    expect(isHardBlockedWindow('chrome.exe', 'Along — 设备配对与令牌管理')).toBe(true);
    expect(isHardBlockedWindow('notepad.exe', 'notes.txt - Notepad')).toBe(false);
    expect(isHardBlockedWindow('EXCEL.EXE', 'Q4-Budget.xlsx')).toBe(false);
  });

  test('evaluateWindowSafety returns typed error codes for blacklist and UIPI elevation', () => {
    expect(
      evaluateWindowSafety({
        process: '1password.exe',
        title: '1Password',
        privilege: 'standard',
      }),
    ).toEqual({ allowed: false, code: 'DESKTOP_APP_BLOCKED' });

    expect(
      evaluateWindowSafety({
        process: 'powershell.exe',
        title: 'Administrator: Windows PowerShell',
        privilege: 'elevated',
      }),
    ).toEqual({ allowed: false, code: 'DESKTOP_ELEVATED_WINDOW_BLOCKED' });

    expect(
      evaluateWindowSafety({
        process: 'taskmgr.exe',
        title: 'Task Manager',
        privilege: 'access_denied_uipi_or_protected',
      }),
    ).toEqual({ allowed: false, code: 'DESKTOP_ELEVATED_WINDOW_BLOCKED' });

    expect(
      evaluateWindowSafety({
        process: 'notepad.exe',
        title: 'draft.txt',
        privilege: 'standard',
      }),
    ).toEqual({ allowed: true });
  });

  test('maps normalized 0-1000 coords accurately across mixed-DPI multi-monitor layouts including negative origins', () => {
    // Primary 150% 4K monitor at (0,0), secondary 100% 1080p monitor mounted to the left at (-1920, 300).
    const displays: DisplayGeometry[] = [
      { display_id: 'DISPLAY1', primary: true, x: 0, y: 0, width: 3840, height: 2160, scale: 1.5 },
      {
        display_id: 'DISPLAY2',
        primary: false,
        x: -1920,
        y: 300,
        width: 1920,
        height: 1080,
        scale: 1.0,
      },
    ];

    expect(mapNormalizedToPhysical(displays[0]!, 0, 0)).toEqual({ x: 0, y: 0 });
    expect(mapNormalizedToPhysical(displays[0]!, 500, 500)).toEqual({ x: 1920, y: 1080 });
    expect(mapNormalizedToPhysical(displays[0]!, 1000, 1000)).toEqual({ x: 3839, y: 2159 });

    expect(mapNormalizedToPhysical(displays[1]!, 0, 0)).toEqual({ x: -1920, y: 300 });
    expect(mapNormalizedToPhysical(displays[1]!, 500, 500)).toEqual({ x: -960, y: 840 });
    expect(mapNormalizedToPhysical(displays[1]!, 1000, 1000)).toEqual({ x: -1, y: 1379 });
  });

  test('CaptureRegistry invalidates stale capture_ids when display topology changes or cache rolls', () => {
    const reg = new CaptureRegistry(2);
    const d1: DisplayGeometry = {
      display_id: 'DISPLAY1',
      primary: true,
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      scale: 1,
    };
    reg.record('cap-1', d1);
    expect(reg.resolve('cap-1', [d1])).toEqual(d1);

    // Resolution or DPI change invalidates prior capture_id immediately.
    const d1Resized = { ...d1, width: 2560, height: 1440, scale: 1.25 };
    expect(reg.resolve('cap-1', [d1Resized])).toBeNull();

    // Evicts oldest when exceeding capacity.
    reg.record('cap-2', d1);
    reg.record('cap-3', d1);
    reg.record('cap-4', d1);
    expect(reg.resolve('cap-2', [d1])).toBeNull();
    expect(reg.resolve('cap-4', [d1])).toEqual(d1);
  });
});
