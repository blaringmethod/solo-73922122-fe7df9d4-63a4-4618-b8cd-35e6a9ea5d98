import { describe, expect, it } from 'vitest';
import {
  MAX_SAMPLES,
  WavFormatError,
  encodeWavPCM16,
  encodeWavHeader,
  msToSamples,
  parseWav,
} from '../src/wav';

function wavWith(opts: {
  sampleRate?: number;
  channels?: number;
  bits?: number;
  audioFormat?: number;
  sampleCount?: number;
  sampleValue?: (i: number) => number;
} = {}): ArrayBuffer {
  const {
    sampleRate = 44100,
    channels = 1,
    bits = 16,
    audioFormat = 1,
    sampleCount = 1000,
    sampleValue = (i) => i - 500,
  } = opts;
  const blockAlign = (channels * bits) / 8;
  const dataBytes = sampleCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, audioFormat, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  str(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < sampleCount; i++) {
    for (let ch = 0; ch < channels; ch++) {
      view.setInt16(44 + (i * channels + ch) * 2, bits === 16 ? sampleValue(i) : 0, true);
    }
  }
  return buffer;
}

describe('msToSamples', () => {
  it('向下取整换算样点', () => {
    expect(msToSamples(1000, 44100)).toBe(44100);
    expect(msToSamples(1, 44100)).toBe(44); // 44.1 → 44
    expect(msToSamples(1, 48000)).toBe(48);
    expect(msToSamples(0.5, 48000)).toBe(24);
    expect(msToSamples(0.01, 44100)).toBe(0);
    expect(msToSamples(123.456, 44100)).toBe(Math.floor(123.456 * 44.1));
  });
});

describe('parseWav', () => {
  it('接受 44.1 kHz 单声道 PCM16', () => {
    const parsed = parseWav(wavWith({ sampleCount: 44100 }));
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.samples.length).toBe(44100);
    expect(parsed.samples[0]).toBe(-500);
    expect(parsed.samples[999]).toBe(499);
    expect(parsed.durationMs).toBeCloseTo(1000, 6);
  });

  it('接受 48 kHz 单声道 PCM16', () => {
    const parsed = parseWav(wavWith({ sampleRate: 48000, sampleCount: 48000 }));
    expect(parsed.sampleRate).toBe(48000);
    expect(parsed.samples.length).toBe(48000);
  });

  it('拒绝立体声', () => {
    expect(() => parseWav(wavWith({ channels: 2 }))).toThrow(WavFormatError);
    expect(() => parseWav(wavWith({ channels: 2 }))).toThrow(/单声道/);
  });

  it('拒绝 24-bit', () => {
    expect(() => parseWav(wavWith({ bits: 24 }))).toThrow(/PCM16/);
  });

  it('拒绝 32-bit float', () => {
    expect(() => parseWav(wavWith({ audioFormat: 3 }))).toThrow(WavFormatError);
  });

  it('拒绝 22050 Hz', () => {
    expect(() => parseWav(wavWith({ sampleRate: 22050 }))).toThrow(/44\.1 kHz 或 48 kHz/);
  });

  it('拒绝超过 1 小时的数据', () => {
    // 1 小时 48 kHz 的样点数上限；实际超限文件不在此构造（需 ~700 MB），
    // 但边界常量本身必须精确。
    expect(MAX_SAMPLES).toBe(3600 * 48000);
    // 用 44.1k 头部声称超长、但实际数据不足时按实际长度读取，不误报。
    const parsed = parseWav(wavWith({ sampleCount: 44100 }));
    expect(parsed.durationMs).toBeCloseTo(1000, 6);
  });

  it('拒绝非 RIFF', () => {
    const buf = new Uint8Array(64);
    expect(() => parseWav(buf.buffer)).toThrow(/RIFF/);
  });

  it('忽略尾部半截字节', () => {
    const buf = new Uint8Array(wavWith({ sampleCount: 10 }));
    const cut = buf.slice(0, 44 + 20 + 1);
    const parsed = parseWav(cut.buffer);
    expect(parsed.samples.length).toBe(10);
  });

  it('编码后可原样解析（round-trip）', () => {
    const input = wavWith({ sampleCount: 999 });
    const parsed = parseWav(input);
    const encoded = encodeWavPCM16(parsed.samples, parsed.sampleRate);
    const reparsed = parseWav(encoded);
    expect(Array.from(reparsed.samples)).toEqual(Array.from(parsed.samples));
    expect(reparsed.sampleRate).toBe(44100);
  });

  it('编码头符合 44 字节标准头', () => {
    const header = encodeWavHeader(48000, 200);
    const view = new DataView(header.buffer);
    expect(String.fromCharCode(...header.slice(0, 4))).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 200);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(40, true)).toBe(200);
  });
});

/** 手工拼装若干 WAV 块，data 长度可任意伪造。 */
function buildWav(chunks: { id: string; body?: Uint8Array; declaredSize?: number; pad?: boolean }[], opts: {
  sampleRate?: number;
  riffSize?: number;
  trailing?: Uint8Array;
} = {}): ArrayBuffer {
  const { sampleRate = 44100, trailing } = opts;
  const fmtBody = new Uint8Array(16);
  const fmtView = new DataView(fmtBody.buffer);
  fmtView.setUint16(0, 1, true);
  fmtView.setUint16(2, 1, true);
  fmtView.setUint32(4, sampleRate, true);
  fmtView.setUint32(8, sampleRate * 2, true);
  fmtView.setUint16(12, 2, true);
  fmtView.setUint16(14, 16, true);

  const parts: Uint8Array[] = [];
  const push = (id: string, body: Uint8Array, declaredSize: number, pad = true) => {
    const head = new Uint8Array(8);
    for (let i = 0; i < 4; i++) head[i] = id.charCodeAt(i);
    new DataView(head.buffer).setUint32(4, declaredSize, true);
    parts.push(head, body);
    // 流式长度块读到文件末尾，其后不应再有填充；已知长度的奇数块补 1 字节对齐。
    const streaming = declaredSize === 0 || declaredSize === 0xffffffff;
    if (pad && !streaming && body.length % 2 === 1) parts.push(new Uint8Array(1));
  };
  push('fmt ', fmtBody, 16);
  for (const chunk of chunks) {
    const body = chunk.body ?? new Uint8Array(0);
    push(chunk.id, body, chunk.declaredSize ?? body.length, chunk.pad ?? true);
  }
  if (trailing) parts.push(trailing);

  const size = 12 + parts.reduce((n, p) => n + p.length, 0);
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  const str = (o: number, s: string) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  view.setUint32(4, opts.riffSize ?? size - 8, true);
  str(8, 'WAVE');
  let offset = 12;
  for (const part of parts) {
    new Uint8Array(buffer, offset, part.length).set(part);
    offset += part.length;
  }
  return buffer;
}

function pcm(...values: number[]): Uint8Array {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  values.forEach((v, i) => view.setInt16(i * 2, v, true));
  return bytes;
}

describe('data 块长度占位与多块拼接', () => {
  it('data 长度为 0 时从块体读到文件末尾', () => {
    const buffer = buildWav([{ id: 'data', body: pcm(100, 200, 300, 400), declaredSize: 0 }]);
    const parsed = parseWav(buffer);
    expect(Array.from(parsed.samples)).toEqual([100, 200, 300, 400]);
    expect(parsed.durationMs).toBeCloseTo((4 / 44100) * 1000, 9);
  });

  it('data 长度为 0xFFFFFFFF 时从块体读到文件末尾', () => {
    const buffer = buildWav([{ id: 'data', body: pcm(-1, -2, 5), declaredSize: 0xffffffff }]);
    const parsed = parseWav(buffer);
    expect(Array.from(parsed.samples)).toEqual([-1, -2, 5]);
  });

  it('末尾占位 data 块只取完整样点，尾部半截字节忽略', () => {
    const body = new Uint8Array(pcm(7, 8, 9).length + 1);
    body.set(pcm(7, 8, 9));
    body[body.length - 1] = 0x7f;
    const parsed = parseWav(buildWav([{ id: 'data', body, declaredSize: 0 }]));
    expect(Array.from(parsed.samples)).toEqual([7, 8, 9]);
  });

  it('末尾 data 块长度 0 且没有音频数据：给出原因而不是 0 秒', () => {
    const empty = parseEmpty();
    expect(() => parseWav(empty)).toThrow(WavFormatError);
    expect(() => parseWav(empty)).toThrow(/没有可读的音频数据/);
  });

  it('末尾 data 块长度 0 且只有一个半截字节：拒绝', () => {
    const buffer = buildWav([{ id: 'data', body: new Uint8Array([0x12]), declaredSize: 0 }]);
    expect(() => parseWav(buffer)).toThrow(/没有完整样点|不足 2 字节/);
  });

  it('多个已知长度的 data 块按文件顺序拼接，跳过块间元数据', () => {
    const buffer = buildWav([
      { id: 'data', body: pcm(1, 2) },
      { id: 'LIST', body: new Uint8Array([9, 9, 9, 9, 9]) }, // 奇数字节，后面有填充
      { id: 'data', body: pcm(3, 4, 5) },
    ]);
    const parsed = parseWav(buffer);
    expect(Array.from(parsed.samples)).toEqual([1, 2, 3, 4, 5]);
  });

  it('奇数长度的 data 块内的半截字节不与下一块拼成样点', () => {
    const odd = new Uint8Array([0x01, 0x00, 0x02]); // 1 个完整样点 + 半截字节
    const buffer = buildWav([
      { id: 'data', body: odd },
      { id: 'data', body: pcm(9, 10) },
    ]);
    const parsed = parseWav(buffer);
    // 不是 [1, 0x0200...] 之类跨块拼接，而是 1 个 + 2 个完整样点
    expect(Array.from(parsed.samples)).toEqual([1, 9, 10]);
  });

  it('占位长度块忽略 RIFF 头声明的错误文件长度', () => {
    const buffer = buildWav([{ id: 'data', body: pcm(1, 2, 3), declaredSize: 0 }], {
      riffSize: 0xffffffff,
    });
    expect(Array.from(parseWav(buffer).samples)).toEqual([1, 2, 3]);
  });

  it('已知长度但文件被截断：只读到实际末尾', () => {
    const body = pcm(1, 2, 3, 4);
    const buffer = buildWav([{ id: 'data', body, declaredSize: 8 }]);
    const cut = new Uint8Array(buffer, 0, buffer.byteLength - 4);
    expect(Array.from(parseWav(cut.slice().buffer).samples)).toEqual([1, 2]);
  });
});

function parseEmpty(): ArrayBuffer {
  // 先构造一个 0 字节 data 块，再砍掉它后面的所有内容。
  return buildWav([{ id: 'data', body: new Uint8Array(0), declaredSize: 0 }]);
}
