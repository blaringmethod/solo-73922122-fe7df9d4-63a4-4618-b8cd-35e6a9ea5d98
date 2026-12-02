import type { SampleSpan } from './model';

/**
 * 试听播放器：直接按源样点区间从已解析的录音取数，用 Web Audio 分块调度播放。
 *
 * 与旧版 `<audio>` 元素的区别：
 *  - 播放内容来自 parseWav 后的连续样点，因此「跨多个 data 块」的录音试听与
 *    波形、导出的源样点定位完全一致；
 *  - 每次只生成一个小块（默认 4 秒）的 Float32 播放缓冲并提前排期，
 *    不会为整段录音/整份剪稿再分配一份完整 PCM 临时缓冲；
 *  - 取数与静音遮盖都在小块内完成，主线程每块只忙几毫秒，页面保持可操作。
 *
 * 试听调度是纯 TS（不依赖浏览器 API），可用假 AudioContext 完整测试。
 */

/** 浏览器 AudioBuffer 的最小接口（便于测试注入假实现）。 */
export interface PreviewAudioBuffer {
  duration: number;
  getChannelData(channel: number): Float32Array;
  copyToChannel?(source: Float32Array, channelNumber: number): void;
}

/** 浏览器 AudioBufferSourceNode 的最小接口。 */
export interface PreviewSourceNode {
  buffer: PreviewAudioBuffer | null;
  onended: (() => void) | null;
  connect(destination: unknown): unknown;
  start(when?: number, offset?: number, duration?: number): void;
  stop(when?: number): void;
}

/** 浏览器 AudioContext 的最小接口。 */
export interface PreviewAudioContext {
  currentTime: number;
  state?: string;
  destination: unknown;
  createBuffer(channels: number, length: number, sampleRate: number): PreviewAudioBuffer;
  createBufferSource(): PreviewSourceNode;
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

export type PreviewContextFactory = () => PreviewAudioContext;

export interface PreviewLayout {
  /** 按输出顺序排列、已裁剪到源长度内的源样点区间 */
  slices: SampleSpan[];
  /** 已排序合并的源样点静音区间 */
  muteSpans: SampleSpan[];
  /** 每个 slice 在输出中的起始样点（与 slices 等长） */
  starts: number[];
  totalSamples: number;
}

export interface PreviewTick {
  outputSample: number;
  sourceSample: number | null;
  totalSamples: number;
}

export interface PreviewEngineOptions {
  sampleRate: number;
  sourceSamples: Int16Array;
  createContext?: PreviewContextFactory;
  /** 单个调度块的时长，默认 4 秒 */
  chunkSeconds?: number;
  /** 提前排期的块数，默认 3 */
  lookaheadChunks?: number;
  onPosition?: (tick: PreviewTick) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
}

function defaultContextFactory(): PreviewAudioContext {
  const scope = globalThis as unknown as {
    AudioContext?: new () => PreviewAudioContext;
    webkitAudioContext?: new () => PreviewAudioContext;
  };
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
  if (!Ctor) throw new Error('当前浏览器不支持 Web Audio，无法试听。');
  return new Ctor();
}

/** 裁剪、排序并计算输出的累计起点；空区间被丢弃。 */
export function buildPreviewLayout(
  slices: readonly SampleSpan[],
  muteSpans: readonly SampleSpan[],
  sourceLengthSamples: number,
): PreviewLayout {
  const kept: SampleSpan[] = [];
  const starts: number[] = [];
  let total = 0;
  for (const slice of slices) {
    const startSample = Math.max(0, Math.min(sourceLengthSamples, Math.floor(slice.startSample)));
    const endSample = Math.max(startSample, Math.min(sourceLengthSamples, Math.floor(slice.endSample)));
    if (endSample <= startSample) continue;
    starts.push(total);
    kept.push({ startSample, endSample });
    total += endSample - startSample;
  }
  const mutes = muteSpans
    .map((m) => ({
      startSample: Math.max(0, Math.floor(m.startSample)),
      endSample: Math.min(sourceLengthSamples, Math.floor(m.endSample)),
    }))
    .filter((m) => m.endSample > m.startSample)
    .sort((a, b) => a.startSample - b.startSample);
  return { slices: kept, muteSpans: mutes, starts, totalSamples: total };
}

function findSlice(starts: readonly number[], outputSample: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= outputSample) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 输出位置 → 源样点位置（越界返回 null）。 */
export function sourceSampleAt(layout: PreviewLayout, outputSample: number): number | null {
  if (layout.slices.length === 0 || outputSample < 0 || outputSample >= layout.totalSamples) return null;
  const index = findSlice(layout.starts, outputSample);
  return layout.slices[index].startSample + (outputSample - layout.starts[index]);
}

/**
 * 把输出中的 [outputStart, outputStart + length) 填成 [-1, 1] 的浮点样点。
 * 只分配这一小块的缓冲；传入 `out` 可复用上一个块的缓冲。
 * 静音区间内的样点写 0（与导出规则一致），长度不变。
 */
export function fillPreviewChunk(
  layout: PreviewLayout,
  sourceSamples: Int16Array,
  outputStart: number,
  length: number,
  out?: Float32Array,
): Float32Array {
  const data = out && out.length >= length ? out.subarray(0, length) : new Float32Array(length);
  if (length <= 0) return data;
  if (outputStart < 0 || outputStart >= layout.totalSamples) {
    data.fill(0);
    return data;
  }
  const endOutput = Math.min(layout.totalSamples, outputStart + length);
  let sliceIndex = findSlice(layout.starts, outputStart);
  let muteIndex = 0;
  // 跳到输出起点所在的静音区间。
  let sourceSample = layout.slices[sliceIndex].startSample + (outputStart - layout.starts[sliceIndex]);
  while (muteIndex < layout.muteSpans.length && layout.muteSpans[muteIndex].endSample <= sourceSample) {
    muteIndex++;
  }
  let i = 0;
  for (let outputSample = outputStart; outputSample < endOutput; outputSample++, i++) {
    while (sliceIndex + 1 < layout.slices.length && outputSample >= layout.starts[sliceIndex + 1]) {
      sliceIndex++;
      muteIndex = 0;
      sourceSample = layout.slices[sliceIndex].startSample;
    }
    while (muteIndex < layout.muteSpans.length && layout.muteSpans[muteIndex].endSample <= sourceSample) {
      muteIndex++;
    }
    const muted = muteIndex < layout.muteSpans.length && layout.muteSpans[muteIndex].startSample <= sourceSample;
    data[i] = muted ? 0 : sourceSamples[sourceSample] / 32768;
    sourceSample++;
  }
  if (i < length) data.fill(0, i);
  return data;
}

/**
 * 分块调度播放。`play()` 成功返回后即开始按块排期；`stop()` 可随时中断。
 * 播放位置通过 `onPosition` 回调（输出样点 + 对应源样点）。
 */
export class PreviewEngine {
  private readonly opts: PreviewEngineOptions;
  private readonly chunkSamples: number;
  private readonly lookaheadChunks: number;
  private ctx: PreviewAudioContext | null = null;
  private layout: PreviewLayout | null = null;
  private nodes = new Set<PreviewSourceNode>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private playing = false;
  private playStartTime = 0;
  private startOutput = 0;
  private scheduledUntil = 0;
  private chunkBuffer: Float32Array | null = null;

  constructor(options: PreviewEngineOptions) {
    this.opts = options;
    this.chunkSamples = Math.max(
      1,
      Math.floor((options.chunkSeconds ?? 4) * options.sampleRate),
    );
    this.lookaheadChunks = Math.max(1, options.lookaheadChunks ?? 3);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get layoutTotalSamples(): number {
    return this.layout?.totalSamples ?? 0;
  }

  /**
   * 静音区间可按剪稿实时更新：当前块已在播时立即生效，未排期的部分用新表。
   * 改稿时无需停播。
   */
  setMuteSpans(muteSpans: readonly SampleSpan[]): void {
    if (!this.layout) return;
    const mutes = muteSpans
      .map((m) => ({
        startSample: Math.max(0, Math.floor(m.startSample)),
        endSample: Math.min(this.opts.sourceSamples.length, Math.floor(m.endSample)),
      }))
      .filter((m) => m.endSample > m.startSample)
      .sort((a, b) => a.startSample - b.startSample);
    this.layout = { ...this.layout, muteSpans: mutes };
  }

  /**
   * 从 `startOutputSample` 开始试听。slices 为输出顺序的源样点区间，
   * muteSpans 为源样点静音区间（可传空数组）。
   */
  async play(slices: readonly SampleSpan[], muteSpans: readonly SampleSpan[], startOutputSample = 0): Promise<void> {
    this.stop();
    const layout = buildPreviewLayout(slices, muteSpans, this.opts.sourceSamples.length);
    if (layout.totalSamples === 0) throw new Error('没有可试听的音频。');
    const createContext = this.opts.createContext ?? defaultContextFactory;
    const ctx = createContext();
    this.ctx = ctx;
    this.layout = layout;
    if (ctx.state === 'suspended' && ctx.resume) await ctx.resume();
    const start = Math.min(layout.totalSamples - 1, Math.max(0, Math.floor(startOutputSample)));
    this.startOutput = start;
    this.scheduledUntil = start;
    this.playStartTime = ctx.currentTime + 0.08;
    this.playing = true;
    this.tick();
    this.timer = setInterval(() => this.tick(), 200);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const node of this.nodes) {
      try {
        // 提前停掉已排期但还没播完的块，避免停止后还有残响。
        node.stop();
      } catch {
        /* 已结束的节点再次 stop 可能抛错 */
      }
      node.onended = null;
    }
    this.nodes.clear();
    const ctx = this.ctx;
    this.ctx = null;
    this.layout = null;
    this.playing = false;
    this.chunkBuffer = null;
    if (ctx?.close) {
      try {
        void ctx.close().catch(() => {});
      } catch {
        /* 忽略关闭异常 */
      }
    }
  }

  /** 供测试手动推进调度（正常运行时由 200ms 定时器调用）。 */
  tick(): void {
    if (!this.playing || !this.ctx || !this.layout) return;
    const ctx = this.ctx;
    const layout = this.layout;
    const rate = this.opts.sampleRate;
    try {
      const elapsed = Math.max(0, ctx.currentTime - this.playStartTime);
      const nowOutput = this.startOutput + elapsed * rate;
      const horizon = this.chunkSamples * this.lookaheadChunks;
      while (this.scheduledUntil < layout.totalSamples && this.scheduledUntil < nowOutput + horizon) {
        const count = Math.min(this.chunkSamples, layout.totalSamples - this.scheduledUntil);
        this.scheduleChunk(this.scheduledUntil, count);
        this.scheduledUntil += count;
      }
      const finished = this.scheduledUntil >= layout.totalSamples
        && ctx.currentTime >= this.playStartTime + (layout.totalSamples - this.startOutput) / rate;
      if (finished) {
        this.finish();
        return;
      }
      this.opts.onPosition?.({
        outputSample: Math.min(layout.totalSamples, Math.floor(nowOutput)),
        sourceSample: sourceSampleAt(layout, Math.floor(nowOutput)),
        totalSamples: layout.totalSamples,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.stop();
      this.opts.onError?.(message);
    }
  }

  private scheduleChunk(outputStart: number, count: number): void {
    const ctx = this.ctx;
    const layout = this.layout;
    if (!ctx || !layout) return;
    if (!this.chunkBuffer || this.chunkBuffer.length < count) this.chunkBuffer = new Float32Array(this.chunkSamples);
    const data = fillPreviewChunk(layout, this.opts.sourceSamples, outputStart, count, this.chunkBuffer);
    const buffer = ctx.createBuffer(1, count, this.opts.sampleRate);
    if (buffer.copyToChannel) buffer.copyToChannel(data, 0);
    else buffer.getChannelData(0).set(data);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    const when = this.playStartTime + (outputStart - this.startOutput) / this.opts.sampleRate;
    node.onended = () => {
      this.nodes.delete(node);
    };
    this.nodes.add(node);
    node.start(Math.max(when, ctx.currentTime), 0, count / this.opts.sampleRate);
  }
  private finish(): void {
    this.stop();
    this.opts.onEnded?.();
  }
}
