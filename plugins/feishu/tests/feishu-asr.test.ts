import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asrBody, pcmFromOpus } from "../src/feishu-asr.ts";

describe("feishu asr", () => {
  test("builds the speech_to_text body with base64 pcm and the engine", () => {
    const body = JSON.parse(asrBody(new Uint8Array([1, 2, 3]), "16k_auto")) as {
      speech: { speech: string };
      config: { file_id: string; format: string; engine_type: string };
    };
    expect(Buffer.from(body.speech.speech, "base64")).toEqual(Buffer.from([1, 2, 3]));
    expect(body.config.format).toBe("pcm");
    expect(body.config.engine_type).toBe("16k_auto");
    expect(body.config.file_id).toMatch(/^[0-9a-f]{32}$/);
  });

  test("converts audio through the given ffmpeg binary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "asr-test-"));
    const bin = join(dir, "ffmpeg");
    await writeFile(bin, "#!/bin/sh\nprintf '\\001\\002'\n");
    await chmod(bin, 0o700);
    try {
      expect(Array.from(await pcmFromOpus(bin, join(dir, "voice.opus")))).toEqual([1, 2]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports a failing ffmpeg instead of returning empty audio", async () => {
    const dir = await mkdtemp(join(tmpdir(), "asr-test-"));
    const bin = join(dir, "ffmpeg");
    await writeFile(bin, "#!/bin/sh\necho 'unsupported codec' >&2\nexit 1\n");
    await chmod(bin, 0o700);
    try {
      await expect(pcmFromOpus(bin, join(dir, "voice.opus"))).rejects.toThrow(/unsupported codec/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
