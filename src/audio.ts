import { WavFormatError, readWavSamples, scanWav } from './wav';

/**
 * 源录音载入入口。把 File 读成 ArrayBuffer 后交给纯函数解析；
 * 试听直接使用解析出的样点，不再依赖原文件 blob（原文件的 data 块长度
 * 可能不可信，浏览器解码结果会与编辑器不一致）。
 */
export interface LoadedSource {
  fileName: string;
  fileSize: number;
  sampleRate: number;
  samples: Int16Array;
  durationMs: number;
  /** data 块数量（已知长度的块按文件顺序拼接） */
  dataChunkCount: number;
  /** 声明 0 / 0xFFFFFFFF、按文件末尾读取的块数 */
  streamedDataChunkCount: number;
  /** 因块内不足 2 字节而未计入样点的字节数 */
  ignoredPartialBytes: number;
}

export class SourceLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceLoadError';
  }
}

/** 命令行/测试可用的内存载入（不做浏览器解码，仅按 WAV 约束解析）。 */
export function loadSourceFromBytes(
  buffer: ArrayBuffer,
  fileName = '录音.wav',
): Omit<LoadedSource, 'audioUrl'> {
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
    fileName,
    fileSize: buffer.byteLength,
    sampleRate: layout.sampleRate,
    samples,
    durationMs: layout.durationMs,
    dataChunkCount: layout.dataChunks.length,
    streamedDataChunkCount: layout.dataChunks.filter((c) => c.toEndOfFile).length,
    ignoredPartialBytes: layout.dataChunks.reduce((n, c) => n + (c.byteLength % 2), 0) + layout.trailingBytes,
  };
}

export async function loadSourceFile(file: File): Promise<LoadedSource> {
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new SourceLoadError('读取文件失败，请重试。');
  }
  try {
    return loadSourceFromBytes(buffer, file.name);
  } catch (error) {
    if (error instanceof WavFormatError) throw new SourceLoadError(error.message);
    throw error;
  }
}