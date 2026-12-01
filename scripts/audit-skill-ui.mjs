// Headless acceptance against the isolated production-component fixture. Never attaches to a user browser.
import { createServer } from 'vite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const runtime = process.env.PLAYWRIGHT_CORE_PATH;
if (!runtime) throw Error('Set PLAYWRIGHT_CORE_PATH to the installed playwright-core entry point.');
const { chromium } = await import(pathToFileURL(resolve(runtime)).href);
const executablePath = process.env.AUDIT_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
if (!existsSync(executablePath)) throw Error('Set AUDIT_BROWSER_PATH to a Chromium-based browser executable.');
const server = await createServer({ server: { host: '127.0.0.1', port: 0, open: false }, clearScreen: false });
let browser;
const results = [], errors = [];
const directory = resolve('.cache/ui-review/skill-buttons'); mkdirSync(directory, { recursive: true });
try {
  await server.listen();
  const port = server.httpServer.address().port;
  browser = await chromium.launch({ headless: true, executablePath });
  for (const width of [1920, 1280, 768]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push({ width, error: error.message }));
    await page.goto(`http://127.0.0.1:${port}/tests/ui/battle.html`);
    await page.locator('#fixture-result').filter({ hasText: '场景已就绪' }).waitFor();
    async function open(label) {
      const trigger = page.getByRole('button', { name: label, exact: true });
      if (!await trigger.isVisible()) await page.getByRole('button', { name: '展开测试工具', exact: true }).click();
      await trigger.click();
    }
    for (const [label, index, expected] of [['审计·花色', 2, '2'], ['审计·技能', 1, '1'], ['审计·说服', 1, '2'], ['审计·坐骑', 0, '0']]) {
      await open(label);
      const panel = page.locator('.skill-choice-modal');
      if (!await panel.getByRole('button', { name: '确认选择', exact: true }).isDisabled()) throw Error('Confirmation enabled before selection');
      await panel.locator('.modal-btn').nth(index).click();
      const box = await panel.boundingBox();
      if (!box || box.x < 0 || box.x + box.width > width + 1) throw Error(`Dialog clipped at width ${width}`);
      await panel.getByRole('button', { name: '确认选择', exact: true }).click();
      await page.locator('#fixture-result').filter({ hasText: `选择结果：${expected}` }).waitFor({ state: 'attached' });
      await open(label); await page.locator('.skill-choice-modal').getByRole('button', { name: '取消', exact: true }).click();
      await page.locator('#fixture-result').filter({ hasText: `选择结果：${label === '审计·说服' ? 0 : -1}` }).waitFor({ state: 'attached' });
      results.push({ width, label, confirm: true, cancel: true });
    }
    await open('审计·多选');
    const panel = page.locator('.skill-choice-modal');
    await panel.locator('.modal-btn').nth(0).click(); await panel.locator('.modal-btn').nth(2).click();
    await panel.locator('.modal-btn').nth(0).click(); await panel.locator('.modal-btn').nth(1).click();
    await page.screenshot({ path: resolve(directory, `multi-${width}.png`) });
    await panel.getByRole('button', { name: '确认交出 2 张', exact: true }).click();
    await page.locator('#fixture-result').filter({ hasText: '选择结果：[2,1]' }).waitFor({ state: 'attached' });
    await open('审计·多选'); await page.locator('.skill-choice-modal').getByRole('button', { name: '取消', exact: true }).click();
    await page.locator('#fixture-result').filter({ hasText: '选择结果：[]' }).waitFor({ state: 'attached' });
    results.push({ width, label: '审计·多选', selectDeselect: true, confirm: true, cancel: true });
    await open('审计·花色');
    await page.locator('.skill-choice-modal').waitFor({ state: 'detached', timeout: 20000 });
    await page.locator('#fixture-result').filter({ hasText: '选择结果：-1' }).waitFor({ state: 'attached' });
    results.push({ width, timeout: true });
    await context.close();
  }
  if (errors.length) throw Error(JSON.stringify(errors));
  console.log(JSON.stringify({ passed: results.length, results, pageErrors: errors }, null, 2));
} finally {
  writeFileSync(resolve(directory, 'report.json'), JSON.stringify({ results, pageErrors: errors }, null, 2));
  await browser?.close(); await server.close();
}
