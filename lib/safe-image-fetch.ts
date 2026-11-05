import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const REQUEST_TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const blockedIpv4 = new BlockList();
const blockedIpv6 = new BlockList();
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
for (const [subnet, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedIpv4.addSubnet(subnet, prefix, 'ipv4');
}
for (const [subnet, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['3fff::', 20],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockedIpv6.addSubnet(subnet, prefix, 'ipv6');
}

export function isPublicIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blockedIpv4.check(address, 'ipv4') === false;
  if (family === 6) return globalIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6');
  return false;
}

function imageTypeMatchesBytes(mimeType: string, bytes: Uint8Array): boolean {
  if (mimeType === 'image/png') {
    return bytes.length >= 8 && bytes.subarray(0, 8).every((value, index) => value === [137, 80, 78, 71, 13, 10, 26, 10][index]);
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'image/webp') {
    return bytes.length >= 12 &&
      String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
      String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
  }
  return false;
}

export type ResolvedAddress = { address: string; family: 4 | 6 };
type LookupAll = (hostname: string) => Promise<ResolvedAddress[]>;

export type SafeResponse = {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body?: AsyncIterable<Uint8Array>;
  cancel?: () => void;
};

type SafeRequest = (url: URL, pinnedAddress: ResolvedAddress, timeoutMs: number, signal?: AbortSignal) => Promise<SafeResponse>;

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

async function resolvePublicAddress(url: URL, lookupAll: LookupAll, timeoutMs: number, signal?: AbortSignal): Promise<ResolvedAddress> {
  const hostname = normalizeHostname(url.hostname);
  const literalFamily = isIP(hostname);
  if (literalFamily) {
    if (!isPublicIp(hostname)) throw new Error('Non-public address');
    return { address: hostname, family: literalFamily as 4 | 6 };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const addresses = await Promise.race([
    lookupAll(hostname),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DNS lookup timed out')), timeoutMs);
      if (signal) {
        onAbort = () => reject(new Error('Client request aborted'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
  if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address))) {
    throw new Error('Non-public DNS result');
  }
  return addresses[0];
}

const defaultLookupAll: LookupAll = async (hostname) => {
  const addresses = await dnsLookup(hostname, { all: true, verbatim: true });
  return addresses.map(({ address, family }) => ({ address, family: family as 4 | 6 }));
};

export function requestPinned(url: URL, pinned: ResolvedAddress, timeoutMs: number, signal?: AbortSignal): Promise<SafeResponse> {
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const hostname = normalizeHostname(url.hostname);
  const lookup = ((requestedHostname: string, options: { all?: boolean }, callback: (...args: any[]) => void) => {
    if (normalizeHostname(requestedHostname) !== hostname) {
      callback(new Error('Unexpected DNS lookup target'));
      return;
    }
    if (options?.all) callback(null, [pinned]);
    else callback(null, pinned.address, pinned.family);
  }) as typeof dnsLookup;

  return new Promise((resolve, reject) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
    };
    const request = transport(url, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 (jp-drugstore image import)' },
      agent: false,
      family: pinned.family,
      lookup,
      servername: isIP(hostname) ? undefined : hostname,
    }, (response) => {
      response.once('end', finish);
      response.once('close', finish);
      response.once('error', finish);
      const statusCode = response.statusCode ?? 0;
      if (REDIRECT_STATUSES.has(statusCode)) {
        finish();
        response.destroy();
        resolve({ statusCode, headers: response.headers });
        return;
      }

      resolve({
        statusCode,
        headers: response.headers,
        body: response,
        cancel: () => response.destroy(),
      });
    });

    timer = setTimeout(() => request.destroy(new Error('Request timed out')), timeoutMs);
    const onAbort = () => request.destroy(new Error('Client request aborted'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    request.once('close', cleanup);
    request.once('error', (error) => {
      finish();
      reject(error);
    });
    request.end();
  });
}

export async function fetchPublicImage(
  input: string | URL,
  dependencies: { lookupAll?: LookupAll; request?: SafeRequest; signal?: AbortSignal } = {},
): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> {
  const lookupAll = dependencies.lookupAll ?? defaultLookupAll;
  const request = dependencies.request ?? requestPinned;
  const signal = dependencies.signal;
  let current = new URL(input);
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;

  for (let hop = 0; ; hop++) {
    if (signal?.aborted) throw new Error('Client request aborted');
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error('Unsupported URL scheme');
    }
    if (current.username || current.password) throw new Error('Credentials in URL are not allowed');

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error('Request timed out');
    const pinnedAddress = await resolvePublicAddress(current, lookupAll, remainingMs, signal);
    const response = await request(current, pinnedAddress, remainingMs, signal);

    if (REDIRECT_STATUSES.has(response.statusCode)) {
      response.cancel?.();
      const location = response.headers.location;
      if (typeof location !== 'string' || !location) throw new Error('Redirect has no location');
      if (hop >= MAX_REDIRECTS) throw new Error('Too many redirects');
      const next = new URL(location, current);
      if (current.protocol === 'https:' && next.protocol !== 'https:') {
        throw new Error('HTTPS redirect downgrade is not allowed');
      }
      current = next;
      continue;
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.cancel?.();
      throw new Error('Upstream request failed');
    }

    const headerType = response.headers['content-type'];
    const contentType = Array.isArray(headerType) ? headerType[0] : headerType;
    const mimeType = contentType?.split(';', 1)[0].trim().toLowerCase() ?? '';
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) {
      response.cancel?.();
      throw new Error('Unsupported image content type');
    }

    const contentLength = Number(response.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
      response.cancel?.();
      throw new Error('Image is too large');
    }
    if (!response.body) throw new Error('Missing response body');

    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        const buffer = new Uint8Array(chunk);
        size += buffer.byteLength;
        if (size > MAX_BYTES) throw new Error('Image is too large');
        chunks.push(buffer);
      }
    } catch (error) {
      response.cancel?.();
      throw error;
    }

    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (!imageTypeMatchesBytes(mimeType, body)) throw new Error('Image content does not match its declared type');
    return { body, contentType: mimeType };
  }
}
