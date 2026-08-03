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
3. It **creates** the escrow and (for multi-party) **joins** counterparties.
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

## Notes

- The client generates **ephemeral Nostr keypairs** for each participant and
  signs NIP-98 auth + `mutual_consent` release decisions. No operator key needed.
- **Real sats move**: you pay the QR invoice from your wallet; on release the
  service pays out to the LN address you gave. Use small amounts for testing.
- The service must be running with a real (or mock) Blink backend and Supabase.
