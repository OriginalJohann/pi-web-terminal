# Web VII, ticket 01 — Bridge offer core: offer in, bytes out

Source: `.scratch/07-file-offers/issues/01-bridge-offer-core.md`
(seam: the real bridge over HTTP/WS in `test/bridge.test.mjs` — the spec's
pinned seam #1; no new seams)

## Design

- New deep module `bridge/offers.mjs`: the offer registry.
  - In-memory, same lifecycle as the session registry: dropped on
    deregister (cascade via `dropSession`), cleared on restart, no TTL,
    no persistence, no un-offer endpoint.
  - Keyed per (session, canonical path): re-offer REPLACES (same id, fresh
    size/offered-at, never a duplicate).
  - Opaque ids (no path in any URL).
  - `offerFile({ session, path, name })` returns a discriminated result:
    ok / "not a regular file" (directory) / "file not found" (missing) /
    "file exceeds the offer size cap" (over cap, cap named in MiB) — the
    cap from `MIRROR_MAX_OFFER_MB` (default 100, absent/malformed → 100),
    enforced at offer time by the bridge (single source of truth).
  - `getOffer(id)` → internal entry (id, path, name) for the serve path.
  - `listOffers()` → public shape (id, name, size, offeredAt, session).
  - `dropSession(session)` → cascade; export is the same testability
    convention as registry.mjs.
- `bridge/server.mjs` wires the three endpoints (thin router, per the file's
  existing convention):
  - `POST /offers` — loopback-only, no auth (same gate as POST /sessions).
    Requires the offering session to be registered (404 unknown session,
    400 missing fields). 404 not found / 400 not a regular file /
    413 over cap (cap named).
  - `GET /offers` — token-gated; the connect-time seed shape:
    `{ offers: [ {id, name, size, offeredAt, session} ] }`, empty list
    before any offer.
  - `GET /offers/:id` — token-gated, opaque id only; re-stat at serve time
    (path gone → 404); `Content-Disposition: attachment` with the display
    name.
- Deregister cascades: DELETE /sessions, the close endpoint, and the
  liveness sweep all drop that pane's offers (the offers live behind the
  same lifecycle points that already drop the registration).

## Checkboxes

- [ ] loopback offer POST → opaque id; re-offer of same (session, path) → SAME id (replace)
- [ ] non-loopback offer POST rejected (loopback-only gate)
- [ ] directory + missing-path offers refused with distinct errors
- [ ] cap: default 100 applies with no config; env override changes it (small cap, small file)
- [ ] token-gated file GET serves bytes + attachment; wrong/missing token rejected; unknown id → 404 (no path in URL)
- [ ] file deleted/renamed after the offer → 404 on download (re-stat at serve time)
- [ ] offer-list GET shape (id/name/size/offeredAt/session), token-gated, empty before any offer
- [ ] deregister drops that pane's offers; fresh bridge start has none (in-memory)
- [ ] full suite green (`npm run check`)

## Status: in progress
