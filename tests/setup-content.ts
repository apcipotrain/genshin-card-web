// Explicit seed fixture for offline rule tests. Production entry points always load the database API.
import { readFileSync } from 'node:fs';
import { installContentCatalog } from '../src/data/heroes';
const seed = JSON.parse(readFileSync(new URL('../content/bootstrap/catalog.json', import.meta.url), 'utf8'));
installContentCatalog({ ...seed, version: 'test-seed-v1' });
