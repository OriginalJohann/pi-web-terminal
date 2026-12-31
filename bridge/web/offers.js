// Pure client offer-list logic for the phone UI (Web VII, ticket 04).
// Kept free of DOM so the same functions run in node (test/bridge.test.mjs)
// and in the browser (index.html, <script type="module">) — same convention
// as frames.js/commands.js.
//
// Input is the FULL offer list: the connect-time seed from GET /offers or
// the {type:"files"} frame payload (ticket 02) — row shape { id, name,
// size, offeredAt, session } (the client never sees paths). A file offer
// lives and dies with its session; re-offering replaces (latest bytes
// win), so the list is exactly "what is downloadable right now" and the
// mail light is a pure function of it — nothing is consumed.

// Filter the full list to one session (the open stream's). List order
// preserved; absent/malformed list → [] (never throws).
export function offersFor(list, session) {
  return (list || []).filter((o) => o && o.session === session);
}

// The replace: upsert by id. The {type:"files"} frame and the connect-time
// seed both carry the full list, so the phone cannot tell an offer from a
// re-offer by kind — the bridge already replaced the entry server-side
// (same id, fresh bytes win), and the client must keep ONE row per id with
// the fresh size/offered-at in place (list order stable), never two.
export function applyOffer(list, offer) {
  const rows = list ? [...list] : [];
  const i = rows.findIndex((o) => o && o.id === offer.id);
  if (i >= 0) rows[i] = offer;
  else rows.push(offer);
  return rows;
}

// The "gone" transition: a download 404 (the file was deleted or renamed on
// the machine after the offer) drops the row from the list. Dropping an
// absent id is a no-op; absent list drops to empty.
export function dropOffer(list, id) {
  return (list || []).filter((o) => o && o.id !== id);
}

// The mail light: lit ⇔ the open stream's session has at least one offer.
// Availability, not unread — nothing is consumed, so the light is a pure
// function of (list, session): the button's grey+inert state is the UI's
// rendering of exactly this (ticket 05).
export function offerLight(list, session) {
  return offersFor(list, session).length > 0;
}
