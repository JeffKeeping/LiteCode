import dns from 'node:dns/promises';
import net from 'node:net';

export function isPrivateOrLoopbackIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe80:')) {
    return true;
  }
  const v4 = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;
  if (net.isIPv4(v4)) {
    const parts = v4.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata 169.254.169.254
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true; // CGNAT
  }
  return false;
}

/**
 * Validates outbound Webhook URL against SSRF (blocks localhost, loopback, private subnets, link-local metadata).
 */
export async function validateWebhookUrlSsrf(rawUrl: string): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `Invalid hook URL: ${rawUrl}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `Unsupported webhook protocol: ${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === 'metadata.google.internal') {
    return { ok: false, reason: `SSRF blocked: forbidden hostname "${host}"` };
  }
  if (net.isIP(host)) {
    if (isPrivateOrLoopbackIp(host)) {
      return { ok: false, reason: `SSRF blocked: private/loopback IP "${host}"` };
    }
    return { ok: true, url: parsed };
  }

  try {
    const records = await dns.lookup(host, { all: true });
    for (const rec of records) {
      if (isPrivateOrLoopbackIp(rec.address)) {
        return {
          ok: false,
          reason: `SSRF blocked: host "${host}" resolved to private/loopback IP "${rec.address}"`,
        };
      }
    }
  } catch {
    // Allow DNS failure to surface as normal network error later, or fail closed if desired
    return { ok: false, reason: `SSRF guard: could not resolve hostname "${host}"` };
  }
  return { ok: true, url: parsed };
}
