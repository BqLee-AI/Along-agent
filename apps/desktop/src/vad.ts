export interface AudioVadGateOptions {
  /** RMS amplitude threshold in [0, 1] above which audio is classified as speech (default 0.02). */
  speechRmsThreshold?: number;
  /** Consecutive speech frames required to trigger barge-in while assistant is speaking (default 2). */
  bargeInFrames?: number;
  /** Trailing hangover duration (ms) kept open after speech drops to silence (default 400ms). */
  hangoverMs?: number;
}

export interface AudioVadDecision {
  send: boolean;
  speaking: boolean;
  bargeIn: boolean;
  rms: number;
}

/** Computes normalized RMS amplitude in [0, 1] for signed 16-bit little-endian PCM audio. */
export function computePcm16Rms(pcm16Bytes: Uint8Array): number {
  const sampleCount = Math.floor(pcm16Bytes.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Local voice-activity gate and barge-in detector paired with Chromium AEC/NS/AGC.
 * Drops silent frames outside the short hangover window so silence consumes zero uplink
 * audio tokens, and immediately triggers `bargeIn` when the user interrupts assistant speech.
 */
export class AudioVadGate {
  private readonly speechRmsThreshold: number;
  private readonly bargeInFrames: number;
  private readonly hangoverMs: number;
  private lastSpeechAt = -Infinity;
  private consecutiveSpeechFrames = 0;
  private assistantSpeaking = false;

  constructor(options: AudioVadGateOptions = {}) {
    this.speechRmsThreshold = options.speechRmsThreshold ?? 0.02;
    this.bargeInFrames = options.bargeInFrames ?? 2;
    this.hangoverMs = options.hangoverMs ?? 400;
  }

  setAssistantSpeaking(speaking: boolean): void {
    this.assistantSpeaking = speaking;
    if (!speaking) this.consecutiveSpeechFrames = 0;
  }

  processPcm16(pcm16Bytes: Uint8Array, nowMs: number): AudioVadDecision {
    const rms = computePcm16Rms(pcm16Bytes);
    const speaking = rms >= this.speechRmsThreshold;
    let bargeIn = false;

    if (speaking) {
      this.lastSpeechAt = nowMs;
      this.consecutiveSpeechFrames += 1;
      if (this.assistantSpeaking && this.consecutiveSpeechFrames >= this.bargeInFrames) {
        bargeIn = true;
        this.assistantSpeaking = false;
        this.consecutiveSpeechFrames = 0;
      }
      return { send: true, speaking: true, bargeIn, rms };
    }

    this.consecutiveSpeechFrames = 0;
    const withinHangover = nowMs - this.lastSpeechAt <= this.hangoverMs;
    return { send: withinHangover, speaking: false, bargeIn: false, rms };
  }

  reset(): void {
    this.lastSpeechAt = -Infinity;
    this.consecutiveSpeechFrames = 0;
    this.assistantSpeaking = false;
  }
}
