import ts from 'typescript';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Explicit migration utility: emits only type declarations and generic database calls.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (!process.argv[2]) throw new Error('Usage: node scripts/content/create-adapters.mjs <explicit-authoring-directory>');
const sourceDirectory = resolve(process.argv[2]);
const paths = ['src/core/Player.ts', 'src/core/DistanceCalc.ts', 'src/core/skills/SkillManager.ts',
  'src/core/GameFlowController.ts', 'src/core/CardEffectManager.ts', 'src/core/DamageSystem.ts',
  'src/core/EquipEffectManager.ts', 'src/ai/AIDriver.ts'];
for (const path of paths) {
  const name = path.split('/').at(-1);
  const text = await readFile(resolve(sourceDirectory, name), 'utf8');
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  let runtimePath = relative(dirname(resolve(root, path)), resolve(root, 'src/core/rules/RuleRuntime')).replaceAll('\\', '/');
  if (!runtimePath.startsWith('.')) runtimePath = './' + runtimePath;
  const lines = ['// Database rule adapter. This file contains types and dispatch only; gameplay lives in SQL.',
    `import { databaseClass, callDatabaseRule } from '${runtimePath}';`];
  const type = node => node?.getText(source) ?? 'any';
  const parameters = values => values.map(param => `${param.dotDotDotToken ? '...' : ''}${param.name.getText(source)}${param.questionToken || param.initializer ? '?' : ''}: ${type(param.type)}`).join(', ');
  const args = values => values.map(param => param.dotDotDotToken ? '...' + param.name.getText(source) : param.name.getText(source)).join(', ');
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node)) {
      if (node.importClause) lines.push(node.getText(source).replace(/^import\s+(?:type\s+)?/, 'import type ').replace(/([{,]\s*)type\s+/g, '$1'));
    } else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) lines.push(node.getText(source));
    else if (ts.isFunctionDeclaration(node)) {
      lines.push(`export function ${node.name.text}(${parameters(node.parameters)}): ${type(node.type)} { return callDatabaseRule<${type(node.type)}>('${node.name.text}', [${args(node.parameters)}]); }`);
    } else if (ts.isClassDeclaration(node)) {
      const className = node.name.text;
      lines.push(`export interface ${className} {`);
      for (const member of node.members) {
        if (member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)) continue;
        if (ts.isConstructorDeclaration(member)) {
          for (const param of member.parameters) if (param.modifiers?.length) lines.push(`  ${param.name.getText(source)}: ${type(param.type)};`);
        } else if (ts.isPropertyDeclaration(member)) lines.push(`  ${member.name.getText(source)}${member.questionToken ? '?' : ''}: ${type(member.type)};`);
        else if (ts.isMethodDeclaration(member)) lines.push(`  ${member.name.getText(source)}(${parameters(member.parameters)}): ${type(member.type)};`);
        else if (ts.isGetAccessor(member)) lines.push(`  readonly ${member.name.getText(source)}: ${type(member.type)};`);
      }
      lines.push('}');
      const constructor = node.members.find(ts.isConstructorDeclaration);
      let signature = parameters(constructor?.parameters ?? []);
      if (className === 'AIDriver') signature += `, catalog?: import('../data/heroes').ContentCatalog`;
      lines.push(`export const ${className} = databaseClass<{ new(${signature}): ${className} }>('${className}');`);
    }
  }
  await writeFile(resolve(root, path), lines.join('\n') + '\n');
  console.log(`Created ${path}`);
}
