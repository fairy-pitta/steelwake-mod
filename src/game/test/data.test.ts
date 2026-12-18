/** Data-table and RNG tests (run: npx tsx --test src/game/test/*.test.ts). */
import { test, ok, eq, near } from './harness';
import { Rng, hash32 } from '../rng';
import { STAGES, TARGETED_SPECIALS, UPGRADE_IDS, SPECIAL_IDS, UNIT_IDS, ENV_PRESETS } from '../ids';
import { MOUNTS } from '../mounts';
import { UNIT_DEFS, BUILD_ORDER, MOUNT_OFFSETS, validateUnitDefs } from '../data/units';
import { UPGRADE_DEFS, upgradeEffect, incomeMultiplier, storageCap } from '../data/upgrades';
import { SPECIAL_DEFS } from '../data/specials';
import { TURRET_DEFS } from '../data/turrets';
import { STAGE_DEFS, makeSkirmish, stageById } from '../data/stages';
import { GRAVITY } from '../data/constants';

test('rng: same seed gives the same sequence, different seeds differ', () => {
  const a = new Rng(42);
  const b = new Rng(42);
  const c = new Rng(43);
  const sa: number[] = [];
  const sc: number[] = [];
  for (let i = 0; i < 64; i++) {
    const x = a.next();
    eq(x, b.next(), `sample ${i} equal for equal seeds`);
    ok(x >= 0 && x < 1, 'next() in [0,1)');
    sa.push(x);
    sc.push(c.next());
  }
  ok(sa.join() !== sc.join(), 'different seeds give different sequences');
  eq(hash32(1, 2, 3), hash32(1, 2, 3), 'hash32 is pure');
  ok(hash32(1, 2, 3) !== hash32(1, 2, 4), 'hash32 depends on its inputs');
});

test('rng: range / int / pick stay in bounds and fork is independent', () => {
  const r = new Rng(7);
  for (let i = 0; i < 500; i++) {
    const v = r.range(-3, 5);
    ok(v >= -3 && v < 5, 'range bounds');
    const n = r.int(6);
    ok(Number.isInteger(n) && n >= 0 && n < 6, 'int bounds');
  }
  const f1 = new Rng(9).fork(1);
  const f2 = new Rng(9).fork(2);
  ok(f1.next() !== f2.next(), 'forks with different salts differ');
});

test('units: every weapon mount exists, offsets match MOUNTS, numbers are sane', () => {
  const problems = validateUnitDefs();
  eq(problems.length, 0, `validateUnitDefs: ${problems.join('; ')}`);
  for (const id of UNIT_IDS) {
    const def = UNIT_DEFS[id];
    ok(def, `UNIT_DEFS has ${id}`);
    eq(MOUNT_OFFSETS[id].length, MOUNTS[id].length, `${id} mount offsets`);
    ok(def.hp > 0 && def.speed > 0 && def.length > 0, `${id} hp/speed/length`);
    ok(def.tier >= 1 && def.tier <= 3, `${id} tier`);
    for (const w of def.weapons) {
      ok(w.targets.length > 0, `${id}.${w.id} has targets`);
      if (w.projectile === 'shell' || w.projectile === 'heavyShell' || w.projectile === 'depthCharge') {
        // ballistic weapons must physically reach their nominal range (45° shot, flat ground)
        ok((w.speed * w.speed) / GRAVITY >= w.range, `${id}.${w.id} ballistic reach ${(w.speed * w.speed) / GRAVITY} >= range ${w.range}`);
      }
    }
  }
  eq(UNIT_DEFS.drone.buildable, false, 'drones are carrier-launched only');
  ok(!BUILD_ORDER.includes('drone'), 'drone not in build order');
  eq(BUILD_ORDER.length, UNIT_IDS.length - 1, 'every buildable unit in BUILD_ORDER');
});

test('counter rules: subs only take ASW, aircraft only take AA', () => {
  for (const id of UNIT_IDS) {
    for (const w of UNIT_DEFS[id].weapons) {
      if (w.targets.includes('sub')) ok(['torpedo', 'depthCharge'].includes(w.projectile), `${id}.${w.id} hits subs with ${w.projectile}`);
      if (w.targets.includes('air')) ok(['sam', 'bullet'].includes(w.projectile), `${id}.${w.id} hits air with ${w.projectile}`);
    }
  }
  for (const def of Object.values(TURRET_DEFS)) {
    for (const w of def.weapons) {
      if (w.targets.includes('sub')) ok(w.projectile === 'torpedo', `turret ${def.kind} ASW`);
      if (w.targets.includes('air')) ok(['sam', 'bullet'].includes(w.projectile), `turret ${def.kind} AA`);
    }
  }
});

test('upgrades: cost / value tables match max levels and effects read correctly', () => {
  for (const id of UPGRADE_IDS) {
    const def = UPGRADE_DEFS[id];
    eq(def.costs.length, def.max, `${id} costs length`);
    eq(def.values.length, def.max + 1, `${id} values length`);
    for (let i = 1; i < def.costs.length; i++) ok(def.costs[i] > def.costs[i - 1], `${id} costs escalate`);
    const top = upgradeEffect(id, def.max);
    eq(top.next, undefined, `${id} has no next level at max`);
    const first = upgradeEffect(id, 0);
    eq(first.delta, def.values[1] - def.values[0], `${id} delta`);
  }
  eq(UPGRADE_DEFS.tech.max, 2, 'tech: tier 1 → 3 in two steps');
  near(incomeMultiplier(0), 1, 1e-9, 'refinery 0 = base income');
  ok(incomeMultiplier(5) > incomeMultiplier(4), 'refinery increases income');
  ok(storageCap(4) > storageCap(0), 'logistics increases storage');
  eq(upgradeEffect('refinery', 99).level, UPGRADE_DEFS.refinery.max, 'levels are clamped');
});

test('specials: costs, cooldowns and targeting match the contract', () => {
  for (const id of SPECIAL_IDS) {
    const def = SPECIAL_DEFS[id];
    ok(def.cost > 0 && def.cooldown > 0, `${id} cost/cooldown`);
    eq(def.targeted, TARGETED_SPECIALS.includes(id), `${id} targeted flag`);
    if (def.targeted) ok(def.radius > 0, `${id} radius`);
  }
});

test('stages: 12 stages mirror STAGES, tier 3 researchable everywhere, rosters are buildable', () => {
  eq(STAGE_DEFS.length, STAGES.length, 'stage count');
  eq(STAGE_DEFS.length, 12, '12 campaign stages');
  STAGE_DEFS.forEach((s, i) => {
    eq(s.id, STAGES[i].id, `stage ${i} id`);
    eq(s.key, STAGES[i].key, `stage ${s.id} key`);
    eq(s.env, STAGES[i].env, `stage ${s.id} env`);
    eq(s.playerMaxTech, 3, `stage ${s.id} playerMaxTech`);
    eq(s.playerStartTech, s.id <= 7 ? 1 : 2, `stage ${s.id} playerStartTech`);
    ok(s.parTime > 0 && s.enemyStart.fortressHp > 0 && s.playerStart.fortressHp > 0, `stage ${s.id} numbers`);
    ok(s.enemyRoster.length > 0, `stage ${s.id} roster`);
    for (const u of s.enemyRoster) {
      ok(UNIT_DEFS[u].buildable, `stage ${s.id} roster ${u} buildable`);
      ok(UNIT_DEFS[u].tier <= s.enemyStart.techLevel, `stage ${s.id} roster ${u} within enemy tech`);
    }
    const waves = s.waves ?? [];
    for (let w = 1; w < waves.length; w++) ok(waves[w].t > waves[w - 1].t, `stage ${s.id} waves sorted`);
    if (i > 0) ok(s.difficulty > STAGE_DEFS[i - 1].difficulty, `stage ${s.id} difficulty ramps`);
  });
  eq(stageById(12)?.key, 'citadel', 'stageById');
  eq(stageById(99), undefined, 'stageById unknown');
});

test('skirmish: clamps difficulty and scales the enemy', () => {
  const env = ENV_PRESETS[0];
  const easy = makeSkirmish(env, 0);
  const hard = makeSkirmish(env, 1);
  const junk = makeSkirmish(env, Number.NaN);
  eq(easy.id, 0, 'skirmish id');
  eq(easy.key, 'skirmish', 'skirmish key');
  eq(easy.env, env, 'skirmish env');
  eq(easy.playerMaxTech, 3, 'skirmish tech cap');
  ok(hard.enemyStart.income > easy.enemyStart.income, 'harder skirmish earns more');
  ok(hard.enemyStart.fortressHp > easy.enemyStart.fortressHp, 'harder skirmish fortress');
  ok(junk.difficulty >= 0 && junk.difficulty <= 1, 'NaN difficulty clamped');
  eq(makeSkirmish(env, 7).difficulty, 1, 'difficulty > 1 clamped');
});
