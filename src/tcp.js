import fs from 'node:fs';
import { execFile } from 'node:child_process';

// Approximate TCP traffic of a process, without root.
//
// The kernel keeps byte counters on every TCP socket, which `ss -ti` reads
// through the sock_diag netlink interface. That works for an unprivileged user.
// Each socket is matched to a process by inode: /proc/<pid>/fd lists a socket as
// `socket:[<inode>]`, readable because the managed processes run as our user.
//
// This is an approximation:
// - TCP only. UDP has no byte counters here, so DNS, QUIC and similar are missed.
// - A socket's counters vanish when it closes, so whatever it moved since the
//   previous sample is lost, as is a connection that opens and closes between
//   two samples. Long-lived connections are counted well; a client making many
//   short requests is undercounted.
// - Counts are TCP payload, without TCP/IP headers. Loopback traffic counts too
//   (behind nginx, an app's traffic is all over 127.0.0.1).
// - A process that gained privileges when it started (a setuid binary, or one
//   given capabilities with setcap, such as a node allowed to bind port 443) is
//   "non-dumpable": the kernel makes its /proc/<pid>/fd readable only by root,
//   so its sockets can't be seen at all. That is reported rather than shown as 0.

const SOCKET_LINK = /^socket:\[(\d+)\]$/;

/**
 * Inodes of every socket the given processes hold open. `hidden` lists the pids
 * whose open files the kernel wouldn't show us (see above).
 */
export function socketInodes(pids) {
  const inodes = new Set();
  const hidden = [];
  for (const pid of pids) {
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch (err) {
      if (err.code === 'EACCES' || err.code === 'EPERM') hidden.push(pid);
      continue; // or it exited
    }
    for (const fd of fds) {
      let link;
      try {
        link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue; // closed since readdir
      }
      const m = SOCKET_LINK.exec(link);
      if (m) inodes.add(m[1]);
    }
  }
  return { inodes, hidden };
}

const field = (text, name) => {
  const m = new RegExp(`\\b${name}:(\\d+)`).exec(text);
  return m ? Number(m[1]) : null;
};

/**
 * Parse `ss -tine` output into inode -> { rx, tx } (bytes).
 * Older ss prints the TCP details on a second, indented line; join those first.
 */
export function parseSs(text) {
  const records = [];
  for (const line of text.split('\n')) {
    if (/^\s/.test(line) && records.length) records[records.length - 1] += ` ${line}`;
    else if (line) records.push(line);
  }
  const out = new Map();
  for (const r of records) {
    const ino = field(r, 'ino');
    if (!ino) continue; // header, or a socket no longer owned by any process (time-wait)
    const rx = field(r, 'bytes_received') ?? 0;
    // bytes_sent (kernel 4.19+) includes retransmissions, so it is what went on the
    // wire; bytes_acked is the fallback on older kernels.
    const tx = field(r, 'bytes_sent') ?? field(r, 'bytes_acked') ?? 0;
    out.set(String(ino), { rx, tx });
  }
  return out;
}

/** Counters of every TCP socket on the host. Rejects if ss is missing or fails. */
export function readTcpCounters() {
  return new Promise((resolve, reject) => {
    execFile('ss', ['-tine'], { encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        reject(err.code === 'ENOENT' ? new Error('the ss command (iproute2) is not installed') : err);
      } else {
        resolve(parseSs(stdout));
      }
    });
  });
}
