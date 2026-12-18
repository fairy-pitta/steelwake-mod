/**
 * Diagnostics reporter — errors, crashes, device / browser / GPU details and frame-rate samples, sent to the
 * game's own Cloudflare Worker (ranking/worker.js: POST /v1/t → D1 table `telemetry`; read it with
 * ranking/telemetry.sh) so problems on devices we cannot test ourselves can be investigated.
 *
 *  - Opt-out: Settings → Data → Send diagnostics (`settings.diagnostics`, on by default). Off: nothing is
 *    sent, queued events are dropped and the crash record is removed.
 *  - Anonymous: a random id per page load (never stored, unrelated to the ranking id), no cookies
 *    (credentials: 'omit'); the worker keeps no IP address, only a daily-salted hash for rate limits.
 *  - Cheap and safe: never throws, never blocks a frame. Events are batched (≤ 25 per request, text/plain so
 *    there is no CORS preflight) and sent after a few seconds or when the page is hidden; identical errors
 *    are counted (extra.count) instead of re-sent; at most 60 events per page load.
 *  - Lazy on the landing page: src/landing/main.ts imports this module only when something goes wrong there,
 *    when a crash record is found, or when the game boots (the game chunk imports it statically).
 *  - Local hosts (localhost / 127.0.0.1: dev server, Lighthouse, capture tooling) send nothing unless
 *    localStorage `sw.tm.local` is '1', so test runs do not pollute the data.
 *
 * Crash detection (`unclean_exit`): while the game runs, a small record in localStorage (`sw.tm.live`) is
 * refreshed every 5 s and marked clean whenever the page is hidden or closed (mobile browsers discard
 * background tabs: that is not a crash). A record still "live" on a later page load means the page died
 * while visible (renderer crash, out-of-memory kill, hang); it is reported once and removed. A game that is
 * still running in another tab answers a BroadcastChannel ping, so it is not mistaken for a crash.
 *
 * Hooks: telemetry.frame(engine, playing, stage) once per rendered frame; telemetry.gpuLost(info) and
 * telemetry.gpuError(message) for WebGPU device loss / uncaptured errors; telemetry.setContext({ renderer,
 * adapter, quality, … }) for whatever the renderer knows best.
 */
import { ONLINE, ONLINE_API } from './online';
import { safeStorage, settings } from './settings';

export type TelemetryKind =
  | 'session_start'
  | 'error'
  | 'unhandledrejection'
  | 'resource'
  | 'chunk_load'
  | 'boot_fail'
  | 'webgl_lost'
  | 'gpu_lost'
  | 'gpu_error'
  | 'sw_error'
  | 'perf'
  | 'unclean_exit'
  | 'warn';

export type TelemetryExtra = Record<string, unknown>;

/** Dynamic state attached to every event (extra.ctx). `adapter` goes into the device details instead. */
export interface TelemetryContext {
  /** 'webgpu' | 'webgl' (derived from the engine when not set). */
  renderer?: string;
  /** WebGPU adapter details as the renderer saw them (vendor / architecture / description …). */
  adapter?: TelemetryExtra;
  quality?: string;
  stage?: number | string;
  playing?: boolean;
  [key: string]: unknown;
}

/** What the frame hook reads from the engine — all optional, so it fits the WebGL and the WebGPU engine. */
export interface EngineLike {
  readonly fps?: number;
  readonly scale?: number;
  readonly quality?: { readonly level?: string };
  readonly backend?: string;
  stats?(): { calls?: number; triangles?: number; frameMs?: number; pixelRatio?: number };
}

interface TmEvent {
  kind: TelemetryKind;
  seq: number;
  ts: number;
  message?: string;
  stack?: string;
  src?: string;
  extra?: TelemetryExtra;
}

interface LiveRecord {
  session: string;
  started: number;
  lastBeat: number;
  visible: boolean;
  clean: boolean;
  app?: string;
  page?: string;
  stage?: number | string;
  playing?: boolean;
  quality?: string;
  renderer?: string;
  fps?: number;
  heapMB?: number;
  heapLimitMB?: number;
}

const ENDPOINT = `${ONLINE_API}/v1/t`;
const LIVE_KEY = 'sw.tm.live';
const LOCAL_KEY = 'sw.tm.local';
const CHANNEL = 'sw.tm';
const MAX_EVENTS = 60;
const MAX_PERF = 12;
const MAX_BATCH = 25;
const MAX_BATCH_CHARS = 48_000;
const FLUSH_MS = 4000;
const BEAT_MS = 5000;
/** Frame-time histogram bucket limits (ms); the last bucket is everything slower. Slow = over 34 ms (< 30 fps). */
const HIST = [17.5, 20.5, 25.5, 34, 50, 100];
const SLOW_BUCKET = 4;
/** Kinds whose repeats are counted instead of sent again. */
const DEDUPE = new Set<TelemetryKind>(['error', 'unhandledrejection', 'resource', 'chunk_load', 'boot_fail', 'webgl_lost', 'gpu_lost', 'gpu_error', 'sw_error', 'warn']);
const NOISE = /(chrome|moz|safari(-web)?)-extension:\/\/|ResizeObserver loop/;

const LOCAL = typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

function enabled(): boolean {
  return ONLINE && settings.get().diagnostics !== false && (!LOCAL || safeStorage.get(LOCAL_KEY) === '1');
}

const r1 = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : undefined);
const r2 = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined);
const clip = (s: unknown, n: number): string | undefined => (typeof s === 'string' && s ? s.slice(0, n) : undefined);

function randomId(): string {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** package.json version (the page footer, set by postbuild) + the commit the CI built (VITE_BUILD_ID). */
function appVersion(): string {
  const v = document.getElementById('sw-version')?.textContent?.trim() || '0';
  const build = String(import.meta.env.VITE_BUILD_ID ?? '').slice(0, 7);
  return v + (build ? `+${build}` : '') + (import.meta.env.DEV ? '-dev' : LOCAL ? '-local' : '');
}

function heap(): { heapMB?: number; heapLimitMB?: number } {
  const m = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  return m ? { heapMB: r1(m.usedJSHeapSize / 1048576), heapLimitMB: Math.round(m.jsHeapSizeLimit / 1048576) } : {};
}

function describe(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) return { message: `${err.name}: ${err.message}`, stack: err.stack };
  if (typeof Event !== 'undefined' && err instanceof Event) {
    const t = err.target as Element | null;
    return { message: `Event: ${err.type}${t && 'tagName' in t ? ` <${t.tagName.toLowerCase()}>` : ''}` };
  }
  if (err && typeof err === 'object') {
    const o = err as { name?: unknown; message?: unknown; stack?: unknown };
    if (typeof o.message === 'string') {
      return { message: (typeof o.name === 'string' ? `${o.name}: ` : '') + o.message, stack: typeof o.stack === 'string' ? o.stack : undefined };
    }
    try {
      return { message: JSON.stringify(err).slice(0, 600) };
    } catch {
      /* cyclic */
    }
  }
  return { message: String(err) };
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([p, new Promise<undefined>((r) => setTimeout(r, ms))]);

// ───────────────────────────────────────────────────────────── device details

const matches = (q: string): boolean => typeof matchMedia === 'function' && matchMedia(q).matches;

/** Cheap, synchronous part (any event carries it). */
function baseDevice(): TelemetryExtra {
  const n = navigator as Navigator & {
    deviceMemory?: number;
    standalone?: boolean;
    connection?: { effectiveType?: string; saveData?: boolean };
  };
  const s = screen;
  return {
    screen: [s.width, s.height],
    avail: [s.availWidth, s.availHeight],
    viewport: [innerWidth, innerHeight],
    dpr: r2(devicePixelRatio),
    colorDepth: s.colorDepth,
    orientation: s.orientation?.type,
    cores: n.hardwareConcurrency,
    memory: n.deviceMemory,
    touch: n.maxTouchPoints,
    pointer: matches('(pointer: coarse)') ? 'coarse' : matches('(pointer: fine)') ? 'fine' : 'none',
    displayMode: ['fullscreen', 'standalone', 'minimal-ui'].find((m) => matches(`(display-mode: ${m})`)) ?? 'browser',
    standalone: n.standalone === true || matches('(display-mode: standalone)'),
    hdr: matches('(dynamic-range: high)'),
    p3: matches('(color-gamut: p3)'),
    net: n.connection ? { type: n.connection.effectiveType, saveData: n.connection.saveData } : undefined,
    webgpu: 'gpu' in n,
    isolated: typeof crossOriginIsolated === 'boolean' ? crossOriginIsolated : undefined,
    sw: !!n.serviceWorker?.controller,
    quality: settings.get().quality,
  };
}

interface GpuAdapterLike {
  readonly info?: Record<string, unknown>;
  readonly features?: Iterable<string>;
  readonly limits?: Record<string, number>;
  readonly isFallbackAdapter?: boolean;
  requestAdapterInfo?(): Promise<Record<string, unknown>>;
}

/** WebGPU adapter details, without creating a device. null: navigator.gpu exists but no adapter. */
async function gpuAdapter(): Promise<TelemetryExtra | null | undefined> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<GpuAdapterLike | null> } }).gpu;
  if (!gpu) return undefined;
  try {
    const a = await within(gpu.requestAdapter(), 3000);
    if (a === undefined) return { error: 'timeout' };
    if (!a) return null;
    const info = a.info ?? (a.requestAdapterInfo ? await within(a.requestAdapterInfo(), 1000) : undefined) ?? {};
    const l = a.limits ?? {};
    return {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
      fallback: a.isFallbackAdapter ?? info.isFallbackAdapter,
      features: a.features ? [...a.features].sort() : undefined,
      limits: {
        maxTextureDimension2D: l.maxTextureDimension2D,
        maxBufferSize: l.maxBufferSize,
        maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
        maxComputeWorkgroupStorageSize: l.maxComputeWorkgroupStorageSize,
        maxComputeInvocationsPerWorkgroup: l.maxComputeInvocationsPerWorkgroup,
        maxColorAttachmentBytesPerSample: l.maxColorAttachmentBytesPerSample,
      },
    };
  } catch (e) {
    return { error: describe(e).message.slice(0, 200) };
  }
}

/**
 * WebGL renderer string from a throwaway 1×1 canvas, released at once (WEBGL_lose_context). The game's own
 * canvas is never touched: getContext() on it could create a context of the wrong kind for the renderer.
 */
function webglInfo(): TelemetryExtra | null {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const gl2 = c.getContext('webgl2');
    const gl = (gl2 ?? c.getContext('webgl')) as WebGLRenderingContext | null;
    if (!gl) return null;
    // Firefox deprecates the debug extension (and warns about it); its RENDERER is the same string.
    const dbg = /Firefox\//.test(navigator.userAgent) ? null : gl.getExtension('WEBGL_debug_renderer_info');
    const out = {
      v: gl2 ? 2 : 1,
      vendor: gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) as string,
      renderer: gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) as string,
      maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
      maxSamples: gl2 ? (gl2.getParameter(gl2.MAX_SAMPLES) as number) : undefined,
    };
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return out;
  } catch {
    return null;
  }
}

/** User-Agent client hints (Chromium): low-entropy values plus a few high-entropy ones. */
async function uaHints(): Promise<TelemetryExtra | null> {
  const d = (navigator as unknown as {
    userAgentData?: { brands?: unknown; mobile?: boolean; platform?: string; getHighEntropyValues?(h: string[]): Promise<TelemetryExtra> };
  }).userAgentData;
  if (!d) return null;
  const low: TelemetryExtra = { brands: d.brands, mobile: d.mobile, platform: d.platform };
  try {
    const high = d.getHighEntropyValues ? await within(d.getHighEntropyValues(['platformVersion', 'model', 'fullVersionList', 'architecture']), 1500) : undefined;
    return { ...low, ...high };
  } catch {
    return low;
  }
}

// ───────────────────────────────────────────────────────────── reporter

interface Perf {
  frames: number;
  ms: number;
  hist: number[];
}
const newPerf = (): Perf => ({ frames: 0, ms: 0, hist: HIST.map(() => 0).concat(0) });

class Telemetry {
  /** Random id of this page load. */
  readonly session = randomId();
  private seq = 0;
  private total = 0;
  private queue: TmEvent[] = [];
  private timer = 0;
  /** While session_start collects device details, flushes wait (up to this time). */
  private holdUntil = 0;
  private installed = false;
  private started = false;
  private live = false;
  private startedAt = 0;
  private beatTimer = 0;
  private channel: BroadcastChannel | null = null;
  private readonly seen = new WeakSet<object>();
  private readonly repeats = new Map<string, { ev: TmEvent; sends: number }>();
  private readonly ctx: TelemetryContext = {};
  private device: TelemetryExtra | null = null;
  private uach: TelemetryExtra | null = null;
  private engine: EngineLike | null = null;
  private lastFrame = 0;
  private perf = newPerf();
  private perfCount = 0;
  private perfAt = 0;
  /** Crashed sessions already handled by this page (the landing page and the game boot both check). */
  private readonly crashes = new Set<string>();

  /** Global error capture + page lifecycle (idempotent). */
  install(): void {
    if (this.installed || typeof window === 'undefined') return;
    this.installed = true;
    try {
      const onEvent = (e: Event): void => this.handleEvent(e);
      addEventListener('error', onEvent, true); // capture: also failed <script>/<link>/<img> loads
      addEventListener('unhandledrejection', onEvent);
      addEventListener('pagehide', () => this.hidden(true));
      addEventListener('pageshow', (e) => {
        if ((e as PageTransitionEvent).persisted) this.shown();
      });
      document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? this.hidden(false) : this.shown()));
      settings.subscribe((s, changed) => {
        if (!changed.includes('diagnostics')) return;
        if (s.diagnostics) this.beat();
        else {
          this.queue.length = 0;
          this.clearRecord();
        }
      });
    } catch {
      /* never break the page */
    }
  }

  /** The game is booting (after Play): session_start with device details, crash watch on. */
  sessionStart(): void {
    try {
      this.install();
      void this.checkUncleanExit(); // the previous game's record, before this one replaces it
      this.live = true;
      this.startedAt ||= Date.now();
      this.lastFrame = 0;
      this.answerPings();
      this.beat();
      if (!this.beatTimer) this.beatTimer = window.setInterval(() => this.beat(), BEAT_MS);
      if (this.started || !enabled()) return;
      this.started = true;
      this.holdUntil = Date.now() + 6000;
      const nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
      this.push('session_start', undefined, undefined, undefined, {
        sinceLoadMs: Math.round(performance.now()),
        navigation: nav?.type,
        settings: { quality: settings.get().quality, lang: settings.get().lang, autoFullscreen: settings.get().autoFullscreen },
      });
      void (async () => {
        const [uach, adapter] = await Promise.all([uaHints(), gpuAdapter()]);
        this.uach = uach;
        this.device = { ...baseDevice(), adapter: this.ctx.adapter ?? adapter, webgl: webglInfo() };
      })()
        .catch(() => {})
        .finally(() => {
          this.holdUntil = 0;
          this.flush();
        });
    } catch {
      /* ignore */
    }
  }

  /** The player left the game (back to the title): last perf sample, crash watch off. */
  sessionEnd(): void {
    try {
      this.perfReport(10e3, true);
      this.live = false;
      clearInterval(this.beatTimer);
      this.beatTimer = 0;
      this.clearRecord();
      this.engine = null;
      this.lastFrame = 0;
      this.flush();
    } catch {
      /* ignore */
    }
  }

  setContext(partial: Partial<TelemetryContext>): void {
    try {
      Object.assign(this.ctx, partial);
      if (partial.adapter && this.device) this.device = { ...this.device, adapter: partial.adapter };
    } catch {
      /* ignore */
    }
  }

  report(kind: TelemetryKind, message?: string, extra?: TelemetryExtra): void {
    try {
      this.push(kind, message, undefined, undefined, extra);
    } catch {
      /* ignore */
    }
  }

  /** An exception (or anything thrown / rejected) as `kind` (default 'error'). */
  error(err: unknown, extra?: TelemetryExtra, kind: TelemetryKind = 'error', src?: string): void {
    try {
      const { message, stack } = describe(err);
      if (NOISE.test(`${message} ${stack ?? ''} ${src ?? ''}`)) return;
      this.push(kind, message, stack, src, extra);
    } catch {
      /* ignore */
    }
  }

  /** WebGPU: device.lost resolved (GPUDeviceLostInfo). */
  gpuLost(info?: { reason?: string; message?: string } | null, extra?: TelemetryExtra): void {
    this.report('gpu_lost', info?.message || 'GPU device lost', { reason: info?.reason, ...extra });
  }

  /** WebGPU: uncapturederror / popErrorScope() message (repeats are counted, not re-sent). */
  gpuError(message: string, extra?: TelemetryExtra): void {
    this.report('gpu_error', String(message), extra);
  }

  /** window 'error' (capture: resources too) / 'unhandledrejection' events, also those buffered by the landing page. */
  handleEvent(e: Event): void {
    try {
      if (this.seen.has(e)) return;
      this.seen.add(e);
      if (e.type === 'unhandledrejection') return this.error((e as PromiseRejectionEvent).reason, undefined, 'unhandledrejection');
      if (e.type !== 'error') return;
      const t = e.target;
      if (t instanceof Element) return this.resource(t);
      const ee = e as ErrorEvent;
      const src = ee.filename ? `${ee.filename}:${ee.lineno}:${ee.colno}` : undefined;
      if (ee.error != null) return this.error(ee.error, undefined, 'error', src);
      if (!ee.message || (ee.message === 'Script error.' && !src)) return; // opaque cross-origin error
      if (!NOISE.test(`${ee.message} ${src ?? ''}`)) this.push('error', ee.message, undefined, src);
    } catch {
      /* ignore */
    }
  }

  /**
   * Once per rendered frame: frame-time statistics while `playing` (perf event after 60 s of play for the
   * first three, then every 5 min, and a last one when the game ends); the engine is read only then.
   */
  frame(engine: EngineLike | null | undefined, playing: boolean, stage?: number | string): void {
    const now = performance.now();
    const ms = this.lastFrame ? now - this.lastFrame : 0;
    this.lastFrame = now;
    this.engine = engine ?? null;
    if (this.ctx.playing !== playing) this.ctx.playing = playing;
    if (stage !== undefined && this.ctx.stage !== stage) this.ctx.stage = stage;
    if (!playing || ms <= 0 || ms > 1000) return; // paused / menus / back from a hidden tab
    const p = this.perf;
    p.frames++;
    p.ms += ms;
    let i = 0;
    while (i < HIST.length && ms > HIST[i]) i++;
    p.hist[i]++;
    if (p.ms >= (this.perfCount < 3 ? 60e3 : 300e3)) this.perfReport(60e3, false);
  }

  /** Report the record of a game page that died while visible (see the header). */
  async checkUncleanExit(): Promise<void> {
    try {
      const rec = readRecord();
      if (!rec || rec.session === this.session || this.crashes.has(rec.session)) return;
      this.crashes.add(rec.session);
      if (rec.clean || !rec.visible || !enabled()) {
        safeStorage.remove(LIVE_KEY); // closed / hidden normally, or diagnostics off
        return;
      }
      if (await this.isAlive(rec)) return;
      const cur = readRecord();
      if (cur?.session === rec.session) safeStorage.remove(LIVE_KEY);
      else if (cur?.session !== this.session) return; // another tab handled it meanwhile
      const { session, started, lastBeat, ...rest } = rec;
      this.push('unclean_exit', `page ended unexpectedly while visible (${rec.playing ? 'in battle' : 'in menus'})`, undefined, undefined, {
        ...rest,
        crashed: session,
        lastBeat,
        upS: Math.round((lastBeat - started) / 1000),
        agoS: Math.round((Date.now() - lastBeat) / 1000),
      });
      this.flush();
    } catch {
      /* ignore */
    }
  }

  /** Send what is queued: fetch(keepalive), or sendBeacon while the page is going away. */
  flush(unloading = false): void {
    try {
      if (this.timer) clearTimeout(this.timer);
      this.timer = 0;
      if (!enabled()) {
        this.queue.length = 0;
        return;
      }
      if (!unloading && this.holdUntil > Date.now()) return void this.schedule();
      while (this.queue.length) {
        const batch: TmEvent[] = [];
        let size = 0;
        while (this.queue.length && batch.length < MAX_BATCH) {
          const n = JSON.stringify(this.queue[0]).length;
          if (batch.length && size + n > MAX_BATCH_CHARS) break;
          batch.push(this.queue.shift()!);
          size += n;
        }
        this.send(
          JSON.stringify({
            v: 1,
            s: this.session,
            app: appVersion(),
            page: location.pathname,
            lang: document.documentElement.lang || undefined,
            ua: navigator.userAgent,
            uach: this.uach ?? undefined,
            device: this.device ?? (this.device = baseDevice()),
            events: batch,
          }),
          unloading,
        );
      }
    } catch {
      /* ignore */
    }
  }

  // ─────────────────────────────────────────────────────────── internals

  private push(kind: TelemetryKind, message?: string, stack?: string, src?: string, extra?: TelemetryExtra): void {
    if (!enabled()) return;
    const key = DEDUPE.has(kind) ? `${kind}|${message}|${src ?? stack?.split('\n', 2).join('|') ?? ''}` : '';
    const prev = key ? this.repeats.get(key) : undefined;
    if (prev && this.queue.includes(prev.ev)) {
      prev.ev.extra = { ...prev.ev.extra, count: ((prev.ev.extra?.count as number | undefined) ?? 1) + 1 };
      return;
    }
    if (prev && prev.sends >= 3) return; // already sent three times: enough
    if (this.total >= MAX_EVENTS) return;
    this.total++;
    const ctx = { ...this.ctx, adapter: undefined, renderer: this.ctx.renderer ?? backendOf(this.engine) };
    const ev: TmEvent = {
      kind,
      seq: ++this.seq,
      ts: Date.now(),
      message: clip(message, 600),
      stack: clip(stack, 4000),
      src: clip(src, 300),
      extra: { ...extra, ...(prev ? { repeat: true } : null), ctx },
    };
    if (key) this.repeats.set(key, { ev, sends: (prev?.sends ?? 0) + 1 });
    this.queue.push(ev);
    if (this.queue.length >= 10) this.flush();
    else this.schedule();
  }

  private schedule(): void {
    if (this.timer || typeof window === 'undefined') return;
    const wait = Math.max(FLUSH_MS, this.holdUntil - Date.now());
    this.timer = window.setTimeout(() => {
      this.timer = 0;
      this.flush();
    }, wait);
  }

  private send(body: string, unloading: boolean): void {
    if (unloading && typeof navigator.sendBeacon === 'function') {
      try {
        if (navigator.sendBeacon(ENDPOINT, body)) return; // text/plain;charset=UTF-8
      } catch {
        /* fall through */
      }
    }
    try {
      fetch(ENDPOINT, {
        method: 'POST',
        body,
        mode: 'cors',
        credentials: 'omit',
        keepalive: body.length < 60_000,
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      }).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  private resource(el: Element): void {
    const tag = el.tagName.toLowerCase();
    if (tag === 'link' && /prefetch|preconnect/.test((el as HTMLLinkElement).rel)) return; // hints only
    const url = (el as HTMLImageElement).currentSrc || (el as HTMLScriptElement).src || (el as HTMLLinkElement).href || '';
    if (!url) return;
    let path = url;
    try {
      const u = new URL(url, location.href);
      path = u.origin === location.origin ? u.pathname : u.origin + u.pathname;
    } catch {
      /* keep */
    }
    this.push('resource', `<${tag}> failed to load: ${path}`, undefined, path, { tag, online: navigator.onLine });
  }

  /**
   * Frame-time sample of at least `minMs` of play. At most one a minute, except the `final` one (game left /
   * page closed); the page being hidden sends one too (a phone may discard the tab afterwards).
   */
  private perfReport(minMs: number, final: boolean): void {
    const p = this.perf;
    if (p.ms < minMs || this.perfCount >= MAX_PERF || (!final && Date.now() - this.perfAt < 60e3)) return;
    this.perf = newPerf();
    this.perfCount++;
    this.perfAt = Date.now();
    const e = this.engine;
    let st: ReturnType<NonNullable<EngineLike['stats']>> | undefined;
    try {
      st = e?.stats?.();
    } catch {
      /* engine gone */
    }
    const pct = (q: number): number => {
      let acc = 0;
      for (let i = 0; i < p.hist.length; i++) if ((acc += p.hist[i]) >= q * p.frames) return HIST[i] ?? 1000;
      return 1000;
    };
    const slow = p.hist.slice(SLOW_BUCKET).reduce((a, b) => a + b, 0);
    this.push('perf', undefined, undefined, undefined, {
      secs: Math.round(p.ms / 1000),
      frames: p.frames,
      fps: r1((p.frames * 1000) / p.ms),
      slowPct: r1((100 * slow) / p.frames),
      p50: pct(0.5),
      p95: pct(0.95),
      hist: p.hist,
      emaFps: r1(e?.fps),
      scale: r2(e?.scale),
      quality: e?.quality?.level,
      pixelRatio: r2(st?.pixelRatio),
      calls: st?.calls,
      tris: st?.triangles,
      cpuMs: r2(st?.frameMs),
      ...heap(),
      final,
    });
  }

  private hidden(unload: boolean): void {
    try {
      this.perfReport(10e3, unload);
      this.beat(true);
      this.flush(true);
    } catch {
      /* ignore */
    }
  }

  private shown(): void {
    this.lastFrame = 0;
    this.beat();
  }

  /** Refresh the crash-detection record (clean = hidden / closing: a later disappearance is no crash). */
  private beat(clean = false): void {
    if (!this.live || !enabled()) return;
    const visible = document.visibilityState === 'visible';
    const rec: LiveRecord = {
      session: this.session,
      started: this.startedAt,
      lastBeat: Date.now(),
      visible,
      clean: clean || !visible,
      app: appVersion(),
      page: location.pathname,
      stage: this.ctx.stage,
      playing: this.ctx.playing,
      quality: this.engine?.quality?.level ?? this.ctx.quality,
      renderer: this.ctx.renderer ?? backendOf(this.engine),
      fps: r1(this.engine?.fps),
      ...heap(),
    };
    safeStorage.set(LIVE_KEY, JSON.stringify(rec));
  }

  private clearRecord(): void {
    if (readRecord()?.session === this.session) safeStorage.remove(LIVE_KEY);
  }

  private answerPings(): void {
    if (this.channel || typeof BroadcastChannel !== 'function') return;
    try {
      const ch = new BroadcastChannel(CHANNEL);
      ch.onmessage = (e: MessageEvent<{ ping?: string }>) => {
        if (this.live && e.data?.ping === this.session) ch.postMessage({ pong: this.session });
      };
      this.channel = ch;
    } catch {
      /* ignore */
    }
  }

  /** Is the game of that record still running in another tab? */
  private isAlive(rec: LiveRecord): Promise<boolean> {
    if (typeof BroadcastChannel !== 'function') return Promise.resolve(Date.now() - rec.lastBeat < 3 * BEAT_MS);
    return new Promise((resolve) => {
      const ch = new BroadcastChannel(CHANNEL);
      const done = (alive: boolean): void => {
        clearTimeout(timer);
        ch.close();
        resolve(alive);
      };
      const timer = setTimeout(() => done(false), 1500);
      ch.onmessage = (e: MessageEvent<{ pong?: string }>) => {
        if (e.data?.pong === rec.session) done(true);
      };
      ch.postMessage({ ping: rec.session });
    });
  }
}

function readRecord(): LiveRecord | null {
  try {
    const v = JSON.parse(safeStorage.get(LIVE_KEY) || 'null') as LiveRecord | null;
    return v && typeof v === 'object' && typeof v.session === 'string' && typeof v.lastBeat === 'number' ? v : null;
  } catch {
    return null;
  }
}

function backendOf(engine: EngineLike | null): string | undefined {
  if (!engine) return undefined;
  if (engine.backend) return engine.backend;
  return (engine as { renderer?: { isWebGLRenderer?: boolean } }).renderer?.isWebGLRenderer ? 'webgl' : undefined;
}

export const telemetry = new Telemetry();
