# MiniRail: Budget-Controlled Wallets and Payment Channels for Per-Request Agent Payments on Ethereum

_Draft. Two pages when set in 11 pt, single column. All transactions cited are on Ethereum Sepolia._

## 1. Problem

AI agents are beginning to buy things by themselves: one API call, one data lookup. The HTTP standard has had a status code for this since the 1990s, 402 Payment Required, but it is still "reserved for future use" [1]. In 2025 Coinbase published x402, which finally uses that code: the server answers 402 with a price, and the client retries with a signed stablecoin payment in a header [2, 3].

When I tried to imagine actually giving an agent money this way, I saw two problems.

**Control.** An agent that holds a private key holds the funds. If the agent has a bug, is tricked by a prompt, or its key leaks, it can spend everything.

**Cost.** x402's `exact` scheme moves the exact price on-chain for every request. If a call costs one cent and its settlement costs more than one cent of gas, the model does not work for small payments.

MiniRail is a small system that addresses both with contracts I wrote myself and deployed on Ethereum Sepolia.

## 2. Background

**Signatures instead of transactions.** EIP-712 defines how to sign typed, structured data so that a contract can verify it and a wallet can show it in readable form [4]. Two token standards build on it. EIP-2612 `permit` replaces the `approve` transaction with a signature [5]. EIP-3009 `transferWithAuthorization` lets a holder sign a one-off transfer that anyone can submit, using random nonces so that authorizations do not have to be used in order [6]. USDC implements both, and EIP-3009 is what lets an agent pay without holding ETH for gas.

**Payment channels.** The Lightning Network showed that two parties can lock funds on-chain once, exchange signed balance updates off-chain as often as they like, and only settle the final state on-chain [7]. Raiden brought the idea to Ethereum tokens [8], and its simpler sibling µRaiden used one-way channels where the sender signs a "balance proof" for the receiver [9]. MiniRail's channel is in this one-way family: it has no routing and no bidirectional state, which is all a client paying a server needs.

## 3. Design

There are three contracts.

**RailUSD** is a test stablecoin with 6 decimals. I used OpenZeppelin's ERC-20 and permit [10] and implemented EIP-3009 (transfer, receive and cancel) on top, sharing one EIP-712 domain.

**AgentWallet** holds the owner's money. The owner can fund it, withdraw, change the rules and pause. The agent has a separate key that can call only two functions, `openChannel` and `pay`. Both go through the same internal check: the wallet must not be paused, the merchant must be on the allowlist, the amount must fit in today's remaining budget, and it must fit in that merchant's daily cap. Budgets are tracked per UTC day. Funding uses `permit`, so it takes one transaction instead of two; the `permit` call is wrapped in `try/catch` so that a front-run permit cannot block the deposit.

**PaymentChannel** is where the cost problem is solved. The wallet opens a channel to a merchant and locks a deposit (transaction 1). For every API call the agent signs an EIP-712 voucher, `Voucher(channelId, cumulativeAmount)`: "this channel now owes you X in total". The merchant checks the signature off-chain and keeps only the newest voucher. When it wants its money it calls `settle` (transaction 2). The contract recovers the signer, checks that it is the channel's signer, and pays `cumulativeAmount - settled`.

Three protections matter here:

- _Replay._ Because the voucher is cumulative, settling the same or an older voucher pays nothing and reverts. The EIP-712 domain includes the chain id and the contract address, and the struct includes the channel id, so a voucher is useless on another chain, deployment or channel.
- _Overdraw._ A voucher above the deposit is rejected. The deposit is the hard ceiling on what a merchant can receive.
- _Timeout._ If the merchant disappears, anyone can call `reclaim` after the channel's expiry and the unspent deposit returns to the payer. The merchant can also `close` early, which settles and refunds in one step.

The deposit counts against the wallet's budget at the moment the channel is opened, because from then on the agent can sign it away without the chain seeing anything.

Off-chain there is a merchant API (about 300 lines) that answers 402 with its price and accepts a voucher in an `X-PAYMENT` header, and an agent script that calls it in a loop. The message shapes follow x402, but the payment scheme is my own. **This is not the official x402 facilitator or its `exact` scheme**, and x402 has since renamed its headers. The current x402 repository also lists a `batch-settlement` scheme of its own [3], which I did not study or use.

A web app gives the owner a console (budget, caps, pause), the merchant a dashboard (channels, newest vouchers, one-click settle), and newcomers an explanation page.

## 4. Results

**It works end to end.** The three contracts are deployed and verified on Sepolia: [RailUSD](https://sepolia.etherscan.io/address/0x2d50295C3031b87153a8cDB22D699A72F38C02bA), [PaymentChannel](https://sepolia.etherscan.io/address/0xED9D18890ebD246DbDc931C5E89566a2cb8cbB19) and [AgentWallet](https://sepolia.etherscan.io/address/0xF2881d626fA5A0867E522d2A5B558CA6B3D43d82). In the demo the agent makes 100 paid calls at 0.01 RUSD each. The chain sees two transactions: [`openChannel`](https://sepolia.etherscan.io/tx/0x9b904a1a20b647b034945a055e78e52c9a4f2d415b9adabe3650770c7f3b6a78) and [`settle`](https://sepolia.etherscan.io/tx/0x999215e0b71320d253f4a04480a790cc2a33c53e70e32c56c553fd4294446746), after which the merchant holds 1 RUSD.

**Gas.** I measured Sepolia receipts for three ways of paying for 100 calls. The two per-call methods were sent 3 times each (every sample used the same gas) and projected to 100; the channel is one measured [open](https://sepolia.etherscan.io/tx/0x42c55f8e79f0f412bcc76aad304a4308b35b3c9ce4711113c5516132133233fd) and [settle](https://sepolia.etherscan.io/tx/0x919bfe6d91068d8966b891a22e064beccc9933a0bf71033ea94c313871a6f9c4) pair:

| Method | Transactions | Gas |
|---|---|---|
| EIP-3009 transfer per call (x402 `exact` style) | 100 | 16,197,300 |
| `AgentWallet.pay` per call | 100 | 8,237,900 |
| One MiniRail channel (open 441,206 + settle 74,961) | 2 | 516,167 |

The channel uses 96.8% less gas than per-call EIP-3009 transfers and 93.7% less than per-call wallet payments. One EIP-3009 transfer costs 161,973 gas, so the channel is cheaper from the 4th call. The wallet's very first channel cost more (832,898 + 161,289 = 994,187) because several storage slots were written for the first time; even then the channel wins from the 7th call.

The same transactions cost less on my local Anvil chain (65,533 per EIP-3009 transfer and 204,907 for a channel). Sepolia currently charges more gas for writing new storage than the Osaka rules my local chain uses, so absolute numbers depend on the network's gas schedule. The ratio barely moved: 96.9% locally, 96.8% on Sepolia.

**The rules hold.** When the agent asks to lock 5 RUSD with only 4 left in the day's budget, the transaction [reverts with `DailyBudgetExceeded`](https://sepolia.etherscan.io/tx/0xaa5123f2a9eb5df8ce8383e8bb9ec757ddc59e2963defb15f4b9dc11b4c16c0d). After the owner [pauses the wallet](https://sepolia.etherscan.io/tx/0x6ba07a8ea90e2dea9ec509f914111608c5d417cdd52d6f84370cfda9946f1bda) in the middle of a run, the merchant API refuses the next call and the agent's direct payment [reverts with `WalletPaused`](https://sepolia.etherscan.io/tx/0x629c6bf7aceaab117087e514bfe3204f3b08945d2e741728e7b355833903569f).

**Tests.** The Foundry suite [11] has 85 tests: unit tests for every revert path, fuzz tests (for example, no private key other than the signer's produces a valid voucher), and three invariants checked under random sequences of open, settle, close, reclaim and time travel: the channel contract always holds exactly the unspent deposits, total deposits are conserved, and the merchant never receives more than was recorded as settled.

## 5. Limitations

**Pause is not a claw-back.** Pausing stops new channels and payments. Money already locked in a channel can still be claimed with vouchers the agent signs. So if the agent key leaks, the maximum loss is _today's remaining budget plus the unspent part of open channels_. That is bounded and visible on-chain, but it is not zero. Small channels reduce it at the cost of more transactions.

**Locked capital.** A deposit earns nothing while the channel is open. An agent that talks to many merchants needs a deposit for each.

**Merchant liveness.** A merchant that does not settle before expiry can lose its unsettled vouchers when the payer reclaims. In the other direction, a merchant that goes offline locks the payer's deposit until the timeout.

**Merchant-side trust.** My API stops serving a paused wallet, but that is the merchant being cooperative, not a guarantee. The agent also trusts the merchant to deliver the data after receiving the voucher; the loss from a cheating merchant is one call's price.

**Scope.** Channels are one-way and single-hop, there is one wallet and no factory, the contracts are not audited, and RUSD is a test token.

## 6. What I learned

The most useful idea was that a _cumulative_ voucher removes the need for nonces: the amount itself is the replay protection. The most surprising part was how much of the security argument is about what the contract does _not_ promise, such as what pause can and cannot stop.

## References

[1] R. Fielding, M. Nottingham, J. Reschke (eds.). "HTTP Semantics." RFC 9110, IETF, June 2022. Section 15.5.3, "402 Payment Required." https://www.rfc-editor.org/rfc/rfc9110.html

[2] E. Reppel, R. Caspers, K. Leffew, D. Organ, D. Kim, N. Dalal. "x402: An open standard for internet-native payments." Coinbase Developer Platform, May 6, 2025. https://www.x402.org/x402-whitepaper.pdf

[3] x402 source repository and specification. https://github.com/coinbase/x402 (now maintained at https://github.com/x402-foundation/x402). Accessed December 2026.

[4] R. Bloemen, L. Logvinov, J. Evans. "EIP-712: Typed structured data hashing and signing." Ethereum Improvement Proposals, 2017. https://eips.ethereum.org/EIPS/eip-712

[5] M. Lundfall. "ERC-2612: Permit Extension for EIP-20 Signed Approvals." Ethereum Improvement Proposals, 2020. https://eips.ethereum.org/EIPS/eip-2612

[6] P. J. Kim, K. Britz, D. Knott. "ERC-3009: Transfer With Authorization." Ethereum Improvement Proposals, 2020. https://eips.ethereum.org/EIPS/eip-3009

[7] J. Poon, T. Dryja. "The Bitcoin Lightning Network: Scalable Off-Chain Instant Payments." Draft version 0.5.9.2, January 14, 2016. https://lightning.network/lightning-network-paper.pdf

[8] Raiden Network documentation. https://raiden-network.readthedocs.io/en/latest/

[9] µRaiden (microraiden) source repository, Raiden Network. https://github.com/raiden-network/microraiden

[10] OpenZeppelin Contracts 5.x documentation, "Cryptography" (EIP712, SignatureChecker). https://docs.openzeppelin.com/contracts/5.x/api/utils/cryptography

[11] Foundry documentation. https://getfoundry.sh/

[12] F. Giordano et al. "ERC-1271: Standard Signature Validation Method for Contracts." Ethereum Improvement Proposals, 2018. https://eips.ethereum.org/EIPS/eip-1271 (used by the channel so that a smart-contract account can also be a voucher signer)
