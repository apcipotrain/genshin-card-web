import type { RuleProgram } from './RuleVM';
const nodes = new Set(('Literal Identifier ThisExpression ArrayExpression ObjectExpression Property SpreadElement MemberExpression ChainExpression CallExpression NewExpression FunctionExpression ArrowFunctionExpression AssignmentExpression UpdateExpression UnaryExpression BinaryExpression LogicalExpression ConditionalExpression TemplateLiteral TemplateElement AwaitExpression SequenceExpression BlockStatement ExpressionStatement EmptyStatement VariableDeclaration VariableDeclarator ReturnStatement IfStatement ForStatement ForOfStatement ForInStatement WhileStatement DoWhileStatement SwitchStatement SwitchCase BreakStatement ContinueStatement ThrowStatement TryStatement CatchClause FunctionDeclaration ClassDeclaration ClassExpression ClassBody MethodDefinition PropertyDefinition ArrayPattern ObjectPattern AssignmentPattern RestElement').split(' '));
const blocked = new Set(['constructor', 'prototype', '__proto__', 'caller', 'callee', 'arguments', 'getPrototypeOf', 'setPrototypeOf', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);
const globals = new Set(['eval', 'Function', 'AsyncFunction', 'globalThis', 'window', 'document', 'process', 'require']);
const operators = new Set('= += -= *= /= %= **= &&= ||= ??= &= |= ^= <<= >>= >>>= ++ -- ! ~ + - typeof void delete * / % ** == != === !== < <= > >= & | ^ << >> >>> in instanceof && || ??'.split(' '));
const required: Record<string, string[]> = {
  SkillManager: ['getSkills', 'executeActiveSkill'], GameFlowController: ['startGame'], CardEffectManager: ['handleActivePlay'],
  DamageSystem: ['applyHpChange'], EquipEffectManager: ['handleEquipPlay'], AIDriver: ['promptPlayCard'],
};
const requiredFunctions = ['createPlayer', 'getHandLimit', 'getWeaponRange', 'hasHandCards', 'getRoleChineseName', 'areRescueTeammates',
  'clonePlayerState', 'getDistance', 'isInRange', 'getAlivePlayers', 'findNextAlivePlayer', 'isResponseCardConversion', 'getResponseCards',
  'getResponseConversionLabel', 'getPlayPhaseHint', 'canPlayCardInUI', 'getManualSkillCardSelection', 'getEquipmentSkillPlayChoice',
  'getMetaphorCardNames', 'getSharedHandPartner', 'useSharedHandCard', 'getEquipmentSkillActions', 'getVentiFreeChoices', 'getCompositeSkillSelection', 'getDefaultCompositeSelection'];
export function validateRuleProgram(input: unknown): RuleProgram {
  const program = input as RuleProgram;
  if (!program || program.format !== 'gc-rule-ir-v1' || !Array.isArray(program.body)) throw new Error('数据库规则程序缺失');
  let count = 0;
  function visit(value: any, depth: number): void {
    if (++count > 500_000 || depth > 160) throw new Error('规则程序过大或嵌套过深');
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') { if (value.length > 262144) throw new Error('规则文本过长'); return; }
    if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error('规则数字无效'); return; }
    if (Array.isArray(value)) { value.forEach(child => visit(child, depth + 1)); return; }
    if (typeof value !== 'object') throw new Error('规则必须为JSON数据');
    if (value.type && !nodes.has(value.type)) throw new Error(`不支持的规则指令：${value.type}`);
    if (value.operator && !operators.has(value.operator)) throw new Error('不支持的规则操作符');
    if (value.type === 'Identifier' && globals.has(value.name)) throw new Error('规则引用了禁止的全局对象');
    if (value.generator) throw new Error('不支持生成器规则');
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(value.type)
        && (!Array.isArray(value.params) || !value.body || typeof value.body.type !== 'string')) throw new Error('规则函数缺少参数或函数体');
    if (value.type === 'MethodDefinition' && (value.value?.type !== 'FunctionExpression' || !['constructor', 'method', 'get', 'set'].includes(value.kind))) throw new Error('规则类的方法格式无效');
    if (value.type === 'MemberExpression' && blocked.has(value.property?.name ?? value.property?.value)) throw new Error('规则不能访问原型或反射属性');
    if (['Property', 'PropertyDefinition'].includes(value.type) && blocked.has(value.key?.name ?? value.key?.value)) throw new Error('规则不能定义原型或反射属性');
    for (const [key, child] of Object.entries(value)) { if (key === '__proto__') throw new Error('规则对象字段无效'); visit(child, depth + 1); }
  }
  visit(program, 0);
  if (!Array.isArray(program.aliasPrefixes) || program.aliasPrefixes.length > 20
      || program.aliasPrefixes.some(prefix => typeof prefix !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(prefix))) throw new Error('规则别名前缀无效');
  const definitions = new Map<string, Set<string>>();
  const functions = new Set(program.body.filter(node => node.type === 'FunctionDeclaration').map(node => node.id?.name));
  for (const name of requiredFunctions) if (!functions.has(name)) throw new Error(`数据库规则缺少公共函数：${name}`);
  for (const node of program.body) if (node.type === 'ClassDeclaration') {
    const name = node.id?.name;
    if (definitions.has(name)) throw new Error('规则类重复');
    definitions.set(name, new Set(node.body?.body?.filter((member: any) => member.type === 'MethodDefinition').map((member: any) => member.key.name)));
  }
  for (const [name, methods] of Object.entries(required)) if (!definitions.has(name) || methods.some(method => !definitions.get(name)!.has(method))) throw new Error(`数据库规则缺少公共入口：${name}`);
  return structuredClone(program);
}
