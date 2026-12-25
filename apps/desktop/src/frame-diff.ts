export interface FrameDiffThrottlerOptions {
  /** Minimum interval between frames when screen content changes (default 1000ms = 1 FPS max). */
  activeMinIntervalMs?: number;
  /** Maximum keepalive interval when screen is static (default 5000ms = 0.2 FPS max). */
  staticKeepaliveMs?: number;
  /** Normalized mean absolute byte difference threshold in [0, 1] separating static vs active. */
  changeThreshold?: number;
  /** Number of evenly sampled points used to build a lightweight frame signature. */
  samplePoints?: number;
}

export interface FrameDiffDecision {
  send: boolean;
  reason:
    | 'first_frame'
    | 'active_change'
    | 'static_keepalive'
    | 'throttled_active'
    | 'static_dropped';
  diffRatio: number;
}

/**
 * Computes a deterministic fixed-length fingerprint over raw JPEG/RGB bytes
 * so frame-diff throttling runs in microseconds with zero native image decoders.
 */
export function computeFrameSignature(data: string | Uint8Array, samplePoints = 144): Uint8Array {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const sig = new Uint8Array(samplePoints);
  if (bytes.length === 0) return sig;
  const step = bytes.length / samplePoints;
  for (let i = 0; i < samplePoints; i++) {
    const idx = Math.min(bytes.length - 1, Math.floor(i * step));
    sig[i] = bytes[idx]!;
  }
  return sig;
}

export function signatureDiffRatio(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 1;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.abs(a[i]! - b[i]!) / 255;
  }
  return sum / len;
}

/**
 * Cost & bandwidth guardrail for Skydive live screen streaming:
 * - Static screen drops duplicate frames and caps keepalive rate at <= 0.2 FPS (every 5000ms).
 * - Active screen changes cap emission at <= 1 FPS (every 1000ms).
 */
export class FrameDiffThrottler {
  private readonly activeMinIntervalMs: number;
  private readonly staticKeepaliveMs: number;
  private readonly changeThreshold: number;
  private readonly samplePoints: number;
  private lastSentSig: Uint8Array | null = null;
  private lastSentAt = -Infinity;

  constructor(options: FrameDiffThrottlerOptions = {}) {
    this.activeMinIntervalMs = options.activeMinIntervalMs ?? 1000;
    this.staticKeepaliveMs = options.staticKeepaliveMs ?? 5000;
    this.changeThreshold = options.changeThreshold ?? 0.015;
    this.samplePoints = options.samplePoints ?? 144;
  }

  evaluate(frameData: string | Uint8Array, nowMs: number): FrameDiffDecision {
    const sig = computeFrameSignature(frameData, this.samplePoints);
    if (!this.lastSentSig) {
      this.lastSentSig = sig;
      this.lastSentAt = nowMs;
      return { send: true, reason: 'first_frame', diffRatio: 1 };
    }
    const elapsed = nowMs - this.lastSentAt;
    const diffRatio = signatureDiffRatio(this.lastSentSig, sig);
    if (diffRatio >= this.changeThreshold) {
      if (elapsed >= this.activeMinIntervalMs) {
        this.lastSentSig = sig;
        this.lastSentAt = nowMs;
        return { send: true, reason: 'active_change', diffRatio };
      }
      return { send: false, reason: 'throttled_active', diffRatio };
    }
    if (elapsed >= this.staticKeepaliveMs) {
      this.lastSentSig = sig;
      this.lastSentAt = nowMs;
      return { send: true, reason: 'static_keepalive', diffRatio };
    }
    return { send: false, reason: 'static_dropped', diffRatio };
  }

  reset(): void {
    this.lastSentSig = null;
    this.lastSentAt = -Infinity;
  }
}
