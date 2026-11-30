import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { socketManager } from '../src/network/SocketManager';
import { getContentCatalog, installContentCatalog } from '../src/data/heroes';

test('a rejected catalog blocks live PVP events until a valid game_start', async () => {
  const original = getContentCatalog();
  const http = createServer();
  const io = new Server(http);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  let peer!: Socket;
  io.on('connection', socket => { peer = socket; });
  const wait = (event: string, accepts = (_: any) => true) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`timed out waiting for ${event}`)); }, 5000);
    const unsubscribe = socketManager.on(event, data => {
      if (!accepts(data)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(data);
    });
  });
  const barrier = async (label: string) => {
    const reached = wait('error_msg', data => data.reason === label);
    peer.emit('error_msg', { reason: label });
    await reached;
  };
  const live: string[] = [];
  let failures = 0;
  let starts = 0;
  socketManager.on('__content_error', () => { failures++; });
  for (const event of ['game_event', 'prompt', 'prompt_closed', 'game_over']) {
    socketManager.on(event, () => { live.push(event); });
  }
  socketManager.on('game_start', () => { starts++; });
  const connected = wait('__connected');
  try {
    socketManager.connect(`http://127.0.0.1:${address.port}`);
    await connected;
    peer.emit('game_start', { contentVersion: original.version, contentCatalog: { ...original, heroes: [] } });
    for (const event of ['game_event', 'prompt', 'prompt_closed', 'game_over']) peer.emit(event, {});
    await barrier('rejected-catalog');
    assert.equal(failures, 1);
    assert.equal(starts, 0);
    assert.deepEqual(live, []);

    const valid = { contentVersion: original.version, contentCatalog: original };
    peer.emit('hero_select_start', valid);
    peer.emit('game_event', {});
    peer.emit('prompt', {});
    await barrier('selection-is-not-a-match');
    assert.deepEqual(live, []);

    peer.emit('game_start', valid);
    for (const event of ['game_event', 'prompt', 'prompt_closed', 'game_over']) peer.emit(event, {});
    await barrier('valid-match');
    assert.equal(starts, 1);
    assert.deepEqual(live, ['game_event', 'prompt', 'prompt_closed', 'game_over']);
  } finally {
    socketManager.disconnect();
    installContentCatalog(original);
    await new Promise<void>(resolve => io.close(() => resolve()));
  }
});
