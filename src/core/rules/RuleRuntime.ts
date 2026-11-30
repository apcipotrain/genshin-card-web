import { RuleVM } from './RuleVM';
import { getContentCatalog, getHeroById, getSkillById, type ContentCatalog } from '../../data/heroes';
import { getSkillBindingByHandler } from '../../data/SkillCatalog';
import * as types from '../types';
import * as card from '../Card';
import { announceSkill, logCardConversion } from '../BattleLog';
import { GameSession, GameResolutionEnded, GameSessionCancelled } from '../GameSession';
import { VoiceManager } from '../../audio/VoiceManager';

const machines = new WeakMap<ContentCatalog, RuleVM>();
const owners = new WeakMap<object, ContentCatalog>();
export function bindRuleCatalog(value: object, catalog: ContentCatalog): void {
  owners.set(value, catalog);
  if (Array.isArray(value)) for (const item of value) if (item && typeof item === 'object') owners.set(item, catalog);
}
function isCatalog(value: any): value is ContentCatalog { return value?.schemaVersion === 3 && value?.rules?.format === 'skill-ir-v1'; }
function selectCatalog(args: any[]): ContentCatalog {
  return args.find(isCatalog) ?? args.map(value => value && typeof value === 'object' ? owners.get(value) : undefined).find(Boolean) ?? getContentCatalog();
}
export function getRuleVM(catalog = getContentCatalog()): RuleVM {
  let vm = machines.get(catalog);
  if (!vm) {
    // Only explicit game capabilities are exposed. No filesystem, networking, DOM or code compiler.
    vm = new RuleVM(catalog.rules.program, {
      ...types, ...card, announceSkill, logCardConversion, GameSession, GameResolutionEnded, GameSessionCancelled, VoiceManager,
      Math, Object, Array, Number, String, Boolean, Map, Set, Date, JSON, RegExp, Promise, Error, TypeError, RangeError,
      parseInt, parseFloat, isNaN, isFinite, console,
      setTimeout, clearTimeout,
      getContentCatalog: () => catalog,
      getHeroById: (id: string, snapshot = catalog) => getHeroById(id, snapshot),
      getSkillById: (id: string, snapshot = catalog) => getSkillById(id, snapshot),
      getSkillBindingByHandler: (handler: string) => getSkillBindingByHandler(handler, catalog),
    });
    machines.set(catalog, vm);
  }
  return vm;
}
/** Type-only adapters call this factory; every method and initial value comes from SQL IR. */
export function databaseClass<T>(name: string): T {
  const factory = function(this: any, ...args: any[]) {
    const catalog = selectCatalog(args);
    const instance = getRuleVM(catalog).instantiate(name, args);
    bindRuleCatalog(instance, catalog);
    for (const arg of args) if (arg && typeof arg === 'object' && !isCatalog(arg) && !Object.isFrozen(arg)) bindRuleCatalog(arg, catalog);
    return instance;
  };
  factory.prototype = new Proxy({}, { get: (_target, key) => getRuleVM().get(name).prototype[key] });
  return factory as T;
}
export function callDatabaseRule<T>(name: string, args: any[], catalog = selectCatalog(args)): T {
  const result = getRuleVM(catalog).get(name)(...args);
  if (result && typeof result === 'object' && !(result instanceof Promise)) bindRuleCatalog(result, catalog);
  return result;
}
