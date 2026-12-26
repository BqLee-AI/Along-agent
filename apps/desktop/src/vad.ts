export type SkydiveMicMode = 'free_mic' | 'push_to_talk';

/**
 * Generates zeroed PCM16 mono silence chunks so upstream realtime server-VAD
 * (Gemini Live / OpenAI Realtime) cleanly detects end-of-speech right after
 * releasing Push-to-Talk without picking up room background voices.
 */
export function createPcm16SilenceChunks(
  sampleRate: 16000 | 24000 = 16000,
  totalDurationMs = 800,
  chunkMs = 200,
): Uint8Array[] {
  const safeChunkMs = Math.max(20, chunkMs);
  const count = Math.max(1, Math.ceil(totalDurationMs / safeChunkMs));
  const bytesPerChunk = Math.floor((sampleRate * safeChunkMs) / 1000) * 2;
  return Array.from({ length: count }, () => new Uint8Array(bytesPerChunk));
}

export interface AudioVadGateOptions {
  /** RMS amplitude threshold in [0, 1] above which audio is classified as speech (default 0.012). */
  speechRmsThreshold?: number;
  /** Consecutive speech frames required to trigger barge-in while assistant is speaking (default 2). */
  bargeInFrames?: number;
  /** Trailing hangover duration (ms) kept open after speech drops to silence (default 900ms). */
  hangoverMs?: number;
}

export interface AudioVadDecision {
  send: boolean;
  speaking: boolean;
  bargeIn: boolean;
  /**
   * True once on the first frame after trailing hangover expires following active speech.
   * Signals upstream realtime APIs (e.g. Gemini Live `audioStreamEnd: true`) to flush the
   * buffered audio segment immediately instead of waiting indefinitely for more silence.
   */
  streamEnded: boolean;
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
 * Drops silent frames outside the hangover window so silence consumes zero uplink
 * audio tokens, emits a one-shot `streamEnded` cue when an utterance closes, and
 * immediately triggers `bargeIn` when the user interrupts assistant speech.
 */
export class AudioVadGate {
  private readonly speechRmsThreshold: number;
  private readonly bargeInFrames: number;
  private readonly hangoverMs: number;
  private lastSpeechAt = -Infinity;
  private consecutiveSpeechFrames = 0;
  private assistantSpeaking = false;
  private streamActive = false;

  constructor(options: AudioVadGateOptions = {}) {
    this.speechRmsThreshold = options.speechRmsThreshold ?? 0.012;
    this.bargeInFrames = options.bargeInFrames ?? 2;
    this.hangoverMs = options.hangoverMs ?? 900;
  }

  setAssistantSpeaking(speaking: boolean): void {
    this.assistantSpeaking = speaking;
    if (!speaking) this.consecutiveSpeechFrames = 0;
  }

  isAssistantSpeaking(): boolean {
    return this.assistantSpeaking;
  }

  processPcm16(pcm16Bytes: Uint8Array, nowMs: number): AudioVadDecision {
    const rms = computePcm16Rms(pcm16Bytes);
    const speaking = rms >= this.speechRmsThreshold;
    let bargeIn = false;

    if (speaking) {
      this.lastSpeechAt = nowMs;
      this.streamActive = true;
      this.consecutiveSpeechFrames += 1;
      if (this.assistantSpeaking && this.consecutiveSpeechFrames >= this.bargeInFrames) {
        bargeIn = true;
        this.assistantSpeaking = false;
        this.consecutiveSpeechFrames = 0;
      }
      return { send: true, speaking: true, bargeIn, streamEnded: false, rms };
    }

    this.consecutiveSpeechFrames = 0;
    const withinHangover = nowMs - this.lastSpeechAt <= this.hangoverMs;
    if (withinHangover) {
      return { send: true, speaking: false, bargeIn: false, streamEnded: false, rms };
    }
    const streamEnded = this.streamActive;
    if (streamEnded) {
      this.streamActive = false;
    }
    return { send: false, speaking: false, bargeIn: false, streamEnded, rms };
  }

  flushStreamEnd(): boolean {
    if (!this.streamActive) return false;
    this.streamActive = false;
    this.lastSpeechAt = -Infinity;
    this.consecutiveSpeechFrames = 0;
    return true;
  }

  reset(): void {
    this.lastSpeechAt = -Infinity;
    this.consecutiveSpeechFrames = 0;
    this.assistantSpeaking = false;
    this.streamActive = false;
  }
}
