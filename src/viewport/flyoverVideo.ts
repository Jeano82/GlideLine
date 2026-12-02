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
  /** Draws the hole's flight at `t` seconds into `out` (RGBA, top row first, opaque). Null: the
   * graphics were taken away (the browser lost them), so nothing was drawn. */
  draw(holeId: string, t: number, out: Uint8ClampedArray): FrameInfo | null;
  /** After a null draw: resolves once the graphics are back and the frame can be drawn again;
   * rejects with what to tell the person if they don't come back. */
  regained?(): Promise<void>;
  /** Gets the ground ready for a hole before its frames (its sharp painting). */
  prepare?(holeId: string): Promise<void>;
  dispose(): void;
}

const abortError = () => new DOMException("The recording was cancelled.", "AbortError");
const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === "AbortError";
/** `p`, or the cancel as soon as the person cancels (what `p` was doing finishes unwatched). */
const orCancel = <T>(p: Promise<T>, signal?: AbortSignal) =>
  !signal ? p : new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const cancel = () => reject(abortError());
    signal.addEventListener("abort", cancel, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });

/** How long an encoder may go without taking a frame before it's taken to have stopped (a
 * graphics card's encoder that hangs: no error, it just never takes the next frame). */
export const STALL_MS = 12_000;
/** An encoder that stopped taking frames, that failed with an error of its own (`failed`: the
 * browser's words, as a graphics card's encoder that can't start or breaks mid-video), or that the
 * browser took back (`reclaimed`: Chrome takes a graphics card's encoder that sat idle for 90 s
 * while the tab was in the background): which one, at which frame, and whether the tab was in the
 * background then. */
export class EncoderStall extends Error {
  hidden = typeof document !== "undefined" && document.hidden;
  constructor(public codec: string, public software: boolean, public frame: number, public reclaimed = false, public failed?: string) {
    super(`The video encoder (${codec}) ${reclaimed ? "was taken back by the browser" : failed ? `failed (${failed})` : "stopped taking frames"} at frame ${frame + 1}.`);
    this.name = "EncoderStall";
  }
}
/** What an encoder did, as a person would say it. */
const whatHappened = (e: EncoderStall) => (e.reclaimed ? "was taken back by the browser" : e.failed ? "failed" : "stopped taking frames");
/** An encoder's error as an EncoderStall (the browser taking it back: "QuotaExceededError: Codec
 * reclaimed due to inactivity"). */
const stallOf = (e: unknown, codec: string, software: boolean, frame: number) => {
  const err = e as { name?: string; message?: string } | null;
  if (err?.name === "QuotaExceededError") return new EncoderStall(codec, software, frame, true);
  return new EncoderStall(codec, software, frame, false, err?.message ? `${err.name ?? "Error"}: ${err.message}` : String(e));
};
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
 * STALL_MS throws EncoderStall instead of waiting for ever, and so does one that fails. Cancelling
 * (`signal`) stops a wait for the encoder at once. */
async function webCodecsSink(width: number, height: number, fps: number, software = false, signal?: AbortSignal): Promise<Sink | null> {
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
      // (any error of the encoder's: taken back, or failed, so another one can be tried)
      error: e => { failure = stallOf(e, t.codec, software, at); }
    });
    encoder.addEventListener("dequeue", () => { alive = performance.now(); });
    encoder.configure(config);
    const frameUs = 1e6 / fps;
    const mime = t.mp4 ? "video/mp4" : "video/webm";
    return {
      codec: t.codec,
      async add(canvas, index, keyFrame) {
        at = index;
        if (signal?.aborted) throw abortError();
        if (failure) throw failure;
        // Don't run ahead of the encoder; one that takes nothing for STALL_MS has stopped
        if (encoder.encodeQueueSize <= 4) alive = performance.now();
        while (encoder.encodeQueueSize > 4) {
          await new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(timer);
              encoder.removeEventListener("dequeue", done);
              signal?.removeEventListener("abort", done);
              resolve();
            };
            const timer = setTimeout(done, 50);
            encoder.addEventListener("dequeue", done);
            signal?.addEventListener("abort", done);
          });
          if (signal?.aborted) throw abortError();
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
        const flushed = Promise.race([encoder.flush(), new Promise<never>((_, no) => { late = setTimeout(() => no(new EncoderStall(t.codec, software, -1)), STALL_MS * 2); })]);
        await orCancel(flushed, signal)
          .catch(e => { throw isAbort(e) ? e : failure ?? (e instanceof EncoderStall ? e : stallOf(e, t.codec, software, -1)); })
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
  // (once the recording is over: whether the tab was in the background at its end; the time
  // after it doesn't count, since the details may be copied much later)
  let endedAway: boolean | null = null;
  const onAway = () => {
    if (document.hidden) awayAt ||= performance.now();
    else if (awayAt) { awayMs += performance.now() - awayAt; awayAt = 0; }
  };
  const away = () => {
    const ms = awayMs + (awayAt ? performance.now() - awayAt : 0);
    const still = endedAway ?? document.hidden;
    if (!ms && !still) return "no";
    const s = ms < 1000 ? "under 1 s" : `${Math.round(ms / 1000)} s`;
    return `${s}${still ? (endedAway === null ? ", and still is" : ", to the end") : ""}`;
  };
  document.addEventListener("visibilitychange", onAway);
  /** A wait (the ground, the graphics coming back) that Cancel ends at once. */
  const waitFor = <T>(p: Promise<T>) => orCancel(p, opts.signal);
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
    sink = (await webCodecsSink(width, height, fps, false, opts.signal)) ?? recorderSink(canvas, width, height, fps);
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
          if (src.prepare) await waitFor(src.prepare(id));
          opts.onHole?.(id, f.hole, holes.length, "recording");
          out.resume?.();
          ready = f.hole;
          if (opts.signal?.aborted) throw abortError();
        }
        if (out.behind?.(i) && !f.cut) continue;
        if (f.render) {
          // (graphics taken away: nothing was drawn, so the frame waits for them and is drawn
          // again, rather than the last picture going in over and over)
          let drawn = src.draw(holes[f.hole].id, f.t, image.data);
          while (!drawn) {
            if (!src.regained) throw new Error("The graphics stopped drawing, so the video stopped. Make it again once the map shows.");
            // (a real-time recorder leaves the wait out of the video)
            await out.pause?.();
            await waitFor(src.regained());
            out.resume?.();
            drawn = src.draw(holes[f.hole].id, f.t, image.data);
          }
          info = drawn;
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

    // (an encoder that stops or fails: the video once more with the browser's own; that one too:
    // said. One the browser took back, the tab in the background: the same kind again, twice at
    // most. Cancelled meanwhile: just that)
    const tried: EncoderStall[] = [];
    for (;;) {
      try {
        return await frames(sink);
      } catch (err) {
        if (opts.signal?.aborted) throw abortError();
        if (!(err instanceof EncoderStall)) throw err;
        tried.push(err);
        sink.close();
        const again = err.reclaimed && tried.filter(e => e.reclaimed).length <= 2;
        const next = again ? await webCodecsSink(width, height, fps, err.software, opts.signal) : err.software ? null : await webCodecsSink(width, height, fps, true, opts.signal);
        if (opts.signal?.aborted) {
          next?.close();
          throw abortError();
        }
        // (what happened, in plain lines, to copy and send; asked for only when wanted)
        const stalls = [...tried];
        const where = (e: EncoderStall) => `${e.frame >= 0 ? `at frame ${e.frame + 1} of ${plan.length}` : "at the end"}${e.hidden ? ", tab in the background" : ""}`;
        const details = async () => [
          "GlideLine Studio flyover video",
          ...stalls.map(e => `${e.reclaimed ? "Taken back by the browser" : e.failed ? `Failed (${e.failed})` : "Stopped"}: ${codecName(e.codec)} (${e.codec}) on the ${e.software ? "browser's own encoder" : "graphics card's encoder"}, ${where(e)}`),
          next ? `Then: ${codecName(next.codec)} (${next.codec})${again ? ", the same kind again" : " on the browser's own encoder"}, from the start` : "Then: no other encoder to try",
          `Video: ${width} x ${height}, ${fps} fps, ${holes.length} hole${holes.length === 1 ? "" : "s"}, ${plan.length} frames${opts.groundName ? `, ground ${opts.groundName}` : ""}`,
          `Tab in the background: ${away()}`,
          `Graphics: ${opts.gpu ?? "unknown"}`,
          `Encoders here: ${await encoderSupport(width, height, fps).catch(() => "unknown")}`,
          `Browser: ${navigator.userAgent}`,
          `App: ${location.host} ${(document.querySelector('script[src*="/assets/index-"]') as HTMLScriptElement | null)?.src.split("/").pop() ?? ""}`,
          `When: ${new Date().toISOString()}`
        ].join("\n");
        void details().then(d => console.error(`Flyover video: the encoder ${whatHappened(err)}\n${d}`));
        const at = err.frame >= 0 ? `at frame ${err.frame + 1} of ${plan.length}` : "at the end";
        const send = "Copy details puts what happened on the clipboard, to send to us.";
        const bg = err.hidden ? ", while this tab was in the background" : "";
        if (!next) {
          const first = tried.find(e => !e.software && !e.reclaimed);
          throw new VideoFailed(err.reclaimed
            ? `The video couldn't be made: the browser took back its video encoder (${codecName(err.codec)}) ${at}${bg}. Keep this tab in front until the video is saved. ${send}`
            : first && first !== err
            ? `The video couldn't be made: the graphics card's video encoder (${codecName(first.codec)}) ${whatHappened(first)} ${first.frame >= 0 ? `at frame ${first.frame + 1}` : "at the end"}, and ${whatHappened(first) === whatHappened(err) ? "so did the browser's own" : `the browser's own ${whatHappened(err)}`} (${codecName(err.codec)}) ${at}. Updating the graphics driver may fix it. ${send}`
            : `The video couldn't be made: the video encoder (${codecName(err.codec)}) ${whatHappened(err)} ${at}, and this browser has no other. Updating the graphics driver may fix it. ${send}`, details);
        }
        sink = next;
        if (again) opts.onRetry?.(`The browser took back the video encoder ${at}${bg}, so the video is starting over. Keep this tab in front until it's saved.`, details, "Recording again");
        else if (err.reclaimed) opts.onRetry?.(`The browser took back the graphics card's video encoder again ${at}${bg}, so the video is being made with the browser's own encoder, as a WebM file. Keep this tab in front until it's saved.`, details, "Recording again with the browser's encoder");
        else opts.onRetry?.(`The graphics card's video encoder (${codecName(err.codec)}) ${err.failed ? "failed" : "stopped"} ${at}, so the video is being made again with the browser's own encoder, as a WebM file.`, details, "Recording again with the browser's encoder");
      }
    }
  } finally {
    sink?.close();
    src.dispose();
    document.removeEventListener("visibilitychange", onAway);
    endedAway = document.hidden;
    if (awayAt) { awayMs += performance.now() - awayAt; awayAt = 0; }
  }

}
