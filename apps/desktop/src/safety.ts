export interface DisplayGeometry {
  display_id: string;
  primary: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export type WindowPrivilege = 'standard' | 'elevated' | 'access_denied_uipi_or_protected' | string;

export interface WindowSafetySubject {
  process: string;
  title: string;
  privilege: WindowPrivilege;
}

export type WindowSafetyVerdict =
  | { allowed: true }
  | { allowed: false; code: 'DESKTOP_APP_BLOCKED' | 'DESKTOP_ELEVATED_WINDOW_BLOCKED' };

// Non-overridable local hard deny list (defense in depth on the Windows host).
// Prompts, models, and remote server leases can never disable these guards.
const BLOCKED_PROCESSES = new Set([
  '1password.exe',
  'bitwarden.exe',
  'keepass.exe',
  'keepassxc.exe',
  'lastpass.exe',
  'dashlane.exe',
  'enpass.exe',
  'credentialuibroker.exe',
  'consent.exe',
  'logonui.exe',
  'lockapp.exe',
  'secedit.exe',
]);

// Protect Along's own credential, API key, and device pairing pages from self-modification.
const BLOCKED_TITLE_PATTERNS = [
  /along.*(api\s*key|模型接入|设备配对|令牌管理|密钥)/i,
  /(api\s*key|模型接入|设备配对|令牌管理|密钥).*along/i,
];

export function isHardBlockedWindow(processName: string, windowTitle: string): boolean {
  const proc = processName.trim().toLowerCase();
  if (proc && BLOCKED_PROCESSES.has(proc)) return true;
  const title = windowTitle.trim();
  return BLOCKED_TITLE_PATTERNS.some((pattern) => pattern.test(title));
}

export function evaluateWindowSafety(subject: WindowSafetySubject): WindowSafetyVerdict {
  if (isHardBlockedWindow(subject.process, subject.title)) {
    return { allowed: false, code: 'DESKTOP_APP_BLOCKED' };
  }
  if (subject.privilege !== 'standard') {
    return { allowed: false, code: 'DESKTOP_ELEVATED_WINDOW_BLOCKED' };
  }
  return { allowed: true };
}

/**
 * Convert normalized 0–1000 coordinates into physical virtual-desktop pixel coordinates.
 * Works identically for single displays, mixed-DPI displays, and monitors placed at
 * negative X/Y offsets relative to the primary display.
 */
export function mapNormalizedToPhysical(
  display: DisplayGeometry,
  xNorm: number,
  yNorm: number,
): { x: number; y: number } {
  const clampedX = Math.min(1000, Math.max(0, xNorm));
  const clampedY = Math.min(1000, Math.max(0, yNorm));
  const x = Math.round(display.x + (clampedX / 1000) * Math.max(1, display.width - 1));
  const y = Math.round(display.y + (clampedY / 1000) * Math.max(1, display.height - 1));
  return { x, y };
}

function sameGeometry(a: DisplayGeometry, b: DisplayGeometry): boolean {
  return (
    a.display_id === b.display_id &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    Math.abs(a.scale - b.scale) < 0.001
  );
}

export interface CapturedElementRef {
  id: number;
  role: string;
  name: string;
  x_norm: number;
  y_norm: number;
  width_norm?: number;
  height_norm?: number;
}

interface CaptureEntry {
  geometry: DisplayGeometry;
  elements: CapturedElementRef[];
}

/**
 * Bounded FIFO cache binding each `capture_id` to the exact display geometry and
 * Set-of-Mark UIA elements observed when the screenshot was taken. Any resolution or
 * DPI change invalidates older capture IDs so actions never click stale coordinates.
 */
export class CaptureRegistry {
  private readonly entries = new Map<string, CaptureEntry>();

  constructor(private readonly maxEntries = 16) {}

  record(
    captureId: string,
    geometry: DisplayGeometry,
    elements: readonly CapturedElementRef[] = [],
  ): void {
    this.entries.delete(captureId);
    this.entries.set(captureId, {
      geometry: { ...geometry },
      elements: elements.map((el) => ({ ...el })),
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  resolve(captureId: string, currentDisplays: readonly DisplayGeometry[]): DisplayGeometry | null {
    const frozen = this.entries.get(captureId);
    if (!frozen) return null;
    const live = currentDisplays.find((d) => d.display_id === frozen.geometry.display_id);
    if (!live || !sameGeometry(frozen.geometry, live)) {
      this.entries.delete(captureId);
      return null;
    }
    return frozen.geometry;
  }

  resolveElement(
    elementId: number,
    captureId: string | undefined,
    currentDisplays: readonly DisplayGeometry[],
  ): { display: DisplayGeometry; element: CapturedElementRef } | null {
    let targetId = captureId;
    if (!targetId) {
      let lastKey: string | undefined;
      for (const k of this.entries.keys()) lastKey = k;
      targetId = lastKey;
    }
    if (!targetId) return null;
    const entry = this.entries.get(targetId);
    if (!entry) return null;
    const display = this.resolve(targetId, currentDisplays);
    if (!display) return null;
    const element = entry.elements.find((el) => el.id === elementId);
    if (!element) return null;
    return { display, element };
  }

  clear(): void {
    this.entries.clear();
  }
}
