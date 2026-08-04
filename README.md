# Pontmore Escrow Test Client

A web UI that discovers Pontmore escrow services on Nostr and tests all three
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
2. You **pick a service**, a **funding model**, and an **amount in sats**.
3. It **creates** the escrow and automatically **joins** generated counterparties
   with the invitation token. In `single_funder`, the counterparty participates
   in settlement but only the creator receives a funding invoice.
4. It fetches **funding instructions** and displays each BOLT11 invoice as a
   **QR code** — scan & pay with your Lightning wallet.
5. It **polls** `fund_status` until the escrow is `FUNDED`.
6. It **releases** funds to the counterparty via `mutual_consent` (signed by all
   participants the client generated) — the service pays out to the LN address
   you provided.

## Funding models

| Model | Who funds | QR invoices shown |
| --- | --- | --- |
| `single_funder` | Creator only | 1 (creator) |
| `two_party` | Creator + 1 counterparty | 2 (one each) |
| `n_of_m` | Creator + N−1 joiners | N (one per funder); escrow is FUNDED when M are paid |

For `n_of_m` you'll be prompted for threshold (M) and participant count (N) —
these are always client-defined.

The selected funding model is sent explicitly on every create request. This is
important when testing a service whose deployment default is `single_funder`.
For mock integration tests, run the escrow service with `BLINK_MODE=mock`; in
the browser, invoices are real BOLT11 invoices when a real Blink backend is used.

For `two_party` and `n_of_m`, every generated funder has a separate refund
Lightning address. Only participants whose invoices were paid are refunded.
The release payout address is a different value and must not be used as a
participant's refund destination.

The join request therefore sends both `refund_ln_address` and
`payout_ln_address`. The escrow service must preserve the joiner's
`refund_ln_address` on its `escrow_funders` row and use `payout_ln_address` as
the release destination. Older service versions that interpret
`refund_ln_address` as the payout address must be upgraded before testing
multi-funder refunds.

## Netlify deployment

The repository includes a `netlify.toml` that publishes `web/` directly with no
build step. Import the repository in Netlify, or run `netlify deploy --prod`
from the repository root. The selected escrow service must use HTTPS and allow
the deployed Netlify origin through CORS.

### Two-party backend requirements

The browser cannot provide the multi-funder database state. The service backing
the Netlify site must have the current escrow schema applied, especially the
`escrow_funders` table and its indexes. If `single_funder` works but selecting
`two_party` returns HTTP 500, inspect the service logs for errors such as
`relation "escrow_funders" does not exist`, then apply the service repository's
`schema.sql` in Supabase and redeploy or restart the service.

## Notes

- The client generates **ephemeral Nostr keypairs** for each participant and
  signs NIP-98 auth + `mutual_consent` release decisions. No operator key needed.
- **Real sats move**: you pay the QR invoice from your wallet; on release the
  service pays out to the LN address you gave. Use small amounts for testing.
- The service must be running with a real (or mock) Blink backend and Supabase.
