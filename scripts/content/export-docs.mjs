import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const file = option('--file');
const endpoint = option('--url', 'http://127.0.0.1:8080/api/content/catalog');
const destination = resolve(option('--output', 'docs/技能手册.md'));
const catalog = file ? JSON.parse(await readFile(resolve(file), 'utf8')) : await fetch(endpoint).then(response => {
  if (!response.ok) throw new Error(`Content API returned HTTP ${response.status}`);
  return response.json();
});
if (catalog.schemaVersion !== 3 || !Array.isArray(catalog.heroes) || !catalog.rules) throw new Error('Expected a schema 3 database catalog.');
const clean = value => String(value ?? '').replaceAll('\r', '').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const labels = { active: '主动', passive: '被动', trigger: '触发', limited: '限定' };
const lines = ['# 角色技能手册', '',
  `本文由内容目录自动生成，共 ${catalog.heroes.length} 位角色、${catalog.heroes.reduce((count, hero) => count + hero.skills.length, 0)} 个基础技能。`, '',
  `来源：${file ? '显式导入包（运行时不读取此文件）' : 'Java 数据库已发布目录'}。${catalog.version ? `版本：\`${catalog.version}\`。` : '导入包尚未标注数据库发布版本。'}`, '',
  '本文件供人阅读，网页和游戏服务不会解析它。技能的条件、次数、数值、目标和结算流程由数据库中的规则程序执行；基础说明与实际程序有差异时，应同时修正规则和说明并发布新版本。', '',
  '重新生成：`npm run content:docs` 从正在运行的数据库接口导出；`npm run content:docs -- --file 路径` 读取明确指定的离线导入包。', ''];
for (const hero of catalog.heroes) {
  lines.push(`## ${clean(hero.name)} · ${hero.id}`, '', `${clean(hero.title)}｜${clean(hero.region)}｜${clean(hero.element)}｜体力上限 ${hero.maxHp}${hero.isGod ? '｜神将' : ''}`, '');
  for (const skill of hero.skills) {
    lines.push(`### ${clean(skill.name)}（${labels[skill.type] ?? skill.type}）`, '', clean(skill.desc), '',
      `技能 ID：\`${skill.id}\`；规则标识：\`${skill.handlerKey}\`。`, '');
    if (skill.aliases.length) lines.push(`派生动作：${skill.aliases.map(alias => `\`${alias}\``).join('、')}。`, '');
    if (Object.keys(skill.parameters).length) lines.push(`参数：${Object.entries(skill.parameters).map(([key, value]) => `\`${key} = ${value}\``).join('；')}。`, '');
  }
}
await mkdir(dirname(destination), { recursive: true });
await writeFile(destination, lines.join('\n'));
console.log(`Wrote ${destination}`);
