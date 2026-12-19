# Channel 1 · Sepolia · 17 December 2026

[Replay the run](https://minirail-ashen.vercel.app/#/merchant) · [Check wallet rules](https://minirail-ashen.vercel.app/#/owner) · [Read the verifier](../../web/src/lib/verify.ts)

The [merchant log](channel-1.json) contains only the 100 accepted entries for channel 1 from the merchant process that served this experiment. Each entry records its call number `n`, timestamp `t` in Unix milliseconds and cumulative amount in millionths of RUSD. The rate was 10,000 units per call. The replay advances the original rows at a fixed pace. It does not send requests or money.

The merchant retained only the last voucher. The log includes the Keccak-256 digest of that signature. Open the [settlement](https://sepolia.etherscan.io/tx/0x999215e0b71320d253f4a04480a790cc2a33c53e70e32c56c553fd4294446746) to see the public input. The verifier compares its signature digest to the archived digest and recovers the EIP-712 signer. It checks the signer and deposit against the opening event, then compares the settlement event and RUSD transfer to the last log entry.

The [five transaction hashes](transactions.json) cover this channel and two separate policy experiments. The two rejected calls target the wallet. Receipt status establishes failure. The error labels come from historical simulation and are also covered by [contract tests](../../contracts/test/AgentWallet.t.sol). The web verifier checks inputs, receipt status, the pause event and block ordering. It does not require an archive RPC to decode reverts.

**Evidence boundary.** The chain proves the final payment. The off-chain count comes from the merchant. A consistent log and a matching final signature cannot independently prove that each intermediate API response was delivered. Live activity comes from the hosted merchant's separate store. Missing historical rows there mean that the store lacks data for that channel.

The [gas benchmark](../gas-sepolia.json) used channel 4 with a 0.03 RUSD deposit. Its gas cost is used as an estimate for a later channel with a single settlement. Channel 1 used 994,187 gas in total. The two direct-payment estimates each multiply the mean of three receipts by 100.

To run the same checks locally after installing the web and offchain dependencies, use `npm run verify`. The offline option `npm run verify -- --offline` checks only the log. Neither command needs a wallet or environment file.
