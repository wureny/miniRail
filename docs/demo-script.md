# Demo video script (about 4 minutes)

## Before recording

- `.env` has `NETWORK=sepolia`. Contracts are deployed and verified.
- Terminal A: `npm run merchant` is running. Terminal B is empty, font size large.
- Browser tab 1: the web app, owner account connected in MetaMask. Tab 2: Sepolia Etherscan on the AgentWallet address.
- Run `npm run agent -- status` once. You want: not paused, 5.00 RUSD budget, 0 spent today, no open channel with room left. If a channel still has room, the agent reuses it and you will not see transaction 1 on camera.
- Do one full silent rehearsal on the local chain first (`NETWORK=local`).

Screen layout while recording: browser on the left two thirds, Terminal B on the right third.

---

## 0:00 to 0:30. The problem (How it works page)

**Show:** the top of "How it works". Let the rail animation play once.

**Say:**
"AI agents are starting to pay for APIs per request. That raises two problems. First, control: an agent that holds a key holds the money. Second, cost: a one-cent payment that needs its own Ethereum transaction costs more in gas than what it buys. MiniRail is my answer to both, built from three contracts on Sepolia. This picture is the whole idea: one transaction to open a channel, a hundred signed vouchers off-chain, one transaction to settle."

## 0:30 to 1:00. The owner sets the rules (Owner console)

**Show:** Owner console. Point at the budget bar, the merchant list and the Pause button.

**Do:** click **Fund** under the wallet balance, type `10`, click **Fund with permit**. Sign the permit, then confirm the funding transaction in MetaMask.

**Say:**
"This is the owner's view. The money sits in an AgentWallet contract. The agent has its own key, but that key can only spend inside these rules: five RUSD a day, three per day to this merchant, and only merchants on this list. I sign an EIP-2612 permit and send one funding transaction. That saves a separate approval transaction."

**Do:** click the notice's Etherscan link, show the transaction for two seconds, come back.

## 1:00 to 2:10. Demo 1: 100 calls, 2 transactions

**Do:** switch to the Merchant dashboard. In Terminal B run:

```bash
npm run agent -- run --calls 100 --delay 150
```

**Say while it runs:**
"Now the agent. It asks the merchant's API for data and gets HTTP 402, Payment Required, with a price: one cent per call. So it opens a payment channel, which locks one RUSD. That is transaction number one. From here every call carries a signed voucher that says: this channel now owes you this much in total. Watch the signed total climb on the chart. None of these calls is a transaction. The merchant only needs the newest voucher to settle."

**When it finishes, show the summary in the terminal:** "100 paid calls, 1 on-chain transaction."

**Do:** click **Settle 1.00 RUSD** in the channel panel. Confirm in MetaMask. Click the Etherscan link.

**Say:**
"The merchant settles whenever it likes. One click sends the newest voucher to the contract, which checks the EIP-712 signature and pays out. That is transaction number two."

**Show:** Open both transaction links in the channel history. The agent called AgentWallet to open the channel. Settlement went to PaymentChannel. Then scroll "How it works" to the gas chart.

**Say:**
"A hundred calls, two transactions. I measured this on Sepolia: a hundred individual EIP-3009 payments would use about sixteen million gas. Opening and settling a channel used about half a million. That is ninety-seven percent less, and it already wins from the fourth call."

## 2:10 to 2:50. Demo 2: the budget stops the agent

**Show:** Owner console, the "Budget committed" bar and the daily limit in Rules.

**Do:** in Terminal B run:

```bash
npm run agent -- overspend
```

**Say:**
"What if the agent misbehaves? Here it asks to lock more than is left in today's budget. I let it really send the transaction. The contract rejects it: DailyBudgetExceeded, with what it asked for and what was left."

**Do:** open the Etherscan link from the terminal. Show the failed receipt and point to the decoded error in the terminal.

**Say:**
"That check is not in my script or my server. It is in the contract, so a compromised agent cannot skip it."

## 2:50 to 3:30. Demo 3: the pause button

**Do:** in Terminal B run:

```bash
npm run agent -- run --calls 40 --delay 400
```

After about five calls, click **Pause agent** in the Owner console and confirm in MetaMask.

**Say:**
"Last one. The agent is running again. I press pause."

**Show:** the banner turns red; the terminal prints the refused call.

**Do:** run:

```bash
npm run agent -- pay
```

**Say:**
"Once the pause is confirmed and visible to the API, the merchant refuses the next call, and when the agent tries to pay on-chain instead, the contract reverts with WalletPaused."

**Do:** show the failed transaction on Etherscan, then click **Resume agent**.

## 3:30 to 4:00. Limits and wrap-up (How it works, "Limits")

**Say:**
"I want to be honest about the limits. Pausing stops new spending, but money already locked in a channel can still be claimed, so channels should stay small. The deposit is idle while the channel is open. And the merchant has to settle before the timeout, or the payer can take the money back. The request format follows x402, but the channel scheme is my own; this is not the official x402 facilitator. Everything is on Sepolia, the contracts are verified, and the code, eighty-five tests and the paper are in the repository. Thanks for watching."

---

## If something goes wrong on camera

- **MetaMask is on the wrong network:** the app asks to switch when you send. Accept it.
- **The agent says the budget is used up:** check both the wallet budget and the merchant cap in the Owner console. A new full run needs 1 RUSD of room in each.
- **Settle button is disabled:** check that the API is online, the wallet is connected and a voucher is pending. If the API still has the voucher, you can also run `npm run agent -- settle` (needs `MERCHANT_PRIVATE_KEY` or the deployer key in `.env`).
- **Sepolia is slow:** keep talking over the "Waiting for the chain" notice; cut the wait in editing.
