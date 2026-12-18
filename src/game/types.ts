/**
 * Simulation CONTRACT. The simulation is pure TypeScript (no three.js, no DOM) and deterministic
 * for a given seed. Renderer, HUD and audio only READ SimulationView and consume SimEvents.
 */
import type {
  Domain,
  EnvPresetId,
  FortressTurretKind,
  ProjectileKind,
  SpecialId,
  Team,
  UnitTypeId,
  UpgradeId,
} from './ids';

export type TargetClass = Domain | 'fortress';

export interface WeaponDef {
  id: string;
  projectile: ProjectileKind;
  /** What this weapon may engage. */
  targets: readonly TargetClass[];
  range: number;
  minRange?: number;
  damage: number;
  /** Splash radius in world units (0 = direct hit only). */
  splash?: number;
  /** Seconds between shots (or between bursts when burst > 1). */
  reload: number;
  burst?: number;
  burstInterval?: number;
  /** Projectile speed (units/s). Bullets are fast tracers; shells follow ballistic arcs. */
  speed: number;
  /** Index of the model weapon mount this weapon fires from (see ModelDesc.muzzles). */
  mount: number;
  /** Angular spread (radians). */
  spread?: number;
}

export interface UnitDef {
  id: UnitTypeId;
  domain: Domain;
  tier: 1 | 2 | 3;
  cost: number;
  /** Seconds at dockyard level 0. */
  buildTime: number;
  hp: number;
  /** Flat damage reduction per hit (0..). */
  armor: number;
  /** Cruise speed (units/s). */
  speed: number;
  /** Hull / airframe length (units) — used for hit radius and spacing. */
  length: number;
  /** Cruise altitude (air, > 0) or depth (sub, < 0). Surface = 0. */
  altitude: number;
  weapons: readonly WeaponDef[];
  /** Score awarded for destroying one. */
  score: number;
  buildable: boolean;
}

export interface UnitState {
  readonly id: number;
  readonly type: UnitTypeId;
  readonly team: Team;
  readonly domain: Domain;
  /** World position. Surface units report y = 0 (the renderer adds wave bobbing). */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  /** Direction the hull/airframe points along X: +1 → toward +X, -1 → toward -X. */
  facing: 1 | -1;
  /** Aircraft bank (roll) in radians for visuals; 0 for ships/subs. */
  bank: number;
  /** Nose-up pitch in radians (aircraft climbing/diving, sinking ships tilt). */
  pitch: number;
  hp: number;
  maxHp: number;
  alive: boolean;
  /** 0 while alive; seconds since death while the wreck sinks (see WRECK). */
  dying: number;
  /** Seconds the wreck has lain on the seabed; -1 while alive or still sinking. Removed after WRECK.rest. */
  restT: number;
  /**
   * Per weapon mount: aim angle in the X–Y plane relative to `facing`, radians.
   * 0 = level, pointing forward (along facing); +π/2 = straight up; ±π = pointing backward.
   * Renderer: turret yaw = |aim| > π/2 ? π : 0; barrel elevation = yaw === 0 ? aim : π - aim (wrapped).
   */
  aim: number[];
  /** Per weapon mount: seconds since that mount last fired (Infinity if never) — recoil / flash visuals. */
  fired: number[];
  targetId: number;
  /** Sim time when spawned (used for launch animations). */
  spawnT: number;
  /** Seconds since last damage taken (hit flash visuals). Infinity if never. */
  hurtT: number;
}

export interface ProjectileState {
  readonly id: number;
  readonly kind: ProjectileKind;
  readonly team: Team;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  alive: boolean;
  /** Homing target unit id, or -1. */
  targetId: number;
}

export interface FortressTurretState {
  readonly slot: number;
  readonly kind: FortressTurretKind;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  active: boolean;
  /** Aim angle in X–Y plane in world terms: 0 = toward the enemy (+X for team 0), +π/2 up. */
  aim: number;
  fired: number;
}

export interface ProductionLine {
  /** Queue of unit types; index 0 is being built. Max QUEUE_MAX. */
  queue: UnitTypeId[];
  /** 0..1 progress of queue[0]. */
  progress: number;
}

export interface SpecialState {
  /** Seconds until ready (0 = ready). */
  cooldown: number;
  /** Full cooldown length (for progress rings). */
  cooldownMax: number;
}

export interface TeamState {
  readonly team: Team;
  resources: number;
  maxResources: number;
  /** Resources per second. */
  income: number;
  fortressHp: number;
  fortressMaxHp: number;
  upgrades: Record<UpgradeId, number>;
  /** 1..3 — highest unit tier that can be built. */
  techLevel: 1 | 2 | 3;
  lines: Record<Domain, ProductionLine>;
  specials: Record<SpecialId, SpecialState>;
  turrets: FortressTurretState[];
  stats: TeamStats;
}

export interface TeamStats {
  kills: number;
  losses: number;
  damageDealt: number;
  spent: number;
  built: number;
}

export interface StageDef {
  id: number;
  key: string;
  env: EnvPresetId;
  /** 0..1 difficulty knob used by the AI. */
  difficulty: number;
  playerStart: { resources: number; income: number; fortressHp: number };
  enemyStart: { resources: number; income: number; fortressHp: number; techLevel: 1 | 2 | 3; defense: number };
  /** Unit types the enemy may build in this stage. */
  enemyRoster: readonly UnitTypeId[];
  /** Optional scripted waves: at time t (s) the enemy launches these units for free. */
  waves?: readonly { t: number; units: readonly UnitTypeId[] }[];
  /** Highest tech level the player may research in this stage. */
  playerMaxTech: 1 | 2 | 3;
  /** Tech level the player starts with (default: one below playerMaxTech, at least 1). */
  playerStartTech?: 1 | 2 | 3;
  /** Par time (s) for the 3rd star. */
  parTime: number;
}

export type Command =
  | { type: 'build'; team: Team; unit: UnitTypeId }
  | { type: 'cancel'; team: Team; domain: Domain }
  | { type: 'upgrade'; team: Team; upgrade: UpgradeId }
  | { type: 'special'; team: Team; special: SpecialId; x?: number };

export type CommandFailure = 'resources' | 'locked' | 'queueFull' | 'maxLevel' | 'cooldown' | 'invalid' | 'over';
export type CommandResult = { ok: true } | { ok: false; reason: CommandFailure };

/** Medium where an impact/explosion happens (drives FX + audio). */
export type Medium = 'air' | 'surface' | 'underwater' | 'fortress';

export type SimEvent =
  | { t: 'spawn'; unitId: number; type: UnitTypeId; team: Team; x: number; y: number; z: number }
  | {
      t: 'fire';
      team: Team;
      /** Shooter: a unit id, or -1 for a fortress turret (then `slot` is set). */
      unitId: number;
      slot?: number;
      mount: number;
      kind: ProjectileKind;
      projectileId: number;
      x: number;
      y: number;
      z: number;
      /** Normalized launch direction. */
      dx: number;
      dy: number;
    }
  | {
      t: 'impact';
      projectileId: number;
      kind: ProjectileKind;
      team: Team;
      x: number;
      y: number;
      z: number;
      medium: Medium;
      /** True if it damaged something (false = miss / splash in water). */
      hit: boolean;
      damage: number;
    }
  | { t: 'damage'; unitId: number; amount: number; hpFrac: number }
  | { t: 'destroyed'; unitId: number; type: UnitTypeId; team: Team; domain: Domain; x: number; y: number; z: number; by: Team }
  | { t: 'removed'; unitId: number }
  | { t: 'fortressHit'; team: Team; x: number; y: number; z: number; damage: number; hpFrac: number }
  | { t: 'fortressDestroyed'; team: Team }
  | { t: 'built'; team: Team; type: UnitTypeId }
  | { t: 'upgraded'; team: Team; upgrade: UpgradeId; level: number }
  | { t: 'special'; team: Team; special: SpecialId; x: number }
  | { t: 'techUnlocked'; team: Team; level: 2 | 3 }
  /**
   * Warnings for `team` (the HUD toasts the player's). 'overtimeSoon': overtime starts in OVERTIME.warn s;
   * 'overtime': both fortresses now crumble every second (SIM_CONSTANTS.OVERTIME) — the lower HP share falls first.
   */
  | { t: 'warning'; key: 'enemyCapital' | 'fortressCritical' | 'enemyWave' | 'enemyLastStand' | 'lowResources' | 'overtimeSoon' | 'overtime'; team: Team }
  | { t: 'result'; result: 'victory' | 'defeat' };

export interface SimulationView {
  /** Sim time (s). Keeps running after the result (wrecks sink, the fortress collapses): drive animation with it. */
  readonly time: number;
  /**
   * Battle clock (s): equals `time` while playing and freezes at the moment the battle was decided. Use it for
   * the HUD timer, the result screen, best times and leaderboards (stars use the same value).
   */
  readonly battleTime: number;
  /** True once overtime has begun (both fortresses lose HP every second until one falls). */
  readonly overtime: boolean;
  readonly stage: StageDef;
  /** Living AND dying units (check `alive` / `dying`). Stable object identity per unit id. */
  readonly units: readonly UnitState[];
  readonly projectiles: readonly ProjectileState[];
  readonly teams: readonly [TeamState, TeamState];
  readonly result: 'playing' | 'victory' | 'defeat';
  readonly score: number;
  /** 0..3 stars, only meaningful after victory. */
  readonly stars: number;
  getUnit(id: number): UnitState | undefined;
  unitDef(type: UnitTypeId): UnitDef;
  /** Cost of the next level, or null if maxed / not allowed in this stage. */
  upgradeCost(team: Team, id: UpgradeId): number | null;
  upgradeMax(id: UpgradeId): number;
  specialCost(id: SpecialId): number;
  canBuild(team: Team, unit: UnitTypeId): CommandResult;
}

export interface Simulation extends SimulationView {
  /** Advance by dt seconds (internally fixed SIM_DT sub-steps; dt is clamped to 0.25 s). */
  step(dt: number): void;
  command(cmd: Command): CommandResult;
  /** Returns and clears events emitted since the last call. */
  drainEvents(): SimEvent[];
}

export const QUEUE_MAX = 5;
