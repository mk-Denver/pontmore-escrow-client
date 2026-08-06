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
2. You **pick a service** and an **amount in sats**.
3. It generates ephemeral keypairs for the creator **and** a counterparty up
   front, then **creates** the escrow (`single_funder`) declaring the
   counterparty's pubkey in `participant_pubkeys`. The response issues one
   signer-bound, single-use `enrollment_token`; the counterparty **joins** with
   its own token (signed by its own key). Only the creator receives a funding
   invoice.
4. It fetches **funding instructions** and displays the BOLT11 invoice as a
   **QR code** — scan & pay with your Lightning wallet.
5. It **polls** `fund_status` until the escrow is `funded`/`active`.
6. It **releases** funds to the counterparty via `mutual_consent` (signed by
   both participants the client generated) — the service pays out to the
   counterparty's `refund_ln_address`. You can also **refund** to the creator or
   **raise a dispute** (PIP-03).

This client tests **`single_funder` only** — the creator funds the escrow; the
counterparty participates in settlement but does not fund. For mock integration
tests, run the escrow service with `BLINK_MODE=mock`; in the browser, invoices
are real BOLT11 invoices when a real Blink backend is used.

## Netlify deployment

The repository includes a `netlify.toml` that publishes `web/` directly with no
build step. Import the repository in Netlify, or run `netlify deploy --prod`
from the repository root. The selected escrow service must use HTTPS and allow
the deployed Netlify origin through CORS.

## Notes

- The client generates **ephemeral Nostr keypairs** for the creator and
  counterparty, and signs NIP-98 auth + `mutual_consent` release decisions. No
  operator key needed.
- **Real sats move**: you pay the QR invoice from your wallet; on release the
  service pays out to the LN address you gave. Use small amounts for testing.
- The service must be running with a real (or mock) Blink backend and Supabase.
