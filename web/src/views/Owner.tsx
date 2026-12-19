import { useState } from "react";
import { isAddress, parseSignature, type Address } from "viem";
import { Addr, EditAmount, Stat, Track, TxLink } from "../components/bits";
import { SpendChart } from "../components/SpendChart";
import { Mode } from "../components/Review";
import { chain, deployment, publicClient, isLocal } from "../lib/chain";
import { clock, duration, parseRusd, rusd, sameAddress, shortAddress } from "../lib/format";
import {
  channelContract,
  tokenContract,
  useActivity,
  useChannels,
  useMerchantApi,
  useTokenBalance,
  useWalletState,
  walletContract,
  type Activity,
  type Channel,
  type MerchantApi,
  type WalletState,
} from "../lib/hooks";
import { useTx } from "../lib/tx";
import { useWallet } from "../lib/wallet";

const d = deployment!;

export function Owner() {
  const { address } = useWallet();
  const wallet = useWalletState();
  const channels = useChannels();
  const api = useMerchantApi();
  const activity = useActivity();
  const { send, busy } = useTx();

  if (wallet.isError) return <div className="page">{!isLocal && <Mode page="owner" live />}<p className="note">Cannot read the contracts. Check the {chain.name} RPC and reload.</p></div>;
  if (!wallet.data) return <div className="page">{!isLocal && <Mode page="owner" live />}<p className="muted">Loading…</p></div>;

  const w = wallet.data;
  const isOwner = sameAddress(address, w.owner);
  const myChannels = (channels.data ?? []).filter((c) => sameAddress(c.payer, d.agentWallet));
  const locked = myChannels.filter((c) => !c.closed).reduce((sum, c) => sum + (c.deposit - c.settled), 0n);
  const pct = w.dailyBudget > 0n ? Math.min(100, (Number(w.spentToday) / Number(w.dailyBudget)) * 100) : 100;
  const resetIn = (w.today + 1) * 86400 - Math.floor(Date.now() / 1000);
  const directPayments = (activity.data?.events ?? [])
    .filter((e) => e.source === "wallet" && e.name === "Paid")
    .map((e) => ({ t: e.timestamp, amount: e.args.amount as bigint }));

  const togglePause = () =>
    send(w.paused ? "Resume agent" : "Pause agent", (client) =>
      client.writeContract({ ...walletContract, functionName: w.paused ? "unpause" : "pause", account: client.account!, chain }),
    );

  return (
    <div className="page owner">
      <header className="head">
        <div>
          <h1>Owner console</h1>
          <div className="sub">
            <span>Wallet <Addr value={d.agentWallet} /></span>
            <span>Agent key <Addr value={w.agent} /></span>
          </div>
        </div>
        <div className="head-action">
          {!isLocal && <Mode page="owner" live />}
          <span className={`state ${w.paused ? "state-off" : ""}`}>{w.paused ? "Paused" : "Active"}</span>
          <button className={`btn btn-lg ${w.paused ? "btn-dark" : "btn-stop"}`} onClick={togglePause} disabled={!isOwner || busy}>
            {w.paused ? "Resume agent" : "Pause agent"}
          </button>
        </div>
      </header>

      {w.paused && <p className="banner">New payments and channels are paused. Merchants can still claim signed vouchers from existing deposits.</p>}
      {!isOwner && (
        <p className="note">
          Read-only. {address ? `${shortAddress(address)} is not the owner.` : `Connect the owner account (${shortAddress(w.owner)}) to make changes.`}
        </p>
      )}

      <div className="stats">
        <Stat label="Budget committed" value={rusd(w.spentToday)} unit={`/ ${rusd(w.dailyBudget)} RUSD`}>
          <div className={`meter ${pct >= 100 ? "meter-full" : ""}`}>
            <div className="meter-fill" style={{ width: `${pct}%` }} />
          </div>
          <div className="stat-foot">Resets in {duration(resetIn)}</div>
        </Stat>
        <Stat label="Wallet balance" value={rusd(w.balance)} unit="RUSD">
          <Fund />
        </Stat>
        <Stat label="Locked in channels" value={rusd(locked)} unit="RUSD">
          <div className="stat-foot">Unused funds can be reclaimed after expiry</div>
        </Stat>
      </div>

      <div className="cols">
        <section>
          <h2>Spending today</h2>
          <p className="muted">Opening a channel commits the full deposit to today’s budget.</p>
          {api.data && !api.data.online && <p className="note">Voucher data unavailable.</p>}
          <SpendChart wallet={w} channels={channels.data ?? []} api={api.data} directPayments={directPayments} />
        </section>
        <Rules wallet={w} isOwner={isOwner} />
      </div>

      <OpenChannels channels={myChannels} api={api.data} />
      <History events={activity.data?.events ?? []} channelIds={new Set(myChannels.map((c) => c.id))} />
    </div>
  );
}

// ---------------------------------------------------------------- fund

function Fund() {
  const { address } = useWallet();
  const { send, busy } = useTx();
  const mine = useTokenBalance(address);
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("10");
  const value = parseRusd(amount);
  const enough = value !== null && value > 0n && mine.data !== undefined && value <= mine.data;

  if (!open) {
    return (
      <div className="stat-foot">
        <button className="link" disabled={!address} onClick={() => setOpen(true)}>
          Fund
        </button>
      </div>
    );
  }

  const fund = async () => {
    const ok = await send(`Fund ${rusd(value!)} RUSD`, async (client) => {
      // EIP-2612: sign an allowance off-chain; the wallet contract uses it in the same transaction.
      const owner = client.account!.address;
      const nonce = await publicClient.readContract({ ...tokenContract, functionName: "nonces", args: [owner] });
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
      const signature = await client.signTypedData({
        account: client.account!,
        domain: { name: "Rail USD", version: "1", chainId: chain.id, verifyingContract: d.railUSD },
        types: {
          Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "Permit",
        message: { owner, spender: d.agentWallet, value: value!, nonce, deadline },
      });
      const { r, s, v, yParity } = parseSignature(signature);
      return client.writeContract({
        ...walletContract,
        functionName: "fundWithPermit",
        args: [value!, deadline, Number(v ?? BigInt(27 + yParity)), r, s],
        account: client.account!,
        chain,
      });
    });
    if (ok) setOpen(false);
  };
  const faucet = () =>
    send("Get 100 test RUSD", (client) =>
      client.writeContract({ ...tokenContract, functionName: "mint", args: [client.account!.address, 100_000000n], account: client.account!, chain }),
    );

  return (
    <div className="stat-foot fund-form">
      <span className="inline-form">
        <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount to fund in RUSD" />
        <button className="btn btn-dark" onClick={fund} disabled={busy || !enough}>
          Fund with permit
        </button>
        <button className="link" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </span>
      <div>
        You hold {mine.data !== undefined ? rusd(mine.data) : "…"} RUSD.{" "}
        <button className="link" onClick={faucet} disabled={busy}>
          Get 100 from the faucet
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- rules

function Rules({ wallet, isOwner }: { wallet: WalletState; isOwner: boolean }) {
  const { send, busy } = useTx();
  const [adding, setAdding] = useState(false);
  const [newMerchant, setNewMerchant] = useState("");
  const [newCap, setNewCap] = useState("3");
  const newCapValue = parseRusd(newCap);
  const locked = !isOwner || busy;

  const setMerchant = (merchant: Address, allowed: boolean, cap: bigint, label: string) =>
    send(label, (client) =>
      client.writeContract({ ...walletContract, functionName: "setMerchant", args: [merchant, allowed, cap], account: client.account!, chain }),
    );

  return (
    <section className="panel rules">
      <h2>Spending rules</h2>
      <table className="table">
        <thead>
          <tr>
            <th>Limit</th>
            <th>Per day</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Whole wallet</td>
            <td className="num">{rusd(wallet.dailyBudget)} RUSD</td>
            <td>
              <EditAmount
                label="New daily budget in RUSD"
                disabled={locked}
                onSave={(value) =>
                  send(`Set daily budget to ${rusd(value)}`, (client) =>
                    client.writeContract({ ...walletContract, functionName: "setDailyBudget", args: [value], account: client.account!, chain }),
                  )
                }
              />
            </td>
          </tr>
          {wallet.merchants.map((m) => (
            <tr key={m.merchant} className={m.allowed ? "" : "dim"}>
              <td>
                <Addr value={m.merchant} /> {!m.allowed && <span className="red">blocked</span>}
              </td>
              <td className="num">
                {rusd(m.dailyCap)} RUSD <span className="muted">({rusd(m.spentToday)} used)</span>
              </td>
              <td>
                <span className="actions">
                  <EditAmount label={`New daily cap for ${m.merchant}`} disabled={locked} onSave={(value) => setMerchant(m.merchant, m.allowed, value, `Set cap to ${rusd(value)}`)} />
                  <button className="link" disabled={locked} onClick={() => setMerchant(m.merchant, !m.allowed, m.dailyCap, m.allowed ? "Block merchant" : "Allow merchant")}>
                    {m.allowed ? "Block" : "Allow"}
                  </button>
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="more">
        {adding ? (
          <span className="inline-form">
            <input className="wide" aria-label="Merchant address" placeholder="Merchant address 0x…" value={newMerchant} onChange={(e) => setNewMerchant(e.target.value.trim())} />
            <input inputMode="decimal" value={newCap} onChange={(e) => setNewCap(e.target.value)} aria-label="Daily cap in RUSD" />
            <button
              className="btn"
              disabled={locked || !isAddress(newMerchant) || newCapValue === null}
              onClick={async () => {
                if (await setMerchant(newMerchant as Address, true, newCapValue!, "Add merchant")) {
                  setAdding(false);
                  setNewMerchant("");
                }
              }}
            >
              Add
            </button>
            <button className="link" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button className="link" disabled={locked} onClick={() => setAdding(true)}>
            Add merchant
          </button>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- channels with money still locked

function OpenChannels({ channels, api }: { channels: Channel[]; api?: MerchantApi }) {
  const { address } = useWallet();
  const { send, busy } = useTx();
  const now = Math.floor(Date.now() / 1000);
  const list = channels.filter((c) => !c.closed && c.deposit > c.settled).reverse();
  if (list.length === 0) return null;

  return (
    <section>
      <h2>Open channels</h2>
      <div className="scroll-x">
        <table className="table">
          <thead>
            <tr>
              <th>Channel</th>
              <th className="hide-sm">Merchant</th>
              <th className="wide">Used</th>
              <th>Signed / deposit</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((c) => {
              const record = api?.online ? api.channels.find((r) => r.channelId === String(c.id)) : undefined;
              const held = record ? BigInt(record.cumulativeAmount) : 0n;
              const vouchered = held > c.settled ? held : c.settled;
              const refund = c.deposit - c.settled;
              return (
                <tr key={c.id}>
                  <td>#{c.id}</td>
                  <td className="hide-sm"><Addr value={c.merchant} /></td>
                  <td className="wide"><Track deposit={c.deposit} settled={c.settled} vouchered={vouchered} /></td>
                  <td className="num">
                    {rusd(vouchered)} / {rusd(c.deposit)}
                  </td>
                  <td>
                    {now >= c.expiresAt ? (
                      <button
                        className="btn"
                        disabled={!address || busy}
                        onClick={() =>
                          send(`Reclaim ${rusd(refund)} RUSD from #${c.id}`, (client) =>
                            client.writeContract({ ...channelContract, functionName: "reclaim", args: [BigInt(c.id)], account: client.account!, chain }),
                          )
                        }
                      >
                        Reclaim {rusd(refund)}
                      </button>
                    ) : (
                      <span className="muted">Reclaim in {duration(c.expiresAt - now)}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- history

function describe(e: Activity): string | null {
  const a = e.args;
  if (e.source === "wallet") {
    switch (e.name) {
      case "Funded": return `Funded ${rusd(a.amount as bigint)} RUSD`;
      case "Withdrawn": return `Owner withdrew ${rusd(a.amount as bigint)} RUSD`;
      case "DailyBudgetChanged": return `Daily budget set to ${rusd(a.newDailyBudget as bigint)} RUSD`;
      case "MerchantRuleChanged": return `Merchant ${shortAddress(a.merchant as string)} ${a.allowed ? "allowed" : "blocked"}, cap ${rusd(a.dailyCap as bigint)} RUSD`;
      case "Paused": return "Owner paused the agent";
      case "Unpaused": return "Owner resumed the agent";
      case "Paid": return `Agent paid ${rusd(a.amount as bigint)} RUSD to ${shortAddress(a.merchant as string)}`;
      case "ChannelOpened": return `Agent opened channel #${a.channelId} with ${rusd(a.deposit as bigint)} RUSD`;
      default: return null;
    }
  }
  switch (e.name) {
    case "Settled": return `Merchant received ${rusd(a.amount as bigint)} RUSD from channel #${a.channelId}`;
    case "ChannelClosed": return `Channel #${a.channelId} closed, ${rusd(a.refundedToPayer as bigint)} RUSD returned`;
    case "ChannelReclaimed": return `Channel #${a.channelId} expired, ${rusd(a.refundedToPayer as bigint)} RUSD reclaimed`;
    default: return null;
  }
}

function History({ events, channelIds }: { events: Activity[]; channelIds: Set<number> }) {
  const [all, setAll] = useState(false);
  const rows = events
    .filter((e) => e.source === "wallet" || channelIds.has(Number(e.args.channelId)))
    .map((e) => ({ e, text: describe(e) }))
    .filter((r) => r.text)
    .reverse();
  const shown = all ? rows : rows.slice(0, 8);

  return (
    <section>
      <h2>Transactions</h2>
      {rows.length === 0 ? (
        <p className="empty">None yet.</p>
      ) : (
        <table className="table">
          <tbody>
            {shown.map(({ e, text }) => (
              <tr key={e.key}>
                <td className="time">{e.timestamp ? clock(e.timestamp) : ""}</td>
                <td className={e.name === "Paused" ? "red" : ""}>{text}</td>
                <td><TxLink hash={e.txHash} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {rows.length > 8 && (
        <div className="more">
          <button className="link" onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show all ${rows.length}`}
          </button>
        </div>
      )}
    </section>
  );
}
