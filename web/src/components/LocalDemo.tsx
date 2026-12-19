import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createWalletClient, http, parseEventLogs } from "viem";
import { PiPlayFill } from "react-icons/pi";
import { SCHEME, X402_VERSION, voucherDomain, voucherTypes } from "../generated/voucher";
import { chain, deployment, isLocal, LOCAL_RPC, MERCHANT_API, publicClient } from "../lib/chain";
import { explainError } from "../lib/errors";
import { sameAddress } from "../lib/format";
import { channelContract, walletContract, useWalletState } from "../lib/hooks";
import { useWallet } from "../lib/wallet";

const d = deployment!;
const price = 10_000n;
const calls = 100;
const deposit = price * BigInt(calls);

// Only Anvil's unlocked test agent signs here. Sepolia uses the separate CLI.
async function localAgent() {
  if (!isLocal || !["localhost", "127.0.0.1"].includes(new URL(LOCAL_RPC).hostname)
    || await publicClient.getChainId() !== 31337) throw new Error("Use a local Anvil chain.");
  return createWalletClient({ account: d.agent, chain, transport: http(LOCAL_RPC) });
}

async function run(report: (message: string) => void, refresh: () => void) {
  const client = await localAgent();
  const url = MERCHANT_API + "/api/quote?symbol=ETH";
  const quote = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (quote.status !== 402) throw new Error("Expected a 402 price quote from the merchant.");
  const offer = (await quote.json()).accepts?.[0];
  if (offer?.scheme !== SCHEME || offer.chainId !== chain.id || !sameAddress(offer.asset, d.railUSD)
    || !sameAddress(offer.payTo, d.merchant) || !sameAddress(offer.extra?.channelContract, d.paymentChannel)
    || offer.maxAmountRequired !== String(price)) throw new Error("Check merchant, chain and 0.01 RUSD price.");

  report("HTTP 402 · Opening a 1 RUSD channel…");
  const { request } = await publicClient.simulateContract({
    ...walletContract, functionName: "openChannel", args: [d.merchant, deposit, 3600n], account: d.agent,
  });
  const hash = await client.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Channel opening failed.");
  const [opened] = parseEventLogs({ abi: channelContract.abi, logs: receipt.logs, eventName: "ChannelOpened" });
  const { channelId } = opened.args;
  refresh();
  for (let i = 1; i <= calls; i++) {
    const cumulativeAmount = price * BigInt(i);
    const signature = await client.signTypedData({
      domain: voucherDomain(chain.id, d.paymentChannel), types: voucherTypes,
      primaryType: "Voucher", message: { channelId, cumulativeAmount },
    });
    const payment = {
      x402Version: X402_VERSION, scheme: SCHEME, network: "local",
      payload: { channelId: channelId.toString(), cumulativeAmount: cumulativeAmount.toString(), signature },
    };
    const response = await fetch(url, { headers: { "X-PAYMENT": btoa(JSON.stringify(payment)) },
      cache: "no-store", signal: AbortSignal.timeout(5000) });
    const body = await response.json();
    if (response.status !== 200) throw new Error(`Call ${i} · HTTP ${response.status} · ${body.error ?? "Refused"}`);
    report(`Channel #${channelId} · ${i} of ${calls} paid`);
    await new Promise((resolve) => setTimeout(resolve, 145));
  }
}

// eth_call executes the wallet rules without paying gas or creating an extra payment.
async function testRule(paused: boolean) {
  const { account } = await localAgent();
  if (paused) {
    await publicClient.simulateContract({ ...walletContract, account, functionName: "pay", args: [d.merchant, price] });
  } else {
    const remaining = await publicClient.readContract({ ...walletContract, functionName: "remainingToday" });
    await publicClient.simulateContract({
      ...walletContract, account, functionName: "openChannel", args: [d.merchant, remaining + 1_000_000n, 3600n],
    });
  }
}

export function LocalDemo() {
  const { data } = useWalletState();
  const { localRole } = useWallet();
  const query = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (data?.paused === false) setError(previous => /paused/i.test(previous) ? "" : previous);
  }, [data?.paused]);

  const refresh = () => void query.invalidateQueries();
  const start = async (test: boolean) => {
    setError("");
    setBusy(true);
    setMessage(test ? "Simulating payment…" : "Getting price…");
    try {
      if (test) {
        await testRule(!!data?.paused);
        setMessage("Simulation succeeded. No tokens moved.");
      } else {
        location.hash = "#/merchant";
        await run(setMessage, refresh);
        setMessage("");
      }
    } catch (e) {
      setMessage("");
      setError((test ? "Simulation · " : "") + explainError(e));
    } finally {
      refresh();
      setBusy(false);
    }
  };
  return (
    <div className="demo">
      <button className="btn demo-run" disabled={busy || !localRole || !data || data.paused}
        onClick={() => start(false)} title="Open a new 1 RUSD channel on Anvil and buy 100 quotes">
        <PiPlayFill />{busy ? "Running…" : "Run 100 calls"}
      </button>
      {localRole ? <button className="link" disabled={busy || !data} onClick={() => start(true)}>
        {data?.paused ? "Test paused payment" : "Test overspend"}
      </button> : <small>Select a local test account to run the demo.</small>}
      {message && <small role="status">{message}</small>}
      {error && <small className="red" role="alert">{error} <button className="link" onClick={() => setError("")}>Dismiss</button></small>}
    </div>
  );
}
