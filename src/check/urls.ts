/** Whether an address is this machine. Anything that cannot be shown to be is taken as remote. */

export function isLocalHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    name === '::1' ||
    name === '::' ||
    name === '0.0.0.0' ||
    /^127\.\d+\.\d+\.\d+$/.test(name)
  );
}

/** The URL, also for an address written without a scheme, such as `127.0.0.1:9229`. */
export function parseAddress(address: string): URL | undefined {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `tcp://${address}`);
  } catch {
    return undefined;
  }
}

export function isLocalAddress(address: string): boolean {
  const url = parseAddress(address);
  return !!url && isLocalHost(url.hostname);
}

export function portOf(address: string): number | undefined {
  const url = parseAddress(address);
  if (!url) return undefined;
  if (url.port) return Number(url.port);
  return url.protocol === 'http:' ? 80 : url.protocol === 'https:' ? 443 : undefined;
}
