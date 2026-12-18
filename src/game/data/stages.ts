/**
 * Campaign stages and skirmish generator (original design).
 * Ids / keys / environments mirror STAGES in src/game/ids.ts; everything else (rosters, waves, economy,
 * fortress strength, par times) is tuning for the STEELWAKE campaign. Difficulty ramps from a gentle
 * tier-1 introduction (stage 1) to a brutal-but-beatable final assault on the Ember citadel (stage 12).
 */
import { STAGES, type EnvPresetId, type UnitTypeId } from '../ids';
import type { StageDef } from '../types';
import { PLAYER_BOOST } from './constants';

type Wave = { t: number; units: readonly UnitTypeId[] };

/** Apply the player's economy multipliers (campaign and skirmish). */
function boostPlayer(s: StageDef['playerStart']): StageDef['playerStart'] {
  return { ...s, resources: s.resources * PLAYER_BOOST.resources, income: s.income * PLAYER_BOOST.income };
}

interface StageTuning {
  difficulty: number;
  playerStart: StageDef['playerStart'];
  enemyStart: StageDef['enemyStart'];
  enemyRoster: readonly UnitTypeId[];
  waves: readonly Wave[];
  parTime: number;
}

const TUNING: Record<(typeof STAGES)[number]['key'], StageTuning> = {
  // 1 — tutorial pace: tier-1 surface skirmishers only.
  firstLight: {
    difficulty: 0.08,
    playerStart: { resources: 360, income: 10, fortressHp: 6000 },
    enemyStart: { resources: 120, income: 5.9, fortressHp: 3650, techLevel: 1, defense: 0 },
    enemyRoster: ['patrol', 'corvette'],
    waves: [
      { t: 95, units: ['patrol', 'patrol'] },
      { t: 200, units: ['corvette', 'patrol', 'patrol'] },
    ],
    parTime: 270,
  },
  // 2 — first aircraft appear.
  openWater: {
    difficulty: 0.16,
    playerStart: { resources: 360, income: 10, fortressHp: 6000 },
    enemyStart: { resources: 160, income: 6.8, fortressHp: 3550, techLevel: 1, defense: 0 },
    enemyRoster: ['patrol', 'corvette', 'helicopter'],
    waves: [
      { t: 80, units: ['patrol', 'helicopter'] },
      { t: 180, units: ['corvette', 'corvette', 'helicopter'] },
      { t: 290, units: ['corvette', 'patrol', 'patrol', 'helicopter'] },
    ],
    parTime: 300,
  },
  // 3 — a squall hides the first submarines.
  greySquall: {
    difficulty: 0.24,
    playerStart: { resources: 380, income: 10, fortressHp: 6200 },
    enemyStart: { resources: 180, income: 6.6, fortressHp: 2700, techLevel: 1, defense: 0 },
    enemyRoster: ['patrol', 'corvette', 'attackSub', 'helicopter'],
    waves: [
      { t: 75, units: ['attackSub', 'patrol'] },
      { t: 170, units: ['corvette', 'attackSub', 'helicopter'] },
      { t: 280, units: ['corvette', 'attackSub'] },
    ],
    parTime: 330,
  },
  // 4 — submarine theme; the player unlocks tier 2.
  silentHunters: {
    difficulty: 0.32,
    playerStart: { resources: 480, income: 10.5, fortressHp: 6400 },
    enemyStart: { resources: 200, income: 6.4, fortressHp: 2550, techLevel: 2, defense: 1 },
    enemyRoster: ['attackSub', 'corvette', 'destroyer', 'patrol'],
    waves: [
      { t: 75, units: ['attackSub'] },
      { t: 170, units: ['attackSub', 'attackSub'] },
      { t: 280, units: ['destroyer', 'attackSub'] },
      { t: 390, units: ['destroyer', 'attackSub', 'attackSub'] },
    ],
    parTime: 360,
  },
  // 5 — mixed tier-2 fleet with air cover.
  goldenHour: {
    difficulty: 0.4,
    playerStart: { resources: 460, income: 10.5, fortressHp: 6600 },
    enemyStart: { resources: 260, income: 6.6, fortressHp: 4500, techLevel: 2, defense: 1 },
    enemyRoster: ['patrol', 'corvette', 'destroyer', 'cruiser', 'helicopter', 'fighter'],
    waves: [
      { t: 90, units: ['corvette', 'helicopter'] },
      { t: 210, units: ['destroyer', 'fighter'] },
      { t: 340, units: ['cruiser', 'corvette'] },
    ],
    parTime: 390,
  },
  // 6 — bomber theme (enemy fields tier-3 bombers; the player answers with tier-2 AA).
  ironRain: {
    difficulty: 0.47,
    playerStart: { resources: 480, income: 11, fortressHp: 6800 },
    enemyStart: { resources: 280, income: 7.7, fortressHp: 4800, techLevel: 3, defense: 2 },
    enemyRoster: ['corvette', 'destroyer', 'fighter', 'patrolPlane', 'bomber', 'helicopter'],
    waves: [
      { t: 100, units: ['helicopter', 'corvette'] },
      { t: 230, units: ['bomber'] },
      { t: 370, units: ['bomber', 'fighter'] },
    ],
    parTime: 420,
  },
  // 7 — combined arms at dusk.
  redHorizon: {
    difficulty: 0.54,
    playerStart: { resources: 500, income: 11, fortressHp: 7000 },
    enemyStart: { resources: 280, income: 6.8, fortressHp: 4650, techLevel: 2, defense: 2 },
    enemyRoster: ['destroyer', 'cruiser', 'attackSub', 'fighter', 'patrolPlane', 'helicopter', 'corvette'],
    waves: [
      { t: 95, units: ['destroyer'] },
      { t: 220, units: ['cruiser', 'attackSub'] },
      { t: 350, units: ['destroyer', 'patrolPlane', 'fighter'] },
    ],
    parTime: 450,
  },
  // 8 — storm wolfpack: submarines screened by destroyers. Player unlocks tier 3.
  wolfpack: {
    difficulty: 0.61,
    playerStart: { resources: 560, income: 11.5, fortressHp: 7200 },
    enemyStart: { resources: 320, income: 7, fortressHp: 5800, techLevel: 3, defense: 2 },
    enemyRoster: ['attackSub', 'missileSub', 'destroyer', 'corvette', 'helicopter'],
    waves: [
      { t: 85, units: ['attackSub', 'attackSub'] },
      { t: 210, units: ['destroyer', 'attackSub', 'attackSub'] },
      { t: 350, units: ['missileSub', 'attackSub'] },
    ],
    parTime: 480,
  },
  // 9 — carrier battle group.
  carrierStrike: {
    difficulty: 0.68,
    playerStart: { resources: 580, income: 12, fortressHp: 7400 },
    enemyStart: { resources: 340, income: 8.2, fortressHp: 6100, techLevel: 3, defense: 3 },
    enemyRoster: ['carrier', 'cruiser', 'destroyer', 'fighter', 'corvette', 'helicopter'],
    waves: [
      { t: 100, units: ['destroyer', 'fighter'] },
      { t: 240, units: ['cruiser', 'fighter'] },
      { t: 390, units: ['carrier'] },
    ],
    parTime: 510,
  },
  // 10 — heavy weather, heavy guns.
  stormFront: {
    difficulty: 0.76,
    playerStart: { resources: 600, income: 12, fortressHp: 7600 },
    enemyStart: { resources: 320, income: 6.8, fortressHp: 5800, techLevel: 3, defense: 3 },
    enemyRoster: ['battleship', 'destroyer', 'cruiser', 'attackSub', 'bomber', 'fighter', 'corvette'],
    waves: [
      { t: 95, units: ['destroyer', 'corvette'] },
      { t: 240, units: ['cruiser', 'fighter'] },
      { t: 400, units: ['battleship'] },
    ],
    parTime: 540,
  },
  // 11 — night: stealthy missile submarines and bomber raids.
  nightfall: {
    difficulty: 0.86,
    playerStart: { resources: 620, income: 12.5, fortressHp: 7800 },
    enemyStart: { resources: 380, income: 9, fortressHp: 6800, techLevel: 3, defense: 4 },
    enemyRoster: ['missileSub', 'attackSub', 'cruiser', 'destroyer', 'fighter', 'bomber', 'patrolPlane'],
    waves: [
      { t: 90, units: ['attackSub', 'attackSub'] },
      { t: 230, units: ['destroyer', 'fighter'] },
      { t: 370, units: ['missileSub', 'fighter'] },
      { t: 500, units: ['bomber', 'cruiser'] },
    ],
    parTime: 570,
  },
  // 12 — the Ember citadel: full roster, full defenses.
  citadel: {
    difficulty: 1,
    playerStart: { resources: 680, income: 13, fortressHp: 8000 },
    enemyStart: { resources: 360, income: 8.2, fortressHp: 7600, techLevel: 3, defense: 5 },
    enemyRoster: [
      'patrol', 'corvette', 'destroyer', 'cruiser', 'battleship', 'carrier',
      'attackSub', 'missileSub', 'helicopter', 'fighter', 'patrolPlane', 'bomber',
    ],
    waves: [
      { t: 90, units: ['destroyer', 'attackSub'] },
      { t: 220, units: ['cruiser', 'fighter'] },
      { t: 360, units: ['battleship', 'fighter'] },
      { t: 500, units: ['missileSub', 'cruiser', 'bomber'] },
    ],
    parTime: 600,
  },
};

/** Every stage lets the player research up to tier 3; from stage 8 on, tier 2 is available from the start. */
function playerStartTech(id: number): 1 | 2 {
  return id <= 7 ? 1 : 2;
}

export const STAGE_DEFS: StageDef[] = STAGES.map((s) => {
  const tune = TUNING[s.key];
  return {
    id: s.id,
    key: s.key,
    env: s.env,
    difficulty: tune.difficulty,
    playerStart: boostPlayer(tune.playerStart),
    enemyStart: { ...tune.enemyStart },
    enemyRoster: [...tune.enemyRoster],
    waves: tune.waves.map((w) => ({ t: w.t, units: [...w.units] })),
    playerMaxTech: 3,
    playerStartTech: playerStartTech(s.id),
    parTime: tune.parTime,
  };
});

/** Stage by campaign id (1..12), or undefined. */
export function stageById(id: number): StageDef | undefined {
  return STAGE_DEFS.find((s) => s.id === id);
}

const ALL_BUILDABLE: readonly UnitTypeId[] = [
  'patrol', 'corvette', 'destroyer', 'cruiser', 'battleship', 'carrier',
  'attackSub', 'missileSub', 'helicopter', 'fighter', 'patrolPlane', 'bomber',
];

/**
 * Skirmish against the Ember Armada on any environment. `difficulty` 0..1 (clamped) scales the enemy's
 * economy, fortress, defenses and aggression; both sides may use the full roster up to tier 3.
 * Returned stage: id 0, key 'skirmish'.
 */
export function makeSkirmish(env: EnvPresetId, difficulty: number): StageDef {
  const d = Math.max(0, Math.min(1, Number.isFinite(difficulty) ? difficulty : 0.5));
  const lerp = (a: number, b: number): number => a + (b - a) * d;
  const waves: Wave[] = [];
  const tiers: UnitTypeId[][] = [
    ['corvette', 'patrol'],
    ['destroyer', 'attackSub'],
    ['cruiser', 'fighter'],
    ['battleship'],
    ['missileSub', 'bomber'],
  ];
  const waveCount = Math.round(lerp(2, 5));
  for (let i = 0; i < waveCount; i++) waves.push({ t: Math.round(lerp(120, 90) + i * lerp(150, 125)), units: tiers[Math.min(tiers.length - 1, i)] });
  // economy / fortress follow the campaign curve (difficulty 0 ≈ stage 1, 1 ≈ the citadel)
  return {
    id: 0,
    key: 'skirmish',
    env,
    difficulty: d,
    playerStart: boostPlayer({ resources: 500, income: 11.5, fortressHp: 7000 }),
    enemyStart: {
      resources: Math.round(lerp(150, 360)),
      income: Math.round(lerp(4.6, 8.4) * 10) / 10,
      fortressHp: Math.round(lerp(4300, 7600) / 100) * 100,
      techLevel: d < 0.3 ? 2 : 3,
      defense: Math.round(lerp(0, 5)),
    },
    enemyRoster: [...ALL_BUILDABLE],
    waves,
    playerMaxTech: 3,
    parTime: Math.round(lerp(360, 600)),
  };
}
