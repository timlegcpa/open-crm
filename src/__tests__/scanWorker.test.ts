// @vitest-environment node
// scripts/scan-worker.mjs against a fake clamd (a real TCP server speaking PING and
// INSTREAM) and a fake document-scan (a real HTTP server).
import { createHash } from 'node:crypto';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { createServer as createTcp, type AddressInfo, type Server as TcpServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { readSettings, readVerdict, scanBatch } from '../../scripts/scan-worker.mjs';

const SECRET = 'scan-secret-0123456789-0123456789-0123';
const open: Array<HttpServer | TcpServer> = [];
afterEach(() => open.splice(0).forEach((s) => s.close()));

const listen = (server: HttpServer | TcpServer) =>
  new Promise<number>((ready) => {
    open.push(server);
    server.listen(0, '127.0.0.1', () => ready((server.address() as AddressInfo).port));
  });

/** Decodes the stream as clamd does and answers by its content. */
async function fakeClamd(opts: { pong?: string; maxBytes?: number } = {}) {
  const seen: Buffer[] = [];
  const port = await listen(createTcp((socket) => {
    let buffer = Buffer.alloc(0);
    let streaming = false;
    const file: Buffer[] = [];
    socket.on('error', () => {});
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      if (!streaming) {
        const end = buffer.indexOf(0);
        if (end < 0) return;
        const command = buffer.subarray(0, end).toString();
        buffer = buffer.subarray(end + 1);
        if (command === 'zPING') return void socket.end(`${opts.pong ?? 'PONG'}\0`);
        if (command !== 'zINSTREAM') return void socket.end('UNKNOWN COMMAND\0');
        streaming = true;
      }
      while (buffer.length >= 4) {
        const size = buffer.readUInt32BE(0);
        if (size === 0) {
          const whole = Buffer.concat(file);
          seen.push(whole);
          const text = whole.toString('latin1');
          return void socket.end(text.includes('test-virus') ? 'stream: Test.Virus-1 FOUND\0' : text.includes('broken') ? 'stream: Can\'t allocate memory ERROR\0' : 'stream: OK\0');
        }
        if (buffer.length < 4 + size) return;
        file.push(buffer.subarray(4, 4 + size));
        buffer = buffer.subarray(4 + size);
        if (opts.maxBytes && Buffer.concat(file).length > opts.maxBytes) return void socket.end('INSTREAM size limit exceeded. ERROR\0');
      }
    });
  }));
  return { seen, clamd: { host: '127.0.0.1', port } };
}

async function fakeFunction(files: Record<string, Buffer | number>, cutShort = false) {
  const calls: Array<Record<string, unknown>> = [];
  const port = await listen(createHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-document-scan-secret'] !== SECRET) return res.writeHead(401).end('{}');
      const body = JSON.parse(Buffer.concat(chunks).toString());
      calls.push(body);
      if (body.action === 'next') return res.end(JSON.stringify({ ids: Object.keys(files) }));
      if (body.action === 'result') return res.end('{"ok":true}');
      const file = files[body.id];
      if (typeof file === 'number') return res.writeHead(file).end('{}');
      res.writeHead(200, { 'Content-Length': file.length });
      if (!cutShort) return res.end(file);
      res.write(file.subarray(0, 10));
      setTimeout(() => res.destroy(), 20);
    });
  }));
  return { calls, results: () => calls.filter((c) => c.action === 'result'), settings: { url: `http://127.0.0.1:${port}/`, secret: SECRET } };
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const quiet = () => {};

describe('a batch', () => {
  it('streams each file whole into clamd and reports what it said, in the full contract', async () => {
    const big = Buffer.alloc(3_000_000, 'ordinary ');
    const bad = Buffer.from('a test-virus here');
    const fn = await fakeFunction({ a: big, b: bad, c: Buffer.alloc(0) });
    const av = await fakeClamd();
    expect(await scanBatch({ ...fn.settings, clamd: av.clamd }, quiet)).toBe(3);
    expect(av.seen.map(sha)).toEqual([big, bad, Buffer.alloc(0)].map(sha));
    const rest = { injection_risk: 'none', injection_flags: [], active_content_flags: [] };
    expect(fn.results()).toEqual([
      { action: 'result', id: 'a', status: 'clean', verdict: 'clean', virus_name: null, sha256: sha(big), ...rest },
      { action: 'result', id: 'b', status: 'infected', verdict: 'infected', virus_name: 'Test.Virus-1', sha256: sha(bad), ...rest },
      { action: 'result', id: 'c', status: 'clean', verdict: 'clean', virus_name: null, sha256: sha(Buffer.alloc(0)), ...rest },
    ]);
  });

  it('reports nothing for a file clamd could not scan, and goes on to the next', async () => {
    const fn = await fakeFunction({ a: Buffer.from('broken'), b: 500, c: Buffer.from('fine') });
    const av = await fakeClamd();
    expect(await scanBatch({ ...fn.settings, clamd: av.clamd }, quiet)).toBe(1);
    expect(fn.results().map((r) => r.id)).toEqual(['c']);
  });

  it('a file over clamd\'s stream limit is not reported clean', async () => {
    const fn = await fakeFunction({ a: Buffer.alloc(2_000_000, 1) });
    const av = await fakeClamd({ maxBytes: 1000 });
    expect(await scanBatch({ ...fn.settings, clamd: av.clamd }, quiet)).toBe(0);
    expect(fn.results()).toEqual([]);
  });

  it('a download that breaks off is never judged', async () => {
    const fn = await fakeFunction({ a: Buffer.alloc(5000, 1) }, true);
    const av = await fakeClamd();
    expect(await scanBatch({ ...fn.settings, clamd: av.clamd }, quiet)).toBe(0);
    expect(av.seen).toEqual([]);
    expect(fn.results()).toEqual([]);
  });

  it('asks for no file while clamd is not ready, and stops at a limit', async () => {
    const fn = await fakeFunction({ a: 429, b: Buffer.from('x') });
    await expect(scanBatch({ ...fn.settings, clamd: (await fakeClamd({ pong: 'no' })).clamd }, quiet)).rejects.toThrow(/not ready/);
    expect(fn.calls).toEqual([]);
    expect(await scanBatch({ ...fn.settings, clamd: (await fakeClamd()).clamd }, quiet)).toBe(0);
    expect(fn.calls.map((c) => c.id)).toEqual([undefined, 'a']);
  });
});

describe('what it accepts', () => {
  it('only a plain OK is clean', () => {
    expect(readVerdict('stream: OK')).toEqual({ status: 'clean', virus_name: null });
    for (const reply of ['', 'OK', 'stream: OK ERROR', 'INSTREAM size limit exceeded. ERROR', 'stream: x ERROR']) expect(() => readVerdict(reply), reply).toThrow();
  });

  it('refuses a short secret and a plain http address elsewhere', () => {
    const good = { DOCUMENT_SCAN_URL: 'https://project.example.test/functions/v1/document-scan', DOCUMENT_SCAN_SECRET: SECRET };
    expect(readSettings(good).clamd).toEqual({ path: '/var/run/clamav/clamd.ctl' });
    expect(readSettings({ ...good, CLAMD_HOST: '127.0.0.1' }).clamd).toEqual({ host: '127.0.0.1', port: 3310 });
    expect(() => readSettings({ ...good, DOCUMENT_SCAN_SECRET: 'short' })).toThrow();
    expect(() => readSettings({ ...good, DOCUMENT_SCAN_URL: 'http://project.example.test/' })).toThrow(/https/);
    expect(() => readSettings({ ...good, DOCUMENT_SCAN_URL: '' })).toThrow();
  });
});
