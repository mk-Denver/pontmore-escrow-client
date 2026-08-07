# Pontmore Escrow Test Client

A web UI that discovers PIP-01 escrow services on Nostr and tests all three
funding models with **real Lightning payments**. Invoices are displayed as
**QR codes** in the browser — scan them with any Lightning wallet to pay.
Payouts go to Lightning addresses you provide.

## Quick start

```bash
cd ~/Desktop/pontmore-escrow-client
npm run web
# open http://localhost:5173
```

No dependencies to install — all crypto and QR rendering run client-side in the
browser via CDN imports. The only server-side code is a tiny static file server.

## What it does

1. **Discovers** escrow services by querying Nostr relays for `kind 30361`
   descriptor events (Pontmore protocol).
2. You pick a standalone-sufficient service. The client validates its PIP-01
   descriptor, fetches its HTTPS schema, and derives operation paths, state
   rules, and available funding models from that contract.
3. It creates an escrow and redeems service-issued enrollment tokens with
   ephemeral participant keys. `single_funder` uses one invoice, `two_party`
   uses two, and `m_of_n` uses one per declared participant.
4. It displays every BOLT11 invoice as a QR code and wallet link.
5. It polls `fund_status` as every funding participant until the escrow is
   `active`.
6. It releases via `mutual_consent` signed by all participants, or refunds each
   funded contribution. The release payout address remains separate from every
   participant refund address.

Descriptors without a `service` block remain visible as discovery-only results.
Invocation requires HTTPS, `nostr_http_auth`, the canonical lifecycle
operations, `mutual_consent`, and an OpenAPI 3 schema defining the state machine.
For mock integration tests, run the escrow service with `BLINK_MODE=mock`; in
the browser, invoices are real BOLT11 invoices when a real Blink backend is used.

## Netlify deployment

The repository includes a `netlify.toml` that publishes `web/` directly with no
build step. Import the repository in Netlify, or run `netlify deploy --prod`
from the repository root. The selected escrow service must use HTTPS and allow
the deployed Netlify origin through CORS.

## Notes

- The client generates **ephemeral Nostr keypairs** for every participant and
  signs NIP-98 auth plus `mutual_consent` release decisions. No operator key is
  needed.
- **Real sats move**: you pay the QR invoice from your wallet; on release the
  service pays out to the LN address you gave. Use small amounts for testing.
- The service must be running with a real (or mock) Blink backend and Supabase.
