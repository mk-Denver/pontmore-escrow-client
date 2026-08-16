# Pontmore Escrow Test Client

A web UI that discovers PIP-01 escrow services on Nostr and tests the
`1_of_2` and `2_of_2` two-party funding models with **real Lightning payments**.
The invoice is displayed as a **QR code** in the browser — scan it with any
Lightning wallet to pay. Payouts go to Lightning addresses you provide.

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
   descriptor, fetches the referenced OpenAPI service schema, and derives the
   endpoint, auth scheme, operation paths, state machine, funding models, and
   release decisions from that contract.
3. It creates a `1_of_2` or `2_of_2` escrow and redeems the service-issued
   enrollment token with an ephemeral counterparty key. Both participants get
   an invoice; `1_of_2` activates when either pays, `2_of_2` when both pay.
4. It displays each BOLT11 invoice as a QR code and wallet link.
5. It polls `fund_status` as the creator until the escrow is `active`.
6. It releases via `mutual_consent` signed by the creator and counterparty, or
   refunds each funded participant their contribution. Release pays the sum of
   funded contributions to the counterparty's payout address; refunds return to
   each funder's refund address.

Descriptors without a `service.schema` block remain visible as discovery-only results.
Invocation requires an HTTPS OpenAPI 3 schema that defines the `nostr_http_auth`
security scheme, the canonical lifecycle operations, at least one supported
funding model (`1_of_2` / `2_of_2`), `mutual_consent` release decisions, and
the escrow state machine.

## Netlify deployment

The repository includes a `netlify.toml` that publishes `web/` directly with no
build step. Import the repository in Netlify, or run `netlify deploy --prod`
from the repository root. The selected escrow service must use HTTPS and allow
the deployed Netlify origin through CORS.

## Notes

- The client generates **ephemeral Nostr keypairs** for the creator and counterparty and
  signs NIP-98 auth plus `mutual_consent` release decisions. No operator key is
  needed.
- **Real sats move**: you pay the QR invoice from your wallet; on release the
  service pays out to the LN address you gave. Use small amounts for testing.
- The selected service must be configured to issue and settle real Lightning invoices.
