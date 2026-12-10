// Validation and classification of configured server endpoints. Prompts and
// source code are sent to these URLs, so anything that is not on this machine
// needs the user's explicit consent.

export type EndpointKind = 'local' | 'private' | 'remote';

export interface Endpoint {
  /** Normalised base URL without a trailing slash, used for requests. */
  baseUrl: string;
  /** scheme://host:port, used to remember consent. */
  origin: string;
  kind: EndpointKind;
}

export function validateEndpoint(raw: string): Endpoint {
  const text = String(raw ?? '').trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`Invalid endpoint "${text}": it must be an http(s) URL such as http://127.0.0.1:11434.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid endpoint "${text}": it must be an http(s) URL such as http://127.0.0.1:11434.`);
  }
  if (url.username || url.password) {
    throw new Error(`Invalid endpoint "${url.origin}": do not put credentials in the URL. Use the API key command instead.`);
  }
  if (url.search || url.hash || text.endsWith('?') || text.endsWith('#')) {
    throw new Error(`Invalid endpoint "${url.origin}": remove the query string or fragment.`);
  }
  const path = url.pathname.replace(/\/+$/, '');
  return { baseUrl: `${url.origin}${path}`, origin: url.origin, kind: classifyHost(url.hostname) };
}

export function needsConsent(endpoint: Endpoint, approvedOrigins: readonly string[]): boolean {
  return endpoint.kind !== 'local' && !approvedOrigins.includes(endpoint.origin);
}

function classifyHost(hostname: string): EndpointKind {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)) {
    return 'local';
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) {
      return 'private';
    }
    return 'remote';
  }
  if (host.endsWith('.local') || /^f[cd][0-9a-f]{2}:/.test(host)) {
    return 'private';
  }
  return 'remote';
}
