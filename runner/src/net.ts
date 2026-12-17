// Network helpers: errors that say which service failed, and a POST without fetch's hidden 5-minute limit.
import http from 'node:http';
import https from 'node:https';

/** Turn a bare "fetch failed" into "<service>: fetch failed (<cause>)". */
export function networkError(service: string, e: unknown): Error {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  const cause = err.cause?.code ?? err.cause?.message;
  return new Error(`${service}: ${err.name === 'TimeoutError' ? 'no answer in time' : err.message}${cause ? ` (${cause})` : ''}`, { cause: e });
}

/** fetch, with network errors named after the service. */
export async function fetchFrom(service: string, url: string, init?: RequestInit): Promise<Response> {
  try { return await fetch(url, init); } catch (e) { throw networkError(service, e); }
}

/**
 * POST JSON and wait up to `timeoutMs` for the reply. Node's fetch gives up after 5 minutes without response
 * headers, whatever its AbortSignal says, and a video render on the small server can take longer.
 */
export function postJson(service: string, url: string, body: unknown, headers: Record<string, string>, timeoutMs: number): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = (url.startsWith('https:') ? https : http).request(url, { method: 'POST', headers: { ...headers, 'Content-Length': data.length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', (e) => { clearTimeout(timer); reject(networkError(service, e)); });
      res.on('end', () => {
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }); }
        catch { reject(new Error(`${service}: HTTP ${res.statusCode}, reply was not JSON: ${text.slice(0, 150)}`)); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 60_000)} minutes`)), timeoutMs);
    req.on('error', (e) => { clearTimeout(timer); reject(networkError(service, e)); });
    req.end(data);
  });
}
