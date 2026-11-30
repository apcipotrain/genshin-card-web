import ts from 'typescript';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Offline authoring compiler. This module is never imported by the game or browser. */
export function compileRules(files) {
  const body = [];
  const declarations = new Set();
  for (const { name, text } of files) {
    const js = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext, useDefineForClassFields: true, removeComments: true } }).outputText;
    const source = ts.createSourceFile(name.replace(/\.ts$/, '.js'), js, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const fail = node => { throw new Error(`${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: Unsupported rule syntax ${ts.SyntaxKind[node.kind]}: ${node.getText(source).slice(0, 100)}`); };
    const id = name => ({ type: 'Identifier', name });
    const literal = value => ({ type: 'Literal', value });
    const modifiers = (node, kind) => node.modifiers?.some(modifier => modifier.kind === kind) ?? false;
    const key = node => ts.isComputedPropertyName(node) ? expr(node.expression) : ts.isIdentifier(node) ? id(node.text) : expr(node);
    const params = values => values.map(value => {
      let result = pattern(value.name);
      if (value.initializer) result = { type: 'AssignmentPattern', left: result, right: expr(value.initializer) };
      return value.dotDotDotToken ? { type: 'RestElement', argument: result } : result;
    });
    function pattern(node) {
      if (ts.isIdentifier(node)) return id(node.text);
      if (ts.isArrayBindingPattern(node) || ts.isArrayLiteralExpression(node)) return { type: 'ArrayPattern', elements: node.elements.map(element => {
        if (ts.isOmittedExpression(element)) return null;
        if (ts.isBindingElement(element)) {
          const value = element.initializer ? { type: 'AssignmentPattern', left: pattern(element.name), right: expr(element.initializer) } : pattern(element.name);
          return element.dotDotDotToken ? { type: 'RestElement', argument: value } : value;
        }
        return ts.isSpreadElement(element) ? { type: 'RestElement', argument: pattern(element.expression) } : pattern(element);
      }) };
      if (ts.isObjectBindingPattern(node) || ts.isObjectLiteralExpression(node)) return { type: 'ObjectPattern', properties: node.elements?.map(element => {
        if (element.dotDotDotToken) return { type: 'RestElement', argument: pattern(element.name) };
        let value = pattern(element.name);
        if (element.initializer) value = { type: 'AssignmentPattern', left: value, right: expr(element.initializer) };
        return { type: 'Property', key: key(element.propertyName ?? element.name), value, computed: !!element.propertyName && ts.isComputedPropertyName(element.propertyName), kind: 'init' };
      }) ?? node.properties.map(property => {
        if (ts.isSpreadAssignment(property)) return { type: 'RestElement', argument: pattern(property.expression) };
        if (ts.isShorthandPropertyAssignment(property)) return { type: 'Property', key: id(property.name.text), value: pattern(property.name), computed: false, kind: 'init' };
        return { type: 'Property', key: key(property.name), value: pattern(property.initializer), computed: ts.isComputedPropertyName(property.name), kind: 'init' };
      }) };
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        return { type: 'AssignmentPattern', left: pattern(node.left), right: expr(node.right) };
      return expr(node);
    }
    function fn(node) {
      return { type: ts.isArrowFunction(node) ? 'ArrowFunctionExpression' : 'FunctionExpression',
        id: node.name && ts.isIdentifier(node.name) ? id(node.name.text) : null,
        params: params(node.parameters), async: modifiers(node, ts.SyntaxKind.AsyncKeyword),
        generator: !!node.asteriskToken, body: ts.isBlock(node.body) ? stmt(node.body) : expr(node.body) };
    }
    function expr(node, inChain = false) {
      if (!node) return null;
      if ((node.flags & ts.NodeFlags.OptionalChain) && !inChain)
        return { type: 'ChainExpression', expression: expr(node, true) };
      if (ts.isIdentifier(node)) return id(node.text);
      if (node.kind === ts.SyntaxKind.ThisKeyword) return { type: 'ThisExpression' };
      if (node.kind === ts.SyntaxKind.NullKeyword) return literal(null);
      if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return literal(node.kind === ts.SyntaxKind.TrueKeyword);
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return literal(node.text);
      if (ts.isNumericLiteral(node)) return literal(Number(node.text));
      if (ts.isRegularExpressionLiteral(node)) {
        const end = node.text.lastIndexOf('/');
        return { type: 'Literal', value: null, regex: { pattern: node.text.slice(1, end), flags: node.text.slice(end + 1) } };
      }
      if (ts.isParenthesizedExpression(node)) return expr(node.expression);
      if (ts.isArrayLiteralExpression(node)) return { type: 'ArrayExpression', elements: node.elements.map(value => ts.isOmittedExpression(value) ? null : expr(value)) };
      if (ts.isObjectLiteralExpression(node)) return { type: 'ObjectExpression', properties: node.properties.map(property => {
        if (ts.isSpreadAssignment(property)) return { type: 'SpreadElement', argument: expr(property.expression) };
        if (ts.isShorthandPropertyAssignment(property)) return { type: 'Property', key: id(property.name.text), value: id(property.name.text), computed: false, kind: 'init' };
        if (ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property)) return { type: 'Property', key: key(property.name),
          value: ts.isMethodDeclaration(property) ? fn(property) : expr(property.initializer),
          computed: ts.isComputedPropertyName(property.name), kind: 'init', method: ts.isMethodDeclaration(property) };
        return fail(property);
      }) };
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return { type: 'MemberExpression',
        object: expr(node.expression, inChain), property: ts.isPropertyAccessExpression(node) ? id(node.name.text) : expr(node.argumentExpression),
        computed: ts.isElementAccessExpression(node), optional: !!node.questionDotToken };
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) return { type: ts.isCallExpression(node) ? 'CallExpression' : 'NewExpression',
        callee: expr(node.expression, inChain), arguments: (node.arguments ?? []).map(value => expr(value)), optional: !!node.questionDotToken };
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return fn(node);
      if (ts.isSpreadElement(node)) return { type: 'SpreadElement', argument: expr(node.expression) };
      if (ts.isAwaitExpression(node)) return { type: 'AwaitExpression', argument: expr(node.expression) };
      if (ts.isConditionalExpression(node)) return { type: 'ConditionalExpression', test: expr(node.condition), consequent: expr(node.whenTrue), alternate: expr(node.whenFalse) };
      if (ts.isTemplateExpression(node)) return { type: 'TemplateLiteral', quasis: [node.head, ...node.templateSpans.map(span => span.literal)]
        .map(value => ({ type: 'TemplateElement', value: { cooked: value.text, raw: value.text } })), expressions: node.templateSpans.map(span => expr(span.expression)) };
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.getText(source);
        if (op === ',') return { type: 'SequenceExpression', expressions: [expr(node.left), expr(node.right)] };
        const assignment = node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        return { type: assignment ? 'AssignmentExpression' : ['&&', '||', '??'].includes(op) ? 'LogicalExpression' : 'BinaryExpression',
          operator: op, left: assignment ? pattern(node.left) : expr(node.left), right: expr(node.right) };
      }
      if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
        const op = ts.tokenToString(node.operator);
        return { type: op === '++' || op === '--' ? 'UpdateExpression' : 'UnaryExpression', operator: op, argument: expr(node.operand), prefix: ts.isPrefixUnaryExpression(node) };
      }
      if (ts.isTypeOfExpression(node) || ts.isVoidExpression(node) || ts.isDeleteExpression(node)) return { type: 'UnaryExpression',
        operator: ts.isTypeOfExpression(node) ? 'typeof' : ts.isVoidExpression(node) ? 'void' : 'delete', argument: expr(node.expression), prefix: true };
      return fail(node);
    }
    function variable(node) {
      return { type: 'VariableDeclaration', kind: node.flags & ts.NodeFlags.Const ? 'const' : node.flags & ts.NodeFlags.Let ? 'let' : 'var',
        declarations: node.declarations.map(value => ({ type: 'VariableDeclarator', id: pattern(value.name), init: value.initializer ? expr(value.initializer) : null })) };
    }
    function stmt(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isEmptyStatement(node)) return { type: 'EmptyStatement' };
      if (ts.isBlock(node)) return { type: 'BlockStatement', body: node.statements.map(stmt) };
      if (ts.isVariableStatement(node)) return variable(node.declarationList);
      if (ts.isExpressionStatement(node)) return { type: 'ExpressionStatement', expression: expr(node.expression) };
      if (ts.isReturnStatement(node)) return { type: 'ReturnStatement', argument: node.expression ? expr(node.expression) : null };
      if (ts.isThrowStatement(node)) return { type: 'ThrowStatement', argument: expr(node.expression) };
      if (ts.isIfStatement(node)) return { type: 'IfStatement', test: expr(node.expression), consequent: stmt(node.thenStatement), alternate: node.elseStatement ? stmt(node.elseStatement) : null };
      if (ts.isWhileStatement(node) || ts.isDoStatement(node)) return { type: ts.isWhileStatement(node) ? 'WhileStatement' : 'DoWhileStatement', test: expr(node.expression), body: stmt(node.statement) };
      if (ts.isForStatement(node)) return { type: 'ForStatement', init: node.initializer ? ts.isVariableDeclarationList(node.initializer) ? variable(node.initializer) : expr(node.initializer) : null,
        test: node.condition ? expr(node.condition) : null, update: node.incrementor ? expr(node.incrementor) : null, body: stmt(node.statement) };
      if (ts.isForOfStatement(node) || ts.isForInStatement(node)) return { type: ts.isForOfStatement(node) ? 'ForOfStatement' : 'ForInStatement',
        left: ts.isVariableDeclarationList(node.initializer) ? variable(node.initializer) : pattern(node.initializer), right: expr(node.expression), body: stmt(node.statement), await: !!node.awaitModifier };
      if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) return { type: ts.isBreakStatement(node) ? 'BreakStatement' : 'ContinueStatement', label: node.label ? id(node.label.text) : null };
      if (ts.isSwitchStatement(node)) return { type: 'SwitchStatement', discriminant: expr(node.expression), cases: node.caseBlock.clauses.map(clause => ({ type: 'SwitchCase',
        test: ts.isCaseClause(clause) ? expr(clause.expression) : null, consequent: clause.statements.map(stmt) })) };
      if (ts.isTryStatement(node)) return { type: 'TryStatement', block: stmt(node.tryBlock), handler: node.catchClause ? { type: 'CatchClause',
        param: node.catchClause.variableDeclaration ? pattern(node.catchClause.variableDeclaration.name) : null, body: stmt(node.catchClause.block) } : null,
        finalizer: node.finallyBlock ? stmt(node.finallyBlock) : null };
      if (ts.isFunctionDeclaration(node)) return { ...fn(node), type: 'FunctionDeclaration', id: id(node.name.text) };
      if (ts.isClassDeclaration(node)) return { type: 'ClassDeclaration', id: id(node.name.text), superClass: null, body: { type: 'ClassBody', body: node.members.map(member => {
        if (ts.isPropertyDeclaration(member)) return { type: 'PropertyDefinition', key: key(member.name), value: member.initializer ? expr(member.initializer) : null,
          computed: ts.isComputedPropertyName(member.name), static: modifiers(member, ts.SyntaxKind.StaticKeyword) };
        if (ts.isConstructorDeclaration(member) || ts.isMethodDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member)) return { type: 'MethodDefinition',
          key: ts.isConstructorDeclaration(member) ? id('constructor') : key(member.name), value: fn(member),
          kind: ts.isConstructorDeclaration(member) ? 'constructor' : ts.isGetAccessor(member) ? 'get' : ts.isSetAccessor(member) ? 'set' : 'method',
          computed: !!member.name && ts.isComputedPropertyName(member.name), static: modifiers(member, ts.SyntaxKind.StaticKeyword) };
        return fail(member);
      }) } };
      return fail(node);
    }
    for (const node of source.statements) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) continue;
      if (node.name) {
        if (declarations.has(node.name.text)) throw new Error('Duplicate rule export: ' + node.name.text);
        declarations.add(node.name.text);
      }
      body.push(stmt(node));
    }
  }
  return { format: 'gc-rule-ir-v1', body };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sourceDirectory, destination] = process.argv.slice(2);
  if (!sourceDirectory || !destination) throw new Error('Usage: node scripts/content/compile-rules.mjs <authoring-directory> <output.json>');
  const names = ['Player', 'DistanceCalc', 'SkillManager', 'GameFlowController', 'CardEffectManager', 'DamageSystem', 'EquipEffectManager', 'AIDriver'];
  const files = await Promise.all(names.map(async name => ({ name: name + '.ts', text: await readFile(resolve(sourceDirectory, name + '.ts'), 'utf8') })));
  const program = compileRules(files);
  await mkdir(dirname(resolve(destination)), { recursive: true });
  await writeFile(destination, JSON.stringify(program));
  console.log(`Compiled ${names.length} authoring modules into ${basename(destination)} (${JSON.stringify(program).length} characters).`);
}
