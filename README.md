# MiniRail

[![MiniRail checks](https://github.com/wureny/miniRail/actions/workflows/checks.yml/badge.svg)](https://github.com/wureny/miniRail/actions/workflows/checks.yml)

**100 paid API calls, 2 Ethereum transactions.** An owner sets spending rules for an agent. The agent locks 1 RUSD in a channel, buys 100 simulated ETH quotes at 0.01 RUSD each and signs a running total. The merchant collects the final amount on Ethereum Sepolia. I built MiniRail for my blockchain course at NYU Tandon.

[Open the website](https://minirail-ashen.vercel.app/) · [Paper draft](docs/paper.md) · [Experiment data](docs/experiments/) · [Test results](https://github.com/wureny/miniRail/actions/workflows/checks.yml)

## Quick verification · no wallet or installation required

| What to open | What to do | Expected result |
|---|---|---|
| [How it works](https://minirail-ashen.vercel.app/#/how) | Click **Try the API** to make an unpaid request. | The live API replies HTTP 402 and asks for 0.01 RUSD. |
| [Recorded demo](https://minirail-ashen.vercel.app/#/merchant) | Click **Replay 100 calls**. Drag the slider or expand the log. | The signed total rises by 0.01 RUSD per call. The second transaction settles 1.00 RUSD. |
| [Channel #1](https://minirail-ashen.vercel.app/#/merchant) | Click **Verify on Sepolia**. Inspect **Open** and **Settle** on Etherscan. | The two receipts, final voucher signer and token transfer match the recorded run. |
| [Owner console](https://minirail-ashen.vercel.app/#/owner) | Click **Check 3 receipts**. | A deposit exceeds the budget and reverts. The owner pauses the wallet. The next direct payment reverts. |
| [GitHub Actions](https://github.com/wureny/miniRail/actions/workflows/checks.yml) | Open a completed run, then **Solidity tests**. | Inspect the unit, fuzz and invariant tests. The other job checks the merchant code, saved log and web build. |

The replay uses a [saved merchant log](docs/experiments/channel-1.json). Sepolia confirms the deposit and payout. The 100 individual requests are off-chain. The live tabs show current state and may show different channels. The two transactions exclude setup and separate policy experiments. If a public RPC is unavailable, use the [receipt links below](#results).

### Optional command-line verification

With Node 22+ and a clone of this repo, run the same read-only checks without a private key or RPC configuration.

```bash
npm ci --prefix offchain
npm ci --prefix web
npm run verify
```

[Verification code](web/src/lib/verify.ts) · [Evidence and limitations](docs/experiments/README.md) · [Full local setup](#run-it-locally)

## The problem

AI agents are starting to pay for APIs and data per request, for example through Coinbase's x402 protocol, which revives the HTTP status code `402 Payment Required`. Two problems show up:

1. **Control.** An agent that holds a key holds the money. A bug or a stolen key can spend all of it.
2. **Cost.** Gas for a separate transaction can exceed the value of a one-cent payment.

## What MiniRail does

| Contract | Job |
|---|---|
| [`RailUSD`](contracts/src/RailUSD.sol) | Test stablecoin (6 decimals). Implements EIP-2612 `permit` and EIP-3009 `transferWithAuthorization` / `receiveWithAuthorization` / `cancelAuthorization`. |
| [`AgentWallet`](contracts/src/AgentWallet.sol) | Holds the owner's money. The agent key can only `openChannel` or `pay`, and both are checked against a daily budget, a per-merchant daily cap, a merchant allowlist and a pause switch. |
| [`PaymentChannel`](contracts/src/PaymentChannel.sol) | One-way channels. The payer locks a deposit; the agent signs cumulative EIP-712 vouchers off-chain; the merchant settles the newest one; the payer reclaims the rest after a timeout. |

Thin off-chain pieces:

- [`offchain/src/app.ts`](offchain/src/app.ts): an API that answers `402 Payment Required` with its price until the request carries a valid voucher.
- [`offchain/src/agent.ts`](offchain/src/agent.ts): a plain script (no LLM) that calls the API in a loop, signs vouchers and stops when its budget runs out.
- [`web/`](web): the web app with an owner console, a merchant dashboard and a "How it works" page.

## Architecture

```mermaid
flowchart LR
  subgraph Human
    O[Owner<br/>browser wallet]
  end
  subgraph Offchain[Off-chain]
    A[Agent script<br/>agent key]
    M[Merchant API<br/>HTTP 402]
  end
  subgraph Ethereum[Ethereum Sepolia]
    W[AgentWallet<br/>budget, caps, allowlist, pause]
    C[PaymentChannel<br/>deposits, vouchers, timeout]
    T[RailUSD<br/>EIP-2612 + EIP-3009]
  end

  O -- "fund with permit, set rules, pause" --> W
  A -- "1. GET /api/quote" --> M
  M -- "2. 402 + price" --> A
  A -- "3. openChannel (tx 1)" --> W
  W -- "rules pass: lock deposit" --> C
  A -- "4. GET + signed voucher, x100, no tx" --> M
  M -- "5. settle newest voucher (tx 2)" --> C
  C -- "pay merchant / refund wallet" --> T
```

One paid request on the wire:

```
GET /api/quote                                 ->  402  { accepts: [{ scheme: "minirail-channel", maxAmountRequired: "10000", payTo, asset, extra: { channelContract } }] }
GET /api/quote   X-PAYMENT: base64({ scheme, payload: { channelId, cumulativeAmount, signature } })
                                               ->  200  { symbol: "ETH", price: ... }
```

The voucher is the EIP-712 struct `Voucher(uint256 channelId, uint256 cumulativeAmount)` under the domain `{ name: "MiniRail PaymentChannel", version: "1", chainId, verifyingContract }`. The amount is a running total, so the merchant only keeps the newest voucher and an old one can never pay twice.

**Relation to x402.** The request and response shape follows x402 (a 402 response with an `accepts` list, payment in a header as base64 JSON). The payment scheme, `minirail-channel`, is our own. MiniRail does not use the official x402 facilitator or its `exact` scheme, and its header names follow the first version of x402 rather than the current one.

## Results

Gas for 100 paid calls on Sepolia, using three receipts per direct method and one measured open/settle pair (`npm run agent -- bench`, saved in [`docs/gas-sepolia.json`](docs/gas-sepolia.json)):

| Method | Transactions | Gas |
|---|---|---|
| EIP-3009 `transferWithAuthorization` per call (how x402's `exact` scheme settles) | 100 | 16,197,300 |
| `AgentWallet.pay` per call | 100 | 8,237,900 |
| **One MiniRail channel** ([open](https://sepolia.etherscan.io/tx/0x42c55f8e79f0f412bcc76aad304a4308b35b3c9ce4711113c5516132133233fd) 441,206 + [settle](https://sepolia.etherscan.io/tx/0x919bfe6d91068d8966b891a22e064beccc9933a0bf71033ea94c313871a6f9c4) 74,961) | **2** | **516,167** |

The estimated saving against individual EIP-3009 transfers is **96.8%**. Each per-call total projects the mean of three receipts to 100 payments. The channel benchmark used channel #4 with a 0.03 RUSD deposit and one settlement. At those costs a channel is cheaper from the fourth call.

The 100-call experiment used channel #1, the wallet’s first opening. It used 832,898 + 161,289 = **994,187 gas**, a **93.9%** saving against the same projected baseline. Local Anvil measurements are recorded [separately](docs/gas-local.json).

Three separate checks on Sepolia follow. A failed receipt confirms a revert. Error names were checked by replaying the transaction inputs against historical state.

| Moment | Transactions |
|---|---|
| 100 paid calls, 2 transactions | [open channel #1](https://sepolia.etherscan.io/tx/0x9b904a1a20b647b034945a055e78e52c9a4f2d415b9adabe3650770c7f3b6a78), [settle 1 RUSD](https://sepolia.etherscan.io/tx/0x999215e0b71320d253f4a04480a790cc2a33c53e70e32c56c553fd4294446746) |
| Agent exceeds the daily budget | [reverted: `DailyBudgetExceeded`](https://sepolia.etherscan.io/tx/0xaa5123f2a9eb5df8ce8383e8bb9ec757ddc59e2963defb15f4b9dc11b4c16c0d) |
| Owner pauses, next payment fails | [pause](https://sepolia.etherscan.io/tx/0x6ba07a8ea90e2dea9ec509f914111608c5d417cdd52d6f84370cfda9946f1bda), [reverted: `WalletPaused`](https://sepolia.etherscan.io/tx/0x629c6bf7aceaab117087e514bfe3204f3b08945d2e741728e7b355833903569f) |

## Deployed contracts (Sepolia)

Deployed on 17 December 2026 (see [`deployments/11155111.json`](deployments/11155111.json)). The source of all three contracts is verified on Sepolia Etherscan; open the "Contract" tab on each address below.

| Contract | Address |
|---|---|
| RailUSD | [`0x2d50295C3031b87153a8cDB22D699A72F38C02bA`](https://sepolia.etherscan.io/address/0x2d50295C3031b87153a8cDB22D699A72F38C02bA) |
| PaymentChannel | [`0xED9D18890ebD246DbDc931C5E89566a2cb8cbB19`](https://sepolia.etherscan.io/address/0xED9D18890ebD246DbDc931C5E89566a2cb8cbB19) |
| AgentWallet | [`0xF2881d626fA5A0867E522d2A5B558CA6B3D43d82`](https://sepolia.etherscan.io/address/0xF2881d626fA5A0867E522d2A5B558CA6B3D43d82) |

Owner [`0xC537…E5Ae`](https://sepolia.etherscan.io/address/0xC537371C2099a6cef383ba6Fc05C242F3622E5Ae), agent key [`0xf419…3dc6`](https://sepolia.etherscan.io/address/0xf419544c696342724f20bD53f0940C34A5Ec3dc6), merchant [`0xf3A4…2D43`](https://sepolia.etherscan.io/address/0xf3A45d416e1c846D6449b0c95fEfa6e85Bc42D43).

## Run it locally

Install [Foundry](https://getfoundry.sh/) and Node 22+ first. The local demo uses Anvil's publicly known test accounts. No `.env` is needed for this walkthrough. Never fund those accounts on a public network.

```bash
git clone https://github.com/wureny/miniRail.git
cd miniRail
export PATH="$HOME/.foundry/bin:$PATH"
cd contracts && forge install foundry-rs/forge-std@v1.18.0 OpenZeppelin/openzeppelin-contracts@v5.7.0 --no-git && cd ..
npm run install:all
```

Run the following blocks in separate terminals from the project root, keeping the chain and API running.

```bash
npm run chain          # local chain on port 8546, one block every 2 seconds
```

```bash
npm run deploy:local   # deploys, funds the wallet, writes addresses for all packages
NETWORK=local npm run merchant       # merchant API on http://localhost:8402
```

```bash
VITE_CHAIN=local npm run web         # web app on http://localhost:5173
```

### Browser walkthrough on Anvil

1. Open the app, choose **Owner** and open **Owner console**. Deployment already funded the wallet with 20 RUSD and set a 5 RUSD daily budget and 3 RUSD merchant cap. To try funding, click **Fund**, enter an amount, and select **Fund with permit**.
2. Click **Run 100 calls**. The browser requests an HTTP 402 quote, opens a fresh 1 RUSD channel and asks the local Anvil test agent to sign 100 cumulative vouchers at 0.01 RUSD each. Keep the tab open. The endpoint returns simulated market data. The local transfers are real contract executions on Anvil.
3. Watch **Merchant dashboard** until the counter reaches 100. Select **Merchant** and click **Settle 1.00 RUSD**. The selected channel should show 2 transactions, 1.00 RUSD received and zero unsettled. Anyone can submit settlement, but the funds always go to the merchant. Only the merchant can close early.
4. **Test overspend** simulates an excessive deposit with the contract. Expect `DailyBudgetExceeded`. For a mined failed transaction use the CLI below.
5. Select **Owner**, start another run, switch to **Owner console** while it runs, and press **Pause agent**. The API rejects requests once it reads the confirmed pause. **Test paused payment** simulates a direct payment and shows `WalletPaused`. The merchant can still settle earlier vouchers and refund the unused balance. Resume the agent before the next run.

The local browser runner requires unlocked Anvil accounts, a loopback RPC, and the default price. For Sepolia, use the CLI below for the agent and a browser wallet for owner actions and settlement. Each new full run commits another 1 RUSD against both daily limits, even after a refund. The dashboard defaults to the newest channel and lists earlier runs under **Channel history**.

### The three demo moments

```bash
npm run agent -- run --calls 100 --delay 150   # 1. 100 paid calls, 1 transaction. Then press Settle in the merchant dashboard: transaction 2.
npm run agent -- overspend                     # 2. asks for more than the daily budget: DailyBudgetExceeded
npm run agent -- run --calls 20 --delay 300    # 3. press Pause in the owner console while this runs: the next call is refused,
npm run agent -- pay                           #    and an on-chain payment reverts with WalletPaused
```

Other commands: `npm run agent -- status`, `npm run agent -- settle [--close]`, `npm run agent -- bench`.

## Deploy to Sepolia

1. Copy `.env.example` to `.env` and fill in `SEPOLIA_RPC_URL`, `DEPLOYER_PRIVATE_KEY`, `AGENT_PRIVATE_KEY`, `MERCHANT_ADDRESS` and `ETHERSCAN_API_KEY`. The deployer and the agent each need a little Sepolia ETH. `.env` is git-ignored; never commit it.
2. `npm run deploy:sepolia` deploys, verifies on Etherscan and regenerates the address files. It sends one transaction at a time, because an owner account with an EIP-7702 delegation (a MetaMask smart account) may only have one transaction pending. If a broadcast stops part-way, continue it with `npm run deploy:sepolia -- --resume`.
3. Set `NETWORK=sepolia` in `.env`, then run `npm run merchant`, `npm run web` and the agent commands exactly as above.

The web app reads `VITE_MERCHANT_API` (default `http://localhost:8402`) and optionally `VITE_SEPOLIA_RPC_URL`. Once a Sepolia deployment exists the web app uses it by default; to rehearse on Anvil again, start it with `VITE_CHAIN=local npm run web` and run the merchant API with `NETWORK=local`.

## Hosting the site

**Live site: <https://minirail-ashen.vercel.app>** (merchant API at [`/api/info`](https://minirail-ashen.vercel.app/api/info); an unpaid request to [`/api/quote`](https://minirail-ashen.vercel.app/api/quote?symbol=ETH) answers 402).

The public site is one Vercel project: the web app as static files and the merchant API as a single function under `/api`, so both share one address.

```bash
node scripts/build-vercel.mjs          # builds .vercel/output (web app + bundled API)
npx vercel deploy --prebuilt --prod    # uploads only that folder
```

The function is the same code as `npm run merchant` ([`offchain/src/app.ts`](offchain/src/app.ts)); only the storage differs. Locally the newest voucher per channel is kept in a file, on Vercel in a private Blob store ([`offchain/src/vercel.ts`](offchain/src/vercel.ts)). The project needs three settings: `NETWORK=sepolia`, `SEPOLIA_RPC_URL` (one or more public endpoints separated by commas, no key needed) and the Blob store's token, which Vercel adds when the store is connected. No private key is ever uploaded: the hosted API only reads the chain and checks signatures. To point the agent at it, set `MERCHANT_URL=https://minirail-ashen.vercel.app` in `.env`.

The site reads the chain through public Sepolia endpoints. Free endpoints only return event logs for a few dozen blocks, so the transaction history is loaded once from Blockscout's public index and newer events come from the RPC. Links still go to Etherscan.

## Tests

```bash
npm test        # 85 tests: unit, fuzz and invariant
npm run gas     # prints the gas comparison
```

| Suite | What it covers |
|---|---|
| `RailUSD.t.sol` (21) | permit; EIP-3009 transfer, receive and cancel; replay, expiry, not-yet-valid, wrong signer, tampered fields; EIP-712 domain |
| `PaymentChannel.t.sol` (32) | open, settle, close, reclaim; replayed and stale vouchers; vouchers from another channel, contract or chain; ERC-1271 signers; timeouts; fuzzing |
| `AgentWallet.t.sol` (30) | budget, per-merchant cap, allowlist, pause, day rollover, access control, permit funding and its front-run case, key rotation, full flow |
| `PaymentChannel.invariant.t.sol` (3 invariants) | under random sequences of actions the contract holds exactly the unspent deposits, and no token is created or lost |
| `GasComparison.t.sol` | 100 calls three ways; asserts the channel is at least 10x cheaper |

## Limits (honest ones)

- **Pause does not claw back deposits.** Money already locked in a channel can still be claimed with vouchers. Within the current UTC day the wallet exposure is bounded by remaining budget plus outstanding deposits. An unrevoked key can spend again on later days. Agent-owned tokens and gas funds are separate. Keep channels small.
- **Locked capital.** A deposit sits idle while its channel is open.
- **Merchant must come online.** Vouchers not settled before the payer reclaims are lost.
- **The hosted merchant API is a demo.** It keeps its vouchers in one stored object and assumes a single agent at a time; a real merchant would use a database.
- **The merchant's pause check is a courtesy.** The API stops serving a paused wallet, but only the on-chain rules are guarantees.
- **One-way, one merchant per channel.** No routing through intermediaries as in Lightning or Raiden.
- **Budget is not handed back on refund.** The daily limit counts what was put at risk that day.
- Not audited. RUSD is a test token with no value.

## Layout

```
contracts/     Solidity sources, Foundry tests, deploy script
offchain/      merchant API and agent script (TypeScript, viem)
web/           React app (Vite, viem)
scripts/       deploy wrapper, ABI/address generator, Vercel build
deployments/   deployed addresses per chain
docs/          paper draft, demo video script, measured gas
```
