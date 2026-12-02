/**
 * WAV 解析 / 编码（纯函数，不依赖浏览器 API，便于测试）。
 *
 * 载入约束：单声道、PCM16（16-bit little-endian）、44.1 kHz 或 48 kHz、时长 ≤ 1 小时。
 * 其他格式一律拒绝并给出可读原因。
 */

export const SUPPORTED_SAMPLE_RATES = [44100, 48000] as const;
export const MAX_DURATION_SECONDS = 3600;
/** 1 小时 × 48 kHz 上限对应的样点数 */
export const MAX_SAMPLES = MAX_DURATION_SECONDS * 48000;

export class WavFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WavFormatError';
  }
}

export interface ParsedWav {
  sampleRate: number;
  /** 单声道 PCM16 样点 */
  samples: Int16Array;
  durationMs: number;
}

function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

interface FormatChunk {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
}

/** 一个 data 块在文件中的可读区间（不含块头）。 */
export interface WavDataChunk {
  /** 块体在文件中的起始字节 */
  bodyOffset: number;
  /** 实际可读的块体字节数；流式长度块按文件末尾截取 */
  byteLength: number;
  /** 声明长度为 0 或 0xFFFFFFFF：从块体一直读到文件末尾 */
  toEndOfFile: boolean;
  /** 头部声明的长度 */
  declaredSize: number;
}

/** 只扫描 WAV 块结构、不复制音频数据的解析结果。 */
export interface WavLayout {
  sampleRate: number;
  sampleCount: number;
  durationMs: number;
  dataChunks: WavDataChunk[];
  /** data 块之后无法再解析的残余字节（块头不完整或填充） */
  trailingBytes: number;
}

const STREAMING_SIZE = 0xffffffff;

/**
 * 扫描 RIFF/WAVE 块结构并校验载入约束，不做样点复制。
 *
 * data 块规则：
 *  - 多个已知长度的 data 块按文件顺序拼接，块与块之间的元数据/填充一律跳过；
 *  - 声明长度为 0 或 0xFFFFFFFF 时视为流式长度，从块体读到文件末尾；
 *  - 每个块内只取完整样点（偶数个字节），奇数字节不跨块拼接。
 */
export function scanWav(buffer: ArrayBuffer): WavLayout {
  if (buffer.byteLength < 12) {
    throw new WavFormatError('文件太小，不是有效的 WAV。');
  }
  const view = new DataView(buffer);
  if (fourCC(view, 0) !== 'RIFF' || fourCC(view, 8) !== 'WAVE') {
    throw new WavFormatError('不是 WAV（缺少 RIFF/WAVE 头）。');
  }

  let fmt: FormatChunk | null = null;
  const dataChunks: WavDataChunk[] = [];
  let offset = 12;
  // RIFF 头声明的大小可能同样不可靠（流式写入），一律以实际文件长度为准。
  while (offset + 8 <= buffer.byteLength) {
    const id = fourCC(view, offset);
    const size = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;
    const available = buffer.byteLength - bodyOffset;

    if (id === 'fmt ') {
      if (size < 16) throw new WavFormatError('fmt 块长度异常。');
      if (bodyOffset + 16 > buffer.byteLength) throw new WavFormatError('fmt 块不完整，文件可能被截断。');
      fmt = {
        audioFormat: view.getUint16(bodyOffset, true),
        channels: view.getUint16(bodyOffset + 2, true),
        sampleRate: view.getUint32(bodyOffset + 4, true),
        bitsPerSample: view.getUint16(bodyOffset + 14, true),
      };
    } else if (id === 'data') {
      const toEndOfFile = size === 0 || size === STREAMING_SIZE;
      // 长度不可信时读到文件末尾；已知长度但文件提前结束时，只读到实际末尾。
      const bodyLength = toEndOfFile ? available : Math.min(size, available);
      dataChunks.push({
        bodyOffset,
        byteLength: Math.max(0, bodyLength),
        toEndOfFile,
        declaredSize: size,
      });
      if (toEndOfFile) {
        offset = buffer.byteLength;
        break;
      }
    } else if (size === STREAMING_SIZE) {
      // 非 data 块不可能合法地声明 0xFFFFFFFF；此处已不是可信的块结构，
      // 继续按声明长度跳过会把 after-data 元数据误当成块头，直接停在这里。
      offset = buffer.byteLength;
      break;
    }
    // 已知长度的块按声明长度跳过（含块间元数据与奇数长度的填充字节）。
    offset = bodyOffset + size + (size % 2);
  }

  if (!fmt) throw new WavFormatError('缺少 fmt 块。');
  if (dataChunks.length === 0) throw new WavFormatError('缺少 data 块。');
  if (fmt.audioFormat !== 1) {
    if (fmt.audioFormat === 0xfffe) throw new WavFormatError('暂不支持 WAVE_FORMAT_EXTENSIBLE，请导出为普通 PCM16。');
    throw new WavFormatError(`仅支持未压缩 PCM，当前编码格式号为 ${fmt.audioFormat}。`);
  }
  if (fmt.channels !== 1) throw new WavFormatError(`仅支持单声道，当前为 ${fmt.channels} 声道。`);
  if (fmt.bitsPerSample !== 16) {
    throw new WavFormatError(`仅支持 16-bit PCM（PCM16），当前为 ${fmt.bitsPerSample}-bit。`);
  }
  if (!(SUPPORTED_SAMPLE_RATES as readonly number[]).includes(fmt.sampleRate)) {
    throw new WavFormatError(
      `仅支持 44.1 kHz 或 48 kHz，当前为 ${fmt.sampleRate} Hz。`,
    );
  }

  // 每个 data 块分别向下取整为完整样点，绝不把上一块的半截字节与下一块拼起来。
  const sampleCount = dataChunks.reduce((n, c) => n + Math.floor(c.byteLength / 2), 0);
  if (sampleCount === 0) {
    const zeroLengthToEnd = dataChunks.some((c) => c.toEndOfFile && c.byteLength === 0);
    throw new WavFormatError(
      zeroLengthToEnd
        ? '末尾 data 块长度为 0（或 0xFFFFFFFF），但其后没有可读的音频数据；没有完整样点，无法载入。'
        : 'data 块中没有完整样点（不足 2 字节或文件被截断），无法载入。',
    );
  }
  if (sampleCount > MAX_SAMPLES) {
    throw new WavFormatError('录音超过 1 小时上限。');
  }
  const durationSeconds = sampleCount / fmt.sampleRate;
  if (durationSeconds > MAX_DURATION_SECONDS + 1 / fmt.sampleRate) {
    throw new WavFormatError('录音超过 1 小时上限。');
  }

  return {
    sampleRate: fmt.sampleRate,
    sampleCount,
    durationMs: durationSeconds * 1000,
    dataChunks,
    trailingBytes: buffer.byteLength > offset ? buffer.byteLength - offset : 0,
  };
}

/** 按扫描结果复制出连续的单声道 PCM16 样点。 */
export function readWavSamples(buffer: ArrayBuffer, layout: WavLayout): Int16Array {
  const samples = new Int16Array(layout.sampleCount);
  const hostIsLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  const view = new DataView(buffer);
  let out = 0;
  for (const chunk of layout.dataChunks) {
    const count = Math.floor(chunk.byteLength / 2);
    if (count === 0) continue;
    let aligned = false;
    if (hostIsLittleEndian && chunk.bodyOffset % 2 === 0) {
      try {
        // 小端且对齐时直接按 16 位视图复制（不额外分配字节缓冲）。
        samples.set(new Int16Array(buffer, chunk.bodyOffset, count), out);
        aligned = true;
      } catch {
        aligned = false;
      }
    }
    if (!aligned) {
      for (let i = 0; i < count; i++) samples[out + i] = view.getInt16(chunk.bodyOffset + i * 2, true);
    }
    out += count;
  }
  return samples;
}

/**
 * 解析 PCM WAV 文件。仅接受 16-bit / 单声道 / 44.1k 或 48k，
 * 且所有数据块中的样点都完整可读。
 */
export function parseWav(buffer: ArrayBuffer): ParsedWav {
  const layout = scanWav(buffer);
  let samples: Int16Array;
  try {
    samples = readWavSamples(buffer, layout);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new WavFormatError('无法为这段录音分配样点内存，请关闭其他页面后重试。');
    }
    throw error;
  }
  return {
    sampleRate: layout.sampleRate,
    samples,
    durationMs: layout.durationMs,
  };
}

/** 标准 44 字节 PCM16 单声道 WAV 头。 */
export function encodeWavHeader(sampleRate: number, dataBytes: number): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  return header;
}

/** 小端机器上可直接把 Int16Array 的内存当字节用。 */
const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** 把单声道 PCM16 样点编码为小端字节（供分块拼接）。 */
export function encodePcm16LE(samples: Int16Array): Uint8Array {
  if (HOST_IS_LITTLE_ENDIAN) {
    return new Uint8Array(samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength));
  }
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return bytes;
}

/** 把单声道 PCM16 样点编码为 44 字节标准头的 WAV。 */
export function encodeWavPCM16(samples: Int16Array, sampleRate: number): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  new Uint8Array(buffer, 0, 44).set(encodeWavHeader(sampleRate, dataBytes));
  new Uint8Array(buffer, 44).set(encodePcm16LE(samples));
  return buffer;
}

/** 毫秒 → 样点，向下取整（题目要求的换算规则）。 */
export function msToSamples(ms: number, sampleRate: number): number {
  return Math.floor((ms * sampleRate) / 1000);
}/** 样点 → 毫秒（仅用于展示）。 */
export function samplesToMs(samples: number, sampleRate: number): number {
  return (samples / sampleRate) * 1000;
}
