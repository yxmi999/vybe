"use client";
// Landing hero visual — real footage, one idea: a 16:9 stream plays with its
// chat and hype timeline, Vybe marks the best moment, and the frame reshapes
// into an edited vertical short. Each loop is a different kind of long content
// and comes out in a different editing style. CSS transitions + one interval.
//
// Footage lives in public/landing (sources + licenses: public/landing/CREDITS.md).
import { useEffect, useRef, useState } from "react";

type Layout = "split" | "bubble" | "stack" | "none";
type CaptionStyle = "karaoke" | "pop" | "box" | "cinema";
type Crop = { x: number; y: number; w: number; h: number }; // % of the wide frame

type Source = {
  badge: string; live?: boolean; viewers?: number; kind: string; dot: string; glow: string;
  style: string; layout: Layout; captions: CaptionStyle; grade: string;
  line: string[]; hook?: string; emoji?: string;
  /** File name (no extension) in public/landing: <clip>.mp4 + <clip>.webp poster. */
  clip: string;
  /** Streamer facecam, composited over the gameplay so the short can move it. */
  cam?: string;
  /** Horizontal object-position (0-100) of the subject once vertical. */
  focusX: number;
  /** What Vybe marks on the wide video just before the reframe. */
  crops: Crop[];
  chat?: [name: string, color: string, text: string][];
};

const CAM_CROP: Crop = { x: 2, y: 56, w: 24, h: 29 };

const SOURCES: Source[] = [
  {
    badge: "Twitch", live: true, viewers: 12_481, kind: "Twitch stream", dot: "bg-purple-400", glow: "bg-purple-600/25",
    clip: "stream-twitch", cam: "cam-twitch", focusX: 50, crops: [CAM_CROP, { x: 31, y: 4, w: 38, h: 81 }],
    style: "Streamer Hype", layout: "split", captions: "karaoke", grade: "saturate(1.3) contrast(1.06)",
    line: ["NO", "WAY", "HE", "HIT", "THAT"],
    chat: [
      ["mossy", "#7dd3fc", "he's one hp"], ["kai_02", "#fca5a5", "no shot"], ["lunaa", "#d8b4fe", "WAIT"],
      ["benji", "#86efac", "NO WAY"], ["orbit", "#fcd34d", "CLIP IT"], ["zed", "#f9a8d4", "CLIP THAT 🔥🔥"], ["mika", "#7dd3fc", "WHAT 😭😭"],
    ],
  },
  {
    badge: "Podcast · 2h 14m", kind: "podcast episode", dot: "bg-orange-400", glow: "bg-orange-500/20",
    clip: "podcast", focusX: 50, crops: [{ x: 3, y: 4, w: 32, h: 81 }, { x: 68, y: 4, w: 30, h: 81 }],
    style: "Podcast Clip", layout: "stack", captions: "box", grade: "contrast(1.05)",
    line: ["Nobody", "talks", "about", "this", "part"], hook: "Wait for it…",
  },
  {
    badge: "Kick", live: true, viewers: 8_206, kind: "Kick stream", dot: "bg-green-400", glow: "bg-green-600/20",
    clip: "stream-kick", cam: "cam-kick", focusX: 50, crops: [CAM_CROP, { x: 34, y: 4, w: 32, h: 81 }],
    style: "One-word pop", layout: "bubble", captions: "pop", grade: "saturate(1.15) contrast(1.1)",
    line: ["CHAT", "IS", "GOING", "CRAZY"], emoji: "🤯",
    chat: [
      ["rue", "#86efac", "here we go"], ["nilo", "#fcd34d", "pushing alone??"], ["ash", "#7dd3fc", "LMAOOO"],
      ["vex", "#fca5a5", "💀💀💀"], ["tomo", "#d8b4fe", "HOW"], ["pip", "#f9a8d4", "clip it NOW"], ["june", "#86efac", "🤯🤯🤯"],
    ],
  },
  {
    badge: "YouTube · 38:20", kind: "YouTube video", dot: "bg-red-400", glow: "bg-amber-500/20",
    clip: "road", focusX: 66, crops: [{ x: 45, y: 4, w: 32, h: 81 }],
    style: "Cinematic", layout: "none", captions: "cinema", grade: "sepia(0.25) saturate(1.15) brightness(0.96)",
    line: ["and", "then", "it", "all", "changed"],
  },
];

// Facecam box per short layout (wide frames keep it in the corner).
const CAM: Partial<Record<Layout, string>> = {
  split:  "left-0 top-0 w-full h-[38%] rounded-none border-transparent",
  bubble: "left-[7%] top-[5%] w-[38%] h-[21%] rounded-[50%] border-white/80 shadow-[0_6px_20px_rgba(0,0,0,0.5)]",
};

// Per source: WIDE_MS of the 16:9 video (Vybe marks the moment at FOUND_MS),
// then the reframe (MORPH_MS) into a vertical short that plays for SHORT_MS
// with captions timed to the words. Clips are ~8.2 s, just over one cycle.
const FOUND_MS = 1900;
const WIDE_MS = 3200;
const MORPH_MS = 900;
const SHORT_MS = 4600;
const CYCLE_MS = WIDE_MS + SHORT_MS;
const CAPTION_START_MS = WIDE_MS + MORPH_MS + 150;
const PRELOAD_MS = 4000; // fetch each clip this long before its first turn
const STEP_MS = 50;
const EASE = "cubic-bezier(0.65,0,0.2,1)";

// Hype timeline: quiet chatter with one clear spike — the moment that gets clipped.
const PEAK = 0.7;
const BARS = Array.from({ length: 56 }, (_, i) => {
  const x = i / 55;
  const spike = Math.exp(-((x - PEAK) ** 2) / 0.0022);
  const noise = 0.16 + 0.14 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.6));
  return { hot: Math.abs(x - PEAK) < 0.06, h: Math.round(Math.min(1, noise + spike * 0.8) * 100) };
});

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Start time (ms into the cycle) of each caption word — longer words stay up longer, like speech. */
function wordTimes(line: string[]): number[] {
  const weights = line.map((w) => 0.7 + Math.min(w.length, 9) * 0.12);
  const total = weights.reduce((a, b) => a + b, 0);
  const span = CYCLE_MS - CAPTION_START_MS - 700; // leave the last word up a beat
  let acc = CAPTION_START_MS;
  return weights.map((w) => { const t = acc; acc += (w / total) * span; return t; });
}

export default function HeroDemo() {
  const [clock, setClock] = useState(0); // ms since the loop started, in STEP_MS steps
  const [visible, setVisible] = useState(true);
  const [tilt, setTilt] = useState<{ x: number; y: number } | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (reducedMotion()) {
      const r = setTimeout(() => setClock(CYCLE_MS - 300), 0); // static: show the finished short
      return () => clearTimeout(r);
    }
    // Wall-clock based (not "+1 per tick") so a throttled background tab
    // catches up instead of drifting. Pauses while scrolled out of view.
    let start = performance.now();
    let pausedAt: number | null = null;
    const t = setInterval(() => {
      if (pausedAt !== null) return;
      setClock(Math.floor((performance.now() - start) / STEP_MS) * STEP_MS);
    }, STEP_MS);
    const io = new IntersectionObserver(([e]) => {
      setVisible(e.isIntersecting);
      if (!e.isIntersecting && pausedAt === null) pausedAt = performance.now();
      else if (e.isIntersecting && pausedAt !== null) { start += performance.now() - pausedAt; pausedAt = null; }
    });
    if (frameRef.current) io.observe(frameRef.current);
    return () => { clearInterval(t); io.disconnect(); };
  }, []);

  function onTilt(e: React.PointerEvent) {
    if (e.pointerType !== "mouse" || !frameRef.current || reducedMotion()) return;
    const r = frameRef.current.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * 2 - 1;
    const y = ((e.clientY - r.top) / r.height) * 2 - 1;
    setTilt({ x: Math.max(-1, Math.min(1, x)), y: Math.max(-1, Math.min(1, y)) });
  }

  const srcIndex = Math.floor(clock / CYCLE_MS) % SOURCES.length;
  const src = SOURCES[srcIndex];
  const t = clock % CYCLE_MS;
  const short = t >= WIDE_MS;
  const found = !short && t >= FOUND_MS;
  // Captions begin once the reframe has settled, each word for as long as it'd take to say.
  const times = wordTimes(src.line);
  const word = short ? times.reduce((acc, at, i) => (t >= at ? i : acc), -1) : -1;
  const hookOn = short && t >= WIDE_MS + MORPH_MS;
  // "One-word pop" punches in on every other word.
  const punch = short && src.captions === "pop" && word >= 0 && word % 2 === 0;

  return (
    <div className="hero-blur-in [animation-delay:0.9s] relative mx-auto flex flex-col items-center">
      {/* Tinted glow — one pre-blurred layer per source, crossfaded */}
      {SOURCES.map((s, i) => (
        <div key={s.kind} aria-hidden
          className={`absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[80%] h-[70%] rounded-full blur-[100px] -z-10 transition-opacity duration-700 ${s.glow}`}
          style={{ opacity: i === srcIndex ? 1 : 0 }} />
      ))}

      {/* Fixed-height stage so the page never jumps while the frame reshapes */}
      <div aria-hidden className="hero-float flex items-center justify-center h-[356px] sm:h-[420px] lg:h-[460px] [perspective:1100px]"
        onPointerMove={onTilt} onPointerLeave={() => setTilt(null)}>
        <div ref={frameRef}
          className={`relative shrink-0 overflow-hidden bg-black border shadow-[0_40px_120px_rgba(0,0,0,0.75)]
            ${short
              ? "w-[200px] h-[356px] sm:w-[236px] sm:h-[420px] lg:w-[259px] lg:h-[460px] rounded-[2rem] border-white/[0.16] p-[6px]"
              : "w-[min(100vw-40px,400px)] h-[calc(min(100vw-40px,400px)*0.5625)] sm:w-[600px] sm:h-[338px] lg:w-[800px] lg:h-[450px] rounded-2xl border-white/[0.1] p-0"}`}
          style={{
            transform: tilt ? `rotateX(${(-tilt.y * 6).toFixed(2)}deg) rotateY(${(tilt.x * 9).toFixed(2)}deg)` : "none",
            transition: [
              `width ${MORPH_MS}ms ${EASE}`, `height ${MORPH_MS}ms ${EASE}`, `padding ${MORPH_MS}ms ${EASE}`, `border-radius ${MORPH_MS}ms ${EASE}`,
              "border-color 900ms ease",
              tilt ? "transform 80ms linear" : "transform 700ms cubic-bezier(0.22,1,0.36,1)",
            ].join(", "),
          }}>
          <div className={`relative w-full h-full overflow-hidden transition-[border-radius] duration-[900ms] ${short ? "rounded-[1.6rem]" : "rounded-2xl"}`}>
            {/* Footage — one stacked layer per source, mounted shortly before its first turn */}
            {SOURCES.map((s, i) => clock >= i * CYCLE_MS - PRELOAD_MS && (
              <Footage key={s.clip} src={s} active={i === srcIndex} playing={i === srcIndex && visible}
                short={i === srcIndex && short} punch={i === srcIndex && punch} />
            ))}

            {/* Cinematic letterbox */}
            <div className={`absolute inset-x-0 top-0 bg-black transition-all duration-700 ${short && src.layout === "none" ? "h-[11%]" : "h-0"}`} />
            <div className={`absolute inset-x-0 bottom-0 bg-black transition-all duration-700 ${short && src.layout === "none" ? "h-[11%]" : "h-0"}`} />

            {/* Player chrome (wide): badge, chat, crop marks, hype timeline */}
            <div className={`absolute inset-0 transition-opacity ${short ? "opacity-0 duration-200" : "opacity-100 duration-500"}`}>
              <div className="absolute inset-x-0 bottom-0 h-[34%] bg-gradient-to-t from-black/80 to-transparent" />
              <div className={`absolute left-2.5 top-2.5 sm:left-3.5 sm:top-3.5 flex items-center gap-1.5 text-[10px] sm:text-[11px] font-semibold text-white/90 bg-black/65 rounded-full px-2.5 py-1 transition-opacity duration-300 ${found && !src.live ? "opacity-0" : "opacity-100"}`}>
                {src.live && <span className="text-[9px] font-bold text-white bg-red-500 rounded px-1">LIVE</span>}
                <span className={`w-1.5 h-1.5 rounded-full ${src.dot}`} />
                {src.badge}
                {src.viewers && (
                  <span className="hidden sm:inline text-white/60 font-medium tabular-nums">
                    {(src.viewers + Math.floor(Math.min(t, WIDE_MS) / 400) * 37).toLocaleString("en-US")}
                  </span>
                )}
              </div>
              {src.chat && <Chat key={src.clip} lines={src.chat} t={t} dim={found} />}
              {src.crops.map((c, i) => <CropMark key={`${src.clip}-${i}`} crop={c} on={found} />)}
              <Timeline key={`tl-${src.clip}`} t={t} found={found || short} />
            </div>

            {/* Hook title */}
            {src.hook && (
              <div className={`absolute inset-x-0 top-[50%] -translate-y-1/2 flex justify-center transition-all duration-300 ${hookOn ? "opacity-100 scale-100" : "opacity-0 scale-90"}`}>
                <span className="[font-family:'Vybe_Bold',sans-serif] text-[14px] sm:text-[16px] text-black bg-[#FFE000] px-2.5 py-1 rounded-md -rotate-2 shadow-lg whitespace-nowrap">
                  {src.hook}
                </span>
              </div>
            )}

            {/* Captions — one look per style */}
            {short && <Captions key={src.kind} style={src.captions} line={src.line} word={word} emoji={src.emoji} />}

            {/* Player progress — fills across the short's runtime (transform = composited) */}
            <div className={`absolute inset-x-0 bottom-0 h-[3px] bg-white/15 transition-opacity duration-500 ${short ? "opacity-100" : "opacity-0"}`}>
              <div className="h-full w-full origin-left bg-white/85"
                style={{
                  transform: `scaleX(${short ? Math.min(1, (t - WIDE_MS) / SHORT_MS) : 0})`,
                  // The clock steps every STEP_MS; a matching linear transition makes it continuous.
                  transition: short ? `transform ${STEP_MS + 30}ms linear` : "none",
                }} />
            </div>

            {/* Glare */}
            <div className="absolute inset-0 pointer-events-none transition-opacity duration-300"
              style={{
                opacity: tilt ? 1 : 0,
                background: `radial-gradient(circle at ${tilt ? 50 + tilt.x * 40 : 25}% ${tilt ? 50 + tilt.y * 40 : 15}%, rgba(255,255,255,0.12), transparent 55%)`,
              }} />
          </div>
        </div>
      </div>

      {/* One-line caption under the frame */}
      <p className="mt-6 h-5 flex items-center gap-2 text-[13px] font-mono text-white/45">
        <span className={`w-1.5 h-1.5 rounded-full transition-colors duration-500 ${short || found ? "bg-violet-400" : src.dot}`} />
        <span key={`${src.kind}-${short}-${found}`} className="hero-blur-in">
          {short ? <>9:16 · <span className="text-white/75">{src.style}</span> style</> : found ? <span className="text-white/75">Best moment found</span> : `16:9 · ${src.kind}`}
        </span>
      </p>
    </div>
  );
}

// ─── Footage ──────────────────────────────────────────────────────────────────

/** One source's video(s), laid out for the wide player or for its short's layout. */
function Footage({ src, active, playing, short, punch }: { src: Source; active: boolean; playing: boolean; short: boolean; punch: boolean }) {
  const ref = useRef<HTMLDivElement>(null);

  // Each turn starts its clips from the top, so picture and captions line up.
  useEffect(() => {
    if (!active) return;
    ref.current?.querySelectorAll("video").forEach((v) => { v.currentTime = 0; });
  }, [active]);

  useEffect(() => {
    const videos = ref.current?.querySelectorAll("video") ?? [];
    if (!playing || reducedMotion()) return;
    // Autoplay needs the muted *property*, which server-rendered markup lacks.
    // If the browser still refuses (e.g. low-power mode) the poster stays up.
    videos.forEach((v) => { v.muted = true; v.play().catch(() => {}); });
    return () => videos.forEach((v) => v.pause());
  }, [playing]);

  const stack = src.layout === "stack";
  const move = `top ${MORPH_MS}ms ${EASE}, height ${MORPH_MS}ms ${EASE}, transform ${MORPH_MS}ms ${EASE}, object-position ${MORPH_MS}ms ${EASE}`;
  // The main video fills the frame, except below a split-screen facecam or as the top half of a stack.
  const main = !short ? { top: "0%", height: "100%" }
    : src.layout === "split" ? { top: "38%", height: "62%" }
    : stack ? { top: "0%", height: "50%" }
    : { top: "0%", height: "100%" };

  return (
    <div ref={ref} className="absolute inset-0 transition-opacity duration-500" style={{ opacity: active ? 1 : 0 }}>
      <div className="absolute inset-0"
        style={{
          filter: short ? src.grade : "none",
          transform: punch ? "scale(1.1)" : "scale(1)",
          transition: "filter 700ms ease, transform 220ms cubic-bezier(0.2,1.4,0.4,1)",
        }}>
        <div className="absolute inset-x-0 overflow-hidden" style={{ ...main, transition: move }}>
          <Clip name={src.clip} style={{
            objectPosition: `${short ? (stack ? 0 : src.focusX) : 50}% 50%`,
            transform: short && stack ? "scale(1.45)" : "scale(1)", transformOrigin: "4% 22%", transition: move,
          }} />
        </div>
        {/* Second podcast host: slides up from below as the bottom half */}
        {stack && (
          <div className="absolute inset-x-0 h-1/2 overflow-hidden border-t border-white/30" style={{ top: short ? "50%" : "100%", transition: move }}>
            <Clip name={src.clip} style={{ objectPosition: "100% 50%", transform: "scale(1.45)", transformOrigin: "100% 30%" }} />
          </div>
        )}
      </div>
      {src.cam && (
        <div className={`absolute overflow-hidden border-2 bg-[#0c0f18] transition-all duration-[900ms] ease-[cubic-bezier(0.65,0,0.2,1)]
          ${short ? CAM[src.layout] : "left-[2%] top-[56%] w-[24%] h-[29%] rounded-lg border-white/25"}`}>
          <Clip name={src.cam} />
        </div>
      )}
    </div>
  );
}

function Clip({ name, style }: { name: string; style?: React.CSSProperties }) {
  return (
    <video src={`/landing/${name}.mp4`} poster={`/landing/${name}.webp`} muted loop playsInline preload="auto" tabIndex={-1}
      disablePictureInPicture className="absolute inset-0 w-full h-full object-cover pointer-events-none" style={style} />
  );
}

// ─── Player chrome ────────────────────────────────────────────────────────────

/** Live chat over the stream: a message every so often, then a burst at the big moment. */
function Chat({ lines, t, dim }: { lines: NonNullable<Source["chat"]>; t: number; dim: boolean }) {
  const at = [0, 500, 1100, 1550, 1800, 2050, 2350];
  return (
    <div className={`hidden sm:flex absolute right-3.5 top-3.5 bottom-[20%] w-[25%] flex-col justify-end gap-1.5 text-left transition-opacity duration-500 [mask-image:linear-gradient(to_bottom,transparent,black_35%)] ${dim ? "opacity-80" : "opacity-100"}`}>
      {lines.map(([name, color, text], i) => t >= at[i] && (
        <p key={name} className="hero-chat self-start max-w-full rounded-lg bg-black/55 px-2 py-1 text-[11px] lg:text-[12px] leading-snug text-white/90">
          <span className="font-semibold" style={{ color }}>{name}</span> {text}
        </p>
      ))}
    </div>
  );
}

/** Corner brackets that snap onto what the short will be cut from. */
function CropMark({ crop, on }: { crop: Crop; on: boolean }) {
  const corner = "absolute w-3.5 h-3.5 sm:w-5 sm:h-5 border-white";
  return (
    <div className="absolute rounded-lg bg-white/[0.07] ring-1 ring-white/40"
      style={{
        left: `${crop.x}%`, top: `${crop.y}%`, width: `${crop.w}%`, height: `${crop.h}%`,
        opacity: on ? 1 : 0, transform: on ? "scale(1)" : "scale(1.12)",
        transition: "opacity 250ms ease, transform 500ms cubic-bezier(0.22,1,0.36,1)",
      }}>
      <span className={`${corner} left-0 top-0 border-l-2 border-t-2 rounded-tl-lg`} />
      <span className={`${corner} right-0 top-0 border-r-2 border-t-2 rounded-tr-lg`} />
      <span className={`${corner} left-0 bottom-0 border-l-2 border-b-2 rounded-bl-lg`} />
      <span className={`${corner} right-0 bottom-0 border-r-2 border-b-2 rounded-br-lg`} />
    </div>
  );
}

/** Scan bar: the playhead sweeps the video's hype level and stops on the spike. */
function Timeline({ t, found }: { t: number; found: boolean }) {
  const p = Math.min(1, t / FOUND_MS);
  const head = (1 - (1 - p) ** 2) * PEAK;
  return (
    <div className="absolute inset-x-3 sm:inset-x-4 bottom-2 sm:bottom-3 h-[10%]">
      <div className="flex items-end gap-px sm:gap-[2px] h-full">
        {BARS.map((b, i) => (
          <span key={i} className={`flex-1 rounded-[1px] transition-colors duration-300 ${found && b.hot ? "bg-violet-400" : i / 55 <= head ? "bg-white/70" : "bg-white/25"}`}
            style={{ height: `${b.h}%` }} />
        ))}
      </div>
      <span className="absolute -top-1 bottom-0 w-[2px] rounded bg-white"
        style={{ left: `${head * 100}%`, transition: `left ${STEP_MS + 30}ms linear` }} />
    </div>
  );
}

// ─── Captions ─────────────────────────────────────────────────────────────────

function Captions({ style, line, word, emoji }: { style: CaptionStyle; line: string[]; word: number; emoji?: string }) {
  if (style === "pop") {
    if (word < 0) return null;
    return (
      <div className="absolute inset-x-0 top-[66%] -translate-y-1/2 flex justify-center">
        <span key={word}
          className="hero-pop [font-family:'Vybe_Round',sans-serif] text-[40px] sm:text-[46px] leading-none text-[#34C759] [paint-order:stroke_fill] [-webkit-text-stroke:7px_#000] drop-shadow-[0_4px_0_rgba(0,0,0,0.6)]">
          {line[word]}{word === line.length - 1 && emoji ? <span className="[-webkit-text-stroke:0] ml-1">{emoji}</span> : null}
        </span>
      </div>
    );
  }

  if (style === "box") {
    if (word < 0) return null;
    return (
      <div className="absolute inset-x-4 top-[88%] -translate-y-1/2 text-center leading-[1.5]">
        <span className="[box-decoration-break:clone] bg-black/80 rounded-md px-2 py-0.5 [font-family:'Vybe_Sans',sans-serif] text-[14px] sm:text-[15px] text-white">
          {line.slice(0, word + 1).join(" ")}
        </span>
      </div>
    );
  }

  if (style === "cinema") {
    return (
      <div className="absolute inset-x-4 top-[80%] -translate-y-1/2 text-center">
        <p className="[font-family:'Vybe_Serif',serif] italic text-[18px] sm:text-[20px] text-white/95 [text-shadow:0_2px_12px_rgba(0,0,0,0.8)] tracking-wide">
          {line.map((w, i) => (
            <span key={i} className={`inline-block mx-[2px] transition-all duration-500 ${i > word ? "opacity-0 blur-sm translate-y-1" : "opacity-100 blur-0"}`}>{w}</span>
          ))}
        </p>
      </div>
    );
  }

  // karaoke
  return (
    <div className="absolute inset-x-3 top-[70%] text-center leading-[1.05]">
      {line.map((w, i) => (
        <span key={i}
          className={`inline-block mx-[3px] [font-family:'Vybe_Impact',sans-serif] text-[24px] sm:text-[27px] [paint-order:stroke_fill] [-webkit-text-stroke:5px_#000]
            transition-all duration-200 ease-out ${
            i > word ? "opacity-0 scale-50" : i === word ? "opacity-100 scale-110 text-[#FFE000]" : "opacity-100 scale-100 text-white"
          }`}>
          {w}
        </span>
      ))}
    </div>
  );
}
