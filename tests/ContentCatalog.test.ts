import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ALL_HEROES, getContentCatalog, getHeroById, getSkillById,
  installContentCatalog, loadContentCatalog, validateContentCatalog,
  type ContentCatalog,
} from '../src/data/heroes';
import { getHeroSkillBindings, getSkillBindingByHandler } from '../src/data/SkillCatalog';
import { SkillManager } from '../src/core/skills/SkillManager';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { GenderType, GameEvent, type GameContextSnapshot, type IPlayerDriver } from '../src/core/types';
import { RuleVM, type RuleNode } from '../src/core/rules/RuleVM';

const baseline = getContentCatalog();
const draft = () => structuredClone(baseline);
const context = (currentPlayerId = 0) => ({ currentPlayerId, turnOrder: [0, 1, 2] } as GameContextSnapshot);
const physicalCard = () => ({ ...createCard(CARD_DATA.find(card => card.Name === '杀')!), id: 91234 });
// The Java publication API runs these same inputs before activating a catalog version.
const contractCases = JSON.parse(readFileSync(new URL('../java-backend/src/test/resources/content-contract-cases.json', import.meta.url), 'utf8')) as {
  identifiers: Array<{ label: string; value: string; accepted: boolean }>;
  ruleNodes: Array<{ label: string; node: RuleNode; accepted: boolean }>;
};

function rules(heroIds: string[], catalog: ContentCatalog) {
  const players = heroIds.map((heroId, index) => {
    const hero = getHeroById(heroId, catalog)!;
    return createPlayer(index, `玩家${index}`, heroId, hero.name, GenderType.None, 5);
  });
  const drivers = new Map(players.map(player => [player.id, {
    promptSelectCard: async () => 0,
    promptTarget: async () => null,
    promptMagicGuess: async () => true,
  } as unknown as IPlayerDriver]));
  const bus = new EventBus();
  const deck = new DeckManager(bus);
  deck.init(CARD_DATA);
  const damage = new DamageSystem(deck, bus, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players, catalog);
  damage.skillManager = skills as any;
  return { players, drivers, bus, deck, damage, skills };
}

test('published catalog contains all 52 heroes and 118 canonical skills with compatible handlers', () => {
  const catalog = validateContentCatalog(draft());
  assert.equal(catalog.heroes.length, 52);
  assert.equal(catalog.heroes.reduce((count, hero) => count + hero.skills!.length, 0), 118);
  const skillIds = new Set<string>();
  for (const hero of catalog.heroes) {
    assert.equal(hero.skills!.length, getHeroSkillBindings(hero.id, catalog).length);
    for (const skill of hero.skills!) {
      assert.equal(getSkillBindingByHandler(skill.handlerKey)?.id, skill.id);
      skillIds.add(skill.id);
    }
  }
  assert.equal(skillIds.size, 118);
  assert.equal(getSkillById('mavuika_holy_fire', catalog)?.handlerKey, 'mavuika_holyFire');
});

test('catalog identifiers obey the shared Java publication boundary cases', async t => {
  for (const field of ['id', 'handlerKey', 'aliases'] as const) for (const example of contractCases.identifiers) {
    await t.test(`${field}: ${example.label}`, () => {
      const input = draft();
      const skill = input.heroes[0].skills![0];
      const binding = input.rules.program.bindings![0].skills[0];
      if (field === 'aliases') skill.aliases = binding.aliases = [example.value];
      else skill[field] = binding[field] = example.value;
      if (example.accepted) assert.doesNotThrow(() => validateContentCatalog(input));
      else assert.throws(() => validateContentCatalog(input), /标识|ID|别名/);
    });
  }
});

test('chapter regions must be declared by the same database program as hero regions', () => {
  const input = draft();
  input.chapters[0].region = 'undeclared-contract-region';
  assert.throws(() => validateContentCatalog(input), /地区未在数据库规则中声明/);
});

test('AST nodes obey the shared Java publication contract and accepted class expressions execute', async t => {
  for (const example of contractCases.ruleNodes) await t.test(example.label, () => {
    const input = draft();
    input.rules.program.body.push(structuredClone(example.node));
    if (example.accepted) {
      const catalog = validateContentCatalog(input);
      const vm = new RuleVM({ format: 'gc-rule-ir-v1', body: [catalog.rules.program.body.at(-1)!] });
      assert.equal(vm.instantiate('ContractRuleClass').value, 42);
    } else assert.throws(() => validateContentCatalog(input), /不支持的规则指令：Program/);
  });
});

test('incomplete, duplicate and unsupported catalog identities cannot be installed', async t => {
  const mutations: Array<[string, (catalog: ContentCatalog) => void]> = [
    ['unsupported schema', catalog => { (catalog as any).schemaVersion = 999; }],
    ['missing hero', catalog => { catalog.heroes.pop(); }],
    ['duplicate hero', catalog => { catalog.heroes[1] = structuredClone(catalog.heroes[0]); }],
    ['unknown hero', catalog => { catalog.heroes[0].id = 'unimplemented_hero'; }],
    ['prototype property is not a registered hero', catalog => { catalog.heroes[0].id = 'toString'; catalog.heroes[0].skills = []; }],
    ['missing skill', catalog => { catalog.heroes[0].skills!.pop(); }],
    ['duplicate skill', catalog => { catalog.heroes[0].skills![1] = structuredClone(catalog.heroes[0].skills![0]); }],
    ['unknown handler', catalog => { catalog.heroes[0].skills![0].handlerKey = 'run_unknown_script'; }],
    ['runtime alias used as canonical skill', catalog => {
      const holyFire = catalog.heroes.find(hero => hero.id === 'mavuika')!.skills!.find(skill => skill.id === 'mavuika_holy_fire')!;
      holyFire.id = 'mavuika_holyFire';
    }],
    ['handler from another skill', catalog => { catalog.heroes[0].skills![0].handlerKey = catalog.heroes[1].skills![0].handlerKey; }],
    ['derived action cannot replace a canonical handler', catalog => {
      getHeroById('diluc', catalog)!.skills!.find(skill => skill.id === 'diluc_morning')!.handlerKey = 'diluc_marker_wine';
    }],
    ['missing parameters', catalog => { delete (catalog.heroes.find(hero => hero.id === 'lyney')!.skills![0] as any).parameters; }],
    ['unknown parameter', catalog => { catalog.heroes.find(hero => hero.id === 'lyney')!.skills![0].parameters.unknown = 1; }],
    ['out-of-range parameter', catalog => { catalog.heroes.find(hero => hero.id === 'lyney')!.skills![0].parameters.correctHeal = 11; }],
    ['fractional parameter', catalog => { catalog.heroes.find(hero => hero.id === 'lyney')!.skills![0].parameters.correctHeal = 0.5; }],
  ];
  const current = getContentCatalog();
  for (const [label, mutate] of mutations) {
    await t.test(label, () => {
      const malformed = draft();
      mutate(malformed);
      assert.throws(() => installContentCatalog(malformed));
      assert.equal(getContentCatalog(), current, 'rejected content must not replace the active directory');
    });
  }
});

test('validation creates a detached, deeply immutable snapshot', () => {
  const input = draft();
  const catalog = validateContentCatalog(input);
  const first = catalog.heroes[0];
  input.heroes[0].maxHp = 20;
  input.heroes[0].skills![0].desc = 'caller mutated its own draft';
  assert.equal(first.maxHp, baseline.heroes[0].maxHp);
  assert.equal(first.skills![0].desc, baseline.heroes[0].skills![0].desc);
  for (const value of [catalog, catalog.heroes, first, first.skills, first.skills![0], first.skills![0].parameters]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => { first.maxHp = 20; }, TypeError);
});

test('install changes synchronous reads without mutating previously captured matches', () => {
  const previous = getContentCatalog();
  try {
    const newer = draft();
    newer.version = 'installed-new-version';
    newer.heroes[0].maxHp = 7;
    const installed = installContentCatalog(newer);
    assert.equal(getContentCatalog(), installed);
    assert.equal(ALL_HEROES, installed.heroes);
    assert.equal(getHeroById(newer.heroes[0].id)?.maxHp, 7);
    assert.equal(getHeroById(newer.heroes[0].id, previous)?.maxHp, previous.heroes[0].maxHp);
  } finally { installContentCatalog(previous); }
});

test('fetch validates the requested version but never changes the installed directory', async t => {
  const current = getContentCatalog();
  const fetched = draft();
  fetched.version = 'explicit-version';
  fetched.heroes[0].maxHp = 7;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json(fetched);
  });
  const result = await loadContentCatalog('http://account.test/api/content/catalog///', 'explicit-version');
  assert.equal(result.version, 'explicit-version');
  assert.equal(Object.isFrozen(result.heroes[0]), true);
  assert.equal(calls[0].url, 'http://account.test/api/content/catalog/explicit-version');
  assert.equal(calls[0].init?.cache, 'no-store');
  assert.ok(calls[0].init?.signal instanceof AbortSignal);
  assert.equal(calls[0].init?.headers, undefined, 'public content requests do not send account or internal credentials');
  assert.equal(getContentCatalog(), current);
  await assert.rejects(loadContentCatalog('http://account.test/api/content/catalog', 'another-version'), /版本不匹配/);
  assert.equal(getContentCatalog(), current);
});

test('fetch failures and malformed responses cannot fall back to or install bundled content', async t => {
  const current = getContentCatalog();
  const response = t.mock.method(globalThis, 'fetch', async () => new Response('unavailable', { status: 503 }));
  await assert.rejects(loadContentCatalog('/api/content/catalog'), /HTTP 503/);
  response.mock.mockImplementation(async () => Response.json({ schemaVersion: 3, version: 'broken', heroes: [] }));
  await assert.rejects(loadContentCatalog('/api/content/catalog'), /角色目录不完整/);
  assert.equal(getContentCatalog(), current);
});

test('all native runtime skill descriptions come from the captured database snapshot', () => {
  const draftCatalog = draft();
  for (const hero of draftCatalog.heroes) {
    for (const skill of hero.skills!) skill.desc = `数据库说明:${skill.id}`;
  }
  const catalog = validateContentCatalog(draftCatalog);
  for (const hero of catalog.heroes) {
    const game = rules([hero.id], catalog);
    for (const runtime of game.skills.getSkills(game.players[0], context())) {
      const binding = getSkillBindingByHandler(runtime.id);
      if (binding) assert.ok(runtime.description.startsWith(`数据库说明:${binding.id}`), `${hero.id}/${runtime.id}`);
    }
    assert.equal(game.skills.getHeroSkillCount(hero.id), hero.skills!.length);
  }
});

test('runtime status, derived action type and stolen skill identity survive database metadata lookup', () => {
  const input = draft();
  getHeroById('diluc', input)!.skills!.find(skill => skill.id === 'diluc_morning')!.desc = '数据库晨曦';
  getHeroById('lyney', input)!.skills!.find(skill => skill.id === 'lyney_magic')!.desc = '数据库魔术';
  const catalog = validateContentCatalog(input);
  const game = rules(['diluc', 'lyney', 'olorun'], catalog);
  game.skills.getData(0).dilucMarkers = [physicalCard()];
  game.skills.getData(1).lyneyMagicUsed = true;
  const diluc = game.skills.getSkills(game.players[0], context());
  const trigger = diluc.find(skill => skill.id === 'diluc_morning')!;
  const action = diluc.find(skill => skill.id === 'diluc_marker_wine')!;
  assert.equal(trigger.type, 'trigger');
  assert.equal(action.type, 'active');
  assert.equal(action.name, '晨曦-酒');
  assert.equal(trigger.description, '数据库晨曦（当前1张）');
  assert.equal(action.description, '数据库晨曦（剩余1张）');
  assert.equal(action.usable(game.players[0], context()), true);
  const magic = game.skills.getSkills(game.players[1], context(1)).find(skill => skill.id === 'lyney_magic')!;
  assert.equal(magic.description, '数据库魔术（本回合已使用）');
  assert.equal(magic.usable(game.players[1], context(1)), false);
  Object.assign(game.skills.getData(2), { stolenSkillId: 'lyney_magic', stolenSkillHeroId: 'lyney' });
  const stolen = game.skills.getSkills(game.players[2], context(2)).find(skill => skill.id === 'stolen_lyney_magic')!;
  assert.equal(stolen.description, magic.description);
  assert.equal(stolen.usable(game.players[2], context(2)), true);
});

test('Lyney database parameters change actual healing and health loss while older matches retain their version', async () => {
  const oldCatalog = validateContentCatalog(draft());
  const next = draft();
  next.version = 'lyney-parameter-release';
  getSkillById('lyney_magic', next)!.parameters = { correctHeal: 2, wrongHpLoss: 3 };
  const nextCatalog = validateContentCatalog(next);
  const current = getContentCatalog();
  try {
    installContentCatalog(nextCatalog);
    for (const [catalog, expectedHeal, expectedLoss] of [[oldCatalog, 1, 1], [nextCatalog, 2, 3]] as const) {
      const game = rules(['lyney', 'jean', 'shenhe'], catalog);
      game.players[0].handCards = [physicalCard()];
      game.players[1].hp = 1;
      game.drivers.get(2)!.promptMagicGuess = async () => false;
      const changes: Record<string, unknown>[] = [];
      game.bus.on(GameEvent.HpChanged, event => changes.push(event.data));
      assert.equal(await game.skills.executeActiveSkill(game.players[0], 'lyney_magic', context()), true);
      assert.equal(game.skills.contentVersion, catalog.version);
      assert.equal(game.players[1].hp, 1 + expectedHeal);
      assert.equal(game.players[2].hp, 5 - expectedLoss);
      assert.ok(changes.some(change => change.playerId === 1 && change.delta === expectedHeal));
      assert.equal(game.skills.getData(0).lyneyMagicUsed, true);
    }
  } finally { installContentCatalog(current); }
});

test('zero Lyney parameters produce no phantom HP change or damage call', async () => {
  const input = draft();
  getSkillById('lyney_magic', input)!.parameters = { correctHeal: 0, wrongHpLoss: 0 };
  const game = rules(['lyney', 'jean', 'shenhe'], validateContentCatalog(input));
  game.players[0].handCards = [physicalCard()];
  game.players[1].hp = 2;
  game.drivers.get(2)!.promptMagicGuess = async () => false;
  let healthLossCalls = 0;
  game.damage.applyHealthLoss = async () => { healthLossCalls++; };
  const changes: Record<string, unknown>[] = [];
  game.bus.on(GameEvent.HpChanged, event => changes.push(event.data));
  assert.equal(await game.skills.executeActiveSkill(game.players[0], 'lyney_magic', context()), true);
  assert.equal(game.players[1].hp, 2);
  assert.equal(game.players[2].hp, 5);
  assert.equal(healthLossCalls, 0);
  assert.ok(changes.some(change => change.playerId === 1 && change.delta === 0));
});
