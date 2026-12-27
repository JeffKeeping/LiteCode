import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseAnyDocumentOrMedia } from './document-parser.js';

const execFileAsync = promisify(execFile);

export interface VideoIngestFrame {
  timestampSec: number;
  timestampLabel: string;
  mimeType: 'image/jpeg';
  base64: string;
  width?: number;
  height?: number;
}

export interface VideoTranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface VideoIngestionResult {
  ok: boolean;
  engine: 'ffmpeg' | 'electron-offscreen' | 'metadata-only';
  durationSec: number;
  width?: number;
  height?: number;
  hasAudio: boolean;
  frames: VideoIngestFrame[];
  transcript: VideoTranscriptSegment[];
  transcriptText?: string;
  error?: string;
}

export interface OffscreenVideoDecodeRequest {
  videoUrl: string;
  filePath: string;
  maxFrames?: number;
}

export type OffscreenVideoDecoder = (
  req: OffscreenVideoDecodeRequest
) => Promise<VideoIngestionResult>;

export interface VideoAsrEndpointConfig {
  baseUrl: string;
  apiKey: string;
  model?: string;
}

/**
 * Formats seconds into compact tabular timestamp label (e.g. "00:02.4" or "01:05.2").
 */
export function formatVideoTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const wholeSecs = Math.floor(secs);
  const tenths = Math.floor((secs - wholeSecs) * 10);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${pad2(hrs)}:${pad2(mins)}:${pad2(wholeSecs)}.${tenths}`;
  }
  return `${pad2(mins)}:${pad2(wholeSecs)}.${tenths}`;
}

/**
 * Adaptive temporal frame schedule matching Round-11 Item 2:
 * - Short videos (<= 10s): dense 1-2fps sampling (4-16 frames) to capture fine motion.
 * - Longer videos (> 10s): logarithmic adaptive sampling clamped cleanly to 8-24 keyframes.
 */
export function computeAdaptiveFrameTimestamps(durationSec: number, maxFrames = 24): number[] {
  const cap = Math.max(4, Math.min(24, maxFrames));
  if (!Number.isFinite(durationSec) || durationSec <= 0.4) {
    return [0];
  }

  let count: number;
  if (durationSec <= 10) {
    const fps = durationSec <= 4 ? 2 : 1.5;
    count = Math.min(Math.min(16, cap), Math.max(4, Math.round(durationSec * fps)));
  } else {
    count = Math.min(cap, Math.max(8, Math.round(8 + Math.log2(durationSec / 10) * 5)));
  }

  const startMargin = Math.min(0.15, durationSec * 0.03);
  const endMargin = Math.min(0.2, durationSec * 0.04);
  const span = Math.max(0.05, durationSec - startMargin - endMargin);

  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const ratio = count === 1 ? 0 : i / (count - 1);
    const t = Number((startMargin + span * ratio).toFixed(2));
    if (out.length === 0 || Math.abs(t - out[out.length - 1]!) >= 0.05) {
      out.push(t);
    }
  }
  return out;
}

function fileExistsSafe(p: string): boolean {
  try {
    return fs.lstatSync(p).isFile() || fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * Multi-strategy silent discovery for local ffmpeg & ffprobe binaries.
 */
export function discoverFfmpegBinaries(): { ffmpeg: string | null; ffprobe: string | null } {
  const isWin = process.platform === 'win32';
  const ffmpegExe = isWin ? 'ffmpeg.exe' : 'ffmpeg';
  const ffprobeExe = isWin ? 'ffprobe.exe' : 'ffprobe';

  const candidates: string[] = [];
  if (process.env.LITE_AGENT_FFMPEG_PATH) {
    candidates.push(process.env.LITE_AGENT_FFMPEG_PATH);
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', ffmpegExe));
  }
  if (isWin) {
    const home = os.homedir();
    candidates.push(
      path.join(home, 'scoop', 'shims', 'ffmpeg.exe'),
      path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe'
    );
  } else {
    candidates.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg');
  }

  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir.trim()) {
      candidates.push(path.join(dir.trim(), ffmpegExe));
    }
  }

  let ffmpeg: string | null = null;
  for (const c of candidates) {
    if (fileExistsSafe(c)) {
      ffmpeg = c;
      break;
    }
  }

  let ffprobe: string | null = null;
  if (ffmpeg) {
    const sibling = path.join(path.dirname(ffmpeg), ffprobeExe);
    if (fileExistsSafe(sibling)) {
      ffprobe = sibling;
    }
  }
  if (!ffprobe) {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      const candidate = path.join(dir.trim(), ffprobeExe);
      if (dir.trim() && fileExistsSafe(candidate)) {
        ffprobe = candidate;
        break;
      }
    }
  }

  return { ffmpeg, ffprobe };
}

async function probeVideoWithFfprobe(
  ffprobe: string,
  filePath: string
): Promise<{ durationSec: number; width?: number; height?: number; hasAudio: boolean }> {
  const { stdout } = await execFileAsync(
    ffprobe,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 10_000, windowsHide: true }
  );
  const parsed = JSON.parse(stdout || '{}') as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string }>;
  };
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');
  const dur = Number(parsed.format?.duration ?? vStream?.duration ?? 0);
  return {
    durationSec: Number.isFinite(dur) ? dur : 0,
    width: typeof vStream?.width === 'number' ? vStream.width : undefined,
    height: typeof vStream?.height === 'number' ? vStream.height : undefined,
    hasAudio: Boolean(aStream),
  };
}

async function transcribeWavViaOpenAiCompat(
  wavPath: string,
  asr: VideoAsrEndpointConfig
): Promise<VideoTranscriptSegment[]> {
  const buf = fs.readFileSync(wavPath);
  if (buf.byteLength < 1024 || buf.byteLength > 24 * 1024 * 1024) return [];

  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', asr.model || 'whisper-1');
  form.append('response_format', 'verbose_json');

  const url = `${asr.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${asr.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    text?: string;
    segments?: Array<{ start?: number; end?: number; text?: string }>;
  };

  if (Array.isArray(data.segments) && data.segments.length > 0) {
    return data.segments
      .map((s) => ({
        startSec: Number(s.start ?? 0),
        endSec: Number(s.end ?? s.start ?? 0),
        text: String(s.text ?? '').trim(),
      }))
      .filter((s) => s.text.length > 0);
  }
  if (typeof data.text === 'string' && data.text.trim()) {
    return [{ startSec: 0, endSec: 0, text: data.text.trim() }];
  }
  return [];
}

async function ingestVideoWithFfmpeg(params: {
  ffmpeg: string;
  ffprobe: string | null;
  filePath: string;
  maxFrames?: number;
  asr?: VideoAsrEndpointConfig | null;
}): Promise<VideoIngestionResult> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-agent-vid-'));
  try {
    let durationSec = 0;
    let width: number | undefined;
    let height: number | undefined;
    let hasAudio = false;

    if (params.ffprobe) {
      try {
        const probed = await probeVideoWithFfprobe(params.ffprobe, params.filePath);
        durationSec = probed.durationSec;
        width = probed.width;
        height = probed.height;
        hasAudio = probed.hasAudio;
      } catch {
        // fall through to mp4 parser fallback
      }
    }
    if (!durationSec) {
      const parsed = parseAnyDocumentOrMedia(params.filePath);
      durationSec = parsed.durationSec ?? 0;
    }

    const timestamps = computeAdaptiveFrameTimestamps(durationSec || 5, params.maxFrames ?? 20);
    const frames: VideoIngestFrame[] = [];

    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i]!;
      const label = formatVideoTimestamp(ts);
      const outPath = path.join(tmpDir, `frame_${String(i).padStart(3, '0')}.jpg`);
      const escapedLabel = label.replace(/:/g, '\\:');

      // Prefer timestamp overlay via drawtext; gracefully fall back to clean scale if fontconfig is absent
      const vfWithStamp = `scale='min(768,iw)':-2,drawtext=text='${escapedLabel}':x=w-tw-10:y=h-th-10:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4`;
      const vfPlain = `scale='min(768,iw)':-2`;

      let extracted = false;
      try {
        await execFileAsync(
          params.ffmpeg,
          ['-y', '-ss', String(ts), '-i', params.filePath, '-frames:v', '1', '-q:v', '5', '-vf', vfWithStamp, outPath],
          { timeout: 10_000, windowsHide: true }
        );
        extracted = fs.existsSync(outPath) && fs.statSync(outPath).size > 256;
      } catch {
        extracted = false;
      }
      if (!extracted) {
        try {
          await execFileAsync(
            params.ffmpeg,
            ['-y', '-ss', String(ts), '-i', params.filePath, '-frames:v', '1', '-q:v', '5', '-vf', vfPlain, outPath],
            { timeout: 10_000, windowsHide: true }
          );
          extracted = fs.existsSync(outPath) && fs.statSync(outPath).size > 256;
        } catch {
          extracted = false;
        }
      }

      if (extracted) {
        const jpegBuf = fs.readFileSync(outPath);
        frames.push({
          timestampSec: ts,
          timestampLabel: label,
          mimeType: 'image/jpeg',
          base64: jpegBuf.toString('base64'),
          width,
          height,
        });
      }
    }

    // Silent audio track extraction + ASR when audio exists & ASR endpoint is configured
    let transcript: VideoTranscriptSegment[] = [];
    if (hasAudio && params.asr) {
      const wavPath = path.join(tmpDir, 'audio.wav');
      try {
        await execFileAsync(
          params.ffmpeg,
          ['-y', '-i', params.filePath, '-vn', '-t', '180', '-ac', '1', '-ar', '16000', '-f', 'wav', wavPath],
          { timeout: 15_000, windowsHide: true }
        );
        if (fs.existsSync(wavPath)) {
          transcript = await transcribeWavViaOpenAiCompat(wavPath, params.asr);
        }
      } catch {
        // non-fatal ASR skip
      }
    }

    const transcriptText =
      transcript.length > 0
        ? transcript
            .map((s) => `[${formatVideoTimestamp(s.startSec)} - ${formatVideoTimestamp(s.endSec)}] ${s.text}`)
            .join('\n')
        : undefined;

    return {
      ok: frames.length > 0,
      engine: 'ffmpeg',
      durationSec,
      width,
      height,
      hasAudio,
      frames,
      transcript,
      transcriptText,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/**
 * Dual-Engine Silent Client-Side Video Ingestion (Track 2):
 * 1) Uses local ffmpeg/ffprobe pipeline when available (supports all codecs + audio track + ASR).
 * 2) Seamlessly falls back to built-in Electron hidden offscreen HTML5 <video>+<canvas> decoder
 *    with burned-in corner timestamp watermarks — zero external install required!
 * Never invokes run_shell or emits any terminal logs into the conversation stream.
 */
export async function ingestVideoSilently(params: {
  filePath: string;
  videoUrl?: string;
  maxFrames?: number;
  offscreenDecoder?: OffscreenVideoDecoder;
  asr?: VideoAsrEndpointConfig | null;
}): Promise<VideoIngestionResult> {
  const { ffmpeg, ffprobe } = discoverFfmpegBinaries();
  if (ffmpeg) {
    try {
      const res = await ingestVideoWithFfmpeg({
        ffmpeg,
        ffprobe,
        filePath: params.filePath,
        maxFrames: params.maxFrames,
        asr: params.asr,
      });
      if (res.ok && res.frames.length > 0) {
        return res;
      }
    } catch {
      // Fall through cleanly to built-in Electron offscreen decoder
    }
  }

  if (params.offscreenDecoder && params.videoUrl) {
    try {
      const res = await params.offscreenDecoder({
        videoUrl: params.videoUrl,
        filePath: params.filePath,
        maxFrames: params.maxFrames ?? 20,
      });
      if (res.ok && res.frames.length > 0) {
        return res;
      }
    } catch {
      // Fall through to metadata-only
    }
  }

  const parsed = parseAnyDocumentOrMedia(params.filePath);
  return {
    ok: false,
    engine: 'metadata-only',
    durationSec: parsed.durationSec ?? 0,
    hasAudio: false,
    frames: [],
    transcript: [],
    error: 'No frame decoder available in headless environment',
  };
}
