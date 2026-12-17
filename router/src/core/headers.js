// Header rules for the pass-through proxy (RFC 9110 section 7.6.1 hop-by-hop headers).
import * as config from '../config.js';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade']);
// Client credentials for the router never reach the machine, and a client cannot set the upstream token.
const CLIENT_ONLY = new Set(['cookie', 'host', 'authorization', config.UPSTREAM_TOKEN_HEADER, config.EVENT_KEY_HEADER]);

function connectionTokens(headers) {
  return new Set(String(headers.connection ?? '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean));
}

function copyWithout(headers, drop) {
  const named = connectionTokens(headers);
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || named.has(key) || drop.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export const requestHeadersForUpstream = (clientHeaders, upstream) => ({ ...copyWithout(clientHeaders, CLIENT_ONLY), ...upstream });
export const responseHeadersForClient = upstreamHeaders => copyWithout(upstreamHeaders, new Set());
