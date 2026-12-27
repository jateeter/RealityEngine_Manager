// The approver of an ACS ask, from the request's TLS client certificate
// (RealityEngine_Manager#473; owner, 2026-12-26: the v0.0.3 stand-in until a
// Solid-OIDC WebID reviewer decides in the lifecycle, localAssetStorageStack#77).
//
// GOV07 needs an approver who is authenticated, not one the request names. The
// identity is the lane CA-verified certificate's approver SAN,
// `URI:urn:re:approver:<name>`, which RealityEngine_CI's re_pki.py writes only
// for `issue NAME --kind client --approver`. A harness, service or engine
// certificate carries none, so it cannot approve, however it authenticates.

import type { IncomingMessage } from 'http';
import type { TLSSocket } from 'tls';

export const APPROVER_URI_PREFIX = 'urn:re:approver:';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type ApproverIdentity =
  | { ok: true; approver: string }
  | { ok: false; status: 401 | 403; error: string };

/** The approver names in a certificate's subjectaltname string (Node's format). */
export function approverNamesFromSan(subjectaltname: string | undefined): string[] {
  if (!subjectaltname) return [];
  const out: string[] = [];
  for (const raw of subjectaltname.split(',')) {
    const entry = raw.trim();
    if (!entry.startsWith('URI:')) continue;
    const uri = entry.slice(4);
    if (!uri.startsWith(APPROVER_URI_PREFIX)) continue;
    const name = uri.slice(APPROVER_URI_PREFIX.length);
    if (NAME_RE.test(name)) out.push(name);
  }
  return out;
}

/**
 * The approver this request authenticates as, or why it does not. Needs TLS with
 * a client certificate the lane CA verified (socket.authorized) carrying exactly
 * one approver SAN.
 */
export function approverFromRequest(req: IncomingMessage): ApproverIdentity {
  const socket = req.socket as Partial<TLSSocket>;
  if (typeof socket.getPeerCertificate !== 'function') {
    return { ok: false, status: 401, error: 'an approval needs an approver certificate: this listener is not TLS' };
  }
  const peer = socket.getPeerCertificate();
  if (!peer || Object.keys(peer).length === 0) {
    return { ok: false, status: 401, error: 'an approval needs an approver certificate: none was presented' };
  }
  if (socket.authorized !== true) {
    return { ok: false, status: 401, error: 'an approval needs an approver certificate the lane CA verifies' };
  }
  const names = approverNamesFromSan(peer.subjectaltname);
  if (names.length !== 1) {
    return {
      ok: false,
      status: 403,
      error: names.length === 0
        ? 'this client certificate is not an approver certificate (no urn:re:approver: SAN)'
        : 'this client certificate names more than one approver',
    };
  }
  return { ok: true, approver: names[0] };
}
