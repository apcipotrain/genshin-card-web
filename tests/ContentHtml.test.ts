import test from 'node:test';
import assert from 'node:assert/strict';
import { HomePage } from '../src/ui/HomePage';
import { getContentCatalog, installContentCatalog } from '../src/data/heroes';

test('published catalog text is escaped in compendium cards and skill details', () => {
  const original = getContentCatalog();
  const input = structuredClone(original);
  input.version = 'c'.repeat(64);
  const hero = input.heroes[0];
  hero.title = '<img src=x onerror="bad()">';
  hero.role = '"><svg onload=bad()>';
  hero.skills![0].desc = '<script>bad()</script>';
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let detailHtml = '';
  try {
    installContentCatalog(input);
    const page = new HomePage();
    const cards = page.renderCompendiumContent();
    assert.ok(cards.includes('&lt;img src=x onerror=&quot;bad()&quot;&gt;'));
    assert.ok(!cards.includes(hero.title));
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      createElement: () => ({ innerHTML: '', addEventListener() {},
        querySelector: () => ({ addEventListener() {} }) }),
      body: { appendChild: (node: { innerHTML: string }) => { detailHtml = node.innerHTML; } },
    } });
    (page as any).showCompendiumHeroDetail(hero.id);
    assert.ok(detailHtml.includes('&lt;script&gt;bad()&lt;/script&gt;'));
    assert.ok(detailHtml.includes('&quot;&gt;&lt;svg onload=bad()&gt;'));
    assert.ok(!detailHtml.includes(hero.title));
    assert.ok(!detailHtml.includes(hero.role));
    assert.ok(!detailHtml.includes(hero.skills![0].desc));
  } finally {
    installContentCatalog(original);
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
