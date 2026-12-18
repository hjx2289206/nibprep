/**
 * Web Audio API exact-interval snippet player (Requirement #2).
 *
 * Designed for §4.3 "听答案句" millisecond-accurate snippet replay:
 * uses AudioContext + AudioBufferSourceNode.start(0, startSec, durationSec)
 * so playback stops deterministically at endMs without relying on coarse 250ms timeupdate polling.
 */
export class WebAudioSnippetPlayer {
  private ctx: AudioContext | null = null;
  private pending?: { url: string; buffer: Promise<AudioBuffer> };
  private activeSource: AudioBufferSourceNode | null = null;
  private activeToken = 0;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      try {
        this.ctx = new AudioCtx({ sampleRate: 24000 });
      } catch {
        this.ctx = new AudioCtx();
      }
    }
    return this.ctx;
  }

  async loadAudioBuffer(audioUrl: string): Promise<AudioBuffer> {
    if (this.pending?.url === audioUrl) return this.pending.buffer;
    const ctx = this.ensureContext();
    const buffer = fetch(audioUrl).then(async (res) => {
      if (!res.ok) throw new Error('音频加载失败');
      return ctx.decodeAudioData(await res.arrayBuffer());
    });
    this.pending = { url: audioUrl, buffer };
    try {
      return await buffer;
    } catch (err) {
      if (this.pending?.buffer === buffer) this.pending = undefined;
      throw err;
    }
  }

  async playInterval(params: {
    audioUrl: string;
    startMs: number;
    endMs: number;
    playbackRate?: number;
    onStarted?: () => void;
    onEnded?: () => void;
  }): Promise<{ token: number }> {
    this.stop();
    const token = ++this.activeToken;
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const buffer = await this.loadAudioBuffer(params.audioUrl);
    if (token !== this.activeToken) return { token };

    const safeStartSec = Math.max(0, Math.min(buffer.duration, params.startMs / 1000));
    const safeEndSec = Math.max(safeStartSec, Math.min(buffer.duration, params.endMs / 1000));
    const durationSec = Math.max(0.05, safeEndSec - safeStartSec);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = params.playbackRate ?? 1.0;
    source.connect(ctx.destination);
    source.onended = () => {
      if (token === this.activeToken) {
        this.activeSource = null;
        params.onEnded?.();
      }
    };

    this.activeSource = source;
    source.start(0, safeStartSec, durationSec);
    params.onStarted?.();
    return { token };
  }

  dispose() {
    this.stop();
    this.pending = undefined;
    void this.ctx?.close();
    this.ctx = null;
  }

  stop(): void {
    this.activeToken++;
    if (this.activeSource) {
      try {
        this.activeSource.onended = null;
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // ignore already stopped source
      }
      this.activeSource = null;
    }
  }
}
