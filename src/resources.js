import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { readTcpCounters, socketInodes } from './tcp.js';

// Resource usage of managed processes, sampled from /proc.
//
// A managed process runs in its own session, so everything it spawns (a shell,
// npm, the node it starts, workers) shares its session id. Usage is the sum over
// that session. CPU counts each process's own time plus that of children it has
// already reaped (cutime/cstime), so the total doesn't drop when a short-lived
// child exits between samples.
//
// TCP traffic is sampled less often (every `trafficEvery` samples) because it
// runs `ss`; see tcp.js for how it is measured and why it is approximate.

function getconf(name, fallback) {
  try {
    return Number(execFileSync('getconf', [name], { encoding: 'utf8' }).trim()) || fallback;
  } catch {
    return fallback;
  }
}

const CLK_TCK = getconf('CLK_TCK', 100);
const PAGE_SIZE = getconf('PAGESIZE', 4096);

/** One pass over /proc: every live process, with the fields we need. */
function scan() {
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.charCodeAt(0) < 48 || e.charCodeAt(0) > 57) continue;
    let raw;
    try {
      raw = fs.readFileSync(`/proc/${e}/stat`, 'utf8');
    } catch {
      continue; // exited since readdir
    }
    const close = raw.lastIndexOf(')');
    const f = raw.slice(close + 2).split(' ');
    if (f[0] === 'Z' || f[0] === 'X') continue;
    // Field n of /proc/<pid>/stat is f[n - 3].
    out.push({
      pid: Number(e),
      name: raw.slice(raw.indexOf('(') + 1, close),
      ppid: Number(f[1]),
      session: Number(f[3]),
      ticks: Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]),
      threads: Number(f[17]),
      startTime: f[19],
      rss: Number(f[21]) * PAGE_SIZE,
    });
  }
  return out;
}

function readCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
  } catch {
    return '';
  }
}

const cpuPercent = (dTicks, dMs) => (dMs > 0 ? Math.max(0, (dTicks / CLK_TCK) * 1000 / dMs) * 100 : null);

export class ResourceMonitor {
  constructor({ intervalMs = 2000, historyMs = 15 * 60_000, trafficEvery = 3, readTcp = readTcpCounters } = {}) {
    this.intervalMs = intervalMs;
    this.historyMs = historyMs;
    this.trafficEvery = trafficEvery;
    this.readTcp = readTcp;
    // id -> { pid, ticks, at, current, history: [[t, cpu, rss]],
    //         net: { pid, at, sockets: Map inode -> {rx, tx}, rx, tx }, traffic: [[t, rxRate, txRate, rxBytes, txBytes]] }
    this.entries = new Map();
    this.memberTicks = new Map(); // `${pid}:${startTime}` -> ticks at the last sample
    this.samples = 0;
    this.trafficBusy = false;
    this.trafficError = null;
  }

  /** Every `trafficEvery`th call also samples TCP traffic; the returned promise settles when that is done. */

  /** `targets` maps process id -> pid of the running leader (or null when not running). */
  sample(targets) {
    const now = Date.now();
    const running = [...targets].filter(([, pid]) => pid);
    const sessions = new Map();
    if (running.length) {
      for (const p of scan()) {
        if (!sessions.has(p.session)) sessions.set(p.session, []);
        sessions.get(p.session).push(p);
      }
    }
    const lastAt = this.lastAt;
    const memberTicks = new Map();
    const live = new Map(); // id -> session members of running processes

    for (const [id, pid] of targets) {
      let entry = this.entries.get(id);
      const members = pid ? sessions.get(pid) ?? [] : [];
      if (!members.length) {
        // Not running: record a gap, but only for processes that have a history to break.
        if (entry) {
          entry.pid = null;
          entry.current = null;
          entry.history.push([now, null, null]);
        }
      } else {
        if (!entry) {
          entry = { pid: null, ticks: 0, at: 0, current: null, history: [], net: null, traffic: [] };
          this.entries.set(id, entry);
        }
        const ticks = members.reduce((s, p) => s + p.ticks, 0);
        const rss = members.reduce((s, p) => s + p.rss, 0);
        // A restart starts a new session, so its first sample has nothing to diff against.
        const cpu = entry.pid === pid ? cpuPercent(ticks - entry.ticks, now - entry.at) : null;
        for (const p of members) {
          const key = `${p.pid}:${p.startTime}`;
          const prev = this.memberTicks.get(key);
          p.cpu = prev == null || lastAt == null ? null : cpuPercent(p.ticks - prev, now - lastAt);
          memberTicks.set(key, p.ticks);
        }
        Object.assign(entry, { pid, ticks, at: now });
        entry.current = {
          at: now,
          cpu,
          rss,
          processes: members.length,
          threads: members.reduce((s, p) => s + p.threads, 0),
          members,
        };
        entry.history.push([now, cpu, rss]);
        live.set(id, members);
      }
      if (entry) {
        const cutoff = now - this.historyMs;
        while (entry.history.length && entry.history[0][0] < cutoff) entry.history.shift();
      }
    }
    for (const id of this.entries.keys()) if (!targets.has(id)) this.entries.delete(id);
    this.memberTicks = memberTicks;
    this.lastAt = now;

    if (this.samples++ % this.trafficEvery === 0 && !this.trafficBusy) return this._sampleTraffic(targets, live);
    return Promise.resolve();
  }

  async _sampleTraffic(targets, running) {
    this.trafficBusy = true;
    try {
      const found = new Map([...running].map(([id, members]) => [id, socketInodes(members.map((p) => p.pid))]));
      // No sockets anywhere means no TCP traffic, and no need to run ss.
      let counters = new Map();
      if ([...found.values()].some((f) => f.inodes.size)) {
        try {
          counters = await this.readTcp();
          this.trafficError = null;
        } catch (err) {
          counters = null;
          this.trafficError = `TCP traffic unavailable: ${err.message}`;
        }
      }
      const now = Date.now();
      for (const [id, pid] of targets) {
        const entry = this.entries.get(id);
        if (!entry) continue;
        const hidden = found.get(id)?.hidden ?? [];
        entry.netHidden = running.has(id) && entry.pid === pid ? hidden : [];
        if (!running.has(id) || entry.pid !== pid || !counters || hidden.length) {
          // Not running, no counters, or sockets we can't see (a partial figure would mislead):
          // a gap, but only in a history that has something to break.
          entry.net = null;
          if (entry.traffic.length) entry.traffic.push([now, null, null, null, null]);
        } else {
          // Bytes moved since the last sample, per socket. Sockets seen for the first time
          // opened since then, so all of their bytes count, except on the first sample of
          // a run, which only sets the baseline (an adopted process may have old connections).
          const prev = entry.net?.pid === pid ? entry.net : null;
          const sockets = new Map();
          let rx = 0;
          let tx = 0;
          for (const ino of found.get(id).inodes) {
            const c = counters.get(ino);
            if (!c) continue; // not TCP, or listening
            sockets.set(ino, c);
            if (!prev) continue;
            const p = prev.sockets.get(ino) ?? { rx: 0, tx: 0 };
            rx += Math.max(0, c.rx - p.rx);
            tx += Math.max(0, c.tx - p.tx);
          }
          const dt = prev ? now - prev.at : 0;
          const rate = (bytes) => (dt > 0 ? (bytes * 1000) / dt : null);
          entry.net = { pid, at: now, sockets, rx: rate(rx), tx: rate(tx) };
          entry.traffic.push([now, entry.net.rx, entry.net.tx, prev ? rx : null, prev ? tx : null]);
        }
        const cutoff = now - this.historyMs;
        while (entry.traffic.length && entry.traffic[0][0] < cutoff) entry.traffic.shift();
      }
    } finally {
      this.trafficBusy = false;
    }
  }

  _net(id, pid) {
    const entry = this.entries.get(id);
    return pid && entry?.net?.pid === pid ? entry.net : null;
  }

  // The latest sample, if it belongs to `pid` (not to an instance that has since exited).
  _current(id, pid) {
    const entry = this.entries.get(id);
    return pid && entry?.pid === pid ? entry.current : null;
  }

  /** Latest totals for the process list, or null when not running. */
  summary(id, pid) {
    const c = this._current(id, pid);
    if (!c) return null;
    const n = this._net(id, pid);
    return { cpu: c.cpu, rss: c.rss, processes: c.processes, net: n && { rx: n.rx, tx: n.tx, sockets: n.sockets.size } };
  }

  /** Everything the Resources view shows. */
  detail(id, pid) {
    const entry = this.entries.get(id);
    const c = this._current(id, pid);
    return {
      intervalMs: this.intervalMs,
      historyMs: this.historyMs,
      cpus: os.availableParallelism(),
      totalMemory: os.totalmem(),
      current: c && {
        at: c.at,
        cpu: c.cpu,
        rss: c.rss,
        processes: c.processes,
        threads: c.threads,
        members: c.members
          .map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, command: readCmdline(p.pid).slice(0, 500), cpu: p.cpu, rss: p.rss, threads: p.threads }))
          .sort((a, b) => a.pid - b.pid),
      },
      history: entry?.history ?? [],
      traffic: this._trafficDetail(id, pid),
    };
  }

  _trafficDetail(id, pid) {
    const n = this._net(id, pid);
    return {
      intervalMs: this.intervalMs * this.trafficEvery,
      error: this.trafficError,
      // Pids whose sockets the kernel hides from us (see tcp.js).
      hidden: (pid && this.entries.get(id)?.netHidden) || [],
      current: n && { at: n.at, rx: n.rx, tx: n.tx, sockets: n.sockets.size },
      history: this.entries.get(id)?.traffic ?? [],
    };
  }
}
