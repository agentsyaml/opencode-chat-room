import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ensureToken } from "./feishu-send.ts";
import type { FeishuConfig, TokenState } from "./feishu-send.ts";

const ASR_PATH = "/open-apis/speech_to_text/v1/speech/file_recognize";
const MAX_PCM_BYTES = 16_000 * 2 * 60;

export interface AsrOptions {
  ffmpeg: string;
  engine: string;
}

/** Opus → 16 kHz mono PCM. Feishu's recognizer accepts PCM only. */
export function pcmFromOpus(ffmpeg: string, file: string, timeoutMs = 30_000): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", file, "-f", "s16le", "-ar", "16000", "-ac", "1", "pipe:1"]);
    const chunks: Uint8Array[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) return reject(error);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      resolve(bytes);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`ffmpeg timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PCM_BYTES) {
        child.kill("SIGKILL");
        finish(new Error("audio exceeds 60 seconds"));
        return;
      }
      chunks.push(new Uint8Array(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const message = chunk.toString().trim();
      if (!message) return;
      child.kill("SIGKILL");
      finish(new Error(message.slice(0, 200)));
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => finish(code === 0 ? undefined : new Error(`ffmpeg exited ${code}`)));
  });
}

export function asrBody(pcm: Uint8Array, engine: string): string {
  return JSON.stringify({
    speech: { speech: Buffer.from(pcm).toString("base64") },
    config: { file_id: randomUUID().replace(/-/g, ""), format: "pcm", engine_type: engine },
  });
}

interface AsrResponse {
  code?: number;
  msg?: string;
  data?: { recognition_text?: string };
}

/** Best-effort transcript. Every failure returns a reason; callers keep the audio. */
export async function transcribeAudio(
  config: FeishuConfig & { baseUrl: string },
  state: TokenState,
  file: string,
  options: AsrOptions,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  let pcm: Uint8Array;
  try {
    pcm = await pcmFromOpus(options.ffmpeg, file);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (pcm.length === 0) return { ok: false, error: "audio converted to empty pcm" };
  const send = async (token: string) => fetch(`${config.baseUrl}${ASR_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: asrBody(pcm, options.engine),
    signal: AbortSignal.timeout(Math.max(config.timeoutMs, 30_000)),
  });
  try {
    let response = await send(await ensureToken(config, state));
    if (response.status === 401 || response.status === 403) response = await send(await ensureToken(config, state, true));
    const body = (await response.json().catch(() => ({}))) as AsrResponse;
    if (!response.ok) return { ok: false, error: `asr http ${response.status}` };
    if (body.code !== 0) return { ok: false, error: `asr code ${body.code ?? "?"}: ${body.msg ?? "unknown"}` };
    // A provider transcript can be far larger than a room message; keep the head.
    const text = body.data?.recognition_text?.trim().slice(0, 1900);
    return text ? { ok: true, text } : { ok: false, error: "asr returned no text" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
