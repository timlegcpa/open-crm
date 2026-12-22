#!/usr/bin/env node
// npm run scan:worker [-- --once]
//
// The optional virus scanner. It runs on a machine of yours that has ClamAV, asks the
// document-scan function which stored documents wait, streams each one straight into clamd
// and reports what clamd said. It only calls out, needs no package, and writes no file: a
// document passes through memory in pieces.
//
//   DOCUMENT_SCAN_URL     https://<project-ref>.supabase.co/functions/v1/document-scan
//   DOCUMENT_SCAN_SECRET  the same value the function holds
//   CLAMD_SOCKET          clamd's socket; default /var/run/clamav/clamd.ctl
//   CLAMD_HOST, CLAMD_PORT  clamd over TCP instead (the port defaults to 3310)
//
// --once works through what waits and stops, for a timer. Without it the script looks again
// every minute.
//
// Only a plain "OK" from clamd is a clean result. Anything else that is not a virus (a file
// over clamd's StreamMaxLength, a timeout) reports nothing, and the file stays waiting; the
// function offers it again after an hour. ClamAV finds known viruses only.

import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const POLL_MS = 60_000;
const CLAMD_TIMEOUT_MS = 120_000;
const HTTP_TIMEOUT_MS = 120_000;

/** The settings, or what is wrong with them. The secret opens client files, so it travels over https only. */
export function readSettings(env) {
  const secret = env.DOCUMENT_SCAN_SECRET?.trim() ?? '';
  if (secret.length < 32) throw new Error('DOCUMENT_SCAN_SECRET must be set, at least 32 characters.');
  let url;
  try {
    url = new URL(env.DOCUMENT_SCAN_URL ?? '');
  } catch {
    throw new Error('DOCUMENT_SCAN_URL must be the address of the document-scan function.');
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('DOCUMENT_SCAN_URL must start with https://');
  }
  const clamd = env.CLAMD_HOST
    ? { host: env.CLAMD_HOST, port: Number(env.CLAMD_PORT || 3310) }
    : { path: env.CLAMD_SOCKET || '/var/run/clamav/clamd.ctl' };
  return { url: url.href, secret, clamd };
}

/** One command to clamd, with `body` (async iterable of bytes) streamed after it. Resolves to its reply. */
function askClamd(clamd, command, body) {
  return new Promise((done, fail) => {
    const socket = connect(clamd);
    let reply = '';
    const giveUp = (err) => {
      socket.destroy();
      fail(err);
    };
    socket.setTimeout(CLAMD_TIMEOUT_MS, () => giveUp(new Error('clamd did not answer in time')));
    socket.setEncoding('utf8');
    socket.on('data', (text) => {
      reply += text;
    });
    // clamd answers and hangs up early when a file is too large, which can also break the
    // write: a complete reply (they end with a NUL) counts either way.
    const finish = (err) => (reply.endsWith('\0') ? done(reply.slice(0, -1)) : giveUp(err ?? new Error('clamd closed without an answer')));
    socket.on('error', finish);
    socket.on('close', () => finish());

    const write = (bytes) =>
      new Promise((ready) => {
        if (socket.destroyed || socket.write(bytes)) return ready();
        const go = () => {
          socket.off('drain', go);
          socket.off('close', go);
          ready();
        };
        socket.on('drain', go);
        socket.on('close', go);
      });
    (async () => {
      await write(`z${command}\0`);
      if (!body) return;
      for await (const chunk of body) {
        if (chunk.byteLength === 0) continue;
        if (socket.destroyed) return;
        const size = Buffer.alloc(4);
        size.writeUInt32BE(chunk.byteLength);
        await write(size);
        await write(chunk);
      }
      await write(Buffer.alloc(4)); // a zero length ends the stream
    })().catch(giveUp); // the download broke: hang up, so clamd never judges half a file
  });
}

/** What clamd's reply means. Throws on anything but a plain OK or FOUND. */
export function readVerdict(reply) {
  if (reply === 'stream: OK') return { status: 'clean', virus_name: null };
  const found = /^stream: (.+) FOUND$/.exec(reply);
  if (found) return { status: 'infected', virus_name: found[1] };
  throw new Error(`clamd could not scan it: ${reply.replace(/[^\x20-\x7e]/g, ' ').slice(0, 200)}`);
}

/** One pass: a batch of waiting files, each scanned and reported. Returns how many were. */
export async function scanBatch({ url, secret, clamd }, log = console.log) {
  const post = async (body) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-document-scan-secret': secret },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (res.ok) return res;
    await res.body?.cancel();
    throw Object.assign(new Error(`document-scan answered ${res.status} to ${body.action}`), { status: res.status });
  };

  // Asked first, so no document leaves the CRM while clamd is down.
  if ((await askClamd(clamd, 'PING')) !== 'PONG') throw new Error('clamd is not ready');
  const { ids } = await (await post({ action: 'next', limit: 25 })).json();

  let scanned = 0;
  for (const id of ids) {
    try {
      const file = await post({ action: 'file', id });
      const hash = createHash('sha256');
      let whole = false;
      const pieces = (async function* () {
        for await (const chunk of file.body ?? []) {
          hash.update(chunk);
          yield chunk;
        }
        whole = true;
      })();
      const verdict = readVerdict(await askClamd(clamd, 'INSTREAM', pieces));
      if (!whole && verdict.status === 'clean') throw new Error('clamd answered before it had the whole file');
      await post({
        action: 'result', id, ...verdict, verdict: verdict.status,
        injection_risk: 'none', injection_flags: [], active_content_flags: [],
        // Checked against what the function sent. Left out when a virus ended the read early.
        sha256: whole ? hash.digest('hex') : null,
      });
      scanned += 1;
      log(`${id}: ${verdict.status}${verdict.virus_name ? ` (${verdict.virus_name})` : ''}`);
    } catch (err) {
      log(`${id}: not scanned. ${err.message}`);
      if (err.status === 401 || err.status === 429) break;
    }
  }
  return scanned;
}

async function main() {
  const settings = readSettings(process.env);
  const once = process.argv.includes('--once');
  for (;;) {
    let scanned = 0;
    try {
      scanned = await scanBatch(settings);
    } catch (err) {
      if (once) throw err;
      console.error(err.message);
    }
    if (scanned > 0) continue; // there may be more waiting
    if (once) return;
    await new Promise((wake) => setTimeout(wake, POLL_MS));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
