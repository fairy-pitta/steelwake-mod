/**
 * Landing page script (initial JS budget < 15 KB gzip). Progressive enhancement of the static,
 * pre-localized page: theme toggle, language menu, install button, Play → lazy game boot,
 * ?play=1 one-tap start prompt, idle prefetch of the game chunk and the loading-screen art (its first
 * picture preloaded at Play), service worker + update toast,
 * lazy diagnostics (errors / crashes, see src/app/telemetry.ts).
 */
import { ONLINE, ONLINE_API } from '../app/online';
import { LANGS, type Lang } from '../app/contracts';
import { enterGameMode, exitGameMode, isStandalone } from '../app/platform';
import { isLang, safeStorage, settings } from '../app/settings';
import {
  fromHtmlLang,
  getLang,
  langFromPath,
  langPath,
  loadNamespace,
  onLangChange,
  seedStrings,
  setLang,
  t,
  BASE_URL,
} from '../i18n';
import { createLangMenu } from '../i18n/langMenu';
import { prefetchLoadingArt, preloadLoadingArt } from '../ui/loadingArt';

interface PageData {
  /** `ui.*` strings of this page's language (postbuild). */
  strings?: Record<string, string>;
  /** Game chunk + its dependencies, for idle prefetch (postbuild). */
  game?: string[];
}

type InstallPromptEvent = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const html = document.documentElement;

// ───────────────────────────────────────────────────────────── diagnostics (lazy)

/*
 * Nothing is loaded or sent on a normal visit: the reporter (src/app/telemetry.ts) is imported only when an
 * error happens here (buffered until it is loaded), when an earlier game session left a crash record, or
 * when the game boots (the game chunk includes it). Settings → Send diagnostics off: never loaded from here.
 */
type Telemetry = (typeof import('../app/telemetry'))['telemetry'];
const TM_LIVE = 'sw.tm.live';
const tmEarly: Event[] = [];
let tmLoad: Promise<Telemetry> | null = null;
const diagnostics = (): boolean => ONLINE && settings.get().diagnostics;

function loadTelemetry(): Promise<Telemetry> {
  return (tmLoad ??= import('../app/telemetry').then(({ telemetry }) => {
    removeEventListener('error', onEarlyError, true);
    removeEventListener('unhandledrejection', onEarlyError);
    telemetry.install(); // takes over error capture
    for (const e of tmEarly.splice(0)) telemetry.handleEvent(e);
    return telemetry;
  }));
}

function onEarlyError(e: Event): void {
  if (!diagnostics() || tmEarly.length >= 10) return;
  tmEarly.push(e);
  loadTelemetry().catch(() => {});
}
addEventListener('error', onEarlyError, true); // capture phase: failed resource loads too
addEventListener('unhandledrejection', onEarlyError);

function reportFailure(kind: 'chunk_load' | 'boot_fail' | 'sw_error', err: unknown): void {
  if (!diagnostics()) return;
  loadTelemetry().then(
    (tm) => tm.error(err, undefined, kind),
    // the reporter chunk cannot load either (offline, or an old page after a deploy): minimal beacon
    () =>
      navigator.sendBeacon?.(
        `${ONLINE_API}/v1/t`,
        JSON.stringify({ s: 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), page: location.pathname, events: [{ kind, message: String(err).slice(0, 300) }] }),
      ),
  );
}

/** A game page that died while visible left its record behind: report it (once). */
function checkCrash(): void {
  const rec = safeStorage.get(TM_LIVE);
  if (!rec || rec.includes('"clean":true')) return;
  if (diagnostics()) loadTelemetry().then((tm) => tm.checkUncleanExit(), () => {});
  else safeStorage.remove(TM_LIVE);
}
const data: PageData = readData();
const pageLang: Lang = fromHtmlLang(html.lang) ?? 'en';
// Built pages carry their `ui.*` strings inline: seed them before any component reads a label.
if (data.strings) seedStrings(pageLang, data.strings);

function readData(): PageData {
  try {
    return JSON.parse($('#sw-data')?.textContent || '{}') as PageData;
  } catch {
    return {};
  }
}

function idle(fn: () => void, timeout = 3000): void {
  if ('requestIdleCallback' in window) window.requestIdleCallback(fn, { timeout });
  else setTimeout(fn, 600);
}

function afterLoad(fn: () => void): void {
  if (document.readyState === 'complete') fn();
  else window.addEventListener('load', fn, { once: true });
}

// ───────────────────────────────────────────────────────────── theme toggle

const THEME_ORDER = ['system', 'light', 'dark'] as const;
const themeBtn = $<HTMLButtonElement>('#theme-toggle');

function labelTheme(): void {
  if (!themeBtn) return;
  const pref = settings.get().theme;
  const label = t('ui.theme.label', { mode: t(`ui.theme.${pref}`) });
  themeBtn.setAttribute('aria-label', label);
  themeBtn.title = label;
}

themeBtn?.addEventListener('click', () => {
  const cur = settings.get().theme;
  settings.set({ theme: THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length] });
});
settings.subscribe((_s, changed) => {
  if (changed.includes('theme')) labelTheme();
});

// ───────────────────────────────────────────────────────────── header over the hero

{
  const header = $('.site-header');
  const hero = $('.hero');
  if (header && hero && 'IntersectionObserver' in window) {
    // dark header palette while it floats over the hero image (the hero is dark in both themes)
    new IntersectionObserver(([e]) => header.classList.toggle('on-hero', e.isIntersecting), {
      rootMargin: '-64px 0px 0px 0px',
    }).observe(hero);
  }
}

// ───────────────────────────────────────────────────────────── language

const langSlot = $('#lang-menu');
const langMenu = langSlot
  ? createLangMenu(langSlot, {
      value: pageLang,
      label: t('ui.lang.label'),
      onSelect: (lang) => {
        settings.set({ lang });
        if (html.classList.contains('in-game')) return void setLang(lang, { updateUrl: true });
        location.assign(langPath(lang) + keepQuery());
      },
    })
  : null;

function keepQuery(): string {
  const q = new URLSearchParams(location.search);
  q.delete('lang');
  const s = q.toString();
  return (s ? `?${s}` : '') + location.hash;
}

function relabel(): void {
  labelTheme();
  langMenu?.setValue(getLang());
  langMenu?.setLabel(t('ui.lang.label'));
  document.querySelectorAll<HTMLAnchorElement>('[data-lang-link]').forEach((a) => {
    if (a.dataset.langLink === getLang()) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}
onLangChange(relabel);

// The footer language links are plain links (they work without JS and for crawlers). Following one is an
// explicit choice: remember it, so the root page's browser-language redirect never bounces "English" back.
document.addEventListener('click', (e) => {
  const lang = (e.target as Element | null)?.closest?.<HTMLAnchorElement>('a[data-lang-link]')?.dataset.langLink;
  if (isLang(lang)) settings.set({ lang });
});

// ───────────────────────────────────────────────────────────── install

const installBtn = $<HTMLButtonElement>('#install');
let deferredInstall: InstallPromptEvent | null = null;
const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e as InstallPromptEvent;
  if (installBtn) installBtn.hidden = false;
});
window.addEventListener('appinstalled', () => {
  deferredInstall = null;
  if (installBtn) installBtn.hidden = true;
});
if (installBtn && isIOS && !isStandalone()) installBtn.hidden = false; // shows the Add to Home Screen help
installBtn?.addEventListener('click', async () => {
  if (deferredInstall) {
    const ev = deferredInstall;
    deferredInstall = null;
    try {
      await ev.prompt();
      const { outcome } = await ev.userChoice;
      if (outcome === 'accepted') installBtn.hidden = true;
    } catch {
      /* prompt already used */
    }
    return;
  }
  const help = $<HTMLDetailsElement>('#install-help');
  if (help) {
    help.open = true;
    help.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    help.querySelector('summary')?.focus({ preventScroll: true });
  }
});

// ───────────────────────────────────────────────────────────── toasts

const toasts = $('#toasts');

function toast(text: string, action?: { label: string; run(): void }, ttl = 0): HTMLElement | null {
  if (!toasts) return null;
  const el = document.createElement('div');
  el.className = 'toast';
  const p = document.createElement('p');
  p.textContent = text;
  el.append(p);
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-primary';
    b.textContent = action.label;
    b.addEventListener('click', () => {
      el.remove();
      action.run();
    });
    el.append(b);
  }
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'icon-btn';
  x.setAttribute('aria-label', t('ui.close'));
  x.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  x.addEventListener('click', () => el.remove());
  el.append(x);
  toasts.append(el);
  if (ttl) setTimeout(() => el.remove(), ttl);
  return el;
}

// ───────────────────────────────────────────────────────────── play

const gameRoot = $('#game-root');
const status = $('#play-status');
let busy = false;
let lastPlay: HTMLElement | null = null;
let scrollY = 0;
let pendingUpdate: (() => void) | null = null;

function setLoading(btn: HTMLElement | null, on: boolean): void {
  document.querySelectorAll<HTMLElement>('.js-play').forEach((b) => {
    b.classList.toggle('is-loading', on && b === btn);
    if (on) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
  });
  html.toggleAttribute('aria-busy', on);
}

function setStatus(text: string, error = false): void {
  if (!status) return;
  status.textContent = text;
  status.classList.toggle('is-error', error);
}

function stageParam(): number | undefined {
  const n = Number(new URLSearchParams(location.search).get('stage'));
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function onExit(): void {
  html.classList.remove('in-game');
  if (gameRoot) {
    gameRoot.hidden = true;
    gameRoot.replaceChildren();
  }
  void exitGameMode();
  window.scrollTo({ top: scrollY, behavior: 'instant' as ScrollBehavior });
  setLoading(null, false);
  setStatus('');
  busy = false;
  (lastPlay ?? $('#play'))?.focus({ preventScroll: true });
  if (pendingUpdate) {
    const show = pendingUpdate;
    pendingUpdate = null;
    show();
  }
}

async function startGame(btn: HTMLElement | null): Promise<void> {
  if (busy || !gameRoot) return;
  busy = true;
  lastPlay = btn;
  setLoading(btn, true);
  setStatus(t('ui.play.loading'));
  let loaded = false;
  try {
    const { bootGame } = await import('../app/main');
    loaded = true;
    loadTelemetry().catch(() => {}); // already part of the game chunk: hand error capture over to it
    scrollY = window.scrollY;
    html.classList.add('in-game');
    gameRoot.hidden = false;
    setStatus('');
    await bootGame({ root: gameRoot, onExit, stage: stageParam() });
  } catch (err) {
    console.warn('[steelwake] game failed to load', err);
    reportFailure(loaded ? 'boot_fail' : 'chunk_load', err);
    html.classList.remove('in-game');
    gameRoot.hidden = true;
    gameRoot.replaceChildren();
    void exitGameMode();
    setLoading(null, false);
    setStatus(t('ui.play.error'), true);
    busy = false;
  }
}

function play(btn: HTMLElement | null): void {
  if (busy) return;
  void enterGameMode(); // synchronous part runs now, inside the user gesture
  preloadLoadingArt(); // the loading screen's first tip shows within a second
  void startGame(btn);
}

document.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>('.js-play');
  if (btn) play(btn);
});

// ?play=1 → one-tap start prompt (fullscreen needs a user gesture)
function startPrompt(): void {
  const page = $('.page');
  const wrap = document.createElement('div');
  wrap.className = 'start-prompt';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-labelledby', 'sp-title');
  wrap.setAttribute('aria-describedby', 'sp-text');
  const mark = document.querySelector('.wordmark .mark')?.outerHTML ?? '';
  wrap.innerHTML =
    `<div class="start-card">${mark}<h2 id="sp-title"></h2><p id="sp-text"></p>` +
    '<button type="button" class="btn btn-primary btn-xl js-start"><svg class="btn-icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><path d="M8 5.6v12.8a1 1 0 0 0 1.53.85l10.1-6.4a1 1 0 0 0 0-1.7L9.53 4.75A1 1 0 0 0 8 5.6z" fill="currentColor"/></svg><span></span></button>' +
    '<button type="button" class="btn-link js-cancel"></button></div>';
  (wrap.querySelector('#sp-title') as HTMLElement).textContent = t('ui.start.title');
  (wrap.querySelector('#sp-text') as HTMLElement).textContent = t('ui.start.text');
  const start = wrap.querySelector('.js-start') as HTMLButtonElement;
  const cancel = wrap.querySelector('.js-cancel') as HTMLButtonElement;
  (start.querySelector('span') as HTMLElement).textContent = t('ui.start.button');
  cancel.textContent = t('ui.start.cancel');
  const close = () => {
    wrap.remove();
    page?.removeAttribute('inert');
    const q = new URLSearchParams(location.search);
    q.delete('play');
    const s = q.toString();
    history.replaceState(history.state, '', location.pathname + (s ? `?${s}` : '') + location.hash);
  };
  start.addEventListener('click', () => {
    close();
    play($('#play'));
  });
  cancel.addEventListener('click', () => {
    close();
    $('#play')?.focus();
  });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') cancel.click();
    if (e.key === 'Tab') {
      e.preventDefault();
      (document.activeElement === start ? cancel : start).focus();
    }
  });
  page?.setAttribute('inert', '');
  document.body.append(wrap);
  start.focus();
}

// ───────────────────────────────────────────────────────────── service worker (production)

function registerSW(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  let reloading = false;
  let accepted = false;
  sw.addEventListener('controllerchange', () => {
    if (accepted && !reloading) {
      reloading = true;
      location.reload();
    }
  });
  const offerUpdate = (worker: ServiceWorker) => {
    const show = () =>
      toast(t('ui.update.text'), {
        label: t('ui.update.reload'),
        run: () => {
          accepted = true;
          worker.postMessage({ type: 'SKIP_WAITING' });
        },
      });
    if (html.classList.contains('in-game')) pendingUpdate = show;
    else show();
  };
  const hadController = !!sw.controller;
  sw.register(`${BASE_URL}sw.js`, { scope: BASE_URL, updateViaCache: 'none' })
    .then((reg) => {
      if (reg.waiting && sw.controller) offerUpdate(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        nw?.addEventListener('statechange', () => {
          if (nw.state !== 'installed') return;
          if (sw.controller && hadController) offerUpdate(nw);
          else if (!safeStorage.get('sw.offline')) {
            safeStorage.set('sw.offline', '1');
            if (!html.classList.contains('in-game')) toast(t('ui.offline.ready'), undefined, 6000);
          }
        });
      });
      let lastCheck = Date.now();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && Date.now() - lastCheck > 30 * 60e3) {
          lastCheck = Date.now();
          reg.update().catch(() => {});
        }
      });
    })
    .catch((err: unknown) => {
      // unsupported / blocked (SecurityError: private mode, policy): the site still works online
      if ((err as Error)?.name !== 'SecurityError') reportFailure('sw_error', err);
    });
}

function prefetchGame(): void {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (conn?.saveData || /(^|-)2g$/.test(conn?.effectiveType ?? '')) return;
  prefetchLoadingArt(); // the how-to pictures of the loading screen, at the one size this screen uses
  for (const href of data.game ?? []) {
    const l = document.createElement('link');
    l.rel = 'prefetch';
    l.href = href;
    if (href.endsWith('.js')) {
      l.as = 'script';
      l.crossOrigin = 'anonymous';
    } else if (href.endsWith('.css')) l.as = 'style';
    document.head.append(l);
  }
}

// ───────────────────────────────────────────────────────────── progressive layout

/**
 * Below-the-fold blocks start with `content-visibility: auto`, so the first render lays out only the
 * hero. After load, lay the rest out one block per idle period (CSS `.is-warm`; document order, so a
 * section comes before the blocks inside it) instead of leaving the whole page to whichever reader
 * touches it first (find-in-page, assistive or AI page readers) as one long task.
 */
function warmSections(): void {
  const pending = [...document.querySelectorAll<HTMLElement>('.section, .site-footer, .cv')];
  const next = () => {
    const el = pending.shift();
    if (!el) return;
    el.classList.add('is-warm'); // laid out by the next frame; the next idle period comes after it
    idle(next, 2000);
  };
  idle(next, 2000);
}

// ───────────────────────────────────────────────────────────── boot

async function init(): Promise<void> {
  if (!data.strings) await loadNamespace('landing', pageLang); // dev: strings are not inlined
  const param = new URLSearchParams(location.search).get('lang');
  const pathLang = langFromPath(location.pathname);
  const want: Lang | null = isLang(param) ? param : pathLang && pathLang !== pageLang ? pathLang : null;
  if (want && want !== pageLang) await setLang(want, { persist: false });
  relabel();
  if (new URLSearchParams(location.search).get('play') === '1') startPrompt();
  afterLoad(() => {
    warmSections();
    idle(prefetchGame, 4000);
    idle(registerSW, 6000);
    idle(checkCrash, 5000);
  });
}

void init();

// Expose a tiny debug surface for tests (no globals otherwise).
(window as unknown as { __steelwake?: unknown }).__steelwake = { LANGS, getLang, settings };
