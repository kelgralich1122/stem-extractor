import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  decodeFile,
  detectBPM,
  detectKey,
  detectTransients,
  drawWaveform,
  downloadBlob,
  sliceBuffer,
  sliceToWav,
  type Slice,
} from "@/lib/audio-utils";
import { separateStems, pollStems } from "@/lib/stems.functions";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Slider } from "@/components/ui/slider";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { toast, Toaster } from "sonner";
import {
  Upload,
  Music,
  Play,
  Pause,
  Download,
  Scissors,
  Layers,
  Activity,
  Waves,
  Zap,
} from "lucide-react";

export const Route = createFileRoute("/")({
  component: Index,
  head: () => ({
    meta: [
      { title: "Stemforge — AI Audio Analysis & Sample Extraction" },
      {
        name: "description",
        content:
          "Studio-grade AI for stem separation, BPM/key detection, and one-shot sample extraction. Production-ready WAVs for FL Studio, Ableton, Logic.",
      },
    ],
  }),
});

type Analysis = {
  bpm: number;
  key: string;
  scale: "major" | "minor";
  duration: number;
  sampleRate: number;
  channels: number;
};

type StemJob = {
  id: string;
  status: string;
  output: Record<string, string> | null;
  error?: string | null;
};

function Index() {
  const [file, setFile] = useState<File | null>(null);
  const [buffer, setBuffer] = useState<AudioBuffer | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [sensitivity, setSensitivity] = useState(1.6);
  const [slices, setSlices] = useState<Slice[]>([]);
  const [filterCat, setFilterCat] = useState<Slice["category"] | "all">("all");
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [stemJob, setStemJob] = useState<StemJob | null>(null);
  const [stemProgress, setStemProgress] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const currentSourceRef = useRef<AudioBufferSourceNode | null>(null);

  const separate = useServerFn(separateStems);
  const poll = useServerFn(pollStems);

  const ensureCtx = () => {
    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioContext();
    }
    return audioCtxRef.current;
  };

  // Redraw waveform when buffer or transients change
  useEffect(() => {
    if (!buffer || !canvasRef.current) return;
    const cv = canvasRef.current;
    cv.width = cv.clientWidth * window.devicePixelRatio;
    cv.height = cv.clientHeight * window.devicePixelRatio;
    drawWaveform(cv, buffer, slices.map((s) => s.start));
  }, [buffer, slices]);

  const handleFile = useCallback(async (f: File) => {
    setFile(f);
    setSlices([]);
    setAnalysis(null);
    setStemJob(null);
    setBusy("Decoding audio…");
    try {
      const buf = await decodeFile(f);
      setBuffer(buf);
      setBusy("Analyzing BPM & key…");
      const [bpm, key] = await Promise.all([detectBPM(buf), Promise.resolve(detectKey(buf))]);
      setAnalysis({
        bpm,
        key: key.key,
        scale: key.scale,
        duration: buf.duration,
        sampleRate: buf.sampleRate,
        channels: buf.numberOfChannels,
      });
      toast.success("Analysis complete");
    } catch (e) {
      toast.error("Could not decode audio");
      console.error(e);
    } finally {
      setBusy(null);
    }
  }, []);

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const f = e.dataTransfer.files?.[0];
    if (f) handleFile(f);
  };

  const runSlice = () => {
    if (!buffer) return;
    setBusy("Detecting transients…");
    setTimeout(() => {
      const onsets = detectTransients(buffer, sensitivity);
      const s = sliceBuffer(buffer, onsets);
      setSlices(s);
      setBusy(null);
      toast.success(`Extracted ${s.length} one-shots`);
    }, 20);
  };

  const playSlice = (s: Slice) => {
    if (!buffer) return;
    const ctx = ensureCtx();
    currentSourceRef.current?.stop();
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start(0, s.start, s.end - s.start);
    currentSourceRef.current = src;
    setPlayingId(s.id);
    src.onended = () => setPlayingId((p) => (p === s.id ? null : p));
  };

  const stopPlay = () => {
    currentSourceRef.current?.stop();
    setPlayingId(null);
  };

  const downloadSlice = (s: Slice, index: number) => {
    if (!buffer || !analysis) return;
    const blob = sliceToWav(buffer, s.start, s.end);
    const name = `${analysis.bpm || "X"}_${analysis.key}${analysis.scale === "minor" ? "min" : "maj"}_${s.category}_${String(index + 1).padStart(2, "0")}.wav`;
    downloadBlob(blob, name);
  };

  const downloadAll = async () => {
    if (!buffer || !analysis) return;
    setBusy("Packing samples…");
    for (let i = 0; i < shown.length; i++) {
      downloadSlice(shown[i], i);
      await new Promise((r) => setTimeout(r, 60));
    }
    setBusy(null);
  };

  const runStems = async () => {
    if (!file) return;
    setBusy("Uploading to AI…");
    setStemJob(null);
    setStemProgress(5);
    try {
      const path = `${crypto.randomUUID()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const { error: upErr } = await supabase.storage
        .from("audio-uploads")
        .upload(path, file, { contentType: file.type, upsert: false });
      if (upErr) throw upErr;
      const { data: pub } = supabase.storage.from("audio-uploads").getPublicUrl(path);

      setStemProgress(15);
      setBusy("Separating stems with AI (Demucs)…");
      const res = await separate({ data: { audioUrl: pub.publicUrl } });
      if (!res.ok) throw new Error(res.error);

      let status = res.status;
      let output = res.output;
      let attempts = 0;
      while (status !== "succeeded" && status !== "failed" && status !== "canceled" && attempts < 120) {
        await new Promise((r) => setTimeout(r, 2500));
        attempts++;
        setStemProgress(Math.min(90, 15 + attempts * 2));
        const pr = await poll({ data: { id: res.id } });
        if (!pr.ok) throw new Error(pr.error);
        status = pr.status;
        output = pr.output;
        if (status === "failed") throw new Error(pr.error || "Stem separation failed");
      }
      setStemProgress(100);
      setStemJob({ id: res.id, status, output });
      toast.success("Stems ready");
    } catch (e: any) {
      toast.error(e?.message || "Stem separation failed");
    } finally {
      setBusy(null);
    }
  };

  const shown = useMemo(
    () => (filterCat === "all" ? slices : slices.filter((s) => s.category === filterCat)),
    [slices, filterCat],
  );

  const cats: Array<Slice["category"] | "all"> = ["all", "kick", "snare", "hat", "perc", "tonal", "fx"];
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: slices.length };
    for (const s of slices) c[s.category] = (c[s.category] || 0) + 1;
    return c;
  }, [slices]);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <Toaster theme="dark" position="top-right" />
      <header className="border-b border-border/60 backdrop-blur sticky top-0 z-10 bg-background/80">
        <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="size-9 rounded-md bg-gradient-to-br from-primary to-accent grid place-items-center text-primary-foreground">
              <Waves className="size-5" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight">Stemforge</h1>
              <p className="text-xs text-muted-foreground -mt-0.5">AI audio analysis & sample extraction</p>
            </div>
          </div>
          <div className="hidden md:flex items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline" className="border-primary/30 text-primary">Demucs</Badge>
            <Badge variant="outline">In-browser DSP</Badge>
            <Badge variant="outline">24-bit WAV out</Badge>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8 space-y-6">
        {!buffer && (
          <section className="text-center space-y-3 py-8">
            <h2 className="text-4xl md:text-5xl font-bold tracking-tight">
              Turn any track into a <span className="text-primary">sample pack</span>.
            </h2>
            <p className="text-muted-foreground max-w-2xl mx-auto">
              Upload a song, beat, or loop. Stemforge detects BPM and key, slices clean one-shots,
              and separates pro-quality stems — ready to drop into FL Studio, Ableton, or Logic.
            </p>
          </section>
        )}

        <Card
          onDragOver={(e) => e.preventDefault()}
          onDrop={onDrop}
          className="border-dashed border-2 border-border hover:border-primary/60 transition-colors p-10 text-center bg-card/50"
        >
          <label className="cursor-pointer flex flex-col items-center gap-3">
            <div className="size-14 rounded-full bg-secondary grid place-items-center">
              <Upload className="size-6 text-primary" />
            </div>
            <div>
              <div className="font-medium">{file ? file.name : "Drop an audio file or click to upload"}</div>
              <div className="text-xs text-muted-foreground mt-1">WAV, MP3, FLAC, M4A · up to 100 MB</div>
            </div>
            <input
              type="file"
              accept="audio/*"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])}
            />
          </label>
        </Card>

        {busy && (
          <Card className="p-4 flex items-center gap-3">
            <Activity className="size-4 text-primary animate-pulse" />
            <span className="text-sm">{busy}</span>
          </Card>
        )}

        {buffer && analysis && (
          <>
            <Card className="p-5 space-y-4">
              <div className="grid grid-cols-2 md:grid-cols-5 gap-4 text-center">
                <Stat label="BPM" value={analysis.bpm || "—"} />
                <Stat label="Key" value={`${analysis.key} ${analysis.scale === "minor" ? "min" : "maj"}`} />
                <Stat label="Duration" value={`${analysis.duration.toFixed(1)}s`} />
                <Stat label="Sample rate" value={`${(analysis.sampleRate / 1000).toFixed(1)} kHz`} />
                <Stat label="Channels" value={analysis.channels === 2 ? "Stereo" : "Mono"} />
              </div>
              <div className="rounded-md bg-secondary/40 p-2">
                <canvas ref={canvasRef} className="w-full h-32 block" />
              </div>
            </Card>

            <div className="grid md:grid-cols-2 gap-4">
              <Card className="p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Scissors className="size-4 text-primary" />
                  <h3 className="font-semibold">One-shot extraction</h3>
                </div>
                <div className="space-y-2">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Transient sensitivity</span>
                    <span>{sensitivity.toFixed(2)}</span>
                  </div>
                  <Slider
                    min={1.1}
                    max={3}
                    step={0.05}
                    value={[sensitivity]}
                    onValueChange={(v) => setSensitivity(v[0])}
                  />
                </div>
                <Button onClick={runSlice} className="w-full" variant="default">
                  <Zap className="size-4" /> Extract one-shots
                </Button>
              </Card>

              <Card className="p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Layers className="size-4 text-accent" />
                  <h3 className="font-semibold">AI stem separation</h3>
                </div>
                <p className="text-xs text-muted-foreground">
                  Splits into vocals, drums, bass, and other. Runs on Replicate (Demucs).
                </p>
                {stemProgress > 0 && stemProgress < 100 && (
                  <Progress value={stemProgress} className="h-1" />
                )}
                <Button
                  onClick={runStems}
                  className="w-full bg-accent text-accent-foreground hover:bg-accent/90"
                  disabled={!!busy}
                >
                  <Music className="size-4" /> Separate stems
                </Button>
              </Card>
            </div>

            {stemJob?.output && (
              <Card className="p-5 space-y-3">
                <h3 className="font-semibold flex items-center gap-2">
                  <Layers className="size-4 text-accent" /> Stems
                </h3>
                <div className="grid sm:grid-cols-2 gap-3">
                  {Object.entries(stemJob.output).map(([name, url]) => (
                    <div key={name} className="rounded-md bg-secondary/40 p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="capitalize font-medium text-sm">{name}</span>
                        <a
                          href={url}
                          download={`${analysis.bpm}_${analysis.key}_${name}.mp3`}
                          className="text-xs text-primary hover:underline flex items-center gap-1"
                        >
                          <Download className="size-3" /> Download
                        </a>
                      </div>
                      <audio src={url} controls className="w-full h-8" />
                    </div>
                  ))}
                </div>
              </Card>
            )}

            {slices.length > 0 && (
              <Card className="p-5 space-y-4">
                <div className="flex items-center justify-between flex-wrap gap-3">
                  <h3 className="font-semibold flex items-center gap-2">
                    <Scissors className="size-4 text-primary" /> {slices.length} samples
                  </h3>
                  <Button size="sm" variant="outline" onClick={downloadAll}>
                    <Download className="size-4" /> Export all
                  </Button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {cats.map((c) => (
                    <button
                      key={c}
                      onClick={() => setFilterCat(c)}
                      className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                        filterCat === c
                          ? "bg-primary text-primary-foreground border-primary"
                          : "border-border text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {c} {counts[c] ? `· ${counts[c]}` : ""}
                    </button>
                  ))}
                </div>
                <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {shown.map((s, i) => (
                    <div
                      key={s.id}
                      className="rounded-md bg-secondary/40 p-3 flex items-center gap-3 group hover:bg-secondary/70 transition-colors"
                    >
                      <button
                        onClick={() => (playingId === s.id ? stopPlay() : playSlice(s))}
                        className="size-8 rounded-full bg-primary/15 text-primary grid place-items-center hover:bg-primary/25"
                      >
                        {playingId === s.id ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                      </button>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium capitalize truncate">
                          {s.category} {String(i + 1).padStart(2, "0")}
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          {(s.end - s.start).toFixed(2)}s · peak {(s.peak * 100).toFixed(0)}%
                        </div>
                      </div>
                      <button
                        onClick={() => downloadSlice(s, i)}
                        className="opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground hover:text-foreground"
                        title="Download WAV"
                      >
                        <Download className="size-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </Card>
            )}
          </>
        )}

        <footer className="text-center text-xs text-muted-foreground pt-8 pb-4">
          Built for producers. Outputs are 16-bit WAV (slices) and 320 kbps MP3 (stems).
        </footer>
      </main>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="space-y-0.5">
      <div className="text-2xl font-bold text-primary tabular-nums">{value}</div>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
    </div>
  );
}
