import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile, unlink, access } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { io } from 'socket.io-client';
import { getRuleVM } from '../src/core/rules/RuleRuntime.ts';

// Start disposable live services, never connect this test to the player's account database.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = resolve(root, '.cache/content-smoke', randomUUID());
await mkdir(directory, { recursive: true });
const artifact = resolve(root, 'java-backend/target/genshin-card-backend.jar');
try { await access(artifact); } catch { throw new Error('Run npm run backend:package before this smoke test.'); }
const runtimeJar = resolve(directory, 'backend.jar');
await copyFile(artifact, runtimeJar);
async function freePort() {
  const server = createServer();
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  await new Promise(done => server.close(done));
  return port;
}
const apiPort = await freePort();
const gamePort = await freePort();
const webPort = await freePort();
const api = `http://127.0.0.1:${apiPort}`;
const game = `http://127.0.0.1:${gamePort}`;
const serviceKey = randomUUID() + randomUUID();
const env = { ...process.env, JAVA_BACKEND_PORT: String(apiPort), JAVA_BACKEND_HOST: '127.0.0.1', PORT: String(gamePort),
  ACCOUNT_API_URL: api, GAME_SERVER_URL: game, GAME_SERVICE_KEY: serviceKey, LEGACY_ACCOUNTS_FILE: '',
  ACCOUNT_DB_URL: `jdbc:h2:file:${resolve(directory, 'accounts').replaceAll('\\', '/')};DB_CLOSE_ON_EXIT=FALSE`,
  ACCOUNT_DB_USER: 'sa', ACCOUNT_DB_PASSWORD: '', ACCOUNT_CACHE_ENABLED: 'false', CONTENT_CACHE_ENABLED: 'false',
  SETTLEMENT_JOURNAL: resolve(directory, 'settlements.json'), PVE_SETTLEMENT_JOURNAL: resolve(directory, 'pve-settlements.json') };
const children = [];
const sockets = [];
function start(name, command, args, cwd = root) {
  const output = createWriteStream(resolve(directory, `${name}.log`), { flags: 'a' });
  const child = spawn(command, args, { cwd, env, windowsHide: true });
  const state = { child, closed: false, error: null, output };
  state.exited = new Promise(done => {
    child.once('error', error => { state.error = error; });
    child.once('close', () => { state.closed = true; output.end(); done(); });
  });
  child.stdout.pipe(output, { end: false });
  child.stderr.pipe(output, { end: false });
  children.push(state);
  return state;
}
async function stop(state) {
  if (!state || state.closed) return;
  state.child.kill();
  await Promise.race([state.exited, delay(5000)]);
  if (!state.closed) { state.child.kill('SIGKILL'); await state.exited; }
}
async function ready(url, state) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (state.closed || state.error) throw new Error(`Service exited before readiness; see ${directory}`);
    try { const response = await fetch(url, { signal: AbortSignal.timeout(1500) }); if (response.ok) return; } catch {}
    await delay(250);
  }
  throw new Error(`Service did not become ready: ${url}; see ${directory}`);
}
async function request(path, method = 'GET', body, key, token) {
  const response = await fetch(api + path, { method, headers: { 'Content-Type': 'application/json',
    ...(key ? { 'X-Game-Service-Key': key } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000) });
  return { status: response.status, data: await response.json() };
}
function wait(socket, event, predicate = () => true) {
  return new Promise((done, fail) => {
    const cleanup = () => { clearTimeout(timer); socket.off(event, receive); socket.off('error_msg', error); };
    const receive = data => { if (predicate(data)) { cleanup(); done(data); } };
    const error = data => { cleanup(); fail(new Error(`${event}: ${data?.reason || 'server error'}`)); };
    const timer = setTimeout(() => { cleanup(); fail(new Error(`Timed out waiting for ${event}; see ${directory}`)); }, 12000);
    socket.on(event, receive); socket.on('error_msg', error);
  });
}
async function prepareRoom() {
  const registration = await request('/api/auth/signup', 'POST', { name: `c${randomUUID().replaceAll('-', '').slice(0, 10)}`, password: 'content-smoke-password' });
  assert.equal(registration.status, 200);
  const socket = io(game, { transports: ['websocket'], autoConnect: false, reconnection: false });
  sockets.push(socket);
  const connected = wait(socket, 'connect'); socket.connect(); await connected;
  const authenticated = wait(socket, 'logged_in'); socket.emit('auth_token', { token: registration.data.token }); await authenticated;
  const created = wait(socket, 'room_created'); socket.emit('create_room', { roomName: 'ContentSmoke', password: null }); await created;
  const filled = wait(socket, 'room_update', data => data.room.aiFill === 7); socket.emit('set_ai_fill', { count: 7 }); await filled;
  const prepared = wait(socket, 'room_update', data => data.room.slots.some(slot => slot.ready)); socket.emit('toggle_ready', { ready: true }); await prepared;
  const selection = wait(socket, 'hero_select_start'); socket.emit('start_hero_select');
  return { socket, selection: await selection, token: registration.data.token, accountId: registration.data.account.id };
}
async function startMatch(room, expected) {
  assert.equal(room.selection.contentVersion, expected.version);
  assert.deepEqual(room.selection.contentCatalog, expected);
  const started = wait(room.socket, 'game_start');
  room.socket.on('prompt', data => {
    const result = data.type === 'playCard' ? -1 : data.type === 'discard' ? 0 : null;
    room.socket.emit('prompt_response', { requestId: data.requestId, result });
  });
  room.socket.emit(room.selection.isMonarch ? 'select_monarch_hero' : 'select_hero', { heroId: room.selection.candidates[0] });
  const state = await started;
  assert.equal(state.contentVersion, expected.version);
  assert.deepEqual(state.contentCatalog, expected);
  assert.equal(state.players.length, 8);
  assert.ok(state.players.every(player => expected.heroes.some(hero => hero.id === player.heroId)));
  return state;
}
let java;
try {
  const importer = start('content-import', 'java', ['-jar', runtimeJar, '--spring.main.web-application-type=none',
    `--app.content-import-file=${resolve(root, 'content/bootstrap/catalog.json')}`, '--app.legacy-accounts='], resolve(root, 'java-backend'));
  await importer.exited;
  assert.equal(importer.child.exitCode, 0, `Explicit content import failed; see ${directory}`);
  java = start('java', 'java', ['-jar', runtimeJar], resolve(root, 'java-backend'));
  await ready(api + '/api/health', java);
  const initial = (await request('/api/content/catalog')).data;
  assert.equal(initial.schemaVersion, 3);
  assert.equal(initial.rules.program.format, 'gc-rule-ir-v1');
  assert.equal(initial.heroes.length, 52);
  assert.equal(initial.heroes.reduce((count, hero) => count + hero.skills.length, 0), 118);
  assert.equal(initial.chapters.length, 9);
  assert.equal(initial.chapters.flatMap(chapter => chapter.levels).length, 35);
  assert.match(initial.version, /^[a-f0-9]{64}$/);
  const node = start('game', process.execPath, ['--import', 'tsx', 'server/index.ts']);
  await ready(game + '/api/health', node);
  const firstRoom = await prepareRoom(); // Pin the original version before publishing.
  assert.equal((await request('/api/account/pve-stars', 'PUT', { stars: { 1: 3 } }, undefined, firstRoom.token)).status, 403);
  assert.equal((await firstRoom.socket.timeout(8000).emitWithAck('save_pve_stars', { stars: { 1: 3 } })).success, false);
  assert.equal((await firstRoom.socket.timeout(8000).emitWithAck('add_exp', { totalExp: 20 })).success, false);
  const unchanged = (await request('/api/account', 'GET', undefined, undefined, firstRoom.token)).data.account;
  assert.equal(unchanged.exp, 0); assert.deepEqual(unchanged.pveStars, {});
  const initialLevel = initial.chapters.flatMap(chapter => chapter.levels).find(level => level.id === 1);
  assert.ok(initialLevel, 'The fixture catalog must contain official level 1');
  const pvePath = `/internal/accounts/${encodeURIComponent(firstRoom.accountId)}/pve-result`;
  const pveReward = { amount: 0, operationId: `content-pve-${randomUUID()}`, levelId: initialLevel.id, contentVersion: initial.version, stars: 3 };
  assert.equal((await request(pvePath, 'POST', pveReward, undefined, firstRoom.token)).status, 403);
  const settled = await request(pvePath, 'POST', pveReward, serviceKey);
  assert.equal(settled.status, 200); assert.equal(settled.data.pveStars['1'], 3);
  assert.deepEqual((await request(pvePath, 'POST', pveReward, serviceKey)).data, settled.data);
  const draft = { schemaVersion: 3, heroes: structuredClone(initial.heroes), chapters: structuredClone(initial.chapters), rules: structuredClone(initial.rules) };
  draft.heroes[0].title = '数据库发布验收';
  draft.heroes[0].skills[0].desc += '（数据库发布验收）';
  const handLimit = draft.rules.program.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'getHandLimit');
  const modifyRule = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Literal' && node.value === 8) node.value = 10;
    Object.values(node).forEach(value => Array.isArray(value) ? value.forEach(modifyRule) : modifyRule(value));
  };
  modifyRule(handLimit);
  const firstLevel = draft.chapters[0].levels.find(level => level.id === 1);
  firstLevel.name = '数据库关卡发布验收';
  firstLevel.description = '验证敌方阵容、禁选、行动顺序与新增关卡通过同一版本发布。';
  firstLevel.allyCount = 3;
  firstLevel.enemyCount = 2;
  firstLevel.enemyHeroes = ['kaeya', 'diluc'];
  firstLevel.bannedHeroes = ['kaeya', 'diluc'];
  firstLevel.turnOrder = ['main', 'ally1', 'ally2', 'kaeya', 'diluc'];
  draft.chapters[0].levels.push({ ...structuredClone(firstLevel), id: 36, name: '新增关卡验收' });
  assert.equal((await request('/internal/content/catalog', 'POST', draft)).status, 403);
  const published = await request('/internal/content/catalog', 'POST', draft, serviceKey);
  assert.equal(published.status, 200);
  assert.notEqual(published.data.version, initial.version);
  assert.equal((await request(pvePath, 'POST', { ...pveReward, operationId: `content-pve-${randomUUID()}`, stars: 1 }, serviceKey)).status, 200,
    'A completed PVE match must settle against its pinned historical catalog after a new publication');
  const rulePlayer = { heroId: 'venti', hp: 5, maxHp: 5 };
  assert.equal(getRuleVM(initial).get('getHandLimit')(rulePlayer), 3);
  assert.equal(getRuleVM(published.data).get('getHandLimit')(rulePlayer), 5);
  assert.equal(published.data.chapters.flatMap(chapter => chapter.levels).length, 36);
  assert.deepEqual(published.data.chapters, draft.chapters);
  assert.equal((await request('/api/account', 'GET', undefined, undefined, firstRoom.token)).data.account.pveStars['1'], 3);
  assert.deepEqual((await request('/api/content/catalog/' + initial.version)).data, initial);
  await startMatch(firstRoom, initial);
  const secondRoom = await prepareRoom();
  await startMatch(secondRoom, published.data);
  assert.deepEqual((await request('/api/content/catalog')).data, published.data);
  for (const socket of sockets) socket.disconnect();
  await stop(java);
  java = start('java-restart', 'java', ['-jar', runtimeJar], resolve(root, 'java-backend'));
  await ready(api + '/api/health', java);
  assert.deepEqual((await request('/api/content/catalog')).data, published.data);
  assert.deepEqual((await request('/api/content/catalog/' + initial.version)).data, initial);
  assert.equal((await request('/api/account', 'GET', undefined, undefined, firstRoom.token)).data.account.pveStars['1'], 3);
  const report = { status: 'passed', heroes: 52, skills: 118, chapters: 9, originalLevels: 35, publishedLevels: 36,
    preservedStars: { '1': 3 }, originalVersion: initial.version, publishedVersion: published.data.version,
    checks: ['published SQL catalog', 'publish authentication', 'immutable old version', 'selection pins old version',
      'new room uses new version', 'real eight-seat Socket.IO starts', 'level configuration and new level published',
      'database executable IR changes real hand limit', 'normal startup uses SQL after explicit import',
      'public and Socket reward writes rejected', 'trusted PVE settlement is idempotent and accepts pinned historical version',
      'restart preserves published data', 'existing account stars preserved after publish and restart'], api, game, directory };
  await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (process.argv.includes('--serve')) {
    const vite = start('web', process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort']);
    const web = `http://127.0.0.1:${webPort}`;
    await ready(web, vite);
    await writeFile(resolve(root, '.cache/content-live.json'), JSON.stringify({ ...report, web, stopFile: resolve(directory, 'stop') }, null, 2));
    console.log(`Browser verification ready: ${web}. Create ${resolve(directory, 'stop')} to stop only these test services.`);
    for (;;) { try { await access(resolve(directory, 'stop')); break; } catch {} await delay(500); }
  }
} finally {
  for (const socket of sockets) socket.disconnect();
  for (const child of [...children].reverse()) await stop(child);
  await unlink(runtimeJar).catch(() => {});
}
