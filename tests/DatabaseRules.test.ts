import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getContentCatalog, installContentCatalog, validateContentCatalog } from '../src/data/heroes';
import { getRuleVM, bindRuleCatalog } from '../src/core/rules/RuleRuntime';
import { RuleVM } from '../src/core/rules/RuleVM';
import { getHandLimit } from '../src/core/Player';
import { SkillManager } from '../src/core/skills/SkillManager';
import { EventBus } from '../src/core/EventBus';
import { compileRules } from '../scripts/content/compile-rules.mjs';

test('publishing a changed database rule changes real balance behavior while an existing match keeps its program', async () => {
  const original = getContentCatalog();
  const before = new SkillManager({} as any, {} as any, {} as any, new Map(), [], original);
  const draft = structuredClone(original);
  draft.version = 'changed-database-executable-rules';
  const limit = draft.rules.program.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'getHandLimit')!;
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && node.value === 8) node.value = 10;
    Object.values(node).forEach(child => Array.isArray(child) ? child.forEach(visit) : visit(child));
  };
  visit(limit);
  const expandChoices = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && node.value === 7) node.value = 9;
    Object.values(node).forEach(child => Array.isArray(child) ? child.forEach(expandChoices) : expandChoices(child));
  };
  const choiceRule = draft.rules.program.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'getVentiFreeChoices')!;
  assert.ok(choiceRule);
  expandChoices(choiceRule);
  const manager = draft.rules.program.body.find(node => node.type === 'ClassDeclaration' && node.id.name === 'SkillManager')!;
  const rose = manager.body.body.find((node: any) => node.type === 'MethodDefinition' && node.key.name === 'naviaRoseDamageLimit');
  const numeric = rose.value.body.body[0].expression.right.arguments[1];
  assert.equal(numeric.value, 1);
  numeric.value = 2;
  try {
    const next = installContentCatalog(draft);
    const player = { heroId: 'venti', maxHp: 5, hp: 5 } as any;
    bindRuleCatalog(player, next);
    assert.equal(getHandLimit(player), 5, '10 minus maxHp comes from the new SQL program');
    assert.equal(getRuleVM(original).get('getHandLimit')(player), 3, 'old programs retain the original rule');
    const choices = getRuleVM(next).get('getVentiFreeChoices')(player);
    assert.equal(choices.choices.length, 9, 'UI choices come from the new database rule');
    assert.equal(choices.current.label, '5血上限 → 5手牌上限');
    assert.equal(getRuleVM(original).get('getVentiFreeChoices')(player).choices.length, 7);
    const actor = { id: 0, name: '温迪', heroId: 'venti', maxHp: 5, hp: 5 } as any;
    const free = new SkillManager({} as any, new EventBus(), {} as any, new Map([[0, { promptVentiFree: async () => 9 } as any]]), [actor], next);
    assert.equal(await free.ventiFree(actor, {} as any), true, 'execution validates against the same database choices used by UI');
    assert.equal(actor.maxHp, 9);
    assert.equal(free.getData(actor.id).customHandLimit, 1);
    const after = new SkillManager({} as any, {} as any, {} as any, new Map(), [], next);
    assert.equal(after.getEffectiveHandLimit(player), 5, 'the turn engine uses the same updated hand-limit rule');
    const oldDamage = { value: 5 }, newDamage = { value: 5 };
    before.naviaRoseDamageLimit(oldDamage);
    after.naviaRoseDamageLimit(newDamage);
    assert.equal(oldDamage.value, 1);
    assert.equal(newDamage.value, 2, 'previously hard-coded skill damage is now database-owned');
  } finally { installContentCatalog(original); }
});

test('the generic interpreter preserves closures, optional calls, destructuring, async rejection and finally', async () => {
  const program = compileRules([{ name: 'example.ts', text: `
    class Example {
      count = 0;
      increment(value = 1) { this.count += value; return this.count; }
      async run(fail) {
        const callbacks = [];
        for (let i = 0; i < 3; i++) callbacks.push(() => i);
        const values = callbacks.map(fn => fn());
        const [first, ...rest] = values;
        const missing = null;
        const fallback = missing?.method?.() ?? first;
        try { await fail(); } catch (error) { this.increment(error.value); }
        finally { this.count++; }
        return { values, first, rest, fallback, total: this.count };
      }
    }` }]);
  const vm = new RuleVM(program, { Error });
  const instance = vm.instantiate('Example');
  assert.equal(instance.increment(), 1);
  assert.deepEqual(await instance.run(async () => { throw { value: 4 }; }), { values: [0, 1, 2], first: 0, rest: [1, 2], fallback: 0, total: 6 });
});

test('unsupported programs, reflection access and endless rules are rejected without a static fallback', () => {
  const draft = structuredClone(getContentCatalog());
  delete (draft as any).rules;
  assert.throws(() => validateContentCatalog(draft));
  const incomplete = structuredClone(getContentCatalog());
  incomplete.rules.program.body = incomplete.rules.program.body.filter(node => node.id?.name !== 'getHandLimit');
  assert.throws(() => validateContentCatalog(incomplete), /公共函数/);
  const forbidden = compileRules([{ name: 'bad.ts', text: `function escape(value) { return value['con' + 'structor']; }` }]);
  const vm = new RuleVM(forbidden);
  assert.throws(() => vm.get('escape')({}), /Forbidden rule property/);
  const loop = new RuleVM(compileRules([{ name: 'loop.ts', text: `function forever() { while (true) {} }` }]), {}, { maxSteps: 100 });
  assert.throws(() => loop.get('forever')(), /instruction budget/);
  assert.throws(() => new RuleVM(compileRules([{ name: 'global.ts', text: `function escape() { return process; }` }])).get('escape')(), /not defined/);
});

test('production adapters contain no authored hero branches and the normal content service does not load a seed', () => {
  for (const path of ['src/core/skills/SkillManager.ts', 'src/core/Player.ts', 'src/core/DistanceCalc.ts', 'src/core/DamageSystem.ts', 'src/core/CardEffectManager.ts', 'src/core/GameFlowController.ts', 'src/ai/AIDriver.ts']) {
    const code = readFileSync(path, 'utf8');
    assert.ok(!code.includes("case 'venti'") && !code.includes("heroId === '") && !code.includes('content-seed'), path);
  }
  const service = readFileSync('java-backend/src/main/java/com/genshincard/account/ContentCatalogService.java', 'utf8');
  assert.ok(!service.includes('ClassPathResource') && !service.includes('content-seed'));
});
