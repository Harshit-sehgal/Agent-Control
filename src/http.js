/** HTTP primitives shared by the server and every route module: the error
 * helper, JSON responses with the security headers, bounded body readers and
 * the same-origin check. Nothing here knows about routes or the store. */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {fail} from '../shared/errors.js';

export {fail};

/** A flag an operator writes as `HSTS=true` must not silently turn the header
 * off: the sibling SMTP flag is spelled the same way, and the unsafe outcome is
 * the one that needs no warning to be noticed. Unrecognised values fall through
 * to the PUBLIC_ORIGIN check rather than failing open. */
const on = value => /^(1|true|on|yes)$/i.test(String(value || '').trim());
export const HSTS_ENABLED = on(process.env.HSTS) || String(process.env.PUBLIC_ORIGIN || '').startsWith('https://');
export const SECURITY = {'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer',...(HSTS_ENABLED?{'Strict-Transport-Security':'max-age=31536000; includeSubDomains'}:{})};

/** Bodies at least this large are gzipped for a client that accepts it. Below
 * it the header and the CPU cost more than the bytes saved. */
export const GZIP_MIN = 8 * 1024;
export const acceptsGzip = req => /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
/** A JSON answer. A large body travels gzipped when the request (`res.req`,
 * which Node sets on every response) accepts it. A 304 has no body at all. */
export function send(res,status,value,headers={}){
  const req=res.req,head={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...SECURITY,...headers};
  if(status===304){delete head['Content-Type'];res.writeHead(304,head);return res.end();}
  const body=JSON.stringify(value);
  if(req&&body.length>=GZIP_MIN&&acceptsGzip(req)){
    // Compressed on the thread pool: a multi-megabyte snapshot must not hold
    // the event loop. The returned promise settles once the body is sent.
    return new Promise(resolve=>zlib.gzip(body,{level:6},(error,packed)=>{
      if(error){res.writeHead(status,head);res.end(body);}
      else{res.writeHead(status,{...head,'Content-Encoding':'gzip',Vary:'Accept-Encoding'});res.end(packed);}
      resolve();
    }));
  }
  res.writeHead(status,head);res.end(body);
}

/** Whether the operator says a reverse proxy is in front (TRUST_PROXY=1). Only then are forwarded headers believed. */
export const trustProxy = () => process.env.TRUST_PROXY === '1';
/** The address a request came from. Behind a proxy the socket is the proxy, so the forwarded address is used, and the
 * rightmost entry is the one the proxy appended: the leftmost is whatever the client sent. */
export function clientIpOf(req) {
  if (trustProxy()) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(h => h.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return req.socket?.remoteAddress || 'unknown';
}
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Whether the proxy in front says it spoke HTTPS: `X-Forwarded-Proto` trimmed, in any letter case, and exactly
 * `https`. A list ("https, http") is not believed: a proxy that appends turns a client's own "https" into one. Only
 * meaningful when `trustProxy()` is on, since otherwise any client can send the header. */
export const forwardedHttps = req => {
  const v = req?.headers?.['x-forwarded-proto'];
  return typeof v === 'string' && v.trim().toLowerCase() === 'https';
};
/** Whether what this request carries cannot be read on the way: TLS to this process, a trusted proxy that says it
 * spoke https, or the owner's own computer (a loopback peer that no proxy relayed, from a page on a loopback
 * address). Passwords and codes are accepted only then. */
export function secureRequest(req) {
  if (req.socket?.encrypted === true) return true;
  const h = req.headers || {};
  if (trustProxy()) return forwardedHttps(req);
  if (!LOOPBACK.has(req.socket?.remoteAddress)) return false;
  if (h['x-forwarded-for'] || h.forwarded || h['x-real-ip']) return false;
  try { return LOOPBACK_HOSTS.has(new URL(String(h.origin)).hostname); } catch { return false; }
}
/** Refuse a secret typed over a connection that is not safe. Call before anything is queued or run. */
export function requireSecureSecret(req, body) {
  if (body?.secret === true && !secureRequest(req)) fail('Passwords and codes are only sent over HTTPS or from this computer.', 403);
}
export function cookie(req, key) {
  const found = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(key + '='));
  return found?.slice(key.length + 1);
}

/** Compare two secrets without leaking where they differ. */
export function timingEqual(a, b) {
  const h1 = crypto.createHash('sha256').update(String(a)).digest(), h2 = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(h1, h2);
}

/** Reject a browser write that comes from another origin. */
export function checkOrigin(req) {
  if (!['POST', 'PATCH', 'DELETE', 'PUT'].includes(req.method)) return;
  const origin = req.headers.origin;
  if (!origin) return; // Nonbrowser clients still require an authenticated session.
  const possible = [`http://${req.headers.host}`, `https://${req.headers.host}`, process.env.PUBLIC_ORIGIN].filter(Boolean);
  if (!possible.includes(origin)) fail('Cross-origin request rejected.', 403);
}

/** Raw bytes of a request body, bounded. The agent protocol signs exactly the
 * bytes it sends, so those routes parse JSON only after the signature check. */
export async function rawBody(req, limit = 64 * 1024) {
  let total = 0; const chunks = [];
  for await (const chunk of req) { total += chunk.length; if (total > limit) fail('Request too large.', 413); chunks.push(chunk); }
  return Buffer.concat(chunks).toString('utf8');
}
export function safeJson(raw) {
  let value;
  try { value = JSON.parse(raw || '{}'); } catch { fail('Invalid JSON.', 400); }
  // A literal `null`, a number or a string parses fine but breaks every reader that takes fields off it — a
  // body-shape mistake must be a 400 said here, not a TypeError the dispatcher answers 500.
  if (value === null || typeof value !== 'object') fail('Body must be a JSON object.', 400);
  return value;
}
