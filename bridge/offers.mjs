// Offer registry for the bridge (Web VII, ticket 01): the in-memory set of
// file offers — a pane's current pi session put a regular file where the
// bridge serves it, and any token holder downloads it by opaque id.
//
// Lifecycle (spec: a file offer is a property of the registration, never of
// the pane): offers die with the registration — deregister (DELETE /sessions,
// /close, liveness sweep) drops that pane's offers via dropSession; a bridge
// restart clears all offers (in-memory only — no TTL, no persistence, no
// un-offer endpoint).
//
// Uniqueness: (offering session, resolved path). Re-offering the same pair
// REPLACES the offer (same id, fresh size/offered-at) — the domain object is
// "this file, current", not a download event, so no duplicate row.
//
// It has no HTTP knowledge: server.mjs translates requests into these calls
// and sends responses (the same convention as registry.mjs).
import crypto from "node:crypto";
import fs from "node:fs";

// Offer size cap: bounds the size of what the agent may offer (NOT transfer
// — there is no upload in this product). maxOfferMb in the user config,
// default 100, absent/malformed -> 100, passed to the bridge child as env
// exactly like historyLimit (MIRROR_MAX_OFFER_MB). Enforced here, at offer
// time, by the bridge — the single source of truth.
const MAX_OFFER_MB = (() => {
  const v = Number(process.env.MIRROR_MAX_OFFER_MB);
  return Number.isFinite(v) && v >= 1 ? v : 100;
})();

// id -> { id, path, name, size, offeredAt, session } — the full entry.
// path is the resolved (canonical) path the offer tracks: the server
// re-resolves and re-stats at serve time, a file deleted/renamed after the
// offer is a 404, and no frozen copy is made at offer time.
const offers = new Map();
// session id -> [offer ids] — the cascade index (dropSession).
const bySession = new Map();

// Offer a file for a session. Returns a discriminated result:
//   { ok: true, offer }  |  { ok: false, reason: "not a regular file" }
//   { ok: false, reason: "file not found" }
//   { ok: false, reason: `file exceeds the ${MAX_OFFER_MB} MiB offer size cap` }
// `path` must already be resolved (canonical) and `session` the offering
// session id (the caller checks registration).
export function offerFile({ session, path, name }) {
  let st;
  try { st = fs.statSync(path); }
  catch { return { ok: false, reason: "file not found" }; }
  if (!st.isFile()) return { ok: false, reason: "not a regular file" };
  if (st.size > MAX_OFFER_MB * 1024 * 1024)
    return { ok: false, reason: `file exceeds the ${MAX_OFFER_MB} MiB offer size cap` };
  const existing = [...offers.values()].find((o) => o.session === session && o.path === path);
  const id = existing ? existing.id : crypto.randomUUID();
  const offer = { id, path, name, size: st.size, offeredAt: new Date().toISOString(), session };
  offers.set(id, offer);
  const ids = bySession.get(session) || [];
  if (!ids.includes(id)) ids.push(id);
  bySession.set(session, ids);
  return { ok: true, offer };
}

// The internal entry behind an opaque id (the serve path re-stats `path`).
export function getOffer(id) {
  return offers.get(id) || null;
}

// The public list shape (GET /offers, the connect-time seed): id, name, size,
// offered-at, session — never the path (the list is token-gated, but the
// path is the machine's filesystem, not the phone's business).
export function listOffers() {
  return [...offers.values()].map(({ id, name, size, offeredAt, session }) =>
    ({ id, name, size, offeredAt, session }));
}

// Deregister cascade: the registration dies, its offers die with it.
export function dropSession(session) {
  const ids = bySession.get(session);
  if (!ids) return;
  for (const id of ids) offers.delete(id);
  bySession.delete(session);
}
