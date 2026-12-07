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
const directory = resolve(root, '.cache/reconnect-smoke', randomUUID());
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
  SETTLEMENT_JOURNAL: resolve(directory, 'settlements.json'), PVE_SETTLEMENT_JOURNAL: resolve(directory, 'pve-settlements.json') };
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
function assertHiddenHands(snapshot) {
  for (const player of snapshot.players) if (player.id !== snapshot.yourPlayerId) {
    assert.ok(player.handCards.every(card => card.hidden === true && Object.keys(card).length === 1));
  }
}
async function recover(token, expected) {
  const socket = await connect();
  const resumed = wait(socket, 'game_resume'); socket.emit('auth_token', { token });
  const snapshot = await resumed;
  assert.equal(snapshot.roomId, expected.roomId); assert.equal(snapshot.yourPlayerId, expected.yourPlayerId);
  assert.equal(snapshot.contentVersion, expected.contentVersion); assertHiddenHands(snapshot);
  const order = []; socket.on('game_resume_state', () => order.push('state')); socket.on('prompt', () => order.push('prompt'));
  const state = wait(socket, 'game_resume_state'), prompt = wait(socket, 'prompt');
  socket.emit('resume_game_ready', { roomId: snapshot.roomId, resumeId: snapshot.resumeId });
  const latest = await state, pending = await prompt;
  assert.equal(order[0], 'state'); assertHiddenHands(latest);
  return { socket, snapshot: latest, prompt: pending };
}
const checks = [];
try {
  const importer = start('import', 'java', ['-jar', jar, '--spring.main.web-application-type=none',
    `--app.content-import-file=${resolve(root, 'content/bootstrap/catalog.json')}`, '--app.legacy-accounts='], resolve(root, 'java-backend'));
  await importer.exited; assert.equal(importer.child.exitCode, 0);
  const java = start('java', 'java', ['-jar', jar], resolve(root, 'java-backend')); await ready(api + '/api/health', java);
  const fixture = resolve(directory, 'server-fixture.mjs');
  await writeFile(fixture, `import { GameHost } from ${JSON.stringify(pathToFileURL(resolve(root, 'server/GameHost.ts')).href)};
import { DelayedAIDriver } from ${JSON.stringify(pathToFileURL(resolve(root, 'src/ai/DelayedAIDriver.ts')).href)};
DelayedAIDriver.prototype.delay = async () => {};
DelayedAIDriver.prototype.promptPlayCard = async () => -1;
DelayedAIDriver.prototype.promptYesNo = async () => false;
const originalInit = GameHost.prototype.initGame;
GameHost.prototype.initGame = async function (...args) { await originalInit.apply(this, args); this.flowController.turnDelayMs = 0; };
`);
  const node = start('game', process.execPath, ['--import', 'tsx', '--import', pathToFileURL(fixture).href, 'server/index.ts']); await ready(game + '/api/health', node);
  const registration = await fetch(api + '/api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'r' + randomUUID().replaceAll('-', '').slice(0, 10), password: 'reconnect-smoke-password' }) }).then(r => r.json());
  assert.ok(registration.token);
  const token = registration.token;
  const first = await connect(); const authenticated = wait(first, 'logged_in'); first.emit('auth_token', { token }); await authenticated;
  const created = wait(first, 'room_created'); first.emit('create_room', { roomName: 'ReconnectSmoke', password: null }); await created;
  const filled = wait(first, 'room_update', data => data.room.aiFill === 7); first.emit('set_ai_fill', { count: 7 }); await filled;
  const prepared = wait(first, 'room_update', data => data.room.slots.some(slot => slot.ready)); first.emit('toggle_ready', { ready: true }); await prepared;
  const selecting = wait(first, 'hero_select_start'); first.emit('start_hero_select'); const selection = await selecting;
  const started = wait(first, 'game_start'), pendingFirst = wait(first, 'prompt');
  first.emit(selection.isMonarch ? 'select_monarch_hero' : 'select_hero', { heroId: selection.candidates[0] });
  const initial = await started, original = await pendingFirst;
  first.disconnect(); await delay(1100);
  const second = await recover(token, initial);
  assert.equal(second.prompt.requestId, original.requestId); assert.equal(second.prompt.deadline, original.deadline);
  assert.ok(second.prompt.timeoutSec < original.timeoutSec - 0.5);
  checks.push('last human refresh preserves seat, catalog, pending decision and original deadline');
  const replaced = wait(second.socket, 'session_replaced');
  const third = await recover(token, initial); await replaced;
  assert.equal(third.prompt.requestId, original.requestId); assert.equal(third.prompt.deadline, original.deadline);
  assert.equal(second.socket.connected, false);
  checks.push('new authenticated transport revokes the previous socket');
  third.socket.disconnect();
  await delay(Math.max(0, third.prompt.deadline - Date.now()) + 500);
  const fourth = await recover(token, initial);
  assert.notEqual(fourth.prompt.requestId, original.requestId, 'expired requests cannot replay');
  assert.ok(fourth.prompt.deadline > original.deadline);
  checks.push('offline expiry advances once and recovery replays only the current request');
  const left = wait(fourth.socket, 'room_left'); fourth.socket.emit('leave_room'); await left;
  const fifth = await connect(); let resumedAfterLeave = false; fifth.on('game_resume', () => { resumedAfterLeave = true; });
  const logged = wait(fifth, 'logged_in'); fifth.emit('auth_token', { token }); await logged;
  const listed = wait(fifth, 'room_list'); fifth.emit('get_room_list'); const list = await listed;
  assert.equal(resumedAfterLeave, false); assert.ok(!list.rooms.some(room => room.id === initial.roomId));
  checks.push('explicit departure disposes the room and cannot recover the abandoned match');
  const report = { status: 'passed', checks, realServices: ['Java/H2', 'Node.js', 'Socket.IO'], passiveAIFixture: true, directory };
  await writeFile(resolve(directory, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} finally {
  for (const socket of sockets) socket.disconnect();
  for (const child of children.reverse()) await stop(child);
  await unlink(jar);
}
