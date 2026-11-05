import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { LookupFunction } from 'node:net';
import { fetchPublicImage, isPublicIp, requestPinned, type ResolvedAddress, type SafeResponse } from '../lib/safe-image-fetch';

const emptyBody = async function* () {};
const bodyOf = (chunk: Uint8Array) => (async function* () { yield chunk; })();
const pngBody = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);

test('rejects non-public IP ranges, including mapped IPv4', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.254', '192.168.1.1', '224.0.0.1',
    '::', '::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', 'fc00::1', 'fe80::1',
    'ff02::1', '2001:db8::1',
  ]) {
    assert.equal(isPublicIp(address), false, `${address} must be rejected`);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPublicIp(address), true, `${address} should be allowed`);
  }
  assert.equal(isPublicIp('3fff::1'), false, 'IPv6 documentation range must be rejected');
});

test('pins the validated address into the actual HTTP socket lookup', async () => {
  let connectedAddress = '';
  const server = await new Promise<Server>((resolve) => {
    const instance = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(pngBody);
    });
    instance.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const result = await fetchPublicImage(`http://public.test:${address.port}/image.png`, {
      lookupAll: async (host) => {
        assert.equal(host, 'public.test');
        return [{ address: '93.184.216.34', family: 4 }];
      },
      request: async (url, pinned, timeoutMs) => {
        const response = await new Promise<{ statusCode: number; headers: import('node:http').IncomingHttpHeaders; body: IncomingMessage }>((resolve, reject) => {
          const lookup = ((_hostname: string, options: { all?: boolean }, callback: (...args: any[]) => void) => {
            connectedAddress = pinned.address;
            const chosen = { address: '127.0.0.1', family: 4 as const };
            if (options?.all) callback(null, [chosen]);
            else callback(null, chosen.address, chosen.family);
          }) as LookupFunction;
          const req = httpRequest(url, { lookup, agent: false, family: 4, timeout: timeoutMs }, (res) => {
            resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body: res });
          });
          req.once('error', reject);
          req.end();
        });
        return response;
      },
    });
    assert.equal(connectedAddress, '93.184.216.34');
    assert.equal(result.contentType, 'image/png');
    assert.equal(Buffer.from(result.body).toString('hex'), pngBody.toString('hex'));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('production connector connects directly to the validated IP', async () => {
  const server = await new Promise<Server>((resolve) => {
    const instance = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from('pinned'));
    });
    instance.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const { statusCode, headers, body } = await requestPinned(
      new URL(`http://public.example:${address.port}/image.png`),
      { address: '127.0.0.1', family: 4 },
      2_000,
    );
    assert.equal(statusCode, 200);
    assert.equal(headers['content-type'], 'image/png');
    let result = '';
    for await (const chunk of body ?? []) result += Buffer.from(chunk).toString();
    assert.equal(result, 'pinned');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('revalidates every redirect before making the next connection', async () => {
  const requested: string[] = [];
  let unsafeRequestCount = 0;
  await assert.rejects(fetchPublicImage('http://public.example/start', {
    lookupAll: async (host) => host === 'internal.example'
      ? [{ address: '127.0.0.1', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }],
    request: async (url) => {
      requested.push(url.href);
      if (url.pathname === '/start') return { statusCode: 302, headers: { location: 'http://internal.example/secret.png' } };
      unsafeRequestCount++;
      return { statusCode: 200, headers: { 'content-type': 'image/png' }, body: emptyBody() };
    },
  }), /Non-public DNS result/);
  assert.deepEqual(requested, ['http://public.example/start']);
  assert.equal(unsafeRequestCount, 0);
});

test('rejects a DNS answer containing any private address even when another answer is public', async () => {
  let requestCount = 0;
  await assert.rejects(fetchPublicImage('https://mixed.example/image.png', {
    lookupAll: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '::1', family: 6 },
    ],
    request: async () => {
      requestCount++;
      return { statusCode: 200, headers: { 'content-type': 'image/png' }, body: emptyBody() };
    },
  }), /Non-public DNS result/);
  assert.equal(requestCount, 0);
});

test('rejects credentials and unsafe URL protocols', async () => {
  await assert.rejects(fetchPublicImage('file:///etc/passwd'), /Unsupported URL scheme/);
  await assert.rejects(fetchPublicImage('https://user:pass@example.test/image.png'), /Credentials in URL/);
});

test('rejects HTTPS-to-HTTP redirect downgrade before making another request', async () => {
  const requested: string[] = [];
  await assert.rejects(fetchPublicImage('https://public.example/start', {
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async (url) => {
      requested.push(url.href);
      return { statusCode: 302, headers: { location: 'http://other.example/image.png' } };
    },
  }), /HTTPS redirect downgrade/);
  assert.deepEqual(requested, ['https://public.example/start']);
});

test('aborts DNS resolution when the request signal is aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchPublicImage('https://public.example/image.png', {
    signal: controller.signal,
    lookupAll: async () => new Promise(() => {}),
    request: async () => { throw new Error('Request must not be made after abort'); },
  }), /Client request aborted/);
});

test('follows validated public redirects and enforces the redirect limit', async () => {
  const requested: string[] = [];
  const result = await fetchPublicImage('https://first.example/start', {
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async (url) => {
      requested.push(url.href);
      if (url.hostname === 'first.example') return { statusCode: 302, headers: { location: 'https://second.example/image.png' } };
      return { statusCode: 200, headers: { 'content-type': 'image/png; charset=binary' }, body: bodyOf(pngBody) };
    },
  });
  assert.equal(result.contentType, 'image/png');
  assert.equal(Buffer.from(result.body).toString('hex'), pngBody.toString('hex'));
  assert.deepEqual(requested, ['https://first.example/start', 'https://second.example/image.png']);

  await assert.rejects(fetchPublicImage('https://loop.example/0', {
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async (url) => ({ statusCode: 302, headers: { location: `/hop?from=${url.pathname}` } }),
  }), /Too many redirects/);
});

test('rejects non-image, SVG, and bodies exceeding the streaming cap', async () => {
  await assert.rejects(fetchPublicImage('https://example.test/text', {
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => ({ statusCode: 200, headers: { 'content-type': 'text/plain' }, body: emptyBody() }),
  }), /Unsupported image content type/);

  await assert.rejects(fetchPublicImage('https://example.test/svg', {
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => ({ statusCode: 200, headers: { 'content-type': 'image/svg+xml' }, body: emptyBody() }),
  }), /Unsupported image content type/);

  await assert.rejects(fetchPublicImage('https://example.test/mime-mismatch', {
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: bodyOf(Buffer.from('<html>not png</html>')) }),
  }), /does not match its declared type/);

  await assert.rejects(fetchPublicImage('https://example.test/large', {
    lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => ({
      statusCode: 200,
      headers: { 'content-type': 'image/png' },
      body: bodyOf(Buffer.alloc(8 * 1024 * 1024 + 1)),
    }),
  }), /too large/i);
});
