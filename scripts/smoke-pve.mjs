import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, writeFile, unlink, access } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { io } from 'socket.io-client';

// Real HTTP/Socket.IO services with an isolated H2 database and passive AI pacing fixture.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = resolve(root, '.cache/pve-smoke', randomUUID());
await mkdir(directory, { recursive: true });
const artifact = resolve(root, 'java-backend/target/genshin-card-backend.jar');
await access(artifact);
const jar = resolve(directory, 'backend.jar');
await copyFile(artifact, jar);
async function freePort() {
  const probe = createServer();
  await new Promise(done => probe.listen(0, '127.0.0.1', done));
  const port = probe.address().port;
  await new Promise(done => probe.close(done));
  return port;
}
const apiPort = await freePort(), gamePort = await freePort();
const api = `http://127.0.0.1:${apiPort}`, game = `http://127.0.0.1:${gamePort}`;
const env = { ...process.env, JAVA_BACKEND_PORT: String(apiPort), JAVA_BACKEND_HOST: '127.0.0.1', PORT: String(gamePort),
  ACCOUNT_API_URL: api, GAME_SERVICE_KEY: randomUUID() + randomUUID(), LEGACY_ACCOUNTS_FILE: '',
  ACCOUNT_DB_URL: `jdbc:h2:file:${resolve(directory, 'accounts').replaceAll('\\', '/')};DB_CLOSE_ON_EXIT=FALSE`,
  ACCOUNT_DB_USER: 'sa', ACCOUNT_DB_PASSWORD: '', ACCOUNT_CACHE_ENABLED: 'false', CONTENT_CACHE_ENABLED: 'false',
  SETTLEMENT_JOURNAL: resolve(directory, 'pvp-settlements.json'), PVE_SETTLEMENT_JOURNAL: resolve(directory, 'pve-settlements.json') };
const children = [], sockets = [];
function start(name, command, args, cwd = root) {
  const output = createWriteStream(resolve(directory, name + '.log'));
  const child = spawn(command, args, { cwd, env, windowsHide: true });
  const state = { child, closed: false, error: null };
  state.exited = new Promise(done => {
    child.once('error', error => { state.error = error; });
    child.once('close', () => { state.closed = true; output.end(); done(); });
  });
  child.stdout.pipe(output, { end: false }); child.stderr.pipe(output, { end: false });
  children.push(state); return state;
}
async function stop(state) {
  if (state.closed) return;
  state.child.kill(); await Promise.race([state.exited, delay(5000)]);
  if (!state.closed) { state.child.kill('SIGKILL'); await state.exited; }
}
async function ready(url, state) {
  for (let i = 0; i < 100; i++) {
    if (state.closed || state.error) throw Error('Service exited; see ' + directory);
    try { if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return; } catch {}
    await delay(200);
  }
  throw Error('Service was not ready; see ' + directory);
}
function wait(socket, event, predicate = () => true, timeoutMs = 20000) {
  return new Promise((done, fail) => {
    const cleanup = () => { clearTimeout(timer); socket.off(event, receive); socket.off('error_msg', error); };
    const receive = data => { if (predicate(data)) { cleanup(); done(data); } };
    const error = data => { cleanup(); fail(Error(event + ': ' + data?.reason)); };
    const timer = setTimeout(() => { cleanup(); fail(Error('Timed out on ' + event + '; see ' + directory)); }, timeoutMs);
    socket.on(event, receive); socket.on('error_msg', error);
  });
}
async function connect() {
  const socket = io(game, { transports: ['websocket'], autoConnect: false, reconnection: false });
  sockets.push(socket);
  const connected = wait(socket, 'connect'); socket.connect(); await connected;
  return socket;
}

function ack(socket, event, data) { return socket.timeout(10000).emitWithAck(event, data); }
const checks = [];
try {
  const importer = start('import', 'java', ['-jar', jar, '--spring.main.web-application-type=none',
    `--app.content-import-file=${resolve(root, 'content/bootstrap/catalog.json')}`, '--app.legacy-accounts='], resolve(root, 'java-backend'));
  await importer.exited; assert.equal(importer.child.exitCode, 0);
  const java = start('java', 'java', ['-jar', jar], resolve(root, 'java-backend')); await ready(api + '/api/health', java);
  // Test-only deterministic hand/HP and passive AI. The production protocol, rule VM, damage,
  // winner computation, trusted Java transaction and persistent queue are exercised unchanged.
  const fixture = resolve(directory, 'server-fixture.mjs');
  await writeFile(fixture, `import { GameHost } from ${JSON.stringify(pathToFileURL(resolve(root, 'server/GameHost.ts')).href)};
import { DelayedAIDriver } from ${JSON.stringify(pathToFileURL(resolve(root, 'src/ai/DelayedAIDriver.ts')).href)};
DelayedAIDriver.prototype.delay = async () => {};
DelayedAIDriver.prototype.promptPlayCard = async () => -1;
DelayedAIDriver.prototype.promptYesNo = async () => false;
DelayedAIDriver.prototype.promptResponse = async () => null;
const originalInit = GameHost.prototype.initGame;
GameHost.prototype.initGame = async function (...args) {
  await originalInit.apply(this, args);
  if (this.mode !== 'pve') return;
  const flow = this.flowController;
  flow.turnDelayMs = 0; flow.skillManager = null;
  this.damageSystem.skillManager = null; this.cardEffectManager.skillManager = null;
  const draw = flow.initialDraw.bind(flow);
  flow.initialDraw = () => {
    draw();
    const slashIndex = this.deck.drawPile.findIndex(card => card.name === '杀');
    this.players[0].handCards = [this.deck.drawPile.splice(slashIndex, 1)[0]];
    for (const player of this.players) if (player.faction === 'Enemy') { player.hp = 1; player.handCards = []; }
  };
};
`);
  const node = start('game', process.execPath, ['--import', 'tsx', '--import', pathToFileURL(fixture).href, 'server/index.ts']); await ready(game + '/api/health', node);
  const registration = await fetch(api + '/api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'p' + randomUUID().replaceAll('-', '').slice(0, 10), password: 'pve-smoke-password' }) }).then(r => r.json());
  assert.ok(registration.token);
  const { token, account } = registration;
  const first = await connect(); const authenticated = wait(first, 'logged_in'); first.emit('auth_token', { token }); await authenticated;
  assert.equal((await ack(first, 'add_exp', { totalExp: 100000 })).success, false);
  assert.equal((await ack(first, 'save_pve_stars', { stars: { 1: 3 } })).success, false);
  const denied = await fetch(api + '/api/account/pve-stars', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ stars: { 1: 3 } }) });
  assert.equal(denied.status, 403);
  checks.push('browser-authored experience and stars are rejected over Socket.IO and HTTP');
  const lateSelections = [];
  const captureLate = data => lateSelections.push(data);
  first.on('pve_hero_select', captureLate);
  const cancelledPreparation = ack(first, 'pve_prepare', { levelId: 1 });
  assert.equal((await ack(first, 'pve_leave', {})).success, true);
  assert.equal((await cancelledPreparation).success, false);
  assert.deepEqual(lateSelections, [], 'leaving during authentication cannot reopen selection');
  first.off('pve_hero_select', captureLate);
  checks.push('leaving before asynchronous authentication completes cancels the pending PVE preparation');
  let current = wait(first, 'pve_hero_select');
  assert.equal((await ack(first, 'pve_prepare', { levelId: 1, aiDelayMs: 300 })).success, true);
  let selection = await current;
  assert.equal((await ack(first, 'pve_pick', { matchId: selection.matchId, heroId: 'not-offered', pickIndex: 0 })).success, false);
  const roomError = new Promise(done => first.once('error_msg', done));
  first.emit('create_room', { roomName: 'forbidden concurrent mode', password: null });
  assert.match((await roomError).reason, /退出PVE/);
  checks.push('PVE candidate ownership and PVE/PVP mutual exclusion are enforced');
  while (selection.pickIndex < selection.allyCount - 1) {
    current = wait(first, 'pve_hero_select');
    assert.equal((await ack(first, 'pve_pick', { matchId: selection.matchId, heroId: selection.candidates[0], pickIndex: selection.pickIndex })).success, true);
    const previous = selection; selection = await current;
    assert.equal((await ack(first, 'pve_pick', { matchId: previous.matchId, heroId: selection.candidates[0], pickIndex: previous.pickIndex })).success, false);
  }
  const started = wait(first, 'game_start'), prompted = wait(first, 'prompt', data => data.type === 'playCard');
  assert.equal((await ack(first, 'pve_pick', { matchId: selection.matchId, heroId: selection.candidates[0], pickIndex: selection.pickIndex })).success, true);
  const initial = await started, pending = await prompted;
  assert.equal(initial.mode, 'pve'); assert.equal(initial.yourPlayerId, 0);
  assert.equal(initial.pve.levelId, 1); assert.equal(initial.roomId, selection.matchId);
  assert.equal(initial.players.length, initial.pve.level.allyCount + initial.pve.level.enemyCount);
  first.disconnect(); await delay(150);
  const second = await connect(), resumed = wait(second, 'game_resume'); second.emit('auth_token', { token });
  const snapshot = await resumed;
  assert.equal(snapshot.mode, 'pve'); assert.equal(snapshot.contentVersion, initial.contentVersion); assert.equal(snapshot.roomId, initial.roomId);
  const refreshed = wait(second, 'game_resume_state'), replayed = wait(second, 'prompt');
  second.emit('resume_game_ready', { roomId: snapshot.roomId, resumeId: snapshot.resumeId });
  await refreshed; const replay = await replayed;
  assert.equal(replay.requestId, pending.requestId); assert.equal(replay.deadline, pending.deadline);
  checks.push('authoritative PVE starts and reconnects with its pinned catalog, seat, decision and deadline');
  const finished = wait(second, 'game_over', data => data.mode === 'pve', 20000);
  function answer(prompt) {
    let result = null;
    if (prompt.type === 'playCard') result = 0;
    else if (prompt.type === 'target') result = prompt.data.validTargets.at(-1);
    else if (prompt.type === 'yesNo' || prompt.type === 'nullification') result = false;
    else if (prompt.type === 'discard') result = [];
    second.emit('prompt_response', { requestId: prompt.requestId, result });
  }
  second.on('prompt', answer); answer(replay);
  const result = await finished;
  assert.equal(result.winner, '友方阵营'); assert.equal(result.stars, 3); assert.equal(result.settlementPending, false);
  const persisted = await fetch(api + '/api/account', { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
  assert.equal(persisted.account.exp, 20); assert.equal(persisted.account.pveStars[1], 3);
  assert.equal(result.expByPlayerId[0].totalExp, 20);
  const duplicate = await fetch(api + `/internal/accounts/${account.id}/pve-result`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Game-Service-Key': env.GAME_SERVICE_KEY },
    body: JSON.stringify({ operationId: initial.roomId, contentVersion: initial.contentVersion, levelId: 1, stars: 3, amount: 20 }) }).then(r => r.json());
  assert.equal(duplicate.totalExp, 20);
  checks.push('a real server kill ends PVE, atomically persists 20 XP and 3 stars, and duplicate settlement is idempotent');
  const report = { status: 'passed', checks, realServices: ['Java/H2', 'Node.js', 'Socket.IO', 'database rule VM'], deterministicBattleFixture: true, directory };
  await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} finally {
  for (const socket of sockets) socket.disconnect();
  for (const child of children.reverse()) await stop(child);
  await unlink(jar);
}
