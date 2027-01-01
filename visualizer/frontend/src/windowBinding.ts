/** Each browser window owns its routing context; backend defaults are not state. */
import axios, { CanceledError, type AxiosRequestConfig } from 'axios';

export const WINDOW_INSTANCE_KEY = 're:window-instance';
export const BINDING_HEADER = 'X-RE-Instance';
const valid = (id: string) => /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : 'invalid-window-binding';

export function readWindowInstance(): string | null {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  if (url.searchParams.has('instance')) return valid(url.searchParams.get('instance') ?? '');
  try { const id = window.sessionStorage.getItem(WINDOW_INSTANCE_KEY); return id ? valid(id) : null; } catch { return null; }
}
export function writeWindowInstance(id: string | null): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (id === null) url.searchParams.delete('instance'); else url.searchParams.set('instance', valid(id));
  window.history.replaceState(window.history.state, '', url);
  try { if (id === null) window.sessionStorage.removeItem(WINDOW_INSTANCE_KEY); else window.sessionStorage.setItem(WINDOW_INSTANCE_KEY, valid(id)); } catch { /* private mode */ }
}
export function instanceHeaders(id = readWindowInstance()): Record<string, string> { return id ? { [BINDING_HEADER]: id } : {}; }
// Cross-instance reads: answered for every engine, so a binding switch never supersedes them.
// Keep in step with the backend's binding bypass (universe routes, Manager#500), which
// classifies req.path: match the request's own pathname, never its query or fragment.
const UNIVERSE_PATHS = [
  /^\/api\/engines$/,
  /^\/api\/engine\/[^/]+\/(?:health|clock)$/,
  /^\/api\/universe(?:\/.*)?$/,
  // localAI is one per universe, not per engine (#298), and its panel is in the Universe view.
  /^\/api\/localai-panel(?:\/.*)?$/,
];
function requestPath(input: string | URL | Request): string | null {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try { return new URL(raw, window.location.href).pathname; } catch { return null; }
}
export function universeRequest(input: string | URL | Request): boolean {
  const path = requestPath(input);
  return path !== null && UNIVERSE_PATHS.some(re => re.test(path));
}
export function createBoundHttp(config: AxiosRequestConfig = {}) {
  const client = axios.create(config);
  client.interceptors.request.use(request => {
    const id = readWindowInstance();
    if (id) request.headers.set(BINDING_HEADER, id);
    return request;
  });
  client.interceptors.response.use(response => {
    const id = response.config.headers.get(BINDING_HEADER) ?? null;
    if (!universeRequest(client.getUri(response.config)) && id !== readWindowInstance()) throw new CanceledError('Superseded instance response');
    return response;
  });
  return client;
}
export async function boundFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const id = readWindowInstance(); const headers = new Headers(init.headers);
  if (id) headers.set(BINDING_HEADER, id);
  const response = await fetch(input, { ...init, headers });
  if (!universeRequest(input) && id !== readWindowInstance()) throw new DOMException('Superseded instance response', 'AbortError');
  return response;
}
export function boundSocketUrl(): string {
  const url = new URL('/ws', window.location.href); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const id = readWindowInstance(); if (id) url.searchParams.set('instance', id);
  return url.toString();
}
export function engineStorageKey(base: string, id = readWindowInstance()): string { return `${base}:${encodeURIComponent(id ?? 'unbound')}`; }
export function instanceWindowUrl(id: string): string { const url = new URL(window.location.href); url.searchParams.set('instance', valid(id)); return url.toString(); }
