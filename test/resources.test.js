import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { ResourceMonitor } from '../src/resources.js';
import { parseSs, socketInodes } from '../src/tcp.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('usage covers the whole session, including CPU of children', async () => {
  // A shell (own session, like a managed process) running a busy child and an idle one.
  const child = spawn('/bin/sh', ['-c', 'while :; do :; done & sleep 30 & wait'], { detached: true, stdio: 'ignore' });
  try {
    await sleep(200);
    const mon = new ResourceMonitor({ intervalMs: 500 });
    const targets = new Map([['busy', child.pid], ['stopped', null]]);
    mon.sample(targets);
    assert.equal(mon.summary('busy', child.pid).cpu, null, 'no CPU figure before there is a delta');
    await sleep(500);
    mon.sample(targets);

    const s = mon.summary('busy', child.pid);
    assert.ok(s.cpu > 50 && s.cpu < 150, `about one core busy, got ${s.cpu}`);
    assert.equal(s.processes, 3);
    assert.ok(s.rss > 0);
    assert.equal(mon.summary('busy', 12345678), null, 'a sample of another pid is not reported');
    assert.equal(mon.summary('stopped', null), null);

    const d = mon.detail('busy', child.pid);
    assert.equal(d.history.length, 2);
    assert.equal(d.current.members.length, 3);
    assert.ok(d.current.members.some((m) => m.command.includes('sleep 30')));
    assert.equal(mon.detail('stopped', null).history.length, 0, 'never-run processes get no history');
  } finally {
    process.kill(-child.pid, 'SIGKILL');
  }
});

test('a process that stops leaves a gap in its history', async () => {
  const child = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' });
  const mon = new ResourceMonitor();
  await sleep(100);
  mon.sample(new Map([['p', child.pid]]));
  process.kill(-child.pid, 'SIGKILL');
  await new Promise((r) => child.once('exit', r));
  mon.sample(new Map([['p', null]]));
  const { current, history } = mon.detail('p', null);
  assert.equal(current, null);
  assert.deepEqual(history.at(-1).slice(1), [null, null]);
});

test('ss output parses in one-line and two-line form', () => {
  const twoLine = [
    'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
    'ESTAB 0 0 127.0.0.1:5000 127.0.0.1:41000 users:(("node",pid=1,fd=20)) uid:1000 ino:111 sk:1 <->',
    '\t ts sack cubic bytes_sent:500 bytes_acked:501 bytes_received:42 segs_out:3',
    'TIME-WAIT 0 0 127.0.0.1:5001 127.0.0.1:41001 timer:(timewait,30sec,0) ino:0 sk:2',
  ].join('\n');
  const oneLine = 'ESTAB 0 0 [::1]:80 [::1]:4000 ino:222 sk:3 <-> ts sack bytes_acked:7 bytes_received:9';
  assert.deepEqual([...parseSs(twoLine)], [['111', { rx: 42, tx: 500 }]]);
  assert.deepEqual([...parseSs(oneLine)], [['222', { rx: 9, tx: 7 }]], 'bytes_acked when bytes_sent is missing');
});

test('TCP traffic counts bytes moved since the baseline sample', async () => {
  const server = net.createServer();
  let received = 0;
  let conn;
  server.on('connection', (c) => {
    conn = c;
    c.on('data', (d) => (received += d.length));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  // Sends 100 KB on connect; once 200 KB has come back, sends 50 KB more.
  const client = spawn(process.execPath, ['-e', `
    const s = require('net').connect(${port}, '127.0.0.1', () => s.write(Buffer.alloc(100000)));
    let got = 0;
    s.on('data', (d) => { got += d.length; if (got === 200000) s.write(Buffer.alloc(50000)); });
    setInterval(() => {}, 1e6);
  `], { detached: true, stdio: 'ignore' });
  const until = async (cond) => {
    for (let i = 0; i < 100 && !cond(); i++) await sleep(50);
    assert.ok(cond(), 'timed out');
  };
  try {
    await until(() => received === 100000);
    const mon = new ResourceMonitor({ trafficEvery: 1 });
    const targets = new Map([['client', client.pid]]);
    await mon.sample(targets);
    assert.deepEqual(mon.summary('client', client.pid).net, { rx: null, tx: null, sockets: 1 }, 'the first sample is only a baseline');

    conn.write(Buffer.alloc(200000));
    await until(() => received === 150000);
    await sleep(50);
    await mon.sample(targets);
    const { traffic } = mon.detail('client', client.pid);
    const [, rxRate, txRate, rx, tx] = traffic.history.at(-1);
    assert.equal(rx, 200000);
    assert.equal(tx, 50000, 'bytes sent before the baseline are not counted');
    assert.ok(rxRate > 0 && txRate > 0);
    assert.equal(traffic.current.sockets, 1);
    assert.equal(traffic.error, null);
  } finally {
    process.kill(-client.pid, 'SIGKILL');
    server.close();
    conn?.destroy();
  }
});

test('a failing ss reports an error instead of traffic', async () => {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const client = spawn(process.execPath, ['-e', `require('net').connect(${server.address().port}, '127.0.0.1'); setInterval(() => {}, 1e6);`], { detached: true, stdio: 'ignore' });
  try {
    await sleep(300);
    const mon = new ResourceMonitor({ trafficEvery: 1, readTcp: async () => { throw new Error('nope'); } });
    await mon.sample(new Map([['c', client.pid]]));
    assert.equal(mon.summary('c', client.pid).net, null);
    assert.match(mon.detail('c', client.pid).traffic.error, /nope/);
  } finally {
    process.kill(-client.pid, 'SIGKILL');
    server.close();
    server.unref();
  }
});

test('processes whose open files the kernel hides are reported, not counted as zero', { skip: process.getuid() === 0 && 'running as root sees everything' }, () => {
  // pid 1 runs as root, so its /proc/1/fd is closed to us, just like a setcap'd or setuid process.
  const { inodes, hidden } = socketInodes([1, process.pid]);
  assert.deepEqual(hidden, [1]);
  assert.ok(inodes.size >= 0);
});
