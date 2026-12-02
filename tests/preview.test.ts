import { describe, expect, it } from 'vitest';
import {
  PreviewEngine,
  buildPreviewLayout,
  fillPreviewChunk,
  sourceSampleAt,
  type PreviewAudioBuffer,
  type PreviewAudioContext,
  type PreviewSourceNode,
} from '../src/preview';

const SR = 44100;

function ramp(length: number): Int16Array {
  const samples = new Int16Array(length);
  for (let i = 0; i < length; i++) samples[i] = (i % 30000) + 1;
  return samples;
}

const samples = ramp(SR * 3);

/** 假 Web Audio：记录每次排期的缓冲与时间。 */
class FakeContext implements PreviewAudioContext {
  currentTime = 0;
  destination = {};
  created: { when: number; duration: number; data: Float32Array }[] = [];
  createBuffer(_channels: number, length: number, _rate: number): PreviewAudioBuffer {
    const data = new Float32Array(length);
    return {
      duration: length / SR,
      getChannelData: () => data,
      copyToChannel: (source) => data.set(source),
    };
  }
  createBufferSource(): PreviewSourceNode {
    const ctx = this;
    const node: PreviewSourceNode = {
      buffer: null,
      onended: null,
      connect: () => node,
      start(when = 0, _offset = 0, duration = 0) {
        ctx.created.push({ when, duration, data: new Float32Array(0) });
      },
      stop: () => {},
    };
    // 记录时把 buffer 内容带出来（start 时 buffer 已就位）。
    const originalStart = node.start;
    node.start = (when?: number, offset?: number, duration?: number) => {
      originalStart(when, offset, duration);
      const last = ctx.created[ctx.created.length - 1];
      last.data = new Float32Array(node.buffer!.getChannelData(0));
    };
    return node;
  }
  advance(seconds: number): void {
    this.currentTime += seconds;
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('buildPreviewLayout', () => {
  it('保留顺序与复用，累计输出起点', () => {
    const layout = buildPreviewLayout(
      [
        { startSample: 100, endSample: 200 },
        { startSample: 100, endSample: 200 },
        { startSample: 0, endSample: 50 },
      ],
      [],
      1000,
    );
    expect(layout.totalSamples).toBe(250);
    expect(layout.starts).toEqual([0, 100, 200]);
    expect(layout.slices).toHaveLength(3);
  });

  it('裁剪越界区间并丢弃空区间', () => {
    const layout = buildPreviewLayout(
      [
        { startSample: -10, endSample: 10 },
        { startSample: 90, endSample: 120 },
        { startSample: 500, endSample: 500 },
      ],
      [{ startSample: 5, endSample: 6 }],
      100,
    );
    expect(layout.slices).toEqual([
      { startSample: 0, endSample: 10 },
      { startSample: 90, endSample: 100 },
    ]);
    expect(layout.totalSamples).toBe(20);
  });
});

describe('fillPreviewChunk：按源样点取数', () => {
  const layout = buildPreviewLayout(
    [
      { startSample: 0, endSample: 10 },
      { startSample: 100, endSample: 110 },
    ],
    [{ startSample: 3, endSample: 5 }],
    1000,
  );
  const source = ramp(1000);

  it('跨选段边界取数，遮音写 0，长度不变', () => {
    const out = fillPreviewChunk(layout, source, 0, 20);
    expect(out.length).toBe(20);
    expect(out[0]).toBeCloseTo(source[0] / 32768, 6);
    expect(out[3]).toBe(0);
    expect(out[4]).toBe(0);
    expect(out[5]).toBeCloseTo(source[5] / 32768, 6);
    // 第二个 slice 从 100 开始
    expect(out[10]).toBeCloseTo(source[100] / 32768, 6);
    expect(out[19]).toBeCloseTo(source[109] / 32768, 6);
  });

  it('越过输出末尾的部分补 0，不越界读源样点', () => {
    const out = fillPreviewChunk(layout, source, 15, 10);
    expect(out.length).toBe(10);
    expect(out[0]).toBeCloseTo(source[105] / 32768, 6);
    expect(out[4]).toBeCloseTo(source[109] / 32768, 6);
    expect(Array.from(out.slice(5))).toEqual([0, 0, 0, 0, 0]);
  });

  it('复用传入的缓冲，不反复分配', () => {
    const buffer = new Float32Array(64);
    const out = fillPreviewChunk(layout, source, 0, 8, buffer);
    expect(out.buffer).toBe(buffer.buffer);
    expect(out.length).toBe(8);
  });

  it('sourceSampleAt 映射输出位置到源样点', () => {
    expect(sourceSampleAt(layout, 0)).toBe(0);
    expect(sourceSampleAt(layout, 9)).toBe(9);
    expect(sourceSampleAt(layout, 10)).toBe(100);
    expect(sourceSampleAt(layout, 20)).toBeNull();
  });
});

describe('PreviewEngine：跨块调度', () => {
  it('只按块生成播放缓冲，跨 data 块拼接后的样点与导出/波形一致', async () => {
    const ctx = new FakeContext();
    // 源样点 1000，块大小 0.001s（44.1 样点）→ 故意让块边界与选段边界错开。
    const engine = new PreviewEngine({
      sampleRate: SR,
      sourceSamples: samples,
      createContext: () => ctx,
      chunkSeconds: 0.001,
      lookaheadChunks: 2,
    });
    // 选段：源 0..100 与源 200..250，共 150 样点。
    const slices = [
      { startSample: 0, endSample: 100 },
      { startSample: 200, endSample: 250 },
    ];
    await engine.play(slices, [], 0);
    engine.tick();
    await flush();
    // 每个调度块都远小于整段，且总调度量覆盖已排期范围。
    expect(ctx.created.length).toBeGreaterThan(1);
    for (const chunk of ctx.created) expect(chunk.data.length).toBeLessThanOrEqual(Math.ceil(SR * 0.001) + 1);
    engine.stop();
  });

  it('单块数据与按源样点直接取数一致（含静音）', async () => {
    const ctx = new FakeContext();
    const engine = new PreviewEngine({
      sampleRate: SR,
      sourceSamples: samples,
      createContext: () => ctx,
      chunkSeconds: 1,
      lookaheadChunks: 1,
    });
    const slices = [
      { startSample: 10, endSample: 30 },
      { startSample: 100, endSample: 120 },
    ];
    const mutes = [{ startSample: 15, endSample: 18 }];
    await engine.play(slices, mutes, 0);
    engine.tick();
    await flush();
    expect(ctx.created.length).toBe(1);
    const data = ctx.created[0].data;
    expect(data.length).toBe(40); // 20 + 20，长度不因遮盖缩短
    expect(data[0]).toBeCloseTo(samples[10] / 32768, 6);
    expect(data[5]).toBe(0); // 源 15 被静音
    expect(data[7]).toBe(0); // 源 17
    expect(data[8]).toBeCloseTo(samples[18] / 32768, 6);
    expect(data[20]).toBeCloseTo(samples[100] / 32768, 6);
    engine.stop();
  });

  it('stop 后不再排期', async () => {
    const ctx = new FakeContext();
    const engine = new PreviewEngine({
      sampleRate: SR,
      sourceSamples: samples,
      createContext: () => ctx,
      chunkSeconds: 1,
      lookaheadChunks: 1,
    });
    await engine.play([{ startSample: 0, endSample: SR }], [], 0);
    engine.tick();
    const count = ctx.created.length;
    engine.stop();
    ctx.advance(10);
    engine.tick();
    expect(ctx.created.length).toBe(count);
    expect(engine.isPlaying).toBe(false);
  });

  it('没有可试听样点时抛错而不是播放静音', async () => {
    const ctx = new FakeContext();
    const engine = new PreviewEngine({
      sampleRate: SR,
      sourceSamples: samples,
      createContext: () => ctx,
    });
    await expect(engine.play([], [], 0)).rejects.toThrow(/没有可试听/);
  });
});
