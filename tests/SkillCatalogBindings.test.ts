import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { ALL_HEROES, getContentCatalog } from '../src/data/heroes';
import {
  getHeroSkillBindings, getSkillBindingByHandler,
} from '../src/data/SkillCatalog';

test('every original hero skill has an explicit stable database binding', () => {
  assert.equal(ALL_HEROES.length, 52);
  assert.deepEqual(getContentCatalog().rules.program.bindings!.map(binding => binding.heroId).sort(), ALL_HEROES.map(hero => hero.id).sort());
  const ids = new Set<string>();
  for (const hero of ALL_HEROES) {
    const bindings = getHeroSkillBindings(hero.id);
    assert.equal(bindings.length, hero.skills?.length, `${hero.id} lost or gained a base skill`);
    assert.deepEqual(bindings.map(skill => skill.name).sort(), hero.skills!.map(skill => skill.name).sort(), hero.id);
    for (const binding of bindings) {
      assert.match(binding.id, /^[a-z][a-z0-9_]*$/);
      assert.ok(!ids.has(binding.id), `duplicate canonical skill ID ${binding.id}`);
      ids.add(binding.id);
      assert.equal(getSkillBindingByHandler(binding.handlerKey)?.id, binding.id);
      assert.equal(getSkillBindingByHandler(binding.handlerKey)?.heroId, hero.id);
    }
  }
  assert.equal(ids.size, 118);
});

test('every registered native runtime action maps to the corresponding database skill', () => {
  // Read the rule-handler registry independently, so a newly added or renamed entry cannot
  // silently stay on hard-coded text while the rest of the game reads the database catalog.
  const runtimeEntries: Array<{ id: string; name: string; type: string }> = [];
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ObjectExpression') {
      const fields: Record<string, string> = {};
      for (const property of node.properties) {
        if (property.type === 'Property' && property.key.type === 'Identifier' && property.value.type === 'Literal') fields[property.key.name] = property.value.value;
      }
      if (fields.id && fields.name && ['active', 'passive', 'trigger', 'limited'].includes(fields.type)) {
        runtimeEntries.push(fields as { id: string; name: string; type: string });
      }
    }
    Object.values(node).forEach(value => Array.isArray(value) ? value.forEach(visit) : visit(value));
  };
  visit(getContentCatalog().rules.program);
  const usedDefinitions = new Set<string>();
  for (const entry of runtimeEntries) {
    if (entry.id === 'zhanba' || entry.id === 'equip_zhanba') continue; // Equipment actions are not a hero's base skills.
    const binding = getSkillBindingByHandler(entry.id);
    assert.ok(binding, `missing binding for registered runtime action ${entry.id}`);
    // A trigger can expose an active follow-up (Diluc's stored-card wine). The runtime
    // entry keeps its own activation type; only the canonical registration must match.
    if (entry.id === binding.handlerKey) {
      assert.equal(binding.type, entry.type, `catalog must preserve activation behavior for ${entry.id}`);
    }
    assert.ok(entry.name.startsWith(binding.name), `wrong migration identity for ${entry.id}`);
    usedDefinitions.add(binding.id);
  }
  assert.equal(usedDefinitions.size, 118, 'all database definitions must retain an existing runtime registration');
});

test('derived actions and stolen skills share the original definition without increasing base skill counts', () => {
  for (const [derived, original] of [
    ['kazuha_redmaple_play', 'kazuha_redmaple'],
    ['kaeya_marker_wine', 'kaeya_afternoon'],
    ['diluc_marker_wine', 'diluc_morning'],
    ['albedo_alchemy_armor', 'albedo_alchemy_weapon'],
    ['stolen_lyney_magic', 'lyney_magic'],
    ['stolen_stolen_mavuika_holyFire', 'mavuika_holyFire'],
  ]) {
    assert.equal(getSkillBindingByHandler(derived)?.id, getSkillBindingByHandler(original)?.id, derived);
  }
  assert.equal(getHeroSkillBindings('albedo').length, 1);
  assert.equal(getSkillBindingByHandler('mavuika_holyFire')?.id, 'mavuika_holy_fire');
  assert.deepEqual(getSkillBindingByHandler('lyney_magic')?.parameters, { correctHeal: 1, wrongHpLoss: 1 });
  assert.equal(getSkillBindingByHandler('zhanba'), undefined);
  assert.equal(getSkillBindingByHandler('unknown_handler'), undefined);
  assert.deepEqual(getHeroSkillBindings('unknown_hero'), []);
});
