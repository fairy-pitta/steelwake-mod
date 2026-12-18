/**
 * Global tuning constants of the STEELWAKE simulation (original values).
 * Distances in world units (1 unit ≈ 10 m for ships), times in seconds.
 */
import type { ProjectileKind } from '../ids';

/** Gravity used for ballistic shells, bombs, falling wrecks (game scale, not real scale). */
export const GRAVITY = 30;
/** Rockets drop much less than shells (motor burn). */
export const ROCKET_GRAVITY = 6;

/** Highest point of a fortress silhouette: projectiles crossing the front plane below this hit it. */
export const FORTRESS_TOP_Y = 48;
/** Lowest point of the fortress foundations (caissons / cliff foot) that torpedoes can hit. */
export const FORTRESS_BOTTOM_Y = -30;
/** Aim point depth behind the front face used when a weapon targets the fortress. */
export const FORTRESS_AIM_DEPTH = 10;

/** Aircraft never fly further back than this (own-side x, positive toward the enemy) — just behind the airfield. */
export const AIR_BACK_LIMIT = -336;
/** Units keep this far from the enemy front face (in addition to half their length). */
export const FRONT_MARGIN = 3;

/**
 * 改造用: 自軍（プレイヤー）の資金の倍率。1 で元のゲームと同じ。敵には影響しない。
 *   resources … 開始時の資金（貯蔵上限 BASE_STORAGE を超えた分は切り捨て）
 *   income    … 1 秒あたりの回復量（製油所の強化はこの値にさらに掛かる）
 */
export const PLAYER_BOOST = { resources: 2, income: 3 } as const;

/** Base storage before logistics upgrades. */
export const BASE_STORAGE = 1500;

/** Specials start partially charged so they cannot be used in the first seconds. */
export const SPECIAL_INITIAL_CHARGE = 0.4;

/**
 * Armour effectiveness per projectile kind: effective armour = unit armour × factor.
 * Torpedoes / bombs / heavy shells defeat armour, bullets are stopped by it.
 */
export const ARMOR_EFFECT: Record<ProjectileKind, number> = {
  bullet: 1.6,
  shell: 1,
  heavyShell: 0.45,
  rocket: 1,
  missile: 0.55,
  sam: 1,
  cruiseMissile: 0.35,
  torpedo: 0.3,
  bomb: 0.4,
  depthCharge: 0.5,
};
/** Damage never drops below this fraction of the raw damage, whatever the armour. */
export const MIN_DAMAGE_FRACTION = 0.2;

/** Damage multiplier when a projectile kind hits a fortress (concrete, rock, caissons). */
export const FORTRESS_DAMAGE: Record<ProjectileKind, number> = {
  bullet: 0.5,
  shell: 1.4,
  heavyShell: 1.6,
  rocket: 1,
  missile: 1.3,
  sam: 0,
  cruiseMissile: 1.5,
  torpedo: 1,
  bomb: 1.2,
  depthCharge: 0,
};

/** Fraction of a projectile's damage dealt by splash at the centre of the blast (falls off to 40 %). */
export const SPLASH_FACTOR = 0.6;

/** Seconds between target re-evaluations for units / turrets (staggered per id). */
export const RETARGET_PERIOD = 0.2;
export const TURRET_RETARGET_PERIOD = 0.25;

/**
 * Escalation of the Ember Armada's income in long games so no battle stalls: from
 * max(start, stage par time + afterPar) seconds its income grows by `perMinute` × its base income every minute
 * (added to the refinery multiplier).
 */
export const ENEMY_ESCALATION = { start: 360, afterPar: 60, perMinute: 0.6 } as const;

/**
 * Ember last stand: once the Ember fortress falls to `at` of its max HP, the Armada throws everything it has
 * at the player, once per battle. A free assault group of `minUnits`..`maxUnits` hulls worth `base` +
 * `perDifficulty` × stage difficulty d (resource units) sails at once, led by the heaviest hull its roster and
 * tech allow, and for `rageTime` seconds its yards build (1 + `buildPerDifficulty` × d) × faster on
 * (1 + `incomePerDifficulty` × d) × the income. Tuned so the final quarter of the fortress costs the
 * scripted competent player roughly one to two extra minutes on the early stages.
 */
export const LAST_STAND = { at: 0.25, base: 100, perDifficulty: 2300, minUnits: 3, maxUnits: 12, rageTime: 40, buildPerDifficulty: 0.5, incomePerDifficulty: 0.4 } as const;

/**
 * Overtime (anti-stall): from `start` seconds both fortresses lose 1/`drainTime` of their max HP per second
 * (no fortressHit events): every battle ends by start + drainTime (18 min) plus whatever repairs buy.
 * Both teams get a 'overtimeSoon' warning `warn` seconds before it starts and an 'overtime' warning when it does.
 */
export const OVERTIME = { start: 900, drainTime: 180, warn: 60 } as const;

/** Score tuning. */
export const SCORE = {
  damage: 0.25,
  victory: 1500,
  perStar: 600,
  fortressHp: 2000,
  timeBonusPerSecond: 4,
} as const;
