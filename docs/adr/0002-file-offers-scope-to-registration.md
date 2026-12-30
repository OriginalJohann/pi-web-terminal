# File offers are scoped to the pane's current registration, not the pane

A **file offer** (a pane putting a file where its mirror can download it) is
scoped to the pane's *current registration* — its current pi session — and dies
with it: pi quit, `/new`, `/resume`, `/fork`, `/reload`, pane death, and a
bridge restart all clear it. It deliberately does NOT follow the shared-state
inheritance rule (`rememberSharedState`), even though offers ride the same
registration: visibility is a pane property the user would not want silently
lost, while a downloadable file is a session artifact the agent can re-produce
with one tool call, so stale offers accumulating on long-lived panes would be
worse than a light that goes out.

## Considered options

- **Pane ownership** (inherit like shared state; survive `/new`, `/reload`):
  rejected — the product language ties the offer to the session that produced
  it, and "still downloadable" is not a property a user re-asserts.
- **Viewer ownership** (offer belongs to the phone that opened the stream):
  rejected — it would need per-client state in a one-shared-token product and
  diverge across devices.
