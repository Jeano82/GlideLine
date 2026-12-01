// Recording flyovers to a video file. The map view draws each moment of a flight offscreen (see
// CourseView.flightFrames); here the frames get the hole's title and the basket marker and go to
// an encoder, frame by frame at a steady 1/fps step, so a slow computer makes the same smooth video
// as a fast one, only later. WebCodecs encodes H.264 into an MP4 where the browser can (VP9 or
// VP8 into a WebM where it can't); without WebCodecs the flight plays in real time into a
// MediaRecorder.
import { Muxer as Mp4Muxer, StreamTarget as Mp4Target } from "mp4-muxer";
import { Muxer as WebmMuxer, StreamTarget as WebmTarget } from "webm-muxer";
import { avcCodec, videoBitrate, videoTimeline, vp9Codec } from "../lib/video";
import { drawOverlay, holeTitle, type FrameInfo } from "./flyTitle";
import type { CourseDoc } from "../types";

export type RecordOptions = {
  width: number;
  height: number;
  fps: number;
  /** 0..1 as the frames are made. */
  onProgress?: (fraction: number) => void;
  /** Each hole as it comes (the `i`th of `count` flown): its ground being sharpened first, then
   * its frames being recorded. */
  onHole?: (holeId: string, i: number, count: number, stage: "sharpening" | "recording") => void;
  signal?: AbortSignal;
  /** The encoder in use stopped taking frames, or the browser took it back, and the video starts
   * again: `why` says so, for the person waiting; `details`, what happened, to copy and send;
   * `label`, what's happening now. */
  onRetry?: (why: string, details: () => Promise<string>, label: string) => void;
  /** The ground the video shows, for the details ("Course", "Painted", "Photo"). */
  groundName?: string;
  /** The graphics card, as the browser names it (for the details of a failure). */
  gpu?: string;
};

export type FlyoverVideo = { blob: Blob; mime: string; ext: "mp4" | "webm"; codec: string; frames: number; seconds: number };

export type { FrameInfo };

/** Flights drawn offscreen at a fixed size (CourseView.flightFrames). */
export interface FlightFrames {
  /** Seconds the flight over the hole lasts (0: the hole can't be flown: no tee or basket). */
  duration(holeId: string): number;
  /** Draws the hole's flight at `t` seconds into `out` (RGBA, top row first, opaque). */
  draw(holeId: string, t: number, out: Uint8ClampedArray): FrameInfo;
  /** Gets the ground ready for a hole before its frames (its sharp painting). */
  prepare?(holeId: string): Promise<void>;
  dispose(): void;
}

const abortError = () => new DOMException("The recording was cancelled.", "AbortError");

/** How long an encoder may go without taking a frame before it's taken to have stopped (a
 * graphics card's encoder that hangs: no error, it just never takes the next frame). */
export const STALL_MS = 12_000;
/** An encoder that stopped taking frames, or that the browser took back (`reclaimed`: Chrome
 * takes a graphics card's encoder that sat idle for 90 s while the tab was in the background):
 * which one, at which frame, and whether the tab was in the background then. */
export class EncoderStall extends Error {
  hidden = typeof document !== "undefined" && document.hidden;
  constructor(public codec: string, public software: boolean, public frame: number, public reclaimed = false) {
    super(`The video encoder (${codec}) ${reclaimed ? "was taken back by the browser" : "stopped taking frames"} at frame ${frame + 1}.`);
    this.name = "EncoderStall";
  }
}
/** A video that couldn't be made because its encoders stopped: `details` to copy and send. */
export class VideoFailed extends Error {
  constructor(message: string, public details: () => Promise<string>) {
    super(message);
    this.name = "VideoFailed";
  }
}
/** What the browser can encode here: each codec on the graphics card and in the browser itself. */
const encoderSupport = async (width: number, height: number, fps: number) => {
  const out: string[] = [];
  for (const [name, codec] of [["H.264", avcCodec(width, height, fps, "high")], ["VP9", vp9Codec(width, height, fps)], ["VP8", "vp8"]] as const) {
    const ways: string[] = [];
    for (const [way, hw] of [["graphics card", "prefer-hardware"], ["browser", "prefer-software"]] as const) {
      try {
        if ((await VideoEncoder.isConfigSupported({ codec, width, height, bitrate: videoBitrate(width, height, fps), framerate: fps, hardwareAcceleration: hw })).supported) ways.push(way);
      } catch { /* not this one */ }
    }
    out.push(`${name}: ${ways.join(", ") || "none"}`);
  }
  return out.join("; ");
};
/** A codec as people know it. */
const codecName = (codec: string) => (codec.startsWith("avc1") ? "H.264" : codec.startsWith("vp09") ? "VP9" : codec === "vp8" ? "VP8" : codec);

/** Lets the page breathe between frames (a message, not a timer: timers slow to a crawl in a
 * background tab). */
const breathe = () => new Promise<void>(resolve => {
  const ch = new MessageChannel();
  ch.port1.onmessage = () => resolve();
  ch.port2.postMessage(0);
});
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The file, collected in pieces as the muxer writes it (headers patched at the end are written
 * over the bytes already there), so a long video never needs one huge growing buffer. */
class FileParts {
  private parts: Uint8Array[] = [];
  private starts: number[] = [];
  private end = 0;
  write(data: Uint8Array, pos: number) {
    if (pos > this.end) this.append(new Uint8Array(pos - this.end));
    if (pos === this.end) {
      this.append(data.slice());
      return;
    }
    for (let i = 0; i < this.parts.length; i++) {
      const s = this.starts[i], p = this.parts[i];
      const from = Math.max(pos, s), to = Math.min(pos + data.length, s + p.length);
      if (from < to) p.set(data.subarray(from - pos, to - pos), from - s);
    }
    if (pos + data.length > this.end) this.append(data.slice(this.end - pos));
  }
  private append(bytes: Uint8Array) {
    this.parts.push(bytes);
    this.starts.push(this.end);
    this.end += bytes.length;
  }
  blob(type: string) {
    return new Blob(this.parts as BlobPart[], { type });
  }
}

/** Where encoded frames go. `behind` (real-time recorders only): frame i is already late, skip it.
 * `pause`/`resume` (real-time recorders only): the time between is left out of the video. */
type Sink = {
  codec: string;
  add(canvas: HTMLCanvasElement, index: number, keyFrame: boolean): Promise<void>;
  behind?(index: number): boolean;
  pause?(): Promise<void>;
  resume?(): void;
  finish(): Promise<{ blob: Blob; mime: string; ext: "mp4" | "webm" }>;
  close(): void;
};

/** WebCodecs: H.264 in an MP4 if the browser has an encoder for it, else VP9 or VP8 in a WebM.
 * `software`: only the browser's own encoders (VP9 or VP8 in a WebM), not the graphics card's (on
 * Windows, Chrome's H.264 is the graphics card's alone). An encoder that takes no frame for
 * STALL_MS throws EncoderStall instead of waiting for ever. */
async function webCodecsSink(width: number, height: number, fps: number, software = false): Promise<Sink | null> {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return null;
  const bitrate = videoBitrate(width, height, fps);
  const tries: { codec: string; mp4: boolean }[] = [
    ...(software ? [] : [
      { codec: avcCodec(width, height, fps, "high"), mp4: true },
      { codec: avcCodec(width, height, fps, "main"), mp4: true },
      { codec: avcCodec(width, height, fps, "baseline"), mp4: true }
    ]),
    { codec: vp9Codec(width, height, fps), mp4: false },
    { codec: "vp8", mp4: false }
  ];
  for (const t of tries) {
    const config: VideoEncoderConfig = { codec: t.codec, width, height, bitrate, framerate: fps, latencyMode: "quality", ...(t.mp4 ? { avc: { format: "avc" as const } } : {}), ...(software ? { hardwareAcceleration: "prefer-software" as const } : {}) };
    let supported = false;
    try {
      supported = !!(await VideoEncoder.isConfigSupported(config)).supported;
    } catch {
      supported = false;
    }
    if (!supported) continue;
    const file = new FileParts();
    const onData = (data: Uint8Array, position: number) => file.write(data, position);
    const muxer = t.mp4
      ? new Mp4Muxer({ target: new Mp4Target({ onData }), video: { codec: "avc", width, height, frameRate: fps }, fastStart: false })
      : new WebmMuxer({ target: new WebmTarget({ onData }), video: { codec: t.codec === "vp8" ? "V_VP8" : "V_VP9", width, height, frameRate: fps } });
    let failure: Error | null = null;
    // (when the encoder last took or gave back a frame)
    let alive = performance.now();
    // (the frame being added; -1 at the end)
    let at = 0;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => { alive = performance.now(); muxer.addVideoChunk(chunk, meta); },
      // ("QuotaExceededError: Codec reclaimed due to inactivity": the browser took it back)
      error: e => { failure = (e as { name?: string } | null)?.name === "QuotaExceededError" ? new EncoderStall(t.codec, software, at, true) : e instanceof Error ? e : new Error(String(e)); }
    });
    encoder.addEventListener("dequeue", () => { alive = performance.now(); });
    encoder.configure(config);
    const frameUs = 1e6 / fps;
    const mime = t.mp4 ? "video/mp4" : "video/webm";
    return {
      codec: t.codec,
      async add(canvas, index, keyFrame) {
        at = index;
        if (failure) throw failure;
        // Don't run ahead of the encoder; one that takes nothing for STALL_MS has stopped
        if (encoder.encodeQueueSize <= 4) alive = performance.now();
        while (encoder.encodeQueueSize > 4) {
          await new Promise<void>(resolve => {
            const done = () => resolve();
            encoder.addEventListener("dequeue", done, { once: true });
            setTimeout(done, 50);
          });
          if (failure) throw failure;
          if (performance.now() - alive > STALL_MS) throw new EncoderStall(t.codec, software, index);
        }
        const frame = new VideoFrame(canvas, { timestamp: Math.round(index * frameUs), duration: Math.round(frameUs) });
        try {
          encoder.encode(frame, { keyFrame });
        } finally {
          frame.close();
        }
      },
      async finish() {
        at = -1;
        if (failure) throw failure;
        // (the last frames out; an encoder that never gives them back has stopped)
        let late: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([encoder.flush(), new Promise<never>((_, no) => { late = setTimeout(() => no(new EncoderStall(t.codec, software, -1)), STALL_MS * 2); })])
          .catch(e => { throw failure ?? ((e as { name?: string } | null)?.name === "QuotaExceededError" ? new EncoderStall(t.codec, software, -1, true) : e); })
          .finally(() => clearTimeout(late));
        if (failure) throw failure;
        encoder.close();
        muxer.finalize();
        return { blob: file.blob(mime), mime, ext: t.mp4 ? "mp4" : "webm" };
      },
      close() {
        try {
          if (encoder.state !== "closed") encoder.close();
        } catch {
          /* already closed */
        }
      }
    };
  }
  return null;
}

/** No WebCodecs: a MediaRecorder on the canvas, fed in real time (frames that come too late are
 * skipped, like a screen recording). */
function recorderSink(canvas: HTMLCanvasElement, width: number, height: number, fps: number): Sink | null {
  if (typeof MediaRecorder === "undefined" || typeof canvas.captureStream !== "function") return null;
  const mime = ["video/mp4;codecs=avc1", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"].find(t => MediaRecorder.isTypeSupported(t));
  if (!mime) return null;
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: videoBitrate(width, height, fps) });
  const chunks: Blob[] = [];
  recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  recorder.start(1000);
  let start = 0;
  let last = -1;
  let pausedAt = 0;
  const due = (i: number) => start + (i * 1000) / fps;
  return {
    codec: mime,
    behind: i => start > 0 && performance.now() > due(i + 1),
    async add(_canvas, index) {
      if (!start) start = performance.now() - (index * 1000) / fps;
      const wait = due(index) - performance.now();
      if (wait > 1) await sleep(wait);
      track.requestFrame();
      last = index;
    },
    async pause() {
      if (!start || pausedAt) return;
      // The last frame shows for its full time first
      const wait = due(last + 1) - performance.now();
      if (wait > 0) await sleep(wait);
      if (recorder.state === "recording") recorder.pause();
      pausedAt = performance.now();
    },
    resume() {
      if (!pausedAt) return;
      start += performance.now() - pausedAt;
      pausedAt = 0;
      if (recorder.state === "paused") recorder.resume();
    },
    async finish() {
      // The last frame shows for its full time
      const wait = due(last + 1) - performance.now();
      if (wait > 0) await sleep(wait);
      const stopped = new Promise<void>(resolve => { recorder.onstop = () => resolve(); });
      recorder.stop();
      await stopped;
      stream.getTracks().forEach(t => t.stop());
      const type = recorder.mimeType || mime;
      return { blob: new Blob(chunks, { type }), mime: type, ext: type.includes("mp4") ? "mp4" : "webm" };
    },
    close() {
      if (recorder.state !== "inactive") recorder.stop();
      stream.getTracks().forEach(t => t.stop());
    }
  };
}

/** Records the flights over the holes, one after another, to a video file. */
export async function recordFlights(src: FlightFrames, doc: CourseDoc, holeIds: string[], opts: RecordOptions): Promise<FlyoverVideo> {
  const { width, height, fps } = opts;
  let sink: Sink | null = null;
  // (how long the tab spent in the background while recording: the browser slows a hidden tab
  // and may take back its graphics card encoder; for the details)
  let awayMs = 0;
  let awayAt = document.hidden ? performance.now() : 0;
  const onAway = () => {
    if (document.hidden) awayAt ||= performance.now();
    else if (awayAt) { awayMs += performance.now() - awayAt; awayAt = 0; }
  };
  const away = () => {
    const s = Math.round((awayMs + (awayAt ? performance.now() - awayAt : 0)) / 1000);
    return s < 1 ? "no" : `${s} s${document.hidden ? ", and still is" : ""}`;
  };
  document.addEventListener("visibilitychange", onAway);
  try {
    const holes = holeIds.map(id => ({ id, dur: src.duration(id) })).filter(x => x.dur > 0);
    if (!holes.length) throw new Error("Nothing to fly over yet.");
    if (width % 2 || height % 2) throw new Error("A video's width and height must be even.");
    const titles = holes.map(x => holeTitle(doc, x.id));
    const plan = videoTimeline(holes.map(x => x.dur), fps);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");
    if (!g) throw new Error("No canvas to draw the video on.");
    // The lettering's fonts, if the page can get them (a moment at most)
    if (typeof document.fonts?.load === "function") {
      const head = titles[0]?.head ?? "Oswald";
      await Promise.race([Promise.all(["700 30px Oswald", "600 30px Oswald", `700 30px ${head}`, `600 30px ${head}`, "600 15px Inter", "700 15px Inter"].map(f => document.fonts.load(f).catch(() => []))), sleep(1500)]);
    }
    const image = g.createImageData(width, height);
    sink = (await webCodecsSink(width, height, fps)) ?? recorderSink(canvas, width, height, fps);
    if (!sink) throw new Error("This browser can't make videos. Try a recent Chrome or Edge on a computer.");
    /** Every frame, into `out`, then the file. */
    const frames = async (out: Sink): Promise<FlyoverVideo> => {
      let info: FrameInfo | null = null;
      let breath = performance.now();
      let ready = -1;
      for (let i = 0; i < plan.length; i++) {
        if (opts.signal?.aborted) throw abortError();
        const f = plan[i];
        if (f.hole !== ready) {
          const id = holes[f.hole].id;
          await out.pause?.();
          opts.onHole?.(id, f.hole, holes.length, "sharpening");
          await src.prepare?.(id);
          opts.onHole?.(id, f.hole, holes.length, "recording");
          out.resume?.();
          ready = f.hole;
          if (opts.signal?.aborted) throw abortError();
        }
        if (out.behind?.(i) && !f.cut) continue;
        if (f.render) {
          info = src.draw(holes[f.hole].id, f.t, image.data);
          g.putImageData(image, 0, 0);
          drawOverlay(g, width, height, titles[f.hole], f.title, info, doc);
        }
        await out.add(canvas, i, f.cut || i % (fps * 2) === 0);
        opts.onProgress?.((i + 1) / plan.length);
        if (performance.now() - breath > 30) {
          await breathe();
          breath = performance.now();
        }
      }
      if (opts.signal?.aborted) throw abortError();
      const file = await out.finish();
      return { ...file, codec: out.codec, frames: plan.length, seconds: plan.length / fps };
    };

    // (an encoder that stops: the video once more with the browser's own; that one too: said.
    // One the browser took back, the tab in the background: the same kind again, twice at most)
    const tried: EncoderStall[] = [];
    for (;;) {
      try {
        return await frames(sink);
      } catch (err) {
        if (!(err instanceof EncoderStall)) throw err;
        tried.push(err);
        sink.close();
        const again = err.reclaimed && tried.filter(e => e.reclaimed).length <= 2;
        const next = again ? await webCodecsSink(width, height, fps, err.software) : err.software ? null : await webCodecsSink(width, height, fps, true);
        // (what happened, in plain lines, to copy and send; asked for only when wanted)
        const stalls = [...tried];
        const where = (e: EncoderStall) => `${e.frame >= 0 ? `at frame ${e.frame + 1} of ${plan.length}` : "at the end"}${e.hidden ? ", tab in the background" : ""}`;
        const details = async () => [
          "GlideLine Studio flyover video",
          ...stalls.map(e => `${e.reclaimed ? "Taken back by the browser" : "Stopped"}: ${codecName(e.codec)} (${e.codec}) on the ${e.software ? "browser's own encoder" : "graphics card's encoder"}, ${where(e)}`),
          next ? `Then: ${codecName(next.codec)} (${next.codec})${again ? ", the same kind again" : " on the browser's own encoder"}, from the start` : "Then: no other encoder to try",
          `Video: ${width} x ${height}, ${fps} fps, ${holes.length} hole${holes.length === 1 ? "" : "s"}, ${plan.length} frames${opts.groundName ? `, ground ${opts.groundName}` : ""}`,
          `Tab in the background: ${away()}`,
          `Graphics: ${opts.gpu ?? "unknown"}`,
          `Encoders here: ${await encoderSupport(width, height, fps).catch(() => "unknown")}`,
          `Browser: ${navigator.userAgent}`,
          `App: ${location.host} ${(document.querySelector('script[src*="/assets/index-"]') as HTMLScriptElement | null)?.src.split("/").pop() ?? ""}`,
          `When: ${new Date().toISOString()}`
        ].join("\n");
        void details().then(d => console.error(`Flyover video: the encoder ${err.reclaimed ? "was taken back by the browser" : "stopped taking frames"}\n${d}`));
        const at = err.frame >= 0 ? `at frame ${err.frame + 1} of ${plan.length}` : "at the end";
        const send = "Copy details puts what happened on the clipboard, to send to us.";
        const bg = err.hidden ? ", while this tab was in the background" : "";
        if (!next) {
          const first = tried.find(e => !e.software && !e.reclaimed);
          throw new VideoFailed(err.reclaimed
            ? `The video couldn't be made: the browser took back its video encoder (${codecName(err.codec)}) ${at}${bg}. Keep this tab in front until the video is saved. ${send}`
            : first && first !== err
            ? `The video couldn't be made: the graphics card's video encoder (${codecName(first.codec)}) stopped taking frames ${first.frame >= 0 ? `at frame ${first.frame + 1}` : "at the end"}, and so did the browser's own (${codecName(err.codec)}) ${at}. Updating the graphics driver may fix it. ${send}`
            : `The video couldn't be made: the video encoder (${codecName(err.codec)}) stopped taking frames ${at}, and this browser has no other. Updating the graphics driver may fix it. ${send}`, details);
        }
        sink = next;
        if (again) opts.onRetry?.(`The browser took back the video encoder ${at}${bg}, so the video is starting over. Keep this tab in front until it's saved.`, details, "Recording again");
        else if (err.reclaimed) opts.onRetry?.(`The browser took back the graphics card's video encoder again ${at}${bg}, so the video is being made with the browser's own encoder, as a WebM file. Keep this tab in front until it's saved.`, details, "Recording again with the browser's encoder");
        else opts.onRetry?.(`The graphics card's video encoder (${codecName(err.codec)}) stopped ${at}, so the video is being made again with the browser's own encoder, as a WebM file.`, details, "Recording again with the browser's encoder");
      }
    }
  } finally {
    sink?.close();
    src.dispose();
    document.removeEventListener("visibilitychange", onAway);
  }

}
