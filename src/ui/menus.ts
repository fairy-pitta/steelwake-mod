/**
 * Menus (DOM overlay above the HUD) — contract: src/app/contracts.ts (createMenus / Menus).
 *
 * Views (all original): main menu over the live 3D attract battle (transparent with a side scrim),
 * Campaign (12 stage cards with environment art, stars, records, lock state), Skirmish (sea & sky +
 * difficulty), Settings (full sheet), How to play, the in-game Pause dialog and an opaque Loading
 * overlay. Every view is a labelled dialog with a focus trap; Escape goes back one level.
 * Layout is chosen from the menu root's own size (the game root may be CSS-rotated on portrait phones,
 * so viewport media queries cannot be trusted): [data-layout='phone' | 'tablet' | 'desktop'] + --u.
 */
import './menus.css';
import type { Lang, MenuOptions, Menus, Translator } from '../app/contracts';
import { ENV_PRESETS, HOTKEYS, keyLabel, type EnvPresetId } from '../game/ids';
import { STAGE_DEFS } from '../game/data/stages';
import { getLang } from '../i18n';
import { createLangMenu, type LangMenu } from '../i18n/langMenu';
import { envBackground } from './art';
import { button, coarsePointer, el, fmtInt, fmtTime, FocusTrap, nextId, reducedMotion, rotatedRangeDrag, rotatedRangeTouchGuard, setProp, VH } from './dom';
import { emblem, icon, logoMark, type IconName } from './icons';
import { createSettingsForm, type SettingsForm } from './settingsForm';
import { ONLINE } from '../app/online';
import { createRankingPanel, type RankingPanel } from './ranking';
import { LoadingShow } from './loadingShow';
import { campaignBoard, skirmishBoard } from '../app/ranking';

type View = 'main' | 'campaign' | 'skirmish' | 'settings' | 'howto' | 'pause' | 'ranking';
type PauseActions = { resume(): void; restart(): void; settings(): void; quit(): void };

/** Skirmish difficulty steps → makeSkirmish() difficulty (0..1). */
export const SKIRMISH_DIFFICULTY = [0.1, 0.3, 0.5, 0.75, 1] as const;
const BRAND = 'STEELWAKE';
const MAX_STARS = STAGE_DEFS.length * 3;

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const starRow = (n: number, cls = 'swm-stars'): string =>
  `<span class="${cls}" aria-hidden="true">${[0, 1, 2].map((i) => `<i class="${i < n ? 'on' : ''}">${icon('star')}</i>`).join('')}</span>`;

export function createMenus(root: HTMLElement, opts: MenuOptions): Menus {
  return new MenusImpl(root, opts);
}

class MenusImpl implements Menus {
  private readonly t: Translator;
  private readonly root: HTMLElement;
  private readonly scrim: HTMLElement;
  private readonly live: HTMLElement;
  private readonly views = new Map<View, HTMLElement>();
  private readonly loading: HTMLElement;
  private readonly loadBar: HTMLElement;
  private readonly loadLabel: HTMLElement;
  private readonly tips: LoadingShow;
  private readonly trap = new FocusTrap();
  private readonly disposers: (() => void)[] = [];
  private readonly ro: ResizeObserver | null;
  private view: View | null = null;
  /** Where Back goes from a sub view ('main' in the menu, 'pause' in game). */
  private returnTo: 'main' | 'pause' = 'main';
  private pauseActions: PauseActions | null = null;
  private loadingShown = false;
  private settingsForm: SettingsForm | null = null;
  private cornerLang: LangMenu | null = null;
  private rankingPanel: RankingPanel | null = null;
  private skEnv: EnvPresetId = 'golden';
  private skDiff = 2;
  private layout = '';
  private lastFocus = new Map<View, string>();
  private announceTimer = 0;
  private disposed = false;

  constructor(
    host: HTMLElement,
    private readonly opts: MenuOptions,
  ) {
    this.t = opts.t;
    const r = el('div', 'swm');
    r.hidden = true;
    this.root = r;
    this.scrim = el('div', 'swm-scrim', { 'aria-hidden': 'true' });
    this.live = el('div', VH, { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });

    // loading overlay (opaque): how-to slideshow over photoreal art, brand, progress
    this.loading = el('div', 'swm-loading', { role: 'dialog', 'aria-modal': 'true' });
    this.loading.hidden = true;
    const brandId = nextId('swm-load-');
    this.loading.setAttribute('aria-labelledby', brandId);
    this.loading.innerHTML =
      `<div class="swm-ld-shade" aria-hidden="true"></div>` +
      `<div class="swm-loading-brandrow"><span class="swm-loading-logo">${logoMark()}</span>` +
      `<p class="swm-loading-brand" id="${brandId}">${BRAND}</p></div>` +
      `<div class="swm-loading-inner">` +
      `<div class="swm-ld-foot">` +
      `<div class="swm-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>` +
      `<p class="swm-loading-label" aria-live="polite"></p>` +
      `</div></div>`;
    this.loadBar = this.loading.querySelector('.swm-progress') as HTMLElement;
    this.loadLabel = this.loading.querySelector('.swm-loading-label') as HTMLElement;
    this.tips = new LoadingShow(this.t);
    this.loading.prepend(this.tips.art);
    const inner = this.loading.querySelector('.swm-loading-inner') as HTMLElement;
    inner.prepend(this.tips.tip, this.tips.nav);
    this.loading.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if ((e.target as HTMLElement).closest?.('input, select, textarea')) return;
      e.preventDefault();
      this.tips.step(e.key === 'ArrowRight' ? 1 : -1);
    });

    r.append(this.scrim, this.loading, this.live);
    host.append(r);
    this.bind();
    this.ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => this.onResize()) : null;
    this.ro?.observe(r);
  }

  get visible(): boolean {
    return !this.root.hidden;
  }

  // ───────────────────────────────────────────────────────────── contract

  showMain(): void {
    this.hideLoading();
    this.returnTo = 'main';
    this.pauseActions = null;
    this.show('main');
  }

  showSettings(fromGame: boolean): void {
    this.returnTo = fromGame ? 'pause' : 'main';
    this.show('settings');
  }

  showPause(show: boolean, actions: PauseActions): void {
    if (show) {
      this.pauseActions = actions;
      this.returnTo = 'pause';
      this.show('pause');
      return;
    }
    // hide the pause dialog and any sub view opened from it
    if (this.view === 'pause' || (this.returnTo === 'pause' && this.view !== null && this.view !== 'main')) this.hideViews();
    this.pauseActions = null;
    this.returnTo = 'main';
    this.syncVisible();
  }

  showLoading(progress: number, label: string): void {
    const p = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
    setProp(this.loadBar, '--p', p.toFixed(3));
    this.loadBar.setAttribute('aria-valuenow', String(Math.round(p * 100)));
    this.loadBar.setAttribute('aria-label', label);
    this.loadLabel.textContent = label;
    if (!this.loadingShown && !this.disposed) {
      this.loadingShown = true;
      this.loading.hidden = false;
      this.hideViews();
      this.root.dataset.loading = '';
      this.trap.activate(this.loading, this.loading);
      this.tips.start();
    }
    this.syncVisible();
  }

  hideAll(): void {
    this.hideLoading();
    this.hideViews();
    this.pauseActions = null;
    this.returnTo = 'main';
    this.syncVisible();
  }

  relabel(): void {
    // rebuild built views with the new language (state such as the skirmish choice is kept)
    for (const [v, node] of this.views) {
      if (v === 'settings') continue;
      const fresh = this.build(v);
      node.replaceWith(fresh);
      this.views.set(v, fresh);
      if (this.view === v) {
        fresh.hidden = false;
        this.trap.release(false);
        this.trap.activate(fresh, this.initialFocus(v, fresh));
      } else fresh.hidden = true;
    }
    const s = this.views.get('settings');
    if (s) {
      this.labelSheet(s, 'settings', this.t('settings.title'));
      this.settingsForm?.relabel();
    }
    this.cornerLang?.setValue(getLang());
    this.cornerLang?.setLabel(this.t('settings.language'));
    this.loading.setAttribute('aria-label', BRAND);
    this.tips.relabel();
  }

  /** Tear down everything the menus created: listeners (document ones included), the resize observer,
   *  the pending announcement, the focus trap, the settings form, the language picker and the DOM. */
  dispose(): void {
    this.rankingPanel?.dispose();
    this.rankingPanel = null;
    if (this.disposed) return;
    this.disposed = true;
    this.ro?.disconnect();
    this.tips.dispose();
    for (const d of this.disposers.splice(0)) d();
    clearTimeout(this.announceTimer);
    this.trap.release(false);
    this.settingsForm?.destroy();
    this.settingsForm = null;
    this.cornerLang?.destroy();
    this.cornerLang = null;
    this.views.clear();
    this.pauseActions = null;
    this.root.remove();
  }

  // ───────────────────────────────────────────────────────────── view switching

  private show(v: View): void {
    if (this.disposed) return;
    const prev = this.view;
    if (prev && prev !== v) {
      const prevNode = this.views.get(prev);
      const active = document.activeElement as HTMLElement | null;
      if (prevNode && active && prevNode.contains(active) && active.dataset.focusKey) this.lastFocus.set(prev, active.dataset.focusKey);
      if (prevNode) prevNode.hidden = true;
    }
    let node = this.views.get(v);
    if (!node) {
      node = this.build(v);
      this.views.set(v, node);
      this.root.insertBefore(node, this.loading);
    } else if (v === 'main' || v === 'campaign') {
      // progress may have changed since the last visit
      const fresh = this.build(v);
      node.replaceWith(fresh);
      this.views.set(v, fresh);
      node = fresh;
    }
    if (v === 'settings') this.settingsForm?.sync();
    node.hidden = false;
    this.view = v;
    this.root.dataset.view = v;
    this.root.dataset.from = this.returnTo;
    this.syncVisible();
    this.trap.release(false);
    if (!this.loadingShown) this.trap.activate(node, this.initialFocus(v, node));
    if (!reducedMotion()) node.animate?.([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: 'cubic-bezier(.2,.7,.2,1)' });
  }

  private initialFocus(v: View, node: HTMLElement): HTMLElement | null {
    const key = this.lastFocus.get(v);
    if (key) {
      const prev = node.querySelector<HTMLElement>(`[data-focus-key="${key}"]`);
      if (prev) return prev;
    }
    if (v === 'main') return node.querySelector<HTMLElement>('.swm-nav-btn');
    if (v === 'pause') return node.querySelector<HTMLElement>('[data-act="resume"]');
    if (v === 'campaign') return node.querySelector<HTMLElement>('.swm-stage[data-next]') ?? node.querySelector<HTMLElement>('.swm-stage');
    if (v === 'skirmish') return node.querySelector<HTMLElement>('input[name$="-env"]:checked');
    return node.querySelector<HTMLElement>('.swm-back');
  }

  private hideViews(): void {
    for (const n of this.views.values()) n.hidden = true;
    if (this.view) this.trap.release(false);
    this.view = null;
    delete this.root.dataset.view;
  }

  private hideLoading(): void {
    if (!this.loadingShown) return;
    this.loadingShown = false;
    this.loading.hidden = true;
    this.tips.stop();
    delete this.root.dataset.loading;
    this.trap.release(false);
  }

  private syncVisible(): void {
    this.root.hidden = !this.view && !this.loadingShown;
  }

  private back(): void {
    if (this.view === 'main' || this.view === null) return;
    if (this.view === 'pause') {
      this.pauseActions?.resume();
      return;
    }
    if (this.returnTo === 'pause' && this.pauseActions) this.show('pause');
    else if (this.returnTo === 'pause') this.hideAll();
    else this.show('main');
  }

  private announce(text: string): void {
    this.live.textContent = '';
    clearTimeout(this.announceTimer);
    this.announceTimer = window.setTimeout(() => {
      this.live.textContent = text;
    }, 30);
  }

  // ───────────────────────────────────────────────────────────── events

  private on<K extends keyof HTMLElementEventMap>(target: HTMLElement | Document, type: K, fn: (e: HTMLElementEventMap[K]) => void, o?: boolean | AddEventListenerOptions): void {
    target.addEventListener(type, fn as EventListener, o);
    this.disposers.push(() => target.removeEventListener(type, fn as EventListener, o));
  }

  private bind(): void {
    this.on(this.root, 'click', (e) => this.onClick(e));
    // sliders (skirmish difficulty, volumes) stay draggable in the CSS-rotated portrait fallback
    this.disposers.push(rotatedRangeDrag(this.root));
    this.on(
      document,
      'keydown',
      (e) => {
        if (e.key !== 'Escape' || this.root.hidden || this.loadingShown || !this.view) return;
        const tgt = e.target as Element | null;
        if (tgt?.closest?.('.sw-lang.is-open') || tgt?.closest?.('.sws-confirm:not([hidden])')) return;
        if (this.view === 'main') return;
        e.stopPropagation();
        e.preventDefault();
        this.back();
      },
      true,
    );
    // skirmish inputs
    this.on(this.root, 'input', (e) => {
      const tgt = e.target as HTMLInputElement;
      if (tgt.matches('.swm-diff-range')) {
        this.skDiff = Math.max(0, Math.min(4, Math.round(Number(tgt.value))));
        this.syncDiff(tgt.closest('.swm-sheet') as HTMLElement);
      }
    });
    this.on(this.root, 'change', (e) => {
      const tgt = e.target as HTMLInputElement;
      if (tgt.matches('.swm-env-input') && tgt.checked) this.skEnv = tgt.value as EnvPresetId;
    });
  }

  private onClick(e: MouseEvent): void {
    const tgt = e.target as Element;
    const nav = tgt.closest<HTMLElement>('[data-nav]');
    if (nav) {
      const to = nav.dataset.nav;
      if (to === 'continue') return void this.opts.onStart(this.nextStageId());
      if (to === 'title') return void this.opts.onBackToTitle();
      if (to === 'campaign' || to === 'skirmish' || to === 'settings' || to === 'howto' || to === 'ranking') {
        if (this.view === 'main') this.returnTo = 'main';
        return void this.show(to);
      }
    }
    if (tgt.closest('.swm-back')) return void this.back();
    const stage = tgt.closest<HTMLElement>('.swm-stage');
    if (stage) {
      const id = Number(stage.dataset.stage);
      if (stage.getAttribute('aria-disabled') === 'true') {
        if (!reducedMotion()) stage.animate?.([{ transform: 'translateX(0)' }, { transform: 'translateX(-5px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(0)' }], { duration: 300 });
        this.announce(this.t('menu.unlockHint', { n: id - 1 }));
        return;
      }
      return void this.opts.onStart(id);
    }
    const act = tgt.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'skirmish') {
      return void this.opts.onStart(0, { skirmish: { env: this.skEnv, difficulty: SKIRMISH_DIFFICULTY[this.skDiff] } });
    }
    const a = this.pauseActions;
    if (act === 'resume') a?.resume();
    else if (act === 'restart') a?.restart();
    else if (act === 'settings') {
      if (a) a.settings();
      else this.showSettings(true);
    } else if (act === 'howto') {
      this.returnTo = 'pause';
      this.show('howto');
    } else if (act === 'quit') a?.quit();
  }

  private nextStageId(): number {
    const max = STAGE_DEFS.length;
    const u = Math.max(1, Math.min(max, this.opts.progress.unlocked()));
    // all cleared → replay the final stage
    return u;
  }

  private hasProgress(): boolean {
    for (const s of STAGE_DEFS) if (this.opts.progress.get(s.id)?.cleared) return true;
    return false;
  }

  private totalStars(): number {
    let n = 0;
    for (const s of STAGE_DEFS) n += this.opts.progress.get(s.id)?.stars ?? 0;
    return n;
  }

  // ───────────────────────────────────────────────────────────── layout

  private onResize(): void {
    const w = this.root.clientWidth;
    const h = this.root.clientHeight;
    if (!w || !h) return;
    const layout = h < 500 || w < 700 ? 'phone' : w < 1260 || h < 700 ? 'tablet' : 'desktop';
    if (layout !== this.layout) {
      this.layout = layout;
      this.root.dataset.layout = layout;
    }
    const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
    const u = layout === 'phone' ? clamp(Math.min(h * 0.036, w * 0.02), 10.5, 13) : layout === 'tablet' ? clamp(Math.min(h * 0.02, w * 0.0135), 12, 15) : clamp(Math.min(h * 0.0145, w * 0.0105), 14, 22);
    setProp(this.root, '--u', `${u.toFixed(2)}px`);
  }

  // ───────────────────────────────────────────────────────────── builders

  private build(v: View): HTMLElement {
    switch (v) {
      case 'main':
        return this.buildMain();
      case 'campaign':
        return this.buildCampaign();
      case 'skirmish':
        return this.buildSkirmish();
      case 'settings':
        return this.buildSettings();
      case 'howto':
        return this.buildHowto();
      case 'pause':
        return this.buildPause();
      case 'ranking':
        return this.buildRanking();
    }
  }

  /** Sheet chrome: dialog with a header (Back, title, meta) and a scrolling body. */
  private sheet(v: View, title: string, meta = ''): { node: HTMLElement; body: HTMLElement } {
    const node = el('section', `swm-view swm-sheet swm-${v}`, { role: 'dialog', 'aria-modal': 'true' });
    node.hidden = true;
    node.dataset.view = v;
    const id = nextId('swm-h-');
    node.setAttribute('aria-labelledby', id);
    const head = el('header', 'swm-head');
    head.innerHTML =
      `<button type="button" class="swm-back" data-focus-key="back">${icon('back')}<span class="swm-back-text"></span></button>` +
      `<h2 class="swm-head-title" id="${id}"></h2>` +
      `<span class="swm-head-meta">${meta}</span>`;
    const body = el('div', 'swm-body');
    node.append(head, body);
    this.labelSheet(node, v, title);
    return { node, body };
  }

  private labelSheet(node: HTMLElement, _v: View, title: string): void {
    const back = node.querySelector('.swm-back') as HTMLElement;
    const backLabel = this.returnTo === 'pause' ? this.t('menu.back') : this.t('menu.back');
    back.setAttribute('aria-label', backLabel);
    (back.querySelector('.swm-back-text') as HTMLElement).textContent = backLabel;
    (node.querySelector('.swm-head-title') as HTMLElement).textContent = title;
  }

  private buildMain(): HTMLElement {
    const t = this.t;
    const node = el('section', 'swm-view swm-main', { role: 'dialog', 'aria-modal': 'true' });
    node.hidden = true;
    node.dataset.view = 'main';
    const id = nextId('swm-brand-');
    node.setAttribute('aria-labelledby', id);
    const next = this.nextStageId();
    const nextDef = STAGE_DEFS.find((s) => s.id === next) ?? STAGE_DEFS[0];
    const progress = this.hasProgress();
    const stars = this.totalStars();
    const item = (nav: string, ic: IconName, title: string, sub: string, primary = false) =>
      `<button type="button" class="swm-nav-btn${primary ? ' swm-nav-btn--primary' : ''}" data-nav="${nav}" data-focus-key="${nav}">` +
      `<span class="swm-nav-icon">${icon(ic)}</span><span class="swm-nav-text"><span class="swm-nav-title">${esc(title)}</span>` +
      `<span class="swm-nav-sub">${esc(sub)}</span></span>${primary ? `<span class="swm-nav-go">${icon('next')}</span>` : ''}</button>`;
    node.innerHTML =
      `<div class="swm-main-col">` +
      `<div class="swm-brand"><span class="swm-brand-logo">${logoMark()}</span><div class="swm-brand-text">` +
      `<h1 class="swm-brand-name" id="${id}">${BRAND}</h1><p class="swm-brand-tag">${esc(t('menu.tagline'))}</p></div></div>` +
      `<nav class="swm-nav" aria-label="${esc(t('menu.main'))}">` +
      item('continue', progress ? 'next' : 'play', t(progress ? 'menu.continue' : 'menu.deploy'), t('menu.continueSub', { n: nextDef.id, name: t(`stage.${nextDef.key}.name`) }), true) +
      item('campaign', 'route', t('menu.campaign'), t('menu.campaignSub')) +
      item('skirmish', 'target', t('menu.skirmish'), t('menu.skirmishSub')) +
      (ONLINE ? item('ranking', 'star', t('ranking.title'), t('ranking.menuSub')) : '') +
      item('settings', 'gear', t('menu.settings'), t('menu.settingsSub')) +
      item('howto', 'book', t('menu.howto'), t('menu.howtoSub')) +
      `</nav>` +
      `<div class="swm-main-foot">` +
      `<button type="button" class="swm-link" data-nav="title" data-focus-key="title">${icon('exit')}<span>${esc(t('menu.title'))}</span></button>` +
      `<span class="swm-chip" title="${esc(t('menu.starsTotal', { n: stars, max: MAX_STARS }))}">${icon('star')}<span>${esc(t('menu.starsTotal', { n: stars, max: MAX_STARS }))}</span></span>` +
      `</div></div>` +
      `<div class="swm-corner"><p class="swm-versus">${emblem(0)}<span>${esc(t('menu.versus'))}</span>${emblem(1)}</p><div class="swm-corner-lang"></div></div>`;
    // compact language picker (same component as the landing page / settings)
    this.cornerLang?.destroy();
    this.cornerLang = createLangMenu(node.querySelector('.swm-corner-lang') as HTMLElement, {
      value: getLang(),
      label: t('settings.language'),
      variant: 'responsive',
      align: 'end',
      placement: 'down',
      onSelect: (lang: Lang) => this.opts.onLanguage(lang),
    });
    return node;
  }

  private buildRanking(): HTMLElement {
    const { node, body } = this.sheet('ranking', this.t('ranking.title'));
    const boards = [...STAGE_DEFS.map((d) => campaignBoard(d.id)), ...SKIRMISH_DIFFICULTY.map((d) => skirmishBoard(d))];
    const first = campaignBoard(Math.max(1, this.nextStageId() - 1));
    this.rankingPanel?.dispose();
    const panel = createRankingPanel({ boards, board: first, nameEditor: true, limit: 20 });
    this.rankingPanel = panel;
    body.append(panel.el);
    void panel.load(first);
    return node;
  }

  private buildCampaign(): HTMLElement {
    const t = this.t;
    const stars = this.totalStars();
    const { node, body } = this.sheet('campaign', t('menu.campaign'), `${icon('star')}<span>${esc(t('menu.starsTotal', { n: stars, max: MAX_STARS }))}</span>`);
    const unlocked = this.nextStageId();
    const list = el('ol', 'swm-stages');
    for (const s of STAGE_DEFS) {
      const rec = this.opts.progress.get(s.id);
      const locked = s.id > unlocked;
      const name = t(`stage.${s.key}.name`);
      const briefId = nextId('swm-brief-');
      const li = el('li', 'swm-stage-item');
      const b = button('swm-stage');
      b.dataset.stage = String(s.id);
      b.dataset.focusKey = `stage-${s.id}`;
      if (locked) {
        b.setAttribute('aria-disabled', 'true');
        b.dataset.locked = '';
      }
      if (!locked && !rec?.cleared && s.id === unlocked) b.dataset.next = '';
      if (rec?.cleared) b.dataset.cleared = '';
      let label = `${t('menu.stage', { n: s.id })}: ${name}`;
      if (locked) label += `. ${t('menu.locked')}. ${t('menu.unlockHint', { n: s.id - 1 })}`;
      else if (rec?.cleared) {
        label += `. ${t('menu.starsAria', { n: rec.stars })}`;
        if (rec.bestScore) label += `. ${t('menu.bestScore')} ${fmtInt(rec.bestScore)}`;
        if (rec.bestTime) label += `. ${t('menu.bestTime')} ${fmtTime(rec.bestTime)}`;
      } else label += `. ${t('menu.notCleared')}`;
      // The name is the button's own (visually hidden) content rather than an aria-label: the card shows a
      // lot of secondary text (environment, brief, records) that does not belong in the name; the brief
      // stays the description.
      b.setAttribute('aria-describedby', briefId);
      const records = rec?.cleared
        ? `<span class="swm-stage-rec"><span><small>${esc(t('menu.bestScore'))}</small> ${fmtInt(rec.bestScore)}</span>` +
          (rec.bestTime ? `<span><small>${esc(t('menu.bestTime'))}</small> ${fmtTime(rec.bestTime)}</span>` : '') +
          `</span>`
        : `<span class="swm-stage-rec swm-stage-rec--none">${esc(locked ? t('menu.unlockHint', { n: s.id - 1 }) : t('menu.par', { time: fmtTime(s.parTime) }))}</span>`;
      b.innerHTML =
        `<span class="${VH}">${esc(label)}</span>` +
        `<span class="swm-stage-art" aria-hidden="true" style="background:${envBackground(s.env, 46, 70)}">` +
        `<span class="swm-stage-no">${s.id}</span><span class="swm-stage-env">${esc(t(`env.${s.env}`))}</span>` +
        (locked ? `<span class="swm-stage-lock">${icon('lock')}</span>` : rec?.cleared ? `<span class="swm-stage-done">${icon('check')}</span>` : '') +
        `</span>` +
        `<span class="swm-stage-body" aria-hidden="true">` +
        `<span class="swm-stage-name">${esc(name)}</span>` +
        `<span class="swm-stage-brief">${esc(t(`stage.${s.key}.brief`))}</span>` +
        `<span class="swm-stage-meta">${starRow(rec?.stars ?? 0)}${records}</span>` +
        `</span>`;
      // the description lives outside the button: Chrome would otherwise fold the referenced brief into the
      // name it computes from the button's content
      const desc = el('span', '', { id: briefId });
      desc.hidden = true;
      desc.textContent = t(`stage.${s.key}.brief`);
      li.append(b, desc);
      list.append(li);
    }
    body.append(list);
    return node;
  }

  private buildSkirmish(): HTMLElement {
    const t = this.t;
    const { node, body } = this.sheet('skirmish', t('menu.skirmish'), `<span class="swm-head-versus">${emblem(0)}${emblem(1)}</span>`);
    const name = nextId('swm-sk-') + '-env';
    const legendId = nextId('swm-envl-');
    const envs = ENV_PRESETS.map(
      (env) =>
        `<label class="swm-env"><input class="swm-env-input ${VH}" type="radio" name="${name}" value="${env}"${env === this.skEnv ? ' checked' : ''} data-focus-key="env-${env}">` +
        `<span class="swm-env-art" style="background:${envBackground(env, 50, 76)}"></span>` +
        `<span class="swm-env-name">${esc(t(`env.${env}`))}</span><span class="swm-env-check">${icon('check')}</span></label>`,
    ).join('');
    const rangeId = nextId('swm-diff-');
    const ticks = [0, 1, 2, 3, 4].map((i) => `<span data-i="${i}">${esc(t(`menu.diff.${i}`))}</span>`).join('');
    body.innerHTML =
      `<div class="swm-sk">` +
      `<div class="swm-envs" role="radiogroup" aria-labelledby="${legendId}"><p class="swm-label" id="${legendId}">${esc(t('menu.environment'))}</p><div class="swm-env-grid">${envs}</div></div>` +
      `<div class="swm-sk-row">` +
      `<div class="swm-diff"><div class="swm-diff-head"><label class="swm-label" for="${rangeId}">${esc(t('menu.difficulty'))}</label><output class="swm-diff-out" for="${rangeId}"></output></div>` +
      `<input id="${rangeId}" class="sws-range swm-diff-range" type="range" min="0" max="4" step="1" value="${this.skDiff}" data-focus-key="diff">` +
      `<div class="swm-diff-ticks" aria-hidden="true">${ticks}</div></div>` +
      `<button type="button" class="swm-cta" data-act="skirmish" data-focus-key="start">${icon('play')}<span>${esc(t('menu.skirmishStart'))}</span></button>` +
      `</div></div>`;
    const range = node.querySelector<HTMLInputElement>('.swm-diff-range');
    if (range) rotatedRangeTouchGuard(range);
    this.syncDiff(node);
    return node;
  }

  private syncDiff(node: HTMLElement | null): void {
    if (!node) return;
    const label = this.t(`menu.diff.${this.skDiff}`);
    const range = node.querySelector<HTMLInputElement>('.swm-diff-range');
    const out = node.querySelector<HTMLElement>('.swm-diff-out');
    if (range) {
      range.setAttribute('aria-valuetext', label);
      setProp(range, '--v', `${(this.skDiff / 4) * 100}%`);
    }
    if (out) out.textContent = label;
    node.querySelectorAll<HTMLElement>('.swm-diff-ticks span').forEach((s) => s.classList.toggle('on', Number(s.dataset.i) === this.skDiff));
  }

  private buildSettings(): HTMLElement {
    const { node, body } = this.sheet('settings', this.t('settings.title'));
    this.settingsForm?.destroy();
    this.settingsForm = createSettingsForm({
      t: this.t,
      settings: this.opts.settings,
      fields: ['quality', 'masterVolume', 'musicVolume', 'sfxVolume', 'muted', 'theme', 'lang', 'autoFullscreen', 'healthBars', 'cameraShake', 'showFps', 'diagnostics', 'resetProgress'],
      sections: true,
      onLanguage: (lang) => this.opts.onLanguage(lang),
      progress: this.opts.progress,
      onProgressReset: () => {
        // campaign / main are rebuilt from the store on their next visit
      },
      announce: (s) => this.announce(s),
    });
    body.append(this.settingsForm.element);
    return node;
  }

  private buildHowto(): HTMLElement {
    const t = this.t;
    const { node, body } = this.sheet('howto', t('menu.howto'));
    // read-only content: make the scroller itself keyboard-scrollable
    body.tabIndex = 0;
    body.setAttribute('role', 'region');
    body.setAttribute('aria-labelledby', node.getAttribute('aria-labelledby') ?? '');
    const kbd = (codes: readonly string[]) => codes.map((c) => `<kbd>${esc(keyLabel(c))}</kbd>`).join('');
    const unitCodes = Object.values(HOTKEYS.units).filter((c): c is string => !!c);
    const digits = unitCodes.filter((c) => c.startsWith('Digit'));
    const letters = unitCodes.filter((c) => !c.startsWith('Digit'));
    const range = digits.length > 1 ? `<kbd>${esc(keyLabel(digits[0]))}</kbd><span class="swm-kbd-sep">–</span><kbd>${esc(keyLabel(digits[digits.length - 1]))}</kbd>` : kbd(digits);
    const rows: [string, string][] = [
      [t('howto.build'), `${range}${kbd(letters)}`],
      [t('howto.upgrade'), kbd(Object.values(HOTKEYS.upgrades))],
      [t('howto.special'), kbd(Object.values(HOTKEYS.specials))],
      [t('howto.pause'), `${kbd(['Space'])}<span class="swm-kbd-sep">/</span>${kbd(['KeyP'])}`],
      [t('howto.speed'), kbd(HOTKEYS.speed)],
      [t('howto.pan'), `<span class="swm-kbd-text">${esc(t('howto.panKeys'))}</span>`],
      [t('howto.zoom'), `<span class="swm-kbd-text">${esc(t('howto.zoomKeys'))}</span>`],
      [t('howto.jump'), `${kbd(HOTKEYS.homeFortress)}<span class="swm-kbd-sep">/</span>${kbd(HOTKEYS.enemyFortress)}`],
      [t('howto.cancel'), `<span class="swm-kbd-text">${esc(t('howto.cancelKeys'))}</span>`],
      [t('howto.menu'), kbd(HOTKEYS.menu)],
    ];
    const touch: [IconName, string][] = [
      ['touch', t('howto.touch.build')],
      ['info', t('howto.touch.info')],
      ['route', t('howto.touch.pan')],
      ['target', t('howto.touch.special')],
    ];
    const tipIcons: IconName[] = ['surface', 'refinery', 'logistics', 'dockyard', 'barrage', 'star', 'warn'];
    const keyboardCard =
      `<section class="swm-card"><h3 class="swm-card-title">${icon('keyboard')}<span>${esc(t('howto.keyboard'))}</span></h3>` +
      `<table class="swm-keys"><caption class="${VH}">${esc(t('howto.controls'))}</caption><tbody>` +
      rows.map(([a, k]) => `<tr><th scope="row">${esc(a)}</th><td>${k}</td></tr>`).join('') +
      `</tbody></table></section>`;
    const touchCard =
      `<section class="swm-card"><h3 class="swm-card-title">${icon('touch')}<span>${esc(t('howto.touch'))}</span></h3>` +
      `<ul class="swm-list">${touch.map(([ic, s]) => `<li>${icon(ic)}<span>${esc(s)}</span></li>`).join('')}</ul></section>`;
    // the controls of the device in hand come first (on a phone the keyboard table alone fills the screen)
    body.innerHTML =
      `<div class="swm-howto-grid">` +
      (coarsePointer() ? touchCard + keyboardCard : keyboardCard + touchCard) +
      `<section class="swm-card swm-card--wide"><h3 class="swm-card-title">${icon('hint')}<span>${esc(t('howto.tips'))}</span></h3>` +
      `<ol class="swm-list swm-list--tips">${[1, 2, 3, 4, 5, 6, 7].map((i) => `<li>${icon(tipIcons[i - 1])}<span>${esc(t(`howto.tip${i}`))}</span></li>`).join('')}</ol></section>` +
      `</div>`;
    return node;
  }

  private buildPause(): HTMLElement {
    const t = this.t;
    const node = el('section', 'swm-view swm-pause', { role: 'dialog', 'aria-modal': 'true' });
    node.hidden = true;
    node.dataset.view = 'pause';
    const id = nextId('swm-pause-');
    node.setAttribute('aria-labelledby', id);
    const b = (act: string, ic: IconName, label: string, primary = false) =>
      `<button type="button" class="swm-pbtn${primary ? ' swm-pbtn--primary' : ''}" data-act="${act}" data-focus-key="${act}">${icon(ic)}<span>${esc(label)}</span></button>`;
    node.innerHTML =
      `<div class="swm-pause-card">` +
      `<div class="swm-pause-head"><span class="swm-pause-icon">${icon('pause')}</span><h2 class="swm-pause-title" id="${id}">${esc(t('menu.pause'))}</h2></div>` +
      `<div class="swm-pause-actions">` +
      b('resume', 'play', t('menu.resume'), true) +
      b('restart', 'restart', t('menu.restart')) +
      b('settings', 'gear', t('menu.settings')) +
      b('howto', 'book', t('menu.howto')) +
      b('quit', 'exit', t('menu.quit')) +
      `</div></div>`;
    return node;
  }
}
