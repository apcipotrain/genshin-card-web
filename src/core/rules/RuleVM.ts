/** Generic interpreter for database game-rule IR; contains no game definitions or balance values. */
export type RuleNode = { type: string; [key: string]: any };
export interface RuleProgram {
  format: 'gc-rule-ir-v1'; body: RuleNode[];
  regions?: string[];
  aliasPrefixes?: string[];
  bindings?: Array<{ heroId: string; name: string; enName: string; isGod: boolean; skills: Array<{
    id: string; name: string; handlerKey: string; kind: string; aliases: string[];
    parameters: Record<string, { min: number; max: number }>;
  }> }>;
}
export interface RuleVMOptions { maxSteps?: number }

const blockedNames = new Set([
  '__proto__', 'prototype', 'constructor', 'caller', 'callee', 'arguments',
  'getPrototypeOf', 'setPrototypeOf', 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptors',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
]);
const blockedGlobals = new Set(['eval', 'Function', 'AsyncFunction', 'GeneratorFunction', 'globalThis', 'window', 'document', 'process', 'require']);

export class RuleExecutionError extends Error {
  constructor(message: string) { super(message); this.name = 'RuleExecutionError'; }
}
class Scope {
  readonly values = new Map<string, any>();
  constructor(readonly parent: Scope | null, readonly thisValue: any = parent?.thisValue) {}
  declare(name: string, value: any): void { this.values.set(name, value); }
  has(name: string): boolean { return this.values.has(name) || !!this.parent?.has(name); }
  get(name: string): any {
    if (this.values.has(name)) return this.values.get(name);
    if (this.parent) return this.parent.get(name);
    throw new ReferenceError(`${name} is not defined in the rule environment`);
  }
  set(name: string, value: any): void {
    if (this.values.has(name)) this.values.set(name, value);
    else if (this.parent) this.parent.set(name, value);
    else throw new ReferenceError(`${name} is not defined in the rule environment`);
  }
}
class Transfer {
  constructor(readonly kind: 'return' | 'break' | 'continue', readonly value?: any) {}
}
type Reference = { get(): any; set(value: any): void; delete?(): boolean; receiver?: any };
type Execution = { remaining: number; running: boolean };
type Evaluation = Generator<any, any, any>;

/** No eval, Function constructor, ambient globals, module loading or host reflection. */
export class RuleVM {
  private readonly globals = new Scope(null, undefined);
  private readonly module: Scope;
  private readonly maxSteps: number;

  constructor(program: RuleProgram, globals: Record<string, any> = {}, options: RuleVMOptions = {}) {
    if (program.format !== 'gc-rule-ir-v1' || !Array.isArray(program.body)) throw new RuleExecutionError('Unsupported rule program format');
    this.maxSteps = options.maxSteps ?? 2_000_000;
    this.globals.declare('undefined', undefined);
    this.globals.declare('NaN', NaN);
    this.globals.declare('Infinity', Infinity);
    for (const [name, value] of Object.entries(globals)) {
      if (blockedGlobals.has(name)) throw new RuleExecutionError(`Forbidden rule global: ${name}`);
      this.globals.declare(name, value);
    }
    this.module = new Scope(this.globals, undefined);
    const execution = this.execution();
    this.runSync(this.statements(program.body, this.module, execution), execution);
  }

  get(name: string): any { return this.module.get(name); }
  get exports(): Record<string, any> { return Object.fromEntries(this.module.values); }
  instantiate(name: string, args: any[] = []): any { return Reflect.construct(this.get(name), args); }

  private execution(): Execution { return { remaining: this.maxSteps, running: true }; }
  private tick(execution: Execution): void {
    if (--execution.remaining < 0) throw new RuleExecutionError('Rule instruction budget exceeded');
  }
  private safeKey(key: any): PropertyKey {
    const result = typeof key === 'symbol' ? key : String(key);
    if (typeof result === 'string' && blockedNames.has(result)) throw new RuleExecutionError(`Forbidden rule property: ${result}`);
    return result;
  }
  private unwrap(value: any): any { return value === OPTIONAL ? undefined : value; }
  private runSync(generator: Evaluation, execution: Execution): any {
    try {
      const result = generator.next();
      if (!result.done) throw new RuleExecutionError('A synchronous rule attempted to await');
      return result.value;
    } finally { execution.running = false; }
  }
  private async runAsync(generator: Evaluation, execution: Execution): Promise<any> {
    try { return await this.runAsyncNested(generator); }
    finally { execution.running = false; }
  }
  private async runAsyncNested(generator: Evaluation): Promise<any> {
    let result = generator.next();
    while (!result.done) {
      let value: any;
      try { value = await result.value; }
      catch (error) { result = generator.throw(error); continue; }
      result = generator.next(value);
    }
    return result.value;
  }
  private function(node: RuleNode, closure: Scope, creation: Execution): (...args: any[]) => any {
    const vm = this;
    const lexicalThis = closure.thisValue;
    const invoke = function(this: any, ...args: any[]) {
      const execution = creation.running ? creation : vm.execution();
      const receiver = node.type === 'ArrowFunctionExpression' ? lexicalThis : this;
      const generator = vm.functionBody(node, closure, receiver, args, execution, invoke);
      if (execution === creation) {
        if (node.async) return vm.runAsyncNested(generator);
        const result = generator.next();
        if (!result.done) throw new RuleExecutionError('A synchronous rule attempted to await');
        return result.value;
      }
      return node.async ? vm.runAsync(generator, execution) : vm.runSync(generator, execution);
    };
    return invoke;
  }
  private *functionBody(node: RuleNode, closure: Scope, receiver: any, args: any[], execution: Execution, self?: Function): Evaluation {
    const scope = new Scope(closure, receiver);
    if (node.id?.name && self) scope.declare(node.id.name, self);
    for (let index = 0; index < (node.params ?? []).length; index++) {
      const parameter = node.params[index];
      yield* this.bind(parameter, parameter.type === 'RestElement' ? args.slice(index) : args[index], scope, execution, true);
    }
    try {
      if (node.body.type !== 'BlockStatement') return this.unwrap(yield* this.expression(node.body, scope, execution));
      yield* this.statements(node.body.body, scope, execution);
    } catch (error) {
      if (error instanceof Transfer && error.kind === 'return') return error.value;
      throw error;
    }
    return undefined;
  }
  private *propertyKey(node: RuleNode, scope: Scope, execution: Execution): Evaluation {
    return this.safeKey(node.computed ? yield* this.expression(node.key, scope, execution) : node.key.name ?? node.key.value);
  }
  private makeClass(node: RuleNode, scope: Scope, execution: Execution): any {
    if (node.superClass) throw new RuleExecutionError('Derived rule classes are unsupported');
    const vm = this;
    const ctor = function(this: any, ...args: any[]) {
      const state = vm.execution();
      return vm.runSync(vm.constructClass(node, scope, ctor, this, args, state), state);
    };
    const classScope = new Scope(scope, ctor);
    if (node.id?.name) classScope.declare(node.id.name, ctor);
    for (const member of node.body.body) {
      if (member.type !== 'MethodDefinition' || member.kind === 'constructor') continue;
      const key = this.runSync(this.propertyKey(member, scope, execution), { ...execution });
      const target = member.static ? ctor : ctor.prototype;
      const method = this.function(member.value, scope, execution);
      const descriptor = Object.getOwnPropertyDescriptor(target, key) ?? { configurable: true, enumerable: false };
      if (member.kind === 'get') descriptor.get = method;
      else if (member.kind === 'set') descriptor.set = method;
      else { descriptor.value = method; descriptor.writable = true; }
      Object.defineProperty(target, key, descriptor);
    }
    for (const field of node.body.body.filter((member: RuleNode) => member.type === 'PropertyDefinition' && member.static)) {
      const state = this.execution();
      const key = this.runSync(this.propertyKey(field, classScope, state), { ...state });
      (ctor as any)[key] = field.value ? this.runSync(this.expression(field.value, classScope, state), state) : undefined;
    }
    return ctor;
  }
  private *constructClass(node: RuleNode, closure: Scope, ctor: Function, target: any, args: any[], execution: Execution): Evaluation {
    const scope = new Scope(closure, target);
    if (node.id?.name) scope.declare(node.id.name, ctor);
    for (const field of node.body.body) {
      if (field.type !== 'PropertyDefinition' || field.static) continue;
      const key = yield* this.propertyKey(field, scope, execution);
      Object.defineProperty(target, key, { value: field.value ? this.unwrap(yield* this.expression(field.value, scope, execution)) : undefined,
        writable: true, enumerable: true, configurable: true });
    }
    const constructor = node.body.body.find((member: RuleNode) => member.type === 'MethodDefinition' && member.kind === 'constructor');
    if (constructor) {
      const result = yield* this.functionBody(constructor.value, scope, target, args, execution);
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) return result;
    }
    return target;
  }
  private *bind(pattern: RuleNode, value: any, scope: Scope, execution: Execution, declare: boolean): Evaluation {
    this.tick(execution);
    switch (pattern.type) {
      case 'Identifier':
        if (declare) scope.declare(pattern.name, value); else scope.set(pattern.name, value);
        break;
      case 'AssignmentPattern':
        yield* this.bind(pattern.left, value === undefined ? this.unwrap(yield* this.expression(pattern.right, scope, execution)) : value, scope, execution, declare);
        break;
      case 'RestElement': yield* this.bind(pattern.argument, value, scope, execution, declare); break;
      case 'ArrayPattern': {
        const values = Array.from(value);
        for (let index = 0; index < pattern.elements.length; index++) {
          const child = pattern.elements[index];
          if (child) yield* this.bind(child, child.type === 'RestElement' ? values.slice(index) : values[index], scope, execution, declare);
        }
        break;
      }
      case 'ObjectPattern': {
        if (value == null) throw new TypeError('Cannot destructure null or undefined');
        const used = new Set<PropertyKey>();
        for (const child of pattern.properties) {
          if (child.type === 'RestElement') {
            const rest: Record<string, any> = {};
            for (const key of Object.keys(value)) if (!used.has(key)) rest[this.safeKey(key) as string] = value[key];
            yield* this.bind(child.argument, rest, scope, execution, declare);
          } else {
            const key = yield* this.propertyKey(child, scope, execution);
            used.add(key);
            yield* this.bind(child.value, value[key], scope, execution, declare);
          }
        }
        break;
      }
      case 'MemberExpression': (yield* this.reference(pattern, scope, execution)).set(value); break;
      default: throw new RuleExecutionError(`Unsupported rule binding: ${pattern.type}`);
    }
  }
  private *reference(node: RuleNode, scope: Scope, execution: Execution): Evaluation {
    if (node.type === 'Identifier') return { get: () => scope.get(node.name), set: (value: any) => scope.set(node.name, value) } satisfies Reference;
    if (node.type !== 'MemberExpression') throw new RuleExecutionError('Rule assignment target is not a reference');
    const object = yield* this.expression(node.object, scope, execution);
    if (object === OPTIONAL || (node.optional && object == null)) return OPTIONAL;
    if (object == null) throw new TypeError('Cannot access a property of null or undefined');
    const key = this.safeKey(node.computed ? yield* this.expression(node.property, scope, execution) : node.property.name);
    return { get: () => object[key], set: (value: any) => { object[key] = value; }, delete: () => delete object[key], receiver: object } satisfies Reference;
  }
  private *arguments(nodes: RuleNode[], scope: Scope, execution: Execution): Evaluation {
    const result: any[] = [];
    for (const node of nodes) {
      if (node.type === 'SpreadElement') result.push(...this.unwrap(yield* this.expression(node.argument, scope, execution)));
      else result.push(this.unwrap(yield* this.expression(node, scope, execution)));
    }
    return result;
  }
  private *expression(node: RuleNode, scope: Scope, execution: Execution): Evaluation {
    this.tick(execution);
    switch (node.type) {
      case 'Literal': return node.regex ? new RegExp(node.regex.pattern, node.regex.flags) : node.value;
      case 'Identifier': return scope.get(node.name);
      case 'ThisExpression': return scope.thisValue;
      case 'ChainExpression': return this.unwrap(yield* this.expression(node.expression, scope, execution));
      case 'ArrayExpression': {
        const result: any[] = [];
        for (const element of node.elements) {
          if (!element) result.length++;
          else if (element.type === 'SpreadElement') result.push(...this.unwrap(yield* this.expression(element.argument, scope, execution)));
          else result.push(this.unwrap(yield* this.expression(element, scope, execution)));
        }
        return result;
      }
      case 'ObjectExpression': {
        const result: Record<PropertyKey, any> = {};
        for (const property of node.properties) {
          if (property.type === 'SpreadElement') {
            const spread = this.unwrap(yield* this.expression(property.argument, scope, execution));
            if (spread != null) for (const key of Object.keys(spread)) result[this.safeKey(key)] = spread[key];
          } else {
            const key = yield* this.propertyKey(property, scope, execution);
            const value = this.unwrap(yield* this.expression(property.value, scope, execution));
            result[key] = value;
          }
        }
        return result;
      }
      case 'MemberExpression': {
        const ref = yield* this.reference(node, scope, execution);
        return ref === OPTIONAL ? OPTIONAL : ref.get();
      }
      case 'FunctionExpression': case 'ArrowFunctionExpression': return this.function(node, scope, execution);
      case 'ClassExpression': return this.makeClass(node, scope, execution);
      case 'CallExpression': {
        let callee: any;
        let receiver: any;
        if (node.callee.type === 'MemberExpression') {
          const ref = yield* this.reference(node.callee, scope, execution);
          if (ref === OPTIONAL) return OPTIONAL;
          callee = ref.get(); receiver = ref.receiver;
        } else callee = yield* this.expression(node.callee, scope, execution);
        if (callee === OPTIONAL || (node.optional && callee == null)) return OPTIONAL;
        if (typeof callee !== 'function') throw new TypeError('Rule attempted to call a non-function');
        return Reflect.apply(callee, receiver, yield* this.arguments(node.arguments, scope, execution));
      }
      case 'NewExpression': {
        const constructor = this.unwrap(yield* this.expression(node.callee, scope, execution));
        if (typeof constructor !== 'function') throw new TypeError('Rule attempted to construct a non-function');
        return Reflect.construct(constructor, yield* this.arguments(node.arguments, scope, execution));
      }
      case 'AwaitExpression': return yield this.unwrap(yield* this.expression(node.argument, scope, execution));
      case 'ConditionalExpression': return yield* this.expression(this.unwrap(yield* this.expression(node.test, scope, execution)) ? node.consequent : node.alternate, scope, execution);
      case 'SequenceExpression': {
        let result: any;
        for (const expression of node.expressions) result = this.unwrap(yield* this.expression(expression, scope, execution));
        return result;
      }
      case 'TemplateLiteral': {
        let result = node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
        for (let index = 0; index < node.expressions.length; index++) {
          result += String(this.unwrap(yield* this.expression(node.expressions[index], scope, execution)));
          result += node.quasis[index + 1].value.cooked ?? node.quasis[index + 1].value.raw;
        }
        return result;
      }
      case 'LogicalExpression': {
        const left = this.unwrap(yield* this.expression(node.left, scope, execution));
        if ((node.operator === '&&' && !left) || (node.operator === '||' && left) || (node.operator === '??' && left != null)) return left;
        if (!['&&', '||', '??'].includes(node.operator)) throw new RuleExecutionError(`Unsupported logical operator: ${node.operator}`);
        return this.unwrap(yield* this.expression(node.right, scope, execution));
      }
      case 'BinaryExpression': return this.binary(node.operator, this.unwrap(yield* this.expression(node.left, scope, execution)), this.unwrap(yield* this.expression(node.right, scope, execution)));
      case 'AssignmentExpression': {
        if (node.left.type === 'ArrayPattern' || node.left.type === 'ObjectPattern') {
          const value = this.unwrap(yield* this.expression(node.right, scope, execution));
          yield* this.bind(node.left, value, scope, execution, false);
          return value;
        }
        const ref: Reference = yield* this.reference(node.left, scope, execution);
        const before = node.operator === '=' ? undefined : ref.get();
        if ((node.operator === '&&=' && !before) || (node.operator === '||=' && before) || (node.operator === '??=' && before != null)) return before;
        const right = this.unwrap(yield* this.expression(node.right, scope, execution));
        const value = ['=', '&&=', '||=', '??='].includes(node.operator) ? right : this.binary(node.operator.slice(0, -1), before, right);
        ref.set(value); return value;
      }
      case 'UpdateExpression': {
        const ref: Reference = yield* this.reference(node.argument, scope, execution);
        const before = Number(ref.get());
        const after = node.operator === '++' ? before + 1 : before - 1;
        if (node.operator !== '++' && node.operator !== '--') throw new RuleExecutionError(`Unsupported update operator: ${node.operator}`);
        ref.set(after); return node.prefix ? after : before;
      }
      case 'UnaryExpression': {
        if (node.operator === 'typeof' && node.argument.type === 'Identifier' && !scope.has(node.argument.name)) return 'undefined';
        if (node.operator === 'delete') {
          if (node.argument.type !== 'MemberExpression') return false;
          const ref = yield* this.reference(node.argument, scope, execution);
          return ref === OPTIONAL ? true : ref.delete();
        }
        const value = this.unwrap(yield* this.expression(node.argument, scope, execution));
        switch (node.operator) {
          case '!': return !value;
          case '~': return ~value;
          case '+': return +value;
          case '-': return -value;
          case 'typeof': return typeof value;
          case 'void': return undefined;
          default: throw new RuleExecutionError(`Unsupported unary operator: ${node.operator}`);
        }
      }
      default: throw new RuleExecutionError(`Unsupported rule expression: ${node.type}`);
    }
  }
  private binary(operator: string, left: any, right: any): any {
    switch (operator) {
      case '+': return left + right;
      case '-': return left - right;
      case '*': return left * right;
      case '/': return left / right;
      case '%': return left % right;
      case '**': return left ** right;
      case '==': return left == right;
      case '!=': return left != right;
      case '===': return left === right;
      case '!==': return left !== right;
      case '<': return left < right;
      case '<=': return left <= right;
      case '>': return left > right;
      case '>=': return left >= right;
      case '&': return left & right;
      case '|': return left | right;
      case '^': return left ^ right;
      case '<<': return left << right;
      case '>>': return left >> right;
      case '>>>': return left >>> right;
      case 'in': this.safeKey(left); return left in right;
      case 'instanceof': return left instanceof right;
      default: throw new RuleExecutionError(`Unsupported binary operator: ${operator}`);
    }
  }
  private *statements(nodes: RuleNode[], scope: Scope, execution: Execution): Evaluation {
    for (const node of nodes) if (node.type === 'FunctionDeclaration') scope.declare(node.id.name, this.function(node, scope, execution));
    for (const node of nodes) yield* this.statement(node, scope, execution);
  }
  private *statement(node: RuleNode, scope: Scope, execution: Execution): Evaluation {
    this.tick(execution);
    switch (node.type) {
      case 'EmptyStatement': case 'FunctionDeclaration': return;
      case 'BlockStatement': yield* this.statements(node.body, new Scope(scope), execution); return;
      case 'ExpressionStatement': yield* this.expression(node.expression, scope, execution); return;
      case 'VariableDeclaration':
        for (const declaration of node.declarations) yield* this.bind(declaration.id, declaration.init ? this.unwrap(yield* this.expression(declaration.init, scope, execution)) : undefined, scope, execution, true);
        return;
      case 'ClassDeclaration': scope.declare(node.id.name, this.makeClass(node, scope, execution)); return;
      case 'ReturnStatement': throw new Transfer('return', node.argument ? this.unwrap(yield* this.expression(node.argument, scope, execution)) : undefined);
      case 'IfStatement':
        if (this.unwrap(yield* this.expression(node.test, scope, execution))) yield* this.statement(node.consequent, scope, execution);
        else if (node.alternate) yield* this.statement(node.alternate, scope, execution);
        return;
      case 'BreakStatement': throw new Transfer('break');
      case 'ContinueStatement': throw new Transfer('continue');
      case 'ThrowStatement': throw this.unwrap(yield* this.expression(node.argument, scope, execution));
      case 'WhileStatement': case 'DoWhileStatement': {
        let first = node.type === 'DoWhileStatement';
        while (first || this.unwrap(yield* this.expression(node.test, scope, execution))) {
          first = false;
          try { yield* this.statement(node.body, scope, execution); }
          catch (error) {
            if (error instanceof Transfer && error.kind === 'break') break;
            if (!(error instanceof Transfer && error.kind === 'continue')) throw error;
          }
        }
        return;
      }
      case 'ForStatement': {
        let loop = new Scope(scope);
        if (node.init) {
          if (node.init.type === 'VariableDeclaration') yield* this.statement(node.init, loop, execution);
          else yield* this.expression(node.init, loop, execution);
        }
        while (!node.test || this.unwrap(yield* this.expression(node.test, loop, execution))) {
          try { yield* this.statement(node.body, loop, execution); }
          catch (error) {
            if (error instanceof Transfer && error.kind === 'break') break;
            if (!(error instanceof Transfer && error.kind === 'continue')) throw error;
          }
          if (node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var') {
            const next = new Scope(scope);
            for (const [key, value] of loop.values) next.declare(key, value);
            loop = next;
          }
          if (node.update) yield* this.expression(node.update, loop, execution);
        }
        return;
      }
      case 'ForOfStatement': case 'ForInStatement': {
        if (node.await) throw new RuleExecutionError('Async iterators are unsupported');
        const source = this.unwrap(yield* this.expression(node.right, scope, execution));
        const values = node.type === 'ForInStatement' ? Object.keys(source) : source;
        for (const value of values) {
          const loop = new Scope(scope);
          if (node.left.type === 'VariableDeclaration') yield* this.bind(node.left.declarations[0].id, value, loop, execution, true);
          else yield* this.bind(node.left, value, loop, execution, false);
          try { yield* this.statement(node.body, loop, execution); }
          catch (error) {
            if (error instanceof Transfer && error.kind === 'break') break;
            if (!(error instanceof Transfer && error.kind === 'continue')) throw error;
          }
        }
        return;
      }
      case 'SwitchStatement': {
        const value = this.unwrap(yield* this.expression(node.discriminant, scope, execution));
        const switchScope = new Scope(scope);
        let selected = -1;
        let fallback = -1;
        for (let index = 0; index < node.cases.length; index++) {
          if (!node.cases[index].test) fallback = index;
          else if ((yield* this.expression(node.cases[index].test, switchScope, execution)) === value) { selected = index; break; }
        }
        if (selected < 0) selected = fallback;
        if (selected >= 0) try {
          for (let index = selected; index < node.cases.length; index++) yield* this.statements(node.cases[index].consequent, switchScope, execution);
        } catch (error) { if (!(error instanceof Transfer && error.kind === 'break')) throw error; }
        return;
      }
      case 'TryStatement':
        try {
          try { yield* this.statement(node.block, scope, execution); }
          catch (error) {
            if (error instanceof Transfer || !node.handler) throw error;
            const caught = new Scope(scope);
            if (node.handler.param) yield* this.bind(node.handler.param, error, caught, execution, true);
            yield* this.statement(node.handler.body, caught, execution);
          }
        } finally { if (node.finalizer) yield* this.statement(node.finalizer, scope, execution); }
        return;
      default: throw new RuleExecutionError(`Unsupported rule statement: ${node.type}`);
    }
  }
}

const OPTIONAL = Symbol('optional rule chain');
