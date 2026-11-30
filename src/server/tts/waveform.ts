export const PCM_SAMPLE_RATE = 24_000;
const SAMPLE_BYTES = 2;
export const WAVEFORM_BARS = 48;

/** Walk RIFF chunks (including word padding); trailing chunks such as C2PA are not PCM. */
export function extractRiffPcm(wav: Buffer): Buffer {
  const end = wav.length >= 12 ? wav.readUInt32LE(4) + 8 : 0;
  if (end < 12 || end > wav.length || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('无效的 WAV 容器');
  }
  let pcm: Buffer | undefined;
  let formatOk = false;
  for (let offset = 12; offset + 8 <= end;) {
    const type = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > end) throw new Error('WAV 音频块不完整');
    if (type === 'fmt ' && size >= 16) {
      formatOk = wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === PCM_SAMPLE_RATE && wav.readUInt16LE(start + 14) === 16;
    }
    if (type === 'data') pcm ??= wav.subarray(start, start + size);
    offset = start + size + (size & 1);
  }
  if (!formatOk || !pcm?.length || pcm.length % SAMPLE_BYTES) throw new Error('WAV 不含 24 kHz 单声道 16 位 PCM');
  return pcm;
}

export function analyzePcm24k(pcm: Buffer): { durationMs: number; waveform: number[] } {
  const samples = Math.floor(pcm.length / SAMPLE_BYTES);
  const rms = Array.from({ length: WAVEFORM_BARS }, (_, index) => {
    const start = Math.floor(index * samples / WAVEFORM_BARS);
    const end = Math.floor((index + 1) * samples / WAVEFORM_BARS);
    let squares = 0;
    for (let sample = start; sample < end; sample++) {
      const value = pcm.readInt16LE(sample * SAMPLE_BYTES);
      squares += value * value;
    }
    return end === start ? 0 : Math.sqrt(squares / (end - start));
  });
  const peak = Math.max(...rms);
  return {
    durationMs: Math.round(samples * 1000 / PCM_SAMPLE_RATE),
    waveform: rms.map((value) => peak ? Math.round(value * 100 / peak) : 0),
  };
}

/** RFC 7845: granules count 48 kHz samples regardless of the encoder input sample rate. */
export function opusDurationMs(ogg: Buffer): number | null {
  let serial: number | undefined;
  let preSkip = 0;
  let lastGranule: bigint | undefined;
  for (let offset = 0; offset + 27 <= ogg.length;) {
    if (ogg.toString('ascii', offset, offset + 4) !== 'OggS' || ogg[offset + 4] !== 0) return null;
    const flags = ogg[offset + 5]!;
    const pageSerial = ogg.readUInt32LE(offset + 14);
    const segmentCount = ogg[offset + 26]!;
    const payloadOffset = offset + 27 + segmentCount;
    if (payloadOffset > ogg.length) return null;
    let end = payloadOffset;
    for (let i = offset + 27; i < payloadOffset; i++) end += ogg[i]!;
    if (end > ogg.length) return null;
    if (serial === undefined && (flags & 2) && segmentCount > 0 && ogg[offset + 27]! >= 19 &&
        ogg.toString('ascii', payloadOffset, payloadOffset + 8) === 'OpusHead') {
      serial = pageSerial;
      preSkip = ogg.readUInt16LE(payloadOffset + 10);
    }
    if (serial === pageSerial) {
      const granule = ogg.readBigInt64LE(offset + 6);
      if (granule >= 0n) lastGranule = granule;
      if (flags & 4) break;
    }
    offset = end;
  }
  return lastGranule !== undefined && lastGranule >= preSkip
    ? Number(lastGranule - BigInt(preSkip)) / 48
    : null;
}
