# Pontmore Escrow Test Client

A simple CLI that discovers Pontmore escrow services on Nostr and tests all three
funding models with **real Lightning payments**. Invoices are displayed as
**QR codes** in the terminal — scan them with any Lightning wallet to pay.
Payouts go to Lightning addresses you provide.

## Quick start

```bash
cd ~/Desktop/pontmore-escrow-client
npm install
cp .env.example .env        # edit if needed
node index.js
```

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

## Commands

```bash
node index.js                 # interactive: discover → select → test
node index.js discover        # just list escrow services found on Nostr
```

## Environment (`.env`)

| Variable | Description |
| --- | --- |
| `NOSTR_RELAYS` | Comma-separated relays for discovery (default: `wss://nos.lol,wss://relay.damus.io`). |
| `SERVICE_ENDPOINT` | Skip discovery and use this endpoint directly (e.g. `https://standalone-escrow.onrender.com/pontmore/v1`). |
| `MY_LN_ADDRESS` | Your default Lightning address for refunds/payouts (prompted if blank). |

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
