/**
 * STEELWAKE battle simulation — pure, deterministic TypeScript (no DOM, no three.js, no Math.random).
 *
 *   const sim = createSimulation(STAGE_DEFS[0], { seed: 42 });
 *   sim.command({ type: 'build', team: 0, unit: 'corvette' });
 *   sim.step(frameDt * speed);          // fixed SIM_DT sub-steps internally (dt clamped to 0.25 s)
 *   for (const e of sim.drainEvents()) …  // spawn / fire / impact / damage / destroyed / …
 *
 * Team 0 (Azure, left, advancing toward +X) is the player; team 1 (Ember, right) is driven by the
 * built-in AI (src/game/ai.ts). Units advance along the lane, stop to fight when a target is within
 * range of a surface/sub weapon, keep spacing in z-slots, and never pass the enemy fortress front.
 * Aircraft fly attack runs (approach → fire → overshoot → banking 180° turn → return); helicopters
 * hover and strafe; carriers launch drones.
 */
import { DOMAINS, SPECIAL_IDS, TARGETED_SPECIALS, UPGRADE_IDS, type Domain, type ProjectileKind, type SpecialId, type Team, type UnitTypeId, type UpgradeId } from './ids';
import { MOUNTS, type MountKind } from './mounts';
import {
  QUEUE_MAX,
  type Command,
  type CommandFailure,
  type CommandResult,
  type FortressTurretState,
  type Medium,
  type ProductionLine,
  type ProjectileState,
  type SimEvent,
  type Simulation,
  type SpecialState,
  type StageDef,
  type TeamState,
  type TeamStats,
  type UnitDef,
  type UnitState,
} from './types';
import { FORTRESS_TURRET_SLOTS, SIM_DT, SPAWN, WORLD, WRECK } from './world';
import { Rng, hash01, hash32 } from './rng';
import { MOUNT_OFFSETS, UNIT_DEFS, type SimUnitDef, type SimWeaponDef } from './data/units';
import { TURRET_DEFS } from './data/turrets';
import { ARMOR_REPAIR, UPGRADE_DEFS, buildSpeed, fortressHpMultiplier, incomeMultiplier, storageCap } from './data/upgrades';
import { BARRAGE, MISSILE_STRIKE, REPAIR, SONAR, SPECIAL_DEFS, specialMaxX } from './data/specials';
import {
  AIR_BACK_LIMIT,
  ARMOR_EFFECT,
  ENEMY_ESCALATION,
  LAST_STAND,
  OVERTIME,
  FORTRESS_AIM_DEPTH,
  FORTRESS_BOTTOM_Y,
  FORTRESS_DAMAGE,
  FORTRESS_TOP_Y,
  FRONT_MARGIN,
  GRAVITY,
  MIN_DAMAGE_FRACTION,
  RETARGET_PERIOD,
  ROCKET_GRAVITY,
  SCORE,
  SPECIAL_INITIAL_CHARGE,
  SPLASH_FACTOR,
  TURRET_RETARGET_PERIOD,
} from './data/constants';
import { autopilotProfile, createAI, enemyProfile, type AIController } from './ai';

// ───────────────────────────────────────────────────────────────────────────── constants

const B_SURF = 1;
const B_SUB = 2;
const B_AIR = 4;
const B_FORT = 8;
const B_UNITS = B_SURF | B_SUB | B_AIR;
const DOMAIN_BIT: Record<Domain, number> = { surface: B_SURF, sub: B_SUB, air: B_AIR };
const DOMAIN_INDEX: Record<Domain, number> = { surface: 0, sub: 1, air: 2 };

/** Spatial bins along x (both teams × three domains). */
const BIN_W = 16;
const BIN_X0 = -480;
const NBINS = 60;
/** Largest half hull length (carrier) — widens bin queries so long hulls are never missed. */
const MAX_HALF_LEN = 16.5;

/** Discrete z lanes for ships and subs (keeps hulls apart; units in another slot may pass). */
const SURFACE_SLOTS = [-6.4, -3.8, -1.2, 1.4] as const;
const SUB_SLOTS = [-6, -3, 0] as const;
const Z_GAP = 2.4;
const SPACING_GAP = 2.5;

const AIR_FRONT_LIMIT = WORLD.fortressFrontX - 4;
const M_FLY = 0;
const M_TURN = 1;

const OK: CommandResult = Object.freeze({ ok: true }) as CommandResult;
const FAIL: Record<CommandFailure, CommandResult> = {
  resources: Object.freeze({ ok: false, reason: 'resources' }) as CommandResult,
  locked: Object.freeze({ ok: false, reason: 'locked' }) as CommandResult,
  queueFull: Object.freeze({ ok: false, reason: 'queueFull' }) as CommandResult,
  maxLevel: Object.freeze({ ok: false, reason: 'maxLevel' }) as CommandResult,
  cooldown: Object.freeze({ ok: false, reason: 'cooldown' }) as CommandResult,
  invalid: Object.freeze({ ok: false, reason: 'invalid' }) as CommandResult,
  over: Object.freeze({ ok: false, reason: 'over' }) as CommandResult,
};

const CAPITAL_TYPES: ReadonlySet<UnitTypeId> = new Set<UnitTypeId>(['battleship', 'carrier', 'missileSub']);

function binOf(x: number): number {
  const b = Math.floor((x - BIN_X0) / BIN_W);
  return b < 0 ? 0 : b >= NBINS ? NBINS - 1 : b;
}
function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function wrapPi(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}
function bitsOf(targets: readonly string[]): number {
  let b = 0;
  for (const t of targets) b |= t === 'surface' ? B_SURF : t === 'sub' ? B_SUB : t === 'air' ? B_AIR : t === 'fortress' ? B_FORT : 0;
  return b;
}
/** Seabed height (approximate renderer profile): deep mid-lane, rising toward both coasts. */
export function seabedAt(x: number): number {
  const k = Math.min(1, Math.abs(x) / 330);
  return WORLD.seabedY + 17 * k * k * k;
}

// ───────────────────────────────────────────────────────────────────────────── solver scratch

let OUT_VX = 0;
let OUT_VY = 0;
let OUT_VZ = 0;
let OUT_T = 0;

/** Low-arc ballistic launch velocity hitting a (linearly) moving target. Returns false when out of reach (45° used). */
function solveBallistic(mx: number, my: number, mz: number, tx: number, ty: number, tz: number, tvx: number, tvy: number, v: number, g: number): boolean {
  let tof = 0;
  let ang = Math.PI / 4;
  let ok = true;
  let px = tx;
  let py = ty;
  const v2 = v * v;
  for (let i = 0; i < 3; i++) {
    px = tx + tvx * tof;
    py = ty + tvy * tof;
    const dx = px - mx;
    const dz = tz - mz;
    let dh = Math.sqrt(dx * dx + dz * dz);
    if (dh < 0.5) dh = 0.5;
    const dy = py - my;
    const disc = v2 * v2 - g * (g * dh * dh + 2 * dy * v2);
    if (disc < 0) {
      ang = Math.PI / 4;
      ok = false;
    } else {
      ang = Math.atan2(v2 - Math.sqrt(disc), g * dh);
      ok = true;
    }
    tof = dh / (v * Math.cos(ang));
  }
  const dx = px - mx;
  const dz = tz - mz;
  const dh = Math.max(0.5, Math.sqrt(dx * dx + dz * dz));
  const c = Math.cos(ang) * v;
  OUT_VX = (dx / dh) * c;
  OUT_VZ = (dz / dh) * c;
  OUT_VY = Math.sin(ang) * v;
  OUT_T = tof;
  return ok;
}

/** Straight-line intercept (bullets, rockets, launch directions). */
function solveDirect(mx: number, my: number, mz: number, tx: number, ty: number, tz: number, tvx: number, tvy: number, v: number): void {
  let tof = 0;
  let px = tx;
  let py = ty;
  for (let i = 0; i < 2; i++) {
    px = tx + tvx * tof;
    py = ty + tvy * tof;
    const dx = px - mx;
    const dy = py - my;
    const dz = tz - mz;
    tof = Math.sqrt(dx * dx + dy * dy + dz * dz) / v;
  }
  px = tx + tvx * tof;
  py = ty + tvy * tof;
  const dx = px - mx;
  const dy = py - my;
  const dz = tz - mz;
  const d = Math.max(0.01, Math.sqrt(dx * dx + dy * dy + dz * dz));
  OUT_VX = (dx / d) * v;
  OUT_VY = (dy / d) * v;
  OUT_VZ = (dz / d) * v;
  OUT_T = tof;
}

function rotateOut(a: number): void {
  if (a === 0) return;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const vx = OUT_VX * c - OUT_VY * s;
  const vy = OUT_VX * s + OUT_VY * c;
  OUT_VX = vx;
  OUT_VY = vy;
}

// ───────────────────────────────────────────────────────────────────────────── runtime classes

class WeaponSlot {
  readonly def: SimWeaponDef;
  readonly bits: number;
  readonly unitBits: number;
  readonly mount: number;
  readonly mountKind: MountKind;
  readonly slew: number;
  readonly pd: number;
  readonly minRange: number;
  readonly burst: number;
  readonly burstInterval: number;
  /** True when the weapon can only engage aircraft (does not make ships stop). */
  readonly airOnly: boolean;
  cd = 0;
  burstLeft = 0;
  burstT = 0;
  target: Unit | null = null;
  fort = false;
  pdTarget: Proj | null = null;
  /** Desired aim (relative angle), refreshed on retarget and when firing. */
  desired = 0;

  constructor(def: SimWeaponDef, mountKind: MountKind) {
    this.def = def;
    this.bits = bitsOf(def.targets);
    this.unitBits = this.bits & B_UNITS;
    this.mount = def.mount;
    this.mountKind = mountKind;
    this.slew = def.slew ?? 2.6;
    this.pd = def.pd ?? 0;
    this.minRange = def.minRange ?? 0;
    this.burst = Math.max(1, def.burst ?? 1);
    this.burstInterval = def.burstInterval ?? 0.1;
    this.airOnly = this.bits === B_AIR;
  }
}

class Unit implements UnitState {
  readonly id: number;
  readonly type: UnitTypeId;
  readonly team: Team;
  readonly domain: Domain;
  x: number;
  y: number;
  z: number;
  vx = 0;
  vy = 0;
  facing: 1 | -1;
  bank = 0;
  pitch = 0;
  hp: number;
  maxHp: number;
  alive = true;
  dying = 0;
  restT = -1;
  aim: number[];
  fired: number[];
  targetId = -1;
  spawnT: number;
  hurtT = Infinity;

  // ── internal
  readonly def: SimUnitDef;
  readonly dir: 1 | -1;
  readonly di: number;
  readonly bit: number;
  readonly len: number;
  readonly hitR: number;
  readonly hullTop: number;
  readonly hullBot: number;
  readonly hullMid: number;
  readonly subHalfH: number;
  readonly weapons: WeaponSlot[];
  laneZ: number;
  homeY: number;
  /** Forward speed along `dir` (ships/subs) — never negative. */
  spd = 0;
  retarget: number;
  engaged = false;
  hold = false;
  blockedT = 0;
  slowT = 0;
  /** Dying aircraft: `dying` when it hit the water (start of the underwater descent). */
  waterT = 0;
  removed = false;
  sinkSign: 1 | -1;
  // air
  mode = M_FLY;
  turnT = 0;
  turnDur = 1;
  turnSign: 1 | -1 = 1;
  turnZ0 = 0;
  turnAmp = 0;
  turnCool = 0;
  run: Unit | null = null;
  runFort = false;
  patrolX = 0;
  runY: number;
  // carrier / drone
  parentId = -1;
  droneT = 2;
  droneCount = 0;
  droneWant = false;

  constructor(id: number, type: UnitTypeId, team: Team, x: number, y: number, z: number, t: number) {
    const def = UNIT_DEFS[type];
    this.id = id;
    this.type = type;
    this.team = team;
    this.domain = def.domain;
    this.def = def;
    this.dir = team === 0 ? 1 : -1;
    this.facing = this.dir;
    this.di = DOMAIN_INDEX[def.domain];
    this.bit = DOMAIN_BIT[def.domain];
    this.x = x;
    this.y = y;
    this.z = z;
    this.hp = def.hp;
    this.maxHp = def.hp;
    this.spawnT = t;
    const L = def.length;
    this.len = L;
    this.hitR = 0.5 * L + 0.8;
    this.hullTop = 0.18 * L + 1.2;
    this.hullBot = -(0.1 * L + 0.4);
    this.hullMid = 0.05 * L + 0.7;
    this.subHalfH = 0.06 * L + 0.9;
    const mounts = MOUNTS[type];
    this.aim = new Array<number>(mounts.length).fill(0);
    this.fired = new Array<number>(mounts.length).fill(Infinity);
    this.weapons = def.weapons.map((w) => new WeaponSlot(w, mounts[w.mount]?.kind ?? 'turret'));
    this.laneZ = z;
    this.homeY = def.altitude;
    this.runY = def.altitude;
    this.retarget = (id % 12) * SIM_DT;
    this.sinkSign = hash01(id, 3) < 0.5 ? 1 : -1;
  }
}

class Proj implements ProjectileState {
  readonly id: number;
  readonly kind: ProjectileKind;
  readonly team: Team;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age = 0;
  alive = true;
  targetId = -1;

  // ── internal
  damage = 0;
  splash = 0;
  /** Target classes this projectile can damage (B_* bits). */
  bits = 0;
  canFort = false;
  fortMul = 1;
  target: Unit | null = null;
  pdTarget: Proj | null = null;
  pdChance = 0;
  pdCount = 0;
  phase = 0;
  speed = 0;
  maxSpeed = 0;
  turn = 0;
  maxAge = 10;
  hasAim = false;
  aimX = 0;
  aimY = 0;
  aimZ = 0;
  cruiseY = 30;
  detY = -10;
  lostT = 0;
  boostT = 0;
  /** Spawned by a special (no owning unit); strike missiles lock on near `strikeX` when diving. */
  special = false;
  strikeX = 0;

  constructor(id: number, kind: ProjectileKind, team: Team, x: number, y: number, z: number, vx: number, vy: number, vz: number) {
    this.id = id;
    this.kind = kind;
    this.team = team;
    this.x = x;
    this.y = y;
    this.z = z;
    this.vx = vx;
    this.vy = vy;
    this.vz = vz;
  }
}

class Turret implements FortressTurretState {
  readonly slot: number;
  readonly kind: FortressTurretState['kind'];
  readonly x: number;
  readonly y: number;
  readonly z: number;
  active = false;
  aim = 0;
  fired = Infinity;
  readonly unlock: number;
  readonly weapons: WeaponSlot[];
  retarget: number;

  constructor(team: Team, slot: (typeof FORTRESS_TURRET_SLOTS)[number]) {
    this.slot = slot.slot;
    this.kind = slot.kind;
    this.x = team === 0 ? slot.x : -slot.x;
    this.y = slot.y;
    this.z = slot.z;
    this.unlock = slot.unlock;
    this.weapons = TURRET_DEFS[slot.kind].weapons.map((w) => new WeaponSlot(w, 'turret'));
    this.retarget = slot.slot * 2 * SIM_DT;
  }
}

class TeamRt implements TeamState {
  readonly team: Team;
  resources: number;
  maxResources: number;
  income: number;
  fortressHp: number;
  fortressMaxHp: number;
  upgrades: Record<UpgradeId, number>;
  techLevel: 1 | 2 | 3;
  lines: Record<Domain, ProductionLine>;
  specials: Record<SpecialId, SpecialState>;
  turrets: Turret[];
  stats: TeamStats;

  // ── internal
  readonly dir: 1 | -1;
  readonly baseIncome: number;
  readonly baseFortressHp: number;
  readonly maxTech: 1 | 2 | 3;
  readonly lineArr: ProductionLine[];
  readonly lineHold = [0, 0, 0];
  readonly freeQueue: UnitTypeId[][] = [[], [], []];
  readonly freeT = [0, 0, 0];
  readonly freeHold = [0, 0, 0];
  critWarned = false;
  /** Ember last stand triggered (see LAST_STAND). */
  lastStand = false;
  /** Sim time the last-stand production / income surge ends. */
  rageUntil = 0;
  lowResT = -99;
  killScore = 0;
  killValue = 0;
  lossValue = 0;
  /** Most advanced own surface/sub unit (team coordinates, + toward the enemy). */
  front = -260;

  constructor(team: Team, stage: StageDef) {
    this.team = team;
    this.dir = team === 0 ? 1 : -1;
    const start = team === 0 ? stage.playerStart : stage.enemyStart;
    // unless the stage sets playerStartTech, the player starts one tier below the stage cap
    const tech = team === 0 ? clamp(Math.round(stage.playerStartTech ?? stage.playerMaxTech - 1), 1, 3) : clamp(Math.round(stage.enemyStart.techLevel), 1, 3);
    const defense = team === 0 ? 0 : clamp(Math.round(stage.enemyStart.defense), 0, UPGRADE_DEFS.defense.max);
    this.upgrades = { refinery: 0, logistics: 0, dockyard: 0, armor: 0, defense, tech: tech - 1 };
    this.techLevel = tech as 1 | 2 | 3;
    this.maxTech = team === 0 ? (clamp(Math.round(stage.playerMaxTech), 1, 3) as 1 | 2 | 3) : 3;
    this.baseIncome = Math.max(0, finiteOr(start.income, 8));
    this.income = this.baseIncome;
    this.maxResources = storageCap(0);
    this.resources = clamp(finiteOr(start.resources, 300), 0, this.maxResources);
    this.baseFortressHp = Math.max(1, finiteOr(start.fortressHp, 5000));
    this.fortressMaxHp = this.baseFortressHp;
    this.fortressHp = this.baseFortressHp;
    const mk = (): ProductionLine => ({ queue: [], progress: 0 });
    this.lines = { surface: mk(), sub: mk(), air: mk() };
    this.lineArr = [this.lines.surface, this.lines.sub, this.lines.air];
    const sp = {} as Record<SpecialId, SpecialState>;
    for (const id of SPECIAL_IDS) {
      const cd = SPECIAL_DEFS[id].cooldown;
      sp[id] = { cooldown: cd * SPECIAL_INITIAL_CHARGE, cooldownMax: cd };
    }
    this.specials = sp;
    this.turrets = FORTRESS_TURRET_SLOTS.map((s) => new Turret(team, s));
    for (const tu of this.turrets) tu.active = tu.unlock <= defense;
    this.stats = { kills: 0, losses: 0, damageDealt: 0, spent: 0, built: 0 };
  }
}

function finiteOr(v: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

interface PendingStrike {
  t: number;
  team: Team;
  kind: 'shell' | 'missile';
  x: number;
  z: number;
  /** Strike centre (missiles home on enemies near it). */
  cx: number;
  i: number;
}

export interface SimulationOptions {
  /** RNG seed (default 1). Same seed + same commands at the same ticks ⇒ identical battle. */
  seed?: number;
  /** Built-in Ember AI for team 1 (default true). Disable when another controller drives team 1. */
  enemyAI?: boolean;
  /**
   * Let the built-in AI also play team 0 (attract / demo mode). `true` = medium skill, a number = skill 0..1.
   * Default false (team 0 is the human player).
   */
  playerAI?: boolean | number;
  /**
   * Seabed height at (x, z) where wrecks come to rest (the renderer passes its terrain so wrecks lie on the
   * visible floor). Default: the lane profile {@link seabedAt}. Only wrecks use it: it never changes combat.
   */
  seabed?: (x: number, z: number) => number;
}

// ───────────────────────────────────────────────────────────────────────────── simulation

class Sim implements Simulation {
  readonly stage: StageDef;
  private t = 0;
  private acc = 0;
  private readonly unitArr: Unit[] = [];
  private readonly projArr: Proj[] = [];
  private readonly teamArr: [TeamRt, TeamRt];
  private res: 'playing' | 'victory' | 'defeat' = 'playing';
  private endTime = 0;
  private events: SimEvent[] = [];
  private readonly rng: Rng;
  private nextUnitId = 1;
  private nextProjId = 1;
  private readonly unitMap = new Map<number, Unit>();
  private readonly bins: Unit[][];
  private readonly threats: [Proj[], Proj[]] = [[], []];
  private readonly pending: PendingStrike[] = [];
  private readonly ais: AIController[] = [];
  private waveIdx = 0;
  /** Overtime warnings already emitted (0 none, 1 'overtimeSoon', 2 'overtime'). */
  private otStage = 0;
  private unitsDirty = false;
  /** Sim time at which the Ember income escalation begins (see ENEMY_ESCALATION). */
  private readonly escalateAt: number;
  private readonly floorAt: (x: number, z: number) => number;
  /** Stage difficulty 0..1 (last-stand strength). */
  private readonly difficulty: number;

  constructor(stage: StageDef, opts: SimulationOptions = {}) {
    this.stage = stage;
    this.difficulty = clamp(finiteOr(stage.difficulty, 0.5), 0, 1);
    const sb = opts.seabed;
    this.floorAt = sb
      ? (x, z) => {
          const h = sb(x, z);
          return Number.isFinite(h) ? Math.min(-2, h) : seabedAt(x);
        }
      : (x) => seabedAt(x);
    this.escalateAt = Math.max(ENEMY_ESCALATION.start, finiteOr(stage.parTime, 0) + ENEMY_ESCALATION.afterPar);
    const seed = (finiteOr(opts.seed ?? 1, 1) >>> 0) || 1;
    this.rng = new Rng(seed);
    this.teamArr = [new TeamRt(0, stage), new TeamRt(1, stage)];
    this.bins = [];
    for (let i = 0; i < 2 * 3 * NBINS; i++) this.bins.push([]);
    const ctx = { view: this as Simulation, command: (c: Command) => this.command(c) };
    if (opts.enemyAI !== false) this.ais.push(createAI(ctx, enemyProfile(stage, hash32(seed, 0xe1))));
    if (opts.playerAI) {
      const skill = typeof opts.playerAI === 'number' ? clamp(opts.playerAI, 0, 1) : 0.55;
      this.ais.push(createAI(ctx, autopilotProfile(0, skill, stage.playerMaxTech, hash32(seed, 0xa0))));
    }
  }

  // ── view
  get time(): number {
    return this.t;
  }
  get units(): readonly UnitState[] {
    return this.unitArr;
  }
  get projectiles(): readonly ProjectileState[] {
    return this.projArr;
  }
  get teams(): readonly [TeamState, TeamState] {
    return this.teamArr;
  }
  get battleTime(): number {
    return this.res === 'playing' ? this.t : this.endTime;
  }
  get overtime(): boolean {
    return this.battleTime > OVERTIME.start;
  }
  get result(): 'playing' | 'victory' | 'defeat' {
    return this.res;
  }
  get stars(): number {
    if (this.res !== 'victory') return 0;
    const me = this.teamArr[0];
    let s = 1;
    if (me.fortressHp >= me.fortressMaxHp * 0.5) s++;
    if (this.endTime <= this.stage.parTime) s++;
    return s;
  }
  get score(): number {
    const me = this.teamArr[0];
    const eff = 0.8 + (0.4 * me.killValue) / (me.killValue + me.lossValue + 1);
    let s = (me.killScore + SCORE.damage * me.stats.damageDealt) * eff;
    if (this.res === 'victory') {
      s += SCORE.victory + SCORE.perStar * this.stars + SCORE.fortressHp * (me.fortressHp / me.fortressMaxHp);
      s += SCORE.timeBonusPerSecond * Math.max(0, this.stage.parTime * 1.5 - this.endTime);
    }
    return Math.max(0, Math.round(s));
  }
  getUnit(id: number): UnitState | undefined {
    return this.unitMap.get(id);
  }
  unitDef(type: UnitTypeId): UnitDef {
    return UNIT_DEFS[type];
  }
  upgradeMax(id: UpgradeId): number {
    return UPGRADE_DEFS[id]?.max ?? 0;
  }
  specialCost(id: SpecialId): number {
    return SPECIAL_DEFS[id]?.cost ?? 0;
  }
  upgradeCost(team: Team, id: UpgradeId): number | null {
    const tm = this.teamArr[team];
    const def = UPGRADE_DEFS[id];
    if (!tm || !def) return null;
    const lvl = tm.upgrades[id];
    if (lvl >= def.max) return null;
    if (id === 'tech' && lvl + 2 > tm.maxTech) return null;
    return def.costs[lvl];
  }
  canBuild(team: Team, unit: UnitTypeId): CommandResult {
    const tm = this.teamArr[team];
    if (!tm) return FAIL.invalid;
    if (this.res !== 'playing') return FAIL.over;
    const def = UNIT_DEFS[unit];
    if (!def || !def.buildable) return FAIL.invalid;
    if (def.tier > tm.techLevel) return FAIL.locked;
    if (tm.lines[def.domain].queue.length >= QUEUE_MAX) return FAIL.queueFull;
    if (tm.resources < def.cost) return FAIL.resources;
    return OK;
  }

  drainEvents(): SimEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  step(dt: number): void {
    if (!(dt > 0)) return;
    this.acc += Math.min(dt, 0.25);
    while (this.acc >= SIM_DT - 1e-9) {
      this.acc -= SIM_DT;
      this.tick();
    }
  }

  // ── commands
  command(cmd: Command): CommandResult {
    try {
      return this.exec(cmd);
    } catch {
      return FAIL.invalid;
    }
  }

  private exec(cmd: Command): CommandResult {
    if (!cmd || typeof cmd !== 'object') return FAIL.invalid;
    const team = cmd.team;
    if (team !== 0 && team !== 1) return FAIL.invalid;
    const tm = this.teamArr[team];
    switch (cmd.type) {
      case 'build': {
        const r = this.canBuild(team, cmd.unit);
        if (!r.ok) {
          if (r.reason === 'resources') this.lowResources(tm);
          return r;
        }
        const def = UNIT_DEFS[cmd.unit];
        tm.resources -= def.cost;
        tm.stats.spent += def.cost;
        tm.lines[def.domain].queue.push(cmd.unit);
        return OK;
      }
      case 'cancel': {
        if (this.res !== 'playing') return FAIL.over;
        if (cmd.domain !== 'surface' && cmd.domain !== 'sub' && cmd.domain !== 'air') return FAIL.invalid;
        const line = tm.lines[cmd.domain];
        if (line.queue.length === 0) return FAIL.invalid;
        const type = line.queue.pop() as UnitTypeId;
        if (line.queue.length === 0) line.progress = 0;
        const cost = UNIT_DEFS[type].cost;
        tm.resources = Math.min(tm.maxResources, tm.resources + cost);
        tm.stats.spent = Math.max(0, tm.stats.spent - cost);
        return OK;
      }
      case 'upgrade': {
        if (this.res !== 'playing') return FAIL.over;
        const id = cmd.upgrade;
        const def = UPGRADE_DEFS[id];
        if (!def || !UPGRADE_IDS.includes(id)) return FAIL.invalid;
        const lvl = tm.upgrades[id];
        if (lvl >= def.max) return FAIL.maxLevel;
        if (id === 'tech' && lvl + 2 > tm.maxTech) return FAIL.locked;
        const cost = def.costs[lvl];
        if (tm.resources < cost) {
          this.lowResources(tm);
          return FAIL.resources;
        }
        tm.resources -= cost;
        tm.stats.spent += cost;
        this.applyUpgrade(tm, id, lvl + 1);
        return OK;
      }
      case 'special': {
        if (this.res !== 'playing') return FAIL.over;
        const id = cmd.special;
        const def = SPECIAL_DEFS[id];
        if (!def || !SPECIAL_IDS.includes(id)) return FAIL.invalid;
        let x = 0;
        if (TARGETED_SPECIALS.includes(id)) {
          if (typeof cmd.x !== 'number' || !Number.isFinite(cmd.x)) return FAIL.invalid;
          x = clamp(cmd.x, -specialMaxX(id), specialMaxX(id));
        } else {
          x = -tm.dir * WORLD.fortressFrontX;
        }
        const st = tm.specials[id];
        if (st.cooldown > 0) return FAIL.cooldown;
        if (tm.resources < def.cost) {
          this.lowResources(tm);
          return FAIL.resources;
        }
        tm.resources -= def.cost;
        tm.stats.spent += def.cost;
        st.cooldown = def.cooldown;
        st.cooldownMax = def.cooldown;
        this.emit({ t: 'special', team, special: id, x });
        this.runSpecial(tm, id, x);
        return OK;
      }
      default:
        return FAIL.invalid;
    }
  }

  private lowResources(tm: TeamRt): void {
    if (this.t - tm.lowResT < 4) return;
    tm.lowResT = this.t;
    this.emit({ t: 'warning', key: 'lowResources', team: tm.team });
  }

  private applyUpgrade(tm: TeamRt, id: UpgradeId, level: number): void {
    tm.upgrades[id] = level;
    switch (id) {
      case 'logistics':
        tm.maxResources = storageCap(level);
        break;
      case 'armor': {
        const oldMax = tm.fortressMaxHp;
        const newMax = Math.round(tm.baseFortressHp * fortressHpMultiplier(level));
        tm.fortressMaxHp = newMax;
        tm.fortressHp = Math.min(newMax, tm.fortressHp + (newMax - oldMax) + newMax * ARMOR_REPAIR);
        if (tm.fortressHp > newMax * 0.4) tm.critWarned = false;
        break;
      }
      case 'defense':
        for (const tu of tm.turrets) tu.active = tu.unlock <= level;
        break;
      case 'tech':
        tm.techLevel = clamp(1 + level, 1, 3) as 1 | 2 | 3;
        break;
      default:
        break;
    }
    this.emit({ t: 'upgraded', team: tm.team, upgrade: id, level });
    if (id === 'tech' && tm.techLevel >= 2) this.emit({ t: 'techUnlocked', team: tm.team, level: tm.techLevel as 2 | 3 });
  }

  private runSpecial(tm: TeamRt, id: SpecialId, x: number): void {
    const team = tm.team;
    switch (id) {
      case 'barrage': {
        const n = BARRAGE.shells;
        for (let i = 0; i < n; i++) {
          const land = this.t + BARRAGE.delay + (BARRAGE.duration * i) / Math.max(1, n - 1);
          const ang = this.rng.next() * Math.PI * 2;
          const r = Math.sqrt(this.rng.next()) * SPECIAL_DEFS.barrage.radius;
          const px = x + Math.cos(ang) * r;
          const pz = clamp(-2.5 + Math.sin(ang) * r * 0.25, WORLD.laneMinZ + 0.5, WORLD.laneMaxZ - 0.5);
          this.pending.push({ t: land - 1, team, kind: 'shell', x: px, z: pz, cx: x, i });
        }
        break;
      }
      case 'missileStrike': {
        for (let i = 0; i < MISSILE_STRIKE.missiles; i++) {
          const px = x + this.rng.signed() * SPECIAL_DEFS.missileStrike.radius * 0.8;
          const pz = clamp(-3 + this.rng.signed() * 3, WORLD.laneMinZ + 0.5, WORLD.laneMaxZ - 0.5);
          this.pending.push({ t: this.t + i * MISSILE_STRIKE.interval, team, kind: 'missile', x: px, z: pz, cx: x, i });
        }
        break;
      }
      case 'sonar': {
        const r = SPECIAL_DEFS.sonar.radius;
        const enemy = (1 - team) as Team;
        for (const u of this.unitArr) {
          if (!u.alive || u.team !== enemy || u.domain !== 'sub' || Math.abs(u.x - x) > r) continue;
          u.slowT = SONAR.slowTime;
          this.damageUnit(u, SONAR.damage, 'depthCharge', team);
        }
        break;
      }
      case 'repair': {
        for (const u of this.unitArr) {
          if (!u.alive || u.team !== team) continue;
          u.hp = Math.min(u.maxHp, u.hp + u.maxHp * REPAIR.unitHeal);
        }
        if (tm.fortressHp > 0) {
          tm.fortressHp = Math.min(tm.fortressMaxHp, tm.fortressHp + tm.fortressMaxHp * REPAIR.fortressHeal);
          if (tm.fortressHp > tm.fortressMaxHp * 0.4) tm.critWarned = false;
        }
        break;
      }
    }
  }

  // ── main tick
  private tick(): void {
    const dt = SIM_DT;
    this.t += dt;
    if (this.res === 'playing') {
      for (let i = 0; i < this.ais.length; i++) this.ais[i].update(dt);
      for (let k = 0; k < 2; k++) {
        const tm = this.teamArr[k];
        this.economy(tm, dt);
        this.production(tm, dt);
        for (const id of SPECIAL_IDS) {
          const sp = tm.specials[id];
          if (sp.cooldown > 0) sp.cooldown = Math.max(0, sp.cooldown - dt);
        }
      }
      this.waves(dt);
      this.processPending();
      if (this.otStage < 2 && this.t >= OVERTIME.start - (this.otStage === 0 ? OVERTIME.warn : 0)) {
        const key = this.otStage === 0 && this.t < OVERTIME.start ? 'overtimeSoon' : 'overtime';
        this.otStage = key === 'overtime' ? 2 : 1;
        this.emit({ t: 'warning', key, team: 0 });
        this.emit({ t: 'warning', key, team: 1 });
      }
      if (this.t > OVERTIME.start) this.crumble(dt);
    }
    this.buildBins();
    this.buildThreats();
    const units = this.unitArr;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.alive) this.updateUnit(u, dt);
      else this.updateDying(u, dt);
    }
    this.updateTurrets(this.teamArr[0], dt);
    this.updateTurrets(this.teamArr[1], dt);
    this.updateProjectiles(dt);
    this.cleanup();
  }

  private economy(tm: TeamRt, dt: number): void {
    let mul = incomeMultiplier(tm.upgrades.refinery);
    // anti-stall: the Ember income grows linearly (on its base income) once the battle drags on
    if (tm.team === 1 && this.t > this.escalateAt) mul += ((this.t - this.escalateAt) / 60) * ENEMY_ESCALATION.perMinute;
    if (tm.lastStand && this.t < tm.rageUntil) mul *= 1 + LAST_STAND.incomePerDifficulty * this.difficulty;
    const inc = tm.baseIncome * mul;
    tm.income = inc;
    if (tm.resources < tm.maxResources) tm.resources = Math.min(tm.maxResources, tm.resources + inc * dt);
  }

  private production(tm: TeamRt, dt: number): void {
    const speed = buildSpeed(tm.upgrades.dockyard) * (tm.lastStand && this.t < tm.rageUntil ? 1 + LAST_STAND.buildPerDifficulty * this.difficulty : 1);
    for (let di = 0; di < 3; di++) {
      const line = tm.lineArr[di];
      if (line.queue.length === 0) {
        line.progress = 0;
        tm.lineHold[di] = 0;
        continue;
      }
      const def = UNIT_DEFS[line.queue[0]];
      if (line.progress < 1) line.progress = Math.min(1, line.progress + (dt * speed) / Math.max(0.1, def.buildTime));
      if (line.progress >= 1) {
        const force = tm.lineHold[di] > 3;
        const u = this.spawnAtBase(tm, def.id, force);
        if (u) {
          line.queue.shift();
          line.progress = 0;
          tm.lineHold[di] = 0;
          tm.stats.built++;
          this.emit({ t: 'built', team: tm.team, type: def.id });
        } else tm.lineHold[di] += dt;
      }
    }
  }

  private waves(dt: number): void {
    const waves = this.stage.waves ?? [];
    while (this.waveIdx < waves.length && waves[this.waveIdx].t <= this.t) {
      const w = waves[this.waveIdx++];
      const tm = this.teamArr[1];
      let n = 0;
      for (const type of w.units) {
        const def = UNIT_DEFS[type];
        if (!def || !def.buildable) continue;
        tm.freeQueue[DOMAIN_INDEX[def.domain]].push(type);
        n++;
      }
      if (n > 0) this.emit({ t: 'warning', key: 'enemyWave', team: 0 });
    }
    for (let k = 0; k < 2; k++) {
      const tm = this.teamArr[k];
      for (let di = 0; di < 3; di++) {
        const q = tm.freeQueue[di];
        if (tm.freeT[di] > 0) tm.freeT[di] -= dt;
        if (q.length === 0 || tm.freeT[di] > 0) continue;
        const u = this.spawnAtBase(tm, q[0], tm.freeHold[di] > 3);
        if (u) {
          q.shift();
          tm.freeT[di] = 1.1;
          tm.freeHold[di] = 0;
        } else tm.freeHold[di] += dt;
      }
    }
  }

  private processPending(): void {
    const list = this.pending;
    if (list.length === 0) return;
    let j = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.t > this.t) {
        list[j++] = p;
        continue;
      }
      if (p.kind === 'shell') this.spawnBarrageShell(p);
      else this.spawnStrikeMissile(p);
    }
    list.length = j;
  }

  private spawnBarrageShell(p: PendingStrike): void {
    const dir = p.team === 0 ? 1 : -1;
    const flight = 1;
    const sx = p.x - dir * 22;
    const sy = 62;
    const vx = (p.x - sx) / flight;
    const vy = (0 - sy + 0.5 * GRAVITY * flight * flight) / flight;
    const pr = this.newProj('heavyShell', p.team, sx, sy, p.z, vx, vy, 0, -1, undefined, 0);
    pr.damage = BARRAGE.damage;
    pr.splash = BARRAGE.splash;
    pr.bits = B_SURF;
    pr.canFort = true;
    pr.fortMul = BARRAGE.fortressMul;
    pr.maxAge = 4;
    pr.special = true;
    pr.strikeX = p.cx;
  }

  private spawnStrikeMissile(p: PendingStrike): void {
    const dir = p.team === 0 ? 1 : -1;
    const sx = -dir * (WORLD.fortressFrontX + 38 + (p.i % 3) * 5);
    const sy = 27 + (p.i % 2) * 2;
    const sz = clamp(-3 + (p.i % 3) * 1.5, WORLD.laneMinZ, WORLD.laneMaxZ);
    const pr = this.newProj('cruiseMissile', p.team, sx, sy, sz, 0, 22, 0, -1, undefined, 0);
    pr.damage = MISSILE_STRIKE.damage;
    pr.splash = MISSILE_STRIKE.splash;
    pr.bits = B_SURF;
    pr.canFort = true;
    pr.fortMul = MISSILE_STRIKE.fortressMul;
    pr.maxSpeed = MISSILE_STRIKE.speed;
    pr.speed = 22;
    pr.phase = 1;
    pr.cruiseY = 44 + (p.i % 3) * 1.5;
    pr.turn = 2.2;
    pr.hasAim = true;
    pr.aimX = p.x;
    pr.aimY = 0.8;
    pr.aimZ = p.z;
    pr.maxAge = 40;
    // terminal homing on the nearest enemy ship around the strike centre (evaluated at dive start)
    pr.special = true;
    pr.strikeX = p.cx;
  }

  // ── spawning
  private spawnAtBase(tm: TeamRt, type: UnitTypeId, force: boolean): Unit | null {
    const def = UNIT_DEFS[type];
    const sp = SPAWN[def.domain];
    const x = tm.dir * sp.x;
    if (def.domain !== 'air' && !force) {
      // keep hulls apart near the slipway
      const base = (tm.team * 3 + DOMAIN_INDEX[def.domain]) * NBINS;
      const reach = def.length * 0.5 + MAX_HALF_LEN + SPACING_GAP;
      const b0 = binOf(x - reach);
      const b1 = binOf(x + reach);
      for (let b = b0; b <= b1; b++) {
        const arr = this.bins[base + b];
        for (let k = 0; k < arr.length; k++) {
          const o = arr[k];
          if (!o.alive) continue;
          if (Math.abs(o.x - x) < (o.len + def.length) * 0.5 + SPACING_GAP && Math.abs(o.z - sp.z) < Z_GAP && (def.domain === 'surface' || Math.abs(o.y - sp.y) < 3)) return null;
        }
      }
    }
    return this.spawnUnit(type, tm.team, x, sp.y, sp.z);
  }

  /** Create a unit at a position (production, waves, drones, tests). */
  spawnUnit(type: UnitTypeId, team: Team, x: number, y: number, z: number): Unit {
    const id = this.nextUnitId++;
    const u = new Unit(id, type, team, x, y, z, this.t);
    const def = u.def;
    if (def.domain === 'surface') u.laneZ = this.pickSlot(u, SURFACE_SLOTS);
    else if (def.domain === 'sub') {
      u.laneZ = this.pickSlot(u, SUB_SLOTS);
      const span = type === 'missileSub' ? 3 : 4;
      u.homeY = clamp(def.altitude + (hash01(id, 11) - 0.5) * span, WORLD.sub.minY + 1, WORLD.sub.maxY - 1);
    } else {
      u.laneZ = clamp(-6 + 8 * hash01(id, 7), WORLD.laneMinZ + 1, WORLD.laneMaxZ - 1);
      const span = type === 'helicopter' ? 2 : 5;
      u.homeY = clamp(def.altitude + (hash01(id, 13) - 0.5) * span, WORLD.air.minY + 1, WORLD.air.maxY - 1);
      u.runY = u.homeY;
      u.patrolX = x + u.dir * 60;
      u.spd = def.speed;
    }
    for (const w of u.weapons) w.cd = w.def.reload * (0.25 + 0.5 * this.rng.next());
    this.unitArr.push(u);
    this.unitMap.set(id, u);
    this.emit({ t: 'spawn', unitId: id, type, team, x: u.x, y: u.y, z: u.z });
    if (CAPITAL_TYPES.has(type)) this.emit({ t: 'warning', key: 'enemyCapital', team: (1 - team) as Team });
    return u;
  }

  private pickSlot(u: Unit, slots: readonly number[]): number {
    if (u.type === 'carrier') return slots[0];
    let best = slots[0];
    let bestScore = -Infinity;
    const pref = hash32(u.id, 5) % slots.length;
    for (let s = 0; s < slots.length; s++) {
      const z = slots[s];
      let clear = 90;
      for (const o of this.unitArr) {
        if (!o.alive || o.team !== u.team || o.domain !== u.domain || o === u) continue;
        if (Math.abs(o.laneZ - z) > 0.5) continue;
        const d = (o.x - u.x) * u.dir;
        if (d > -10 && d < clear) clear = Math.max(0, d);
      }
      const score = clear + (s === pref ? 4 : 0) - (u.domain === 'surface' && s === 0 ? 6 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = z;
      }
    }
    return best;
  }

  // ── bins / threats
  private buildBins(): void {
    const bins = this.bins;
    for (let i = 0; i < bins.length; i++) bins[i].length = 0;
    const t0 = this.teamArr[0];
    const t1 = this.teamArr[1];
    let f0 = -260;
    let f1 = -260;
    const units = this.unitArr;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u.alive) continue;
      bins[(u.team * 3 + u.di) * NBINS + binOf(u.x)].push(u);
      if (u.domain !== 'air') {
        const p = u.x * u.dir;
        if (u.team === 0) {
          if (p > f0) f0 = p;
        } else if (p > f1) f1 = p;
      }
    }
    t0.front = f0;
    t1.front = f1;
  }

  private buildThreats(): void {
    const a = this.threats[0];
    const b = this.threats[1];
    a.length = 0;
    b.length = 0;
    const list = this.projArr;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.alive || p.y < 0.5) continue;
      if (p.kind === 'missile' || p.kind === 'cruiseMissile') (p.team === 0 ? b : a).push(p);
    }
  }

  /** Nearest enemy (of `team`) unit in `bits` domains within [minRange, range] of (x, y). Prefers `keep` if still valid. */
  private findTarget(team: Team, x: number, y: number, bits: number, range: number, minRange: number, keep: Unit | null): Unit | null {
    const r2 = range * range;
    const m2 = minRange * minRange;
    if (keep && keep.alive && keep.bit & bits) {
      const dx = keep.x - x;
      const dy = keep.y - y;
      const d2 = dx * dx + dy * dy;
      if (d2 <= r2 && d2 >= m2) return keep;
    }
    const enemy = 1 - team;
    let best: Unit | null = null;
    let bestD = Infinity;
    const b0 = binOf(x - range);
    const b1 = binOf(x + range);
    for (let di = 0; di < 3; di++) {
      if (!(bits & (1 << di))) continue;
      const base = (enemy * 3 + di) * NBINS;
      for (let b = b0; b <= b1; b++) {
        const arr = this.bins[base + b];
        for (let k = 0; k < arr.length; k++) {
          const u = arr[k];
          if (!u.alive) continue;
          const dx = u.x - x;
          const dy = u.y - y;
          const d2 = dx * dx + dy * dy;
          if (d2 > r2 || d2 < m2 || d2 >= bestD) continue;
          bestD = d2;
          best = u;
        }
      }
    }
    return best;
  }

  private enemyFrontX(team: Team): number {
    return team === 0 ? WORLD.fortressFrontX : -WORLD.fortressFrontX;
  }
  private fortInRange(team: Team, x: number, range: number): boolean {
    return Math.abs(this.enemyFrontX(team) - x) <= range && this.teamArr[1 - team].fortressHp > 0;
  }

  // ── units
  private updateUnit(u: Unit, dt: number): void {
    u.hurtT += dt;
    const fired = u.fired;
    for (let m = 0; m < fired.length; m++) fired[m] += dt;
    if (u.slowT > 0) u.slowT = Math.max(0, u.slowT - dt);
    u.retarget -= dt;
    if (u.retarget <= 0) {
      u.retarget += RETARGET_PERIOD;
      if (u.domain === 'air') this.retargetAir(u);
      else this.retargetShip(u);
    }
    if (u.domain === 'surface') this.moveShip(u, dt);
    else if (u.domain === 'sub') this.moveShip(u, dt);
    else if (u.def.air?.hover) this.moveHeli(u, dt);
    else this.moveAir(u, dt);
    this.updateWeapons(u, dt);
    if (u.def.drones) this.updateCarrier(u, dt);
  }

  private retargetShip(u: Unit): void {
    let engaged = false;
    let primary = -1;
    let lastBits = -1;
    let lastRange = -1;
    let lastMin = -1;
    let lastRes: Unit | null = null;
    const my = u.domain === 'surface' ? u.hullMid : u.y;
    for (let i = 0; i < u.weapons.length; i++) {
      const w = u.weapons[i];
      const def = w.def;
      let tgt: Unit | null = null;
      if (w.unitBits) {
        if (w.unitBits === lastBits && def.range === lastRange && w.minRange === lastMin && (!w.target || w.target === lastRes)) tgt = lastRes;
        else tgt = this.findTarget(u.team, u.x, my, w.unitBits, def.range, w.minRange, w.target);
        lastBits = w.unitBits;
        lastRange = def.range;
        lastMin = w.minRange;
        lastRes = tgt;
      }
      w.target = tgt;
      w.fort = !tgt && (w.bits & B_FORT) !== 0 && this.fortInRange(u.team, u.x, def.range);
      if (tgt) {
        this.refreshDesired(u, w, tgt);
        if (primary < 0) primary = tgt.id;
      } else if (w.fort) this.refreshDesiredFort(u, w);
      if (!w.airOnly && (tgt || w.fort)) engaged = true;
    }
    u.engaged = engaged;
    u.targetId = primary;
    if (u.def.holdRange) {
      const hr = u.def.holdRange;
      const near = this.findTarget(u.team, u.x, 0, B_SURF, hr, 0, null);
      u.hold = !!near || this.fortInRange(u.team, u.x, hr);
      u.droneWant = u.hold || !!this.findTarget(u.team, u.x, 0, B_SURF | B_SUB, hr + 110, 0, null) || this.fortInRange(u.team, u.x, hr + 110);
    }
  }

  private retargetAir(u: Unit): void {
    const team = u.team;
    let run: Unit | null = null;
    let fort = false;
    switch (u.type) {
      case 'fighter':
        run = this.findTarget(team, u.x, u.y, B_AIR, 210, 0, u.run && u.run.domain === 'air' ? u.run : null);
        break;
      case 'helicopter':
        run = this.findTarget(team, u.x, u.y, B_SUB, 90, 0, u.run && u.run.domain === 'sub' ? u.run : null) ?? this.findTarget(team, u.x, u.y, B_SURF, 120, 0, u.run && u.run.domain === 'surface' ? u.run : null);
        fort = !run && this.fortInRange(team, u.x, 130);
        break;
      case 'patrolPlane':
        run = this.findTarget(team, u.x, u.y, B_SUB, 220, 0, u.run && u.run.domain === 'sub' ? u.run : null) ?? this.findTarget(team, u.x, u.y, B_SURF, 170, 0, u.run && u.run.domain === 'surface' ? u.run : null);
        break;
      case 'bomber':
        run = this.bomberTarget(u);
        fort = !run && this.teamArr[1 - team].fortressHp > 0;
        break;
      case 'drone': {
        const carrier = u.parentId >= 0 ? this.unitMap.get(u.parentId) : undefined;
        const cx = carrier && carrier.alive ? carrier.x : u.x;
        run = this.findTarget(team, cx, 0, B_SURF, 170, 0, u.run && u.run.domain === 'surface' ? u.run : null);
        fort = !run && this.fortInRange(team, cx, 190);
        u.patrolX = cx + u.dir * 45;
        break;
      }
      default:
        break;
    }
    u.run = run;
    u.runFort = fort;
    u.targetId = run ? run.id : -1;
    if (!run && !fort && u.type !== 'drone') {
      // combat air patrol over the friendly front line
      const tm = this.teamArr[team];
      const capPos = clamp(tm.front - (u.type === 'helicopter' ? -25 : 25), -250, 240);
      u.patrolX = capPos * u.dir;
    }
    if (run && run.domain === 'air') u.runY = clamp(run.y, WORLD.air.minY + 3, WORLD.air.maxY - 2);
    else u.runY = u.homeY;
    // weapon targets: the run target when it fits, otherwise targets of opportunity in front
    for (let i = 0; i < u.weapons.length; i++) {
      const w = u.weapons[i];
      let tgt: Unit | null = null;
      if (run && w.unitBits & run.bit) tgt = run;
      else if (w.mountKind !== 'bay' && w.unitBits) {
        const cand = this.findTarget(team, u.x, u.y, w.unitBits, w.def.range, 0, w.target);
        if (cand && (cand.x - u.x) * u.facing > 0) tgt = cand;
      }
      w.target = tgt;
      w.fort = !tgt && fort && (w.bits & B_FORT) !== 0;
    }
  }

  private bomberTarget(u: Unit): Unit | null {
    const enemy = 1 - u.team;
    const base = enemy * 3 * NBINS;
    const x0 = u.x - 60 * u.dir;
    const x1 = u.x + 220 * u.dir;
    const b0 = binOf(Math.min(x0, x1));
    const b1 = binOf(Math.max(x0, x1));
    let best: Unit | null = null;
    let bestS = Infinity;
    const keep = u.run;
    for (let b = b0; b <= b1; b++) {
      const arr = this.bins[base + b];
      for (let k = 0; k < arr.length; k++) {
        const t = arr[k];
        if (!t.alive) continue;
        const rel = (t.x - u.x) * u.dir;
        if (rel < -60 || rel > 220) continue;
        let s = Math.abs(t.x - u.x) - t.def.cost * 0.06;
        if (t === keep) s -= 25;
        if (s < bestS) {
          bestS = s;
          best = t;
        }
      }
    }
    return best;
  }

  private moveShip(u: Unit, dt: number): void {
    const def = u.def;
    let want = def.speed * (u.slowT > 0 ? 1 - SONAR.slow : 1);
    if (u.engaged || u.hold) want = 0;
    const frontLimit = WORLD.fortressFrontX - u.len * 0.5 - FRONT_MARGIN;
    if (u.x * u.dir >= frontLimit) want = 0;
    let blocked = false;
    if (want > 0) {
      // spacing: nearest friendly hull ahead in the same z slot (and depth band for subs)
      const base = (u.team * 3 + u.di) * NBINS;
      const reach = u.len * 0.5 + MAX_HALF_LEN + SPACING_GAP + 10;
      const xa = u.x;
      const xb = u.x + u.dir * reach;
      const b0 = binOf(Math.min(xa, xb));
      const b1 = binOf(Math.max(xa, xb));
      let bestD = Infinity;
      let lead: Unit | null = null;
      for (let b = b0; b <= b1; b++) {
        const arr = this.bins[base + b];
        for (let k = 0; k < arr.length; k++) {
          const o = arr[k];
          if (o === u || !o.alive) continue;
          let d = (o.x - u.x) * u.dir;
          if (d < 0 || (d === 0 && o.id > u.id)) continue;
          if (Math.abs(o.z - u.z) >= Z_GAP) continue;
          if (u.domain === 'sub' && Math.abs(o.y - u.y) >= 3) continue;
          d -= (o.len + u.len) * 0.5;
          if (d < bestD) {
            bestD = d;
            lead = o;
          }
        }
      }
      if (lead) {
        const gap = bestD - SPACING_GAP;
        if (gap <= 0) {
          want = 0;
          blocked = true;
        } else if (gap < 10) {
          const follow = lead.spd + gap * 0.6;
          if (follow < want) {
            want = follow;
            if (lead.spd < 0.3) blocked = gap < 4;
          }
        }
      }
    }
    if (blocked && !u.engaged && !u.hold) {
      u.blockedT += dt;
      if (u.blockedT > 1.2) {
        this.trySlotSwitch(u);
        u.blockedT = 0;
      }
    } else u.blockedT = 0;
    const accel = Math.max(0.8, 16 / (u.len + 4));
    if (u.spd < want) u.spd = Math.min(want, u.spd + accel * dt);
    else u.spd = Math.max(want, u.spd - accel * 2.2 * dt);
    u.vx = u.spd * u.dir;
    u.x += u.vx * dt;
    if (u.x * u.dir > frontLimit) u.x = frontLimit * u.dir;
    const dz = u.laneZ - u.z;
    if (dz !== 0) u.z += clamp(dz, -1.4 * dt, 1.4 * dt);
    if (u.domain === 'sub') {
      const vy = clamp((u.homeY - u.y) * 0.8, -2.2, 2.2);
      u.vy = vy;
      u.y += vy * dt;
      u.pitch = clamp(vy * 0.07, -0.16, 0.16);
    }
  }

  private trySlotSwitch(u: Unit): void {
    const slots = u.domain === 'surface' ? SURFACE_SLOTS : SUB_SLOTS;
    const base = (u.team * 3 + u.di) * NBINS;
    let best = u.laneZ;
    let bestCost = Infinity;
    for (const z of slots) {
      if (Math.abs(z - u.laneZ) < 0.5) continue;
      let free = true;
      const reach = u.len * 0.5 + MAX_HALF_LEN + SPACING_GAP + 6;
      const b0 = binOf(u.x - reach);
      const b1 = binOf(u.x + reach);
      for (let b = b0; b <= b1 && free; b++) {
        const arr = this.bins[base + b];
        for (let k = 0; k < arr.length; k++) {
          const o = arr[k];
          if (o === u || !o.alive) continue;
          if (Math.abs(o.laneZ - z) >= Z_GAP && Math.abs(o.z - z) >= Z_GAP) continue;
          if (u.domain === 'sub' && Math.abs(o.y - u.y) >= 3) continue;
          if (Math.abs(o.x - u.x) < (o.len + u.len) * 0.5 + SPACING_GAP + 4) {
            free = false;
            break;
          }
        }
      }
      const cost = Math.abs(z - u.laneZ);
      if (free && cost < bestCost) {
        bestCost = cost;
        best = z;
      }
    }
    u.laneZ = best;
  }

  private airRunX(u: Unit): number {
    if (u.run && u.run.alive) return u.run.x;
    if (u.runFort) return this.enemyFrontX(u.team) + u.dir * FORTRESS_AIM_DEPTH;
    return u.patrolX;
  }

  private startTurn(u: Unit): void {
    const R = u.def.air?.turnRadius ?? 10;
    u.mode = M_TURN;
    u.turnT = 0;
    u.turnDur = Math.max(0.6, (Math.PI * R) / u.def.speed);
    const mid = (WORLD.laneMinZ + WORLD.laneMaxZ) * 0.5;
    u.turnSign = u.z > mid ? -1 : 1;
    u.turnZ0 = u.z;
    u.turnAmp = Math.min(3.2, R * 0.3);
  }

  private moveAir(u: Unit, dt: number): void {
    const air = u.def.air!;
    const speed = u.def.speed;
    let turning = 0;
    if (u.mode === M_TURN) {
      u.turnT += dt;
      const k = Math.min(1, u.turnT / u.turnDur);
      const psi = Math.PI * k;
      u.vx = u.facing * speed * Math.cos(psi);
      u.bank = u.turnSign * u.facing * Math.sin(psi) * 1.05;
      u.z = clamp(u.turnZ0 + u.turnSign * u.turnAmp * Math.sin(psi), WORLD.laneMinZ, WORLD.laneMaxZ);
      turning = Math.sin(psi);
      if (k >= 1) {
        u.facing = u.facing === 1 ? -1 : 1;
        u.mode = M_FLY;
        u.bank = 0;
        u.turnCool = 0.5;
      }
    } else {
      u.vx = u.facing * speed;
      if (u.bank !== 0) u.bank *= Math.max(0, 1 - dt * 5);
      if (u.turnCool > 0) u.turnCool -= dt;
      const pos = u.x * u.dir;
      const towardEnemy = u.facing === u.dir;
      const R = air.turnRadius;
      let turn = false;
      if (towardEnemy && pos + R >= AIR_FRONT_LIMIT) turn = true;
      else if (!towardEnemy && pos - R <= AIR_BACK_LIMIT) turn = true;
      else if (u.turnCool <= 0) {
        const tx = this.airRunX(u);
        const rel = (tx - u.x) * u.facing;
        const over = air.overshoot + (u.runFort ? 40 : 0) + (!u.run && !u.runFort ? 20 : 0);
        if (rel < -over) turn = true;
      }
      if (turn) this.startTurn(u);
      const dz = u.laneZ - u.z;
      if (dz !== 0) u.z += clamp(dz, -1.6 * dt, 1.6 * dt);
    }
    const vy = clamp((u.runY - u.y) * 1.1, -7, 7);
    u.vy = vy;
    u.y += vy * dt;
    u.x += u.vx * dt;
    const pos = u.x * u.dir;
    if (pos > AIR_FRONT_LIMIT) u.x = AIR_FRONT_LIMIT * u.dir;
    else if (pos < AIR_BACK_LIMIT) u.x = AIR_BACK_LIMIT * u.dir;
    u.pitch = Math.atan2(vy, Math.max(6, Math.abs(u.vx))) * 0.9 + turning * 0.1;
  }

  private moveHeli(u: Unit, dt: number): void {
    const speed = u.def.speed;
    let goal: number;
    let face: 1 | -1 = u.facing;
    const t = u.run;
    if (t && t.alive) {
      if (t.domain === 'sub') goal = t.x;
      else {
        const side = t.x >= u.x ? 1 : -1;
        goal = t.x - side * u.def.weapons[0].range * 0.7;
      }
      face = t.x >= u.x ? 1 : -1;
    } else if (u.runFort) {
      goal = this.enemyFrontX(u.team) - u.dir * u.def.weapons[0].range * 0.72;
      face = u.dir;
    } else {
      goal = u.patrolX;
      face = Math.abs(goal - u.x) > 4 ? (goal > u.x ? 1 : -1) : u.dir;
    }
    const lim = (AIR_FRONT_LIMIT - 4) * u.dir;
    if ((goal - lim) * u.dir > 0) goal = lim;
    const want = clamp((goal - u.x) * 0.7, -speed, speed);
    u.vx += clamp(want - u.vx, -7 * dt, 7 * dt);
    u.x += u.vx * dt;
    if (face !== u.facing) {
      if (u.turnCool <= 0) {
        u.facing = face;
        u.turnCool = 1.4;
      }
    }
    if (u.turnCool > 0) u.turnCool -= dt;
    const bob = Math.sin(this.t * 1.3 + u.id) * 0.6;
    const vy = clamp((u.homeY + bob - u.y) * 1.2, -4, 4);
    u.vy = vy;
    u.y += vy * dt;
    u.pitch = -clamp(u.vx * u.facing * 0.018, -0.3, 0.3);
    u.bank = u.turnCool > 0.7 ? Math.sin(((1.4 - u.turnCool) / 0.7) * Math.PI) * 0.35 * u.facing : 0;
    const dz = u.laneZ - u.z;
    if (dz !== 0) u.z += clamp(dz, -1.2 * dt, 1.2 * dt);
    const pos = u.x * u.dir;
    if (pos > AIR_FRONT_LIMIT) u.x = AIR_FRONT_LIMIT * u.dir;
    else if (pos < AIR_BACK_LIMIT) u.x = AIR_BACK_LIMIT * u.dir;
  }

  private updateCarrier(u: Unit, dt: number): void {
    const dr = u.def.drones!;
    u.droneT -= dt;
    if (u.droneT > 0 || u.droneCount >= dr.cap || !u.droneWant) return;
    u.droneT = dr.interval;
    const off = MOUNT_OFFSETS.carrier[2];
    const d = this.spawnUnit('drone', u.team, u.x + u.facing * off[0] * u.len, 4.5, u.z);
    d.parentId = u.id;
    d.facing = u.facing;
    d.vx = u.facing * d.def.speed * 0.6;
    d.patrolX = u.x + u.dir * 45;
    u.droneCount++;
    u.fired[2] = 0;
  }

  // ── weapons
  private muzzle(u: Unit, w: WeaponSlot): void {
    const off = MOUNT_OFFSETS[u.type][w.mount] ?? [0, 0];
    MX = u.x + u.facing * off[0] * u.len;
    MY = u.y + off[1];
    MZ = u.z;
  }

  private refreshDesired(u: Unit, w: WeaponSlot, t: Unit): void {
    this.muzzle(u, w);
    const ty = t.domain === 'surface' ? t.hullMid : t.y;
    const k = w.def.projectile;
    if (k === 'shell' || k === 'heavyShell') solveBallistic(MX, MY, MZ, t.x, ty, t.z, t.vx, 0, w.def.speed, GRAVITY);
    else solveDirect(MX, MY, MZ, t.x, ty, t.z, t.vx, t.vy, Math.max(20, w.def.speed));
    w.desired = this.relAim(u, w, OUT_VX, OUT_VY);
  }

  private refreshDesiredFort(u: Unit, w: WeaponSlot): void {
    this.muzzle(u, w);
    const fx = this.enemyFrontX(u.team) + u.dir * FORTRESS_AIM_DEPTH;
    const k = w.def.projectile;
    if (k === 'shell' || k === 'heavyShell') solveBallistic(MX, MY, MZ, fx, 8, MZ, 0, 0, w.def.speed, GRAVITY);
    else solveDirect(MX, MY, MZ, fx, 8, MZ, 0, 0, Math.max(20, w.def.speed));
    w.desired = this.relAim(u, w, OUT_VX, OUT_VY);
  }

  private relAim(u: Unit, w: WeaponSlot, vx: number, vy: number): number {
    if (w.mountKind === 'bay') return -Math.PI / 2;
    if (w.mountKind === 'vls') return Math.PI / 2;
    if (w.mountKind === 'catapult') return 0;
    return Math.atan2(vy, vx * u.facing);
  }

  private updateWeapons(u: Unit, dt: number): void {
    const isAir = u.domain === 'air';
    for (let i = 0; i < u.weapons.length; i++) {
      const w = u.weapons[i];
      if (w.cd > 0) w.cd -= dt;
      // point defence takes priority when ready
      if (w.pd > 0 && w.burstLeft === 0 && w.cd <= 0 && !isAir) {
        this.muzzle(u, w);
        const th = this.findThreat(u.team, MX, MY, w.def.range);
        if (th) {
          th.pdCount++;
          w.pdTarget = th;
          this.fireWeapon(u, null, w, th);
          w.burstLeft = w.burst - 1;
          w.burstT = w.burstInterval;
          w.cd = w.def.reload;
          continue;
        }
      }
      let t = w.target;
      if (t && !t.alive) t = w.target = null;
      if (w.fort && this.teamArr[1 - u.team].fortressHp <= 0) w.fort = false;
      if (w.pdTarget && !w.pdTarget.alive) w.pdTarget = null;
      const hasAim = !!t || w.fort || !!w.pdTarget;
      // turret / launcher tracking
      const mk = w.mountKind;
      let aligned = true;
      if (mk === 'turret' || mk === 'launcher') {
        const goal = hasAim ? w.desired : 0;
        const cur = u.aim[w.mount];
        const diff = wrapPi(goal - cur);
        const step = w.slew * dt;
        u.aim[w.mount] = Math.abs(diff) <= step ? goal : wrapPi(cur + (diff > 0 ? step : -step));
        aligned = mk !== 'turret' || Math.abs(diff) <= 0.12 + step;
      } else if (hasAim) u.aim[w.mount] = w.desired;
      if (w.burstLeft > 0) {
        w.burstT -= dt;
        if (w.burstT <= 0) {
          w.burstLeft--;
          w.burstT += w.burstInterval;
          if (w.pdTarget) this.fireWeapon(u, null, w, w.pdTarget);
          else if (t || w.fort) {
            if (!isAir || w.mountKind === 'bay' || this.inFront(u, t, w)) this.fireWeapon(u, t, w, null);
          }
        }
        continue;
      }
      if (w.pdTarget && w.burstLeft === 0) w.pdTarget = null;
      if (w.cd > 0 || !hasAim) continue;
      if (!aligned) continue;
      if (t) {
        // range re-check (targets move between retargets)
        const ty = u.domain === 'surface' ? u.hullMid : u.y;
        const dx = t.x - u.x;
        const dy = t.y - ty;
        const d2 = dx * dx + dy * dy;
        const r = isAir && w.mountKind === 'bay' ? Infinity : w.def.range;
        if (d2 > r * r * 1.03 || d2 < w.minRange * w.minRange) continue;
      } else if (w.fort && !isAir && !this.fortInRange(u.team, u.x, w.def.range)) continue;
      if (isAir) {
        if (u.mode === M_TURN) continue;
        if (w.mountKind === 'bay') {
          if (!this.releaseWindow(u, w, t)) continue;
        } else if (!this.inFront(u, t, w)) continue;
      }
      this.fireWeapon(u, t, w, null);
      w.burstLeft = w.burst - 1;
      w.burstT = w.burstInterval;
      w.cd = w.def.reload;
    }
  }

  private inFront(u: Unit, t: Unit | null, w: WeaponSlot): boolean {
    if (!t) {
      if (!w.fort) return false;
      const fx = this.enemyFrontX(u.team);
      const dx = (fx - u.x) * u.facing;
      return dx > 0 && dx <= w.def.range;
    }
    const dx = (t.x - u.x) * u.facing;
    if (dx <= 0) return false;
    const dy = Math.abs(t.y - u.y);
    return dy < dx * 1.25 + 3;
  }

  private releaseWindow(u: Unit, w: WeaponSlot, t: Unit | null): boolean {
    const k = w.def.projectile;
    if (t) {
      const top = t.domain === 'surface' ? t.hullTop * 0.6 : 0;
      const h = u.y - top;
      if (h <= 0) return false;
      const tf = Math.sqrt((2 * h) / GRAVITY);
      const landX = u.x + u.vx * tf;
      const tx = t.x + t.vx * tf;
      const rel = (tx - landX) * u.facing;
      if (k === 'torpedo' || k === 'depthCharge') return Math.abs(tx - landX) < (u.def.air?.hover ? 10 : 14);
      return rel > -t.len * 0.25 && rel < t.len * 0.5 + 7;
    }
    if (w.fort) {
      const h = u.y - 6;
      if (h <= 0) return false;
      const tf = Math.sqrt((2 * h) / GRAVITY);
      const landX = u.x + u.vx * tf;
      const fx = this.enemyFrontX(u.team);
      return u.facing === u.dir && (landX - fx) * u.dir >= -3 && (u.x - fx) * u.dir < 0;
    }
    return false;
  }

  /** Nearest enemy missile threatening `team` within range of (x, y) that is not already saturated by interceptors. */
  private findThreat(team: Team, x: number, y: number, range: number): Proj | null {
    const list = this.threats[team];
    if (list.length === 0) return null;
    const r2 = range * range;
    let best: Proj | null = null;
    let bestD = r2;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.alive || p.pdCount >= 2) continue;
      const dx = p.x - x;
      const dy = p.y - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD) {
        bestD = d2;
        best = p;
      }
    }
    return best;
  }

  /**
   * Fire one round from a unit weapon (shooter `u`) or a fortress turret (`tu`, when u is null).
   * `t` = unit target, `th` = projectile being intercepted; when both are null the fortress is targeted.
   */
  private fireWeapon(u: Unit | null, t: Unit | null, w: WeaponSlot, th: Proj | null, tu?: Turret, tmTeam?: Team): void {
    const team: Team = u ? u.team : (tmTeam as Team);
    const def = w.def;
    const kind = def.projectile;
    const dir = team === 0 ? 1 : -1;
    const facing: 1 | -1 = u ? u.facing : dir;
    if (u) this.muzzle(u, w);
    else {
      MX = tu!.x + dir * 1.5;
      MY = tu!.y + 1.2;
      MZ = tu!.z;
    }
    const mx = MX;
    const my = MY;
    const mz = MZ;
    // target point
    let tx: number;
    let ty: number;
    let tz: number;
    let tvx = 0;
    let tvy = 0;
    if (th) {
      tx = th.x;
      ty = th.y;
      tz = th.z;
      tvx = th.vx;
      tvy = th.vy;
    } else if (t) {
      tx = t.x;
      ty = t.domain === 'surface' ? t.hullMid : t.y;
      tz = t.z;
      tvx = t.vx;
      tvy = t.domain === 'air' ? t.vy : 0;
    } else {
      tx = this.enemyFrontX(team) + dir * FORTRESS_AIM_DEPTH;
      ty = 4 + this.rng.next() * 14;
      tz = mz;
    }
    const spread = def.spread ?? 0;
    let vx = 0;
    let vy = 0;
    let vz = 0;
    let maxAge = 8;
    const mk = w.mountKind;
    const airShooter = !!u && u.domain === 'air';
    switch (kind) {
      case 'bullet': {
        solveDirect(mx, my, mz, tx, ty, tz, tvx, tvy, def.speed);
        rotateOut(this.rng.signed() * spread);
        vx = OUT_VX;
        vy = OUT_VY;
        vz = OUT_VZ;
        maxAge = (def.range * 1.25) / def.speed + 0.15;
        break;
      }
      case 'shell':
      case 'heavyShell': {
        solveBallistic(mx, my, mz, tx, ty, tz, tvx, 0, def.speed, GRAVITY);
        rotateOut(this.rng.signed() * spread);
        const sp = 1 + this.rng.signed() * spread * 0.5;
        vx = OUT_VX * sp;
        vy = OUT_VY * sp;
        vz = OUT_VZ * sp;
        maxAge = OUT_T * 1.6 + 2;
        break;
      }
      case 'rocket': {
        solveDirect(mx, my, mz, tx, ty, tz, tvx, 0, def.speed);
        // compensate the small rocket drop
        const tof = OUT_T;
        OUT_VY += 0.5 * ROCKET_GRAVITY * tof;
        rotateOut(this.rng.signed() * spread);
        vx = OUT_VX;
        vy = OUT_VY;
        vz = OUT_VZ;
        maxAge = (def.range * 1.4) / def.speed + 0.5;
        break;
      }
      case 'bomb': {
        vx = u ? u.vx : 0;
        vy = u ? Math.min(0, u.vy) - 1 : -1;
        vz = 0;
        maxAge = 8;
        break;
      }
      case 'depthCharge': {
        if (airShooter) {
          vx = u!.vx;
          vy = -1;
          vz = 0;
        } else {
          solveBallistic(mx, my, mz, tx, 0, tz, tvx, 0, def.speed, GRAVITY);
          vx = OUT_VX;
          vy = OUT_VY;
          vz = OUT_VZ;
        }
        maxAge = 12;
        break;
      }
      case 'torpedo': {
        if (airShooter) {
          vx = u!.vx * 0.8;
          vy = Math.min(0, u!.vy) - 2;
          vz = 0;
        } else if (my > -1) {
          // deck tubes / fortress caisson above the waterline: short drop into the sea
          const side = tx >= mx ? 1 : -1;
          vx = side * 4;
          vy = 0.5;
          vz = 0;
        } else {
          const side = tx >= mx ? 1 : -1;
          vx = side * def.speed * 0.3;
          vy = 0;
          vz = 0;
        }
        maxAge = (def.range * 1.6) / def.speed + 3;
        break;
      }
      case 'missile':
      case 'sam':
      case 'cruiseMissile': {
        const isSam = kind === 'sam';
        let launchSpeed = def.speed * (kind === 'cruiseMissile' ? 0.3 : 0.55);
        if (mk === 'vls' || kind === 'cruiseMissile') {
          vx = 0;
          vy = launchSpeed;
          vz = 0;
        } else if (mk === 'pylon' || airShooter) {
          launchSpeed = Math.max(launchSpeed, u ? Math.abs(u.vx) + 6 : launchSpeed);
          vx = facing * launchSpeed * 0.98;
          vy = -launchSpeed * 0.18;
          vz = 0;
        } else {
          // trainable box launchers / turret-mounted launchers: toward the target, lofted
          solveDirect(mx, my, mz, tx, ty, tz, 0, 0, launchSpeed);
          const hx = OUT_VX;
          const hy = OUT_VY;
          const ang = Math.atan2(hy, hx) + (hx >= 0 ? 0.45 : -0.45);
          vx = Math.cos(ang) * launchSpeed;
          vy = Math.sin(ang) * launchSpeed;
          vz = OUT_VZ;
        }
        maxAge = isSam ? (def.range * 1.5) / def.speed + 1.2 : kind === 'missile' ? (def.range * 2) / def.speed + 3 : (def.range * 2.2) / def.speed + 8;
        break;
      }
    }
    const p = this.newProj(kind, team, mx, my, mz, vx, vy, vz, u ? u.id : -1, tu ? tu.slot : undefined, w.mount);
    p.damage = def.damage;
    p.splash = def.splash ?? 0;
    p.bits = w.bits;
    p.canFort = kind !== 'sam' && kind !== 'depthCharge' && (kind !== 'bullet' || (w.bits & (B_FORT | B_SURF)) !== 0);
    p.fortMul = def.fortressMul ?? 1;
    p.maxAge = maxAge;
    p.maxSpeed = def.speed;
    p.speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
    if (th) {
      p.pdTarget = th;
      p.pdChance = w.pd;
      p.targetId = -1;
    } else if (t) {
      p.target = t;
      if (kind === 'missile' || kind === 'sam' || kind === 'cruiseMissile' || kind === 'torpedo' || kind === 'depthCharge') p.targetId = t.id;
    } else {
      p.hasAim = true;
      p.aimX = tx;
      p.aimY = ty;
      p.aimZ = tz;
    }
    switch (kind) {
      case 'missile':
        p.turn = airShooter ? 2.6 : 2.2;
        p.boostT = mk === 'vls' ? 0.35 : 0.3;
        break;
      case 'sam':
        p.turn = 6.5;
        p.boostT = mk === 'vls' ? 0.25 : 0.08;
        break;
      case 'cruiseMissile':
        p.turn = 2;
        p.cruiseY = 30 + this.rng.next() * 4;
        p.phase = my < 0 ? 0 : 1;
        break;
      case 'torpedo':
        p.turn = 0.9;
        p.phase = airShooter || my > -1 ? 0 : 1;
        if (p.phase === 1) p.speed = Math.max(4, Math.abs(vx));
        break;
      case 'depthCharge':
        p.detY = t ? t.y : -10;
        break;
      default:
        break;
    }
    if (u) {
      u.fired[w.mount] = 0;
      if (w.mountKind !== 'turret' && w.mountKind !== 'launcher') u.aim[w.mount] = this.relAim(u, w, vx, vy);
    } else if (tu) tu.fired = 0;
    // keep the tracking goal fresh for the next round
    if (u && (t || w.fort) && !th) w.desired = this.relAim(u, w, vx, vy);
  }

  private newProj(kind: ProjectileKind, team: Team, x: number, y: number, z: number, vx: number, vy: number, vz: number, unitId: number, slot: number | undefined, mount: number): Proj {
    const id = this.nextProjId++;
    const p = new Proj(id, kind, team, x, y, z, vx, vy, vz);
    this.projArr.push(p);
    let dx = vx;
    let dy = vy;
    const l = Math.sqrt(dx * dx + dy * dy);
    if (l > 1e-6) {
      dx /= l;
      dy /= l;
    } else {
      dx = 0;
      dy = -1;
    }
    if (slot !== undefined) this.emit({ t: 'fire', team, unitId, slot, mount, kind, projectileId: id, x, y, z, dx, dy });
    else this.emit({ t: 'fire', team, unitId, mount, kind, projectileId: id, x, y, z, dx, dy });
    return p;
  }

  // ── turrets
  private updateTurrets(tm: TeamRt, dt: number): void {
    const alive = tm.fortressHp > 0;
    const team = tm.team;
    for (let i = 0; i < tm.turrets.length; i++) {
      const tu = tm.turrets[i];
      tu.fired += dt;
      if (!tu.active || !alive) continue;
      tu.retarget -= dt;
      if (tu.retarget <= 0) {
        tu.retarget += TURRET_RETARGET_PERIOD;
        for (const w of tu.weapons) {
          w.target = this.findTarget(team, tu.x, tu.y, w.unitBits, w.def.range, w.minRange, w.target);
          if (w.target) {
            const t = w.target;
            const ty = t.domain === 'surface' ? t.hullMid : t.y;
            const k = w.def.projectile;
            if (k === 'shell' || k === 'heavyShell') solveBallistic(tu.x, tu.y, tu.z, t.x, ty, t.z, t.vx, 0, w.def.speed, GRAVITY);
            else solveDirect(tu.x, tu.y, tu.z, t.x, ty, t.z, t.vx, t.vy, Math.max(20, w.def.speed));
            w.desired = Math.atan2(OUT_VY, OUT_VX * tm.dir);
          }
        }
      }
      let aimGoal = 0;
      let haveGoal = false;
      for (let wi = 0; wi < tu.weapons.length; wi++) {
        const w = tu.weapons[wi];
        if (w.cd > 0) w.cd -= dt;
        if (w.pd > 0 && w.burstLeft === 0 && w.cd <= 0) {
          const th = this.findThreat(team, tu.x, tu.y, w.def.range);
          if (th) {
            th.pdCount++;
            w.pdTarget = th;
            this.fireWeapon(null, null, w, th, tu, team);
            w.burstLeft = w.burst - 1;
            w.burstT = w.burstInterval;
            w.cd = w.def.reload;
            aimGoal = Math.atan2(th.y - tu.y, (th.x - tu.x) * tm.dir);
            haveGoal = true;
            continue;
          }
        }
        let t = w.target;
        if (t && !t.alive) t = w.target = null;
        if (w.pdTarget && !w.pdTarget.alive) w.pdTarget = null;
        if (!haveGoal && (t || w.pdTarget)) {
          aimGoal = w.pdTarget ? Math.atan2(w.pdTarget.y - tu.y, (w.pdTarget.x - tu.x) * tm.dir) : w.desired;
          haveGoal = true;
        }
        if (w.burstLeft > 0) {
          w.burstT -= dt;
          if (w.burstT <= 0) {
            w.burstLeft--;
            w.burstT += w.burstInterval;
            if (w.pdTarget) this.fireWeapon(null, null, w, w.pdTarget, tu, team);
            else if (t) this.fireWeapon(null, t, w, null, tu, team);
          }
          continue;
        }
        if (w.pdTarget) w.pdTarget = null;
        if (w.cd > 0 || !t) continue;
        const dx = t.x - tu.x;
        const dy = t.y - tu.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > w.def.range * w.def.range * 1.03 || d2 < w.minRange * w.minRange) continue;
        if (Math.abs(wrapPi(w.desired - tu.aim)) > 0.15 + w.slew * dt) continue;
        this.fireWeapon(null, t, w, null, tu, team);
        w.burstLeft = w.burst - 1;
        w.burstT = w.burstInterval;
        w.cd = w.def.reload;
      }
      const slew = tu.weapons[0].slew * dt;
      const goal = haveGoal ? aimGoal : 0.08;
      const diff = wrapPi(goal - tu.aim);
      tu.aim = Math.abs(diff) <= slew ? goal : wrapPi(tu.aim + (diff > 0 ? slew : -slew));
    }
  }

  // ── projectiles
  private updateProjectiles(dt: number): void {
    const list = this.projArr;
    const n = list.length;
    for (let i = 0; i < n; i++) {
      const p = list[i];
      if (!p.alive) continue;
      p.age += dt;
      switch (p.kind) {
        case 'bullet':
          this.stepBullet(p, dt);
          break;
        case 'shell':
        case 'heavyShell':
        case 'bomb':
          this.stepBallistic(p, dt, GRAVITY);
          break;
        case 'rocket':
          this.stepBallistic(p, dt, ROCKET_GRAVITY);
          break;
        case 'missile':
          this.stepMissile(p, dt);
          break;
        case 'sam':
          this.stepSam(p, dt);
          break;
        case 'cruiseMissile':
          this.stepCruise(p, dt);
          break;
        case 'torpedo':
          this.stepTorpedo(p, dt);
          break;
        case 'depthCharge':
          this.stepDepthCharge(p, dt);
          break;
      }
      if (p.alive && (p.x > 470 || p.x < -470 || p.y > 170 || p.y < -40)) p.alive = false;
    }
  }

  /** True when the projectile is inside the enemy fortress volume. */
  private inEnemyFort(p: Proj): boolean {
    const front = p.team === 0 ? WORLD.fortressFrontX : -WORLD.fortressFrontX;
    if ((p.x - front) * (p.team === 0 ? 1 : -1) < 0) return false;
    return p.y <= FORTRESS_TOP_Y && p.y >= FORTRESS_BOTTOM_Y;
  }

  private stepBullet(p: Proj, dt: number): void {
    const x0 = p.x;
    const y0 = p.y;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    const m = p.pdTarget;
    if (m) {
      if (!m.alive) p.pdTarget = null;
      else if (segDist2(x0, y0, p.x, p.y, m.x, m.y) < 2.4 * 2.4) {
        p.pdTarget = null;
        if (this.rng.next() < p.pdChance) {
          this.interceptKill(m);
          p.alive = false;
          return;
        }
      }
    }
    if (p.bits & B_AIR) {
      const u = this.sweptAirHit(p.team, x0, y0, p.x, p.y);
      if (u) {
        this.explode(p, p.x, p.y, p.z, 'air', u, 0);
        return;
      }
    }
    if (p.bits & B_SURF && p.y < 9) {
      const u = this.surfaceHullAt(p.team, p.x, p.y);
      if (u) {
        this.explode(p, p.x, p.y, p.z, 'surface', u, 0);
        return;
      }
    }
    if (p.y <= 0) {
      if (p.bits & B_SURF) this.explode(p, p.x, 0, p.z, 'surface', null, 0);
      else p.alive = false;
      return;
    }
    if (p.canFort && this.inEnemyFort(p)) {
      this.hitFortress(p);
      return;
    }
    if (p.age > p.maxAge) p.alive = false;
  }

  private stepBallistic(p: Proj, dt: number, g: number): void {
    p.vy -= g * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    if (p.y < 10 && (p.vy < 0 || p.kind === 'rocket')) {
      const u = this.surfaceHullAt(p.team, p.x, p.y);
      if (u) {
        this.explode(p, p.x, Math.max(p.y, 0.2), p.z, 'surface', u, B_SURF);
        return;
      }
    }
    if (p.y <= 0) {
      this.explode(p, p.x, 0, p.z, 'surface', null, B_SURF);
      return;
    }
    if (p.canFort && this.inEnemyFort(p)) {
      this.hitFortress(p);
      return;
    }
    if (p.age > p.maxAge) p.alive = false;
  }

  /** Rotate the projectile velocity toward (tx,ty,tz) by at most turn·dt radians, at speed p.speed. */
  private steer(p: Proj, tx: number, ty: number, tz: number, turn: number, dt: number): void {
    let dx = p.vx;
    let dy = p.vy;
    let dz = p.vz;
    let l = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (l < 1e-6) {
      dx = 0;
      dy = 1;
      dz = 0;
      l = 1;
    }
    dx /= l;
    dy /= l;
    dz /= l;
    let ex = tx - p.x;
    let ey = ty - p.y;
    let ez = tz - p.z;
    const el = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (el > 1e-6) {
      ex /= el;
      ey /= el;
      ez /= el;
      const dot = clamp(dx * ex + dy * ey + dz * ez, -1, 1);
      const ang = Math.acos(dot);
      const maxA = turn * dt;
      if (ang <= maxA) {
        dx = ex;
        dy = ey;
        dz = ez;
      } else {
        const k = maxA / ang;
        dx += (ex - dx) * k;
        dy += (ey - dy) * k;
        dz += (ez - dz) * k;
        const nl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        dx /= nl;
        dy /= nl;
        dz /= nl;
      }
    }
    p.vx = dx * p.speed;
    p.vy = dy * p.speed;
    p.vz = dz * p.speed;
  }

  private stepMissile(p: Proj, dt: number): void {
    p.speed = Math.min(p.maxSpeed, p.speed + p.maxSpeed * 1.4 * dt);
    if (p.age > p.boostT) {
      const t = p.target;
      if (t && t.alive) {
        const ty = t.domain === 'surface' ? t.hullMid : t.y;
        const dx = t.x - p.x;
        const dist = Math.abs(dx) + Math.abs(t.z - p.z);
        const tof = dist / Math.max(10, p.speed);
        const skim = dist > 22 && t.domain === 'surface' ? Math.max(ty, 3.2) : ty;
        this.steer(p, t.x + t.vx * tof, skim, t.z, p.turn, dt);
      } else if (p.hasAim) {
        const dist = Math.abs(p.aimX - p.x);
        this.steer(p, p.aimX, dist > 22 ? Math.max(p.aimY, 4) : p.aimY, p.aimZ, p.turn, dt);
      } else {
        const l = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz) || 1;
        p.vx = (p.vx / l) * p.speed;
        p.vy = (p.vy / l) * p.speed;
        p.vz = (p.vz / l) * p.speed;
      }
    } else {
      const l = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz) || 1;
      p.vx = (p.vx / l) * p.speed;
      p.vy = (p.vy / l) * p.speed;
      p.vz = (p.vz / l) * p.speed;
    }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    if (p.y < 10) {
      const u = this.surfaceHullAt(p.team, p.x, p.y);
      if (u) {
        this.explode(p, p.x, Math.max(0.3, p.y), p.z, 'surface', u, B_SURF);
        return;
      }
    }
    if (p.y <= 0) {
      this.explode(p, p.x, 0, p.z, 'surface', null, B_SURF);
      return;
    }
    if (p.canFort && this.inEnemyFort(p)) {
      this.hitFortress(p);
      return;
    }
    if (p.age > p.maxAge) this.explode(p, p.x, p.y, p.z, 'air', null, 0);
  }

  private stepSam(p: Proj, dt: number): void {
    p.speed = Math.min(p.maxSpeed, p.speed + p.maxSpeed * 2.6 * dt);
    if (p.age > p.boostT) {
      const m = p.pdTarget;
      const t = p.target;
      if (m && m.alive) {
        const dx = m.x - p.x;
        const dy = m.y - p.y;
        const dz = m.z - p.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < 2.8) {
          if (this.rng.next() < p.pdChance) {
            this.interceptKill(m);
            this.emitImpact(p, p.x, p.y, p.z, 'air', true, 0);
            p.alive = false;
          } else this.explode(p, p.x, p.y, p.z, 'air', null, 0);
          return;
        }
        const tof = d / Math.max(10, p.speed);
        this.steer(p, m.x + m.vx * tof, m.y + m.vy * tof, m.z + m.vz * tof, p.turn, dt);
      } else if (t && t.alive) {
        const dx = t.x - p.x;
        const dy = t.y - p.y;
        const dz = t.z - p.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < t.hitR + 1.2) {
          this.explode(p, p.x, p.y, p.z, 'air', t, B_AIR);
          return;
        }
        const tof = d / Math.max(10, p.speed);
        this.steer(p, t.x + t.vx * tof, t.y + t.vy * tof, t.z, p.turn, dt);
      } else {
        p.lostT += dt;
        if (p.lostT > 0.9) {
          this.explode(p, p.x, p.y, p.z, 'air', null, 0);
          return;
        }
        const l = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz) || 1;
        p.vx = (p.vx / l) * p.speed;
        p.vy = (p.vy / l) * p.speed;
        p.vz = (p.vz / l) * p.speed;
      }
    } else {
      const l = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz) || 1;
      p.vx = (p.vx / l) * p.speed;
      p.vy = (p.vy / l) * p.speed;
      p.vz = (p.vz / l) * p.speed;
    }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    if (p.y <= 0) {
      this.explode(p, p.x, 0, p.z, 'surface', null, 0);
      return;
    }
    if (p.age > p.maxAge) this.explode(p, p.x, p.y, p.z, 'air', null, 0);
  }

  private stepCruise(p: Proj, dt: number): void {
    // target point
    let tx = p.aimX;
    let ty = p.aimY;
    let tz = p.aimZ;
    const t = p.target;
    if (t && t.alive) {
      tx = t.x;
      ty = t.domain === 'surface' ? t.hullMid : t.y;
      tz = t.z;
    } else if (!p.hasAim) {
      tx = p.x + Math.sign(p.vx || (p.team === 0 ? 1 : -1)) * 50;
      ty = 0;
      tz = p.z;
    }
    const dirx = tx >= p.x ? 1 : -1;
    switch (p.phase) {
      case 0: {
        // rising through the water column from a submarine hatch
        p.vx = 0;
        p.vz = 0;
        p.vy = 13;
        p.speed = 13;
        if (p.y >= 1) {
          p.phase = 1;
          p.vy = 20;
          p.speed = 20;
        }
        break;
      }
      case 1: {
        p.speed = Math.min(p.maxSpeed, p.speed + 18 * dt);
        this.steer(p, p.x + dirx * 26, p.cruiseY + 4, p.z, p.turn, dt);
        if (p.y >= p.cruiseY - 2.5) p.phase = 2;
        break;
      }
      case 2: {
        p.speed = Math.min(p.maxSpeed, p.speed + 18 * dt);
        this.steer(p, tx, p.cruiseY, tz, p.turn * 0.7, dt);
        if (Math.abs(tx - p.x) <= p.cruiseY * 1.05) {
          p.phase = 3;
          // special strikes: lock on to the nearest enemy ship close to the strike centre
          if (!t && p.special) {
            const cand = this.findTarget(p.team, p.strikeX, 0, B_SURF, SPECIAL_DEFS.missileStrike.radius + 4, 0, null);
            if (cand) {
              p.target = cand;
              p.targetId = cand.id;
            }
          }
        }
        break;
      }
      default: {
        p.speed = Math.min(p.maxSpeed * 1.35, p.speed + 30 * dt);
        this.steer(p, tx, ty, tz, p.turn * 1.5, dt);
        break;
      }
    }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    if (p.phase >= 1) {
      if (p.y < 10 && p.phase === 3) {
        const u = this.surfaceHullAt(p.team, p.x, p.y);
        if (u) {
          this.explode(p, p.x, Math.max(0.3, p.y), p.z, 'surface', u, B_SURF);
          return;
        }
      }
      if (p.y <= 0 && p.phase >= 2) {
        this.explode(p, p.x, 0, p.z, 'surface', null, B_SURF);
        return;
      }
      if (p.canFort && this.inEnemyFort(p)) {
        this.hitFortress(p);
        return;
      }
    }
    if (p.age > p.maxAge) this.explode(p, p.x, p.y, p.z, p.y < 0 ? 'underwater' : 'air', null, 0);
  }

  private stepTorpedo(p: Proj, dt: number): void {
    if (p.phase === 0) {
      p.vy -= GRAVITY * dt;
      const drag = Math.max(0, 1 - 0.8 * dt);
      p.vx *= drag;
      p.vz *= drag;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.y <= -1.6) {
        p.phase = 1;
        p.speed = Math.max(5, Math.abs(p.vx));
        p.vy = 0;
        const t = p.target;
        const side = t && t.alive ? (t.x >= p.x ? 1 : -1) : p.vx >= 0 ? 1 : -1;
        p.vx = side * p.speed;
        p.vz = 0;
      }
      if (p.age > p.maxAge) p.alive = false;
      return;
    }
    p.speed = Math.min(p.maxSpeed, p.speed + 14 * dt);
    const t = p.target;
    let hx = p.vx;
    let hz = p.vz;
    let hl = Math.sqrt(hx * hx + hz * hz);
    if (hl < 1e-6) {
      hx = p.team === 0 ? 1 : -1;
      hz = 0;
      hl = 1;
    }
    hx /= hl;
    hz /= hl;
    let depth = Math.min(-2.2, p.y);
    if (t && t.alive) {
      depth = t.domain === 'sub' ? t.y : -2.3;
      const dx = t.x - p.x;
      const tof = Math.abs(dx) / Math.max(5, p.speed);
      let ex = t.x + t.vx * tof * 0.6 - p.x;
      let ez = t.z - p.z;
      const el = Math.sqrt(ex * ex + ez * ez);
      if (el > 1e-6) {
        ex /= el;
        ez /= el;
        const cross = hx * ez - hz * ex;
        const dot = clamp(hx * ex + hz * ez, -1, 1);
        const ang = Math.atan2(cross, dot);
        const maxA = p.turn * dt;
        const a = clamp(ang, -maxA, maxA);
        const c = Math.cos(a);
        const s = Math.sin(a);
        const nx = hx * c - hz * s;
        const nz = hx * s + hz * c;
        hx = nx;
        hz = nz;
      }
    }
    if (depth > -2.2) depth = -2.2;
    p.vx = hx * p.speed;
    p.vz = hz * p.speed;
    p.vy = clamp((depth - p.y) * 1.3, -3.5, 3.5);
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.z += p.vz * dt;
    if (p.z < WORLD.laneMinZ - 2) p.z = WORLD.laneMinZ - 2;
    else if (p.z > WORLD.laneMaxZ + 2) p.z = WORLD.laneMaxZ + 2;
    // hits
    if (p.bits & B_SUB) {
      const u = this.subHullAt(p.team, p.x, p.y, 0.6);
      if (u) {
        this.explode(p, p.x, p.y, p.z, 'underwater', u, B_SUB);
        return;
      }
    }
    if (p.bits & B_SURF && p.y > -7) {
      const u = this.surfaceKeelAt(p.team, p.x, p.y);
      if (u) {
        this.explode(p, p.x, -0.5, p.z, 'surface', u, B_SURF);
        return;
      }
    }
    if (this.inEnemyFort(p)) {
      this.hitFortress(p);
      return;
    }
    if (p.y < seabedAt(p.x) + 0.5 || p.age > p.maxAge) p.alive = false;
  }

  private stepDepthCharge(p: Proj, dt: number): void {
    if (p.phase === 0) {
      p.vy -= GRAVITY * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.y <= 0) {
        p.phase = 1;
        p.vx *= 0.15;
        p.vz = 0;
        p.vy = -8;
      }
      if (p.age > p.maxAge) p.alive = false;
      return;
    }
    const t = p.target;
    if (t && t.alive) {
      p.detY = t.y;
      p.vx = clamp((t.x - p.x) * 1.5, -3, 3);
    } else p.vx *= Math.max(0, 1 - 2 * dt);
    p.vy = -8;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    const u = this.subHullAt(p.team, p.x, p.y, 1.2);
    if (u) {
      this.explode(p, p.x, p.y, p.z, 'underwater', u, B_SUB);
      return;
    }
    if (p.y <= p.detY || p.y <= seabedAt(p.x) + 1 || p.age > p.maxAge) this.explode(p, p.x, p.y, p.z, 'underwater', null, B_SUB);
  }

  private interceptKill(m: Proj): void {
    if (!m.alive) return;
    m.alive = false;
    this.emit({ t: 'impact', projectileId: m.id, kind: m.kind, team: m.team, x: m.x, y: m.y, z: m.z, medium: m.y < 0 ? 'underwater' : 'air', hit: false, damage: 0 });
  }

  // ── collision helpers
  private surfaceHullAt(team: Team, x: number, y: number): Unit | null {
    const base = (1 - team) * 3 * NBINS;
    const b0 = binOf(x - MAX_HALF_LEN);
    const b1 = binOf(x + MAX_HALF_LEN);
    for (let b = b0; b <= b1; b++) {
      const arr = this.bins[base + b];
      for (let k = 0; k < arr.length; k++) {
        const u = arr[k];
        if (!u.alive) continue;
        if (Math.abs(x - u.x) <= u.len * 0.5 + 0.3 && y <= u.hullTop && y >= u.hullBot) return u;
      }
    }
    return null;
  }

  private surfaceKeelAt(team: Team, x: number, y: number): Unit | null {
    const base = (1 - team) * 3 * NBINS;
    const b0 = binOf(x - MAX_HALF_LEN);
    const b1 = binOf(x + MAX_HALF_LEN);
    for (let b = b0; b <= b1; b++) {
      const arr = this.bins[base + b];
      for (let k = 0; k < arr.length; k++) {
        const u = arr[k];
        if (!u.alive) continue;
        if (Math.abs(x - u.x) <= u.len * 0.5 && y >= u.hullBot - 2) return u;
      }
    }
    return null;
  }

  private subHullAt(team: Team, x: number, y: number, pad: number): Unit | null {
    const base = ((1 - team) * 3 + 1) * NBINS;
    const b0 = binOf(x - MAX_HALF_LEN);
    const b1 = binOf(x + MAX_HALF_LEN);
    for (let b = b0; b <= b1; b++) {
      const arr = this.bins[base + b];
      for (let k = 0; k < arr.length; k++) {
        const u = arr[k];
        if (!u.alive) continue;
        if (Math.abs(x - u.x) <= u.len * 0.5 + pad && Math.abs(y - u.y) <= u.subHalfH + pad) return u;
      }
    }
    return null;
  }

  private sweptAirHit(team: Team, x0: number, y0: number, x1: number, y1: number): Unit | null {
    const base = ((1 - team) * 3 + 2) * NBINS;
    const b0 = binOf(Math.min(x0, x1) - 5);
    const b1 = binOf(Math.max(x0, x1) + 5);
    for (let b = b0; b <= b1; b++) {
      const arr = this.bins[base + b];
      for (let k = 0; k < arr.length; k++) {
        const u = arr[k];
        if (!u.alive) continue;
        if (segDist2(x0, y0, x1, y1, u.x, u.y) <= u.hitR * u.hitR) return u;
      }
    }
    return null;
  }

  // ── damage
  /** Detonate a projectile: direct hit on `direct` (if any) + splash on enemy units of `splashBits` domains. */
  private explode(p: Proj, x: number, y: number, z: number, medium: Medium, direct: Unit | null, splashBits: number): void {
    let total = 0;
    if (direct && direct.alive) total += this.damageUnit(direct, p.damage, p.kind, p.team);
    const r = p.splash;
    if (r > 0 && splashBits) {
      const enemy = 1 - p.team;
      const b0 = binOf(x - r - MAX_HALF_LEN);
      const b1 = binOf(x + r + MAX_HALF_LEN);
      for (let di = 0; di < 3; di++) {
        if (!(splashBits & (1 << di))) continue;
        const base = (enemy * 3 + di) * NBINS;
        for (let b = b0; b <= b1; b++) {
          const arr = this.bins[base + b];
          for (let k = 0; k < arr.length; k++) {
            const u = arr[k];
            if (!u.alive || u === direct) continue;
            const d = distToUnit(u, x, y);
            if (d >= r) continue;
            total += this.damageUnit(u, p.damage * SPLASH_FACTOR * (1 - (0.6 * d) / r), p.kind, p.team);
          }
        }
      }
    }
    this.emitImpact(p, x, y, z, medium, total > 0, total);
    p.alive = false;
  }

  private emitImpact(p: Proj, x: number, y: number, z: number, medium: Medium, hit: boolean, damage: number): void {
    // rounded for tidy payloads, but a hit never reports 0 damage
    const shown = damage > 0 ? Math.max(0.1, Math.round(damage * 10) / 10) : 0;
    this.emit({ t: 'impact', projectileId: p.id, kind: p.kind, team: p.team, x, y, z, medium, hit, damage: shown });
  }

  private damageUnit(u: Unit, raw: number, kind: ProjectileKind, by: Team): number {
    if (!u.alive || raw <= 0) return 0;
    const armor = u.def.armor * ARMOR_EFFECT[kind];
    let dmg = Math.max(raw * MIN_DAMAGE_FRACTION, raw - armor);
    if (dmg > u.hp) dmg = u.hp;
    u.hp -= dmg;
    u.hurtT = 0;
    this.teamArr[by].stats.damageDealt += dmg;
    this.emit({ t: 'damage', unitId: u.id, amount: Math.max(0.1, Math.round(dmg * 10) / 10), hpFrac: Math.max(0, u.hp / u.maxHp) });
    if (u.hp <= 1e-6) this.killUnit(u, by);
    return dmg;
  }

  private killUnit(u: Unit, by: Team): void {
    u.alive = false;
    u.hp = 0;
    u.dying = 0;
    u.restT = -1;
    u.targetId = -1;
    u.engaged = false;
    u.run = null;
    for (const w of u.weapons) {
      w.target = null;
      w.pdTarget = null;
      w.burstLeft = 0;
    }
    const killer = this.teamArr[by];
    const victim = this.teamArr[u.team];
    if (by !== u.team) {
      killer.stats.kills++;
      killer.killScore += u.def.score;
      killer.killValue += u.def.cost > 0 ? u.def.cost : 60;
    }
    victim.stats.losses++;
    victim.lossValue += u.def.cost > 0 ? u.def.cost : 60;
    if (u.type === 'drone' && u.parentId >= 0) {
      const c = this.unitMap.get(u.parentId);
      if (c) c.droneCount = Math.max(0, c.droneCount - 1);
    }
    this.emit({ t: 'destroyed', unitId: u.id, type: u.type, team: u.team, domain: u.domain, x: u.x, y: u.y, z: u.z, by });
  }

  private hitFortress(p: Proj): void {
    const team = (1 - p.team) as Team;
    const tm = this.teamArr[team];
    const x = team === 1 ? WORLD.fortressFrontX : -WORLD.fortressFrontX;
    let dmg = p.damage * FORTRESS_DAMAGE[p.kind] * p.fortMul;
    if (this.res !== 'playing' || tm.fortressHp <= 0) dmg = 0;
    if (dmg > tm.fortressHp) dmg = tm.fortressHp;
    p.alive = false;
    const y = clamp(p.y, FORTRESS_BOTTOM_Y, FORTRESS_TOP_Y);
    this.emitImpact(p, x, y, p.z, 'fortress', dmg > 0, dmg);
    if (dmg <= 0) return;
    tm.fortressHp -= dmg;
    this.teamArr[p.team].stats.damageDealt += dmg;
    const frac = Math.max(0, tm.fortressHp / tm.fortressMaxHp);
    this.emit({ t: 'fortressHit', team, x, y, z: p.z, damage: Math.round(dmg * 10) / 10, hpFrac: frac });
    if (!tm.critWarned && frac < 0.25 && tm.fortressHp > 0) {
      tm.critWarned = true;
      this.emit({ t: 'warning', key: 'fortressCritical', team });
    }
    if (tm.fortressHp <= 1e-6) this.destroyFortress(team);
    else this.checkLastStand(tm);
  }

  /**
   * Ember last stand (LAST_STAND): when its fortress is nearly down the Armada launches everything at once.
   * The assault group is free and deterministic: the heaviest hull its roster and tech allow leads, then the
   * remaining value is filled round-robin over the domains with the strongest units that still fit.
   */
  private checkLastStand(tm: TeamRt): void {
    if (tm.team !== 1 || tm.lastStand || this.res !== 'playing' || tm.fortressHp <= 0) return;
    if (tm.fortressHp > tm.fortressMaxHp * LAST_STAND.at) return;
    tm.lastStand = true;
    tm.rageUntil = this.t + LAST_STAND.rageTime;
    const roster = (this.stage.enemyRoster ?? [])
      .map((id) => UNIT_DEFS[id])
      .filter((d) => d && d.buildable && d.cost > 0 && d.tier <= tm.techLevel)
      .sort((a, b) => b.cost - a.cost || (a.id < b.id ? -1 : 1));
    if (roster.length === 0) return;
    const diff = this.difficulty;
    let budget = LAST_STAND.base + LAST_STAND.perDifficulty * diff;
    let slots = Math.round(LAST_STAND.minUnits + (LAST_STAND.maxUnits - LAST_STAND.minUnits) * diff);
    const group: UnitTypeId[] = [];
    const lead = roster.find((d) => d.cost <= budget * 0.45) ?? roster[roster.length - 1];
    group.push(lead.id);
    budget -= lead.cost;
    slots--;
    const byDomain = DOMAINS.map((dom) => roster.filter((d) => d.domain === dom)).filter((l) => l.length > 0);
    // escorts: round-robin over the domains, each the strongest unit within an even share of what is left
    for (let i = 0; slots > 0 && i < 64; i++) {
      const list = byDomain[i % byDomain.length];
      const share = budget / slots;
      const d = list.find((x) => x.cost <= share * 1.25) ?? (list[list.length - 1].cost <= budget ? list[list.length - 1] : null);
      if (!d) {
        if (i >= byDomain.length * 2 && !byDomain.some((l) => l[l.length - 1].cost <= budget)) break;
        continue;
      }
      group.push(d.id);
      budget -= d.cost;
      slots--;
    }
    for (const id of group) tm.freeQueue[DOMAIN_INDEX[UNIT_DEFS[id].domain]].push(id);
    this.emit({ t: 'warning', key: 'enemyLastStand', team: 0 });
  }

  private destroyFortress(team: Team): void {
    const tm = this.teamArr[team];
    tm.fortressHp = 0;
    this.res = team === 1 ? 'victory' : 'defeat';
    this.endTime = this.t;
    for (const tu of tm.turrets) for (const w of tu.weapons) w.burstLeft = 0;
    this.emit({ t: 'fortressDestroyed', team });
    this.emit({ t: 'result', result: this.res });
  }

  /**
   * Overtime (anti-stall): after OVERTIME.start both fortresses crumble by 1/OVERTIME.drainTime of their max HP
   * per second, so every battle is decided by OVERTIME.start + drainTime at the latest (the side with the lower
   * HP fraction falls first; an exact tie goes to the defender, i.e. the player loses).
   */
  private crumble(dt: number): void {
    for (let k = 0; k < 2 && this.res === 'playing'; k++) {
      const tm = this.teamArr[k];
      if (tm.fortressHp <= 0) continue;
      tm.fortressHp = Math.max(0, tm.fortressHp - (tm.fortressMaxHp / OVERTIME.drainTime) * dt);
      if (!tm.critWarned && tm.fortressHp < tm.fortressMaxHp * 0.25 && tm.fortressHp > 0) {
        tm.critWarned = true;
        this.emit({ t: 'warning', key: 'fortressCritical', team: tm.team });
      }
      if (tm.fortressHp <= 1e-6) this.destroyFortress(tm.team);
      else this.checkLastStand(tm);
    }
  }

  // ── dying & cleanup
  private updateDying(u: Unit, dt: number): void {
    if (u.removed) return;
    u.dying += dt;
    u.hurtT += dt;
    for (let m = 0; m < u.fired.length; m++) u.fired[m] += dt;
    const dom = u.domain;
    // where the wreck comes to rest: keel / belly on the seabed
    const rest = this.floorAt(u.x, u.z) + (dom === 'surface' ? -u.hullBot * 0.8 : dom === 'sub' ? u.subHalfH * 0.75 : 0.6);
    if (u.restT >= 0) {
      // on the bottom: lie still, then settle into the sand before the wreck is removed
      u.restT += dt;
      u.vx = 0;
      u.vy = 0;
      const sink = Math.min(1, Math.max(0, u.restT - WRECK.rest) / WRECK.settle);
      u.y = rest - sink * sink * (dom === 'surface' ? u.hullTop * 0.5 : dom === 'sub' ? u.subHalfH : 1.5);
      u.pitch *= Math.max(0, 1 - 0.8 * dt);
      if (dom === 'air') u.bank *= Math.max(0, 1 - 0.8 * dt);
    } else if (dom === 'air' && u.y > 0) {
      // falling out of the sky
      u.vy -= 18 * dt;
      u.vx *= Math.max(0, 1 - 0.3 * dt);
      u.x += u.vx * dt;
      u.y += u.vy * dt;
      if (u.y <= 0) {
        u.y = 0;
        u.vy = -1.2;
        u.vx *= 0.3;
        u.waterT = u.dying;
      }
      u.pitch = Math.max(-1.3, Math.atan2(u.vy, Math.abs(u.vx) + 1));
      u.bank += dt * 1.2 * u.sinkSign;
    } else {
      // going down: the descent speeds up as the hull floods, the drift dies away
      const under = dom === 'air' ? u.dying - u.waterT : u.dying;
      const sk = WRECK.sink[dom];
      const speed = Math.min(sk.max, sk.start + sk.accel * under);
      u.spd *= Math.max(0, 1 - (dom === 'air' ? 1.5 : 0.7) * dt);
      if (dom === 'air') u.vx *= Math.max(0, 1 - 1.5 * dt);
      else u.vx = u.spd * u.dir;
      u.x += u.vx * dt;
      u.vy = -speed;
      u.y += u.vy * dt;
      if (dom === 'surface') u.pitch = u.sinkSign * Math.min(0.32, 0.045 * u.dying);
      else if (dom === 'sub') u.pitch = -Math.min(0.45, 0.07 * u.dying);
      else {
        u.pitch += (-0.5 - u.pitch) * Math.min(1, dt);
        u.bank += dt * 0.4 * u.sinkSign;
      }
      if (u.y <= rest) {
        u.y = rest;
        u.vx = u.vy = 0;
        u.spd = 0;
        u.restT = 0;
      }
    }
    const lo = dom === 'air' ? AIR_BACK_LIMIT : WORLD.laneMinX;
    const hi = dom === 'air' ? -AIR_BACK_LIMIT : WORLD.laneMaxX;
    if (u.x < lo) u.x = lo;
    else if (u.x > hi) u.x = hi;
    if (u.restT >= WRECK.rest + WRECK.settle || u.dying >= WRECK.maxTime) {
      u.removed = true;
      this.unitsDirty = true;
      this.unitMap.delete(u.id);
      this.emit({ t: 'removed', unitId: u.id });
    }
  }

  private cleanup(): void {
    const list = this.projArr;
    let j = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.alive) list[j++] = p;
      else {
        p.target = null;
        p.pdTarget = null;
      }
    }
    list.length = j;
    if (this.unitsDirty) {
      this.unitsDirty = false;
      const units = this.unitArr;
      let k = 0;
      for (let i = 0; i < units.length; i++) if (!units[i].removed) units[k++] = units[i];
      units.length = k;
    }
  }

  private emit(e: SimEvent): void {
    this.events.push(e);
  }

  // ── debug / test hooks (not part of the contract)
  debugSpawn(type: UnitTypeId, team: Team, x: number, y?: number, z?: number): UnitState {
    const def = UNIT_DEFS[type];
    const sp = SPAWN[def.domain];
    return this.spawnUnit(type, team, x, y ?? sp.y, z ?? sp.z);
  }
  debugSetFortressHp(team: Team, hp: number): void {
    const tm = this.teamArr[team];
    tm.fortressHp = clamp(hp, 0, tm.fortressMaxHp);
  }
  debugSetResources(team: Team, amount: number): void {
    const tm = this.teamArr[team];
    tm.resources = clamp(amount, 0, tm.maxResources);
  }
  debugProjectileOwnerCount(): number {
    return this.projArr.length;
  }
}

// Muzzle scratch (written by Sim.muzzle / fireWeapon).
let MX = 0;
let MY = 0;
let MZ = 0;

function segDist2(x0: number, y0: number, x1: number, y1: number, px: number, py: number): number {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 1e-9 ? ((px - x0) * dx + (py - y0) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = x0 + dx * t - px;
  const ey = y0 + dy * t - py;
  return ex * ex + ey * ey;
}

function distToUnit(u: Unit, x: number, y: number): number {
  const dxRaw = Math.abs(x - u.x);
  if (u.domain === 'air') {
    const dy = y - u.y;
    return Math.max(0, Math.sqrt(dxRaw * dxRaw + dy * dy) - u.hitR);
  }
  const dx = Math.max(0, dxRaw - u.len * 0.5);
  let dy: number;
  if (u.domain === 'surface') dy = y > u.hullTop ? y - u.hullTop : y < u.hullBot ? u.hullBot - y : 0;
  else dy = Math.max(0, Math.abs(y - u.y) - u.subHalfH);
  return Math.sqrt(dx * dx + dy * dy);
}

// ───────────────────────────────────────────────────────────────────────────── public API

/** Debug/test surface of the simulation (not part of the contract). */
export interface SimDebug {
  debugSpawn(type: UnitTypeId, team: Team, x: number, y?: number, z?: number): UnitState;
  debugSetFortressHp(team: Team, hp: number): void;
  debugSetResources(team: Team, amount: number): void;
}

/** Create a battle for a stage. Deterministic for a given seed and command sequence. */
export function createSimulation(stage: StageDef, opts?: SimulationOptions): Simulation {
  return new Sim(stage, opts ?? {});
}

/** Test/debug hooks of a simulation created by createSimulation (null for foreign objects). */
export function simDebug(sim: Simulation): SimDebug | null {
  return sim instanceof Sim ? sim : null;
}

export { DOMAINS };
