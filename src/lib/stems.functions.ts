import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

// Demucs (cjwbw) on Replicate — returns separated stems.
// Model: cjwbw/demucs — version pinned to a known-good recent release.
const MODEL_VERSION = "25a173108cff36ef9f80f854c162d01df9e6528be175794b81158fa03836d953";

const REPLICATE_BASE = "https://api.replicate.com/v1";

export const separateStems = createServerFn({ method: "POST" })
  .inputValidator((input) =>
    z.object({
      audioUrl: z.string().url(),
      stems: z.enum(["vocals", "drums", "bass", "other"]).optional(),
    }).parse(input),
  )
  .handler(async ({ data }) => {
    const token = process.env.REPLICATE_API_TOKEN;
    if (!token) {
      return { ok: false as const, error: "REPLICATE_API_TOKEN not configured" };
    }

    const createRes = await fetch(`${REPLICATE_BASE}/predictions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Prefer: "wait=60",
      },
      body: JSON.stringify({
        version: MODEL_VERSION,
        input: {
          audio: data.audioUrl,
          stem: "none", // separate into all 4
          model: "htdemucs",
          split: true,
          shifts: 1,
          overlap: 0.25,
          clip_mode: "rescale",
          mp3_bitrate: 320,
          float32: false,
          output_format: "mp3",
        },
      }),
    });

    if (!createRes.ok) {
      const text = await createRes.text();
      return { ok: false as const, error: `Replicate error (${createRes.status}): ${text.slice(0, 500)}` };
    }

    const prediction = (await createRes.json()) as {
      id: string;
      status: string;
      output?: Record<string, string> | null;
      error?: string | null;
    };
    return { ok: true as const, id: prediction.id, status: prediction.status, output: prediction.output ?? null };
  });

export const pollStems = createServerFn({ method: "POST" })
  .inputValidator((input) => z.object({ id: z.string().min(1) }).parse(input))
  .handler(async ({ data }) => {
    const token = process.env.REPLICATE_API_TOKEN;
    if (!token) return { ok: false as const, error: "REPLICATE_API_TOKEN not configured" };

    const res = await fetch(`${REPLICATE_BASE}/predictions/${data.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false as const, error: `Replicate error (${res.status}): ${text.slice(0, 500)}` };
    }
    const p = (await res.json()) as {
      status: string;
      output?: Record<string, string> | null;
      error?: string | null;
      logs?: string;
    };
    return {
      ok: true as const,
      status: p.status,
      output: p.output ?? null,
      error: p.error ?? null,
    };
  });