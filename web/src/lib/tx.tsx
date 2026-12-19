// Sends transactions and shows each one as a notice with its Etherscan link.
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Hash, WalletClient } from "viem";
import { publicClient, txUrl } from "./chain";
import { explainError } from "./errors";
import { shortHash } from "./format";
import { ensureChain, useWallet } from "./wallet";

type Notice = {
  id: number;
  label: string;
  status: "signing" | "pending" | "confirmed" | "failed";
  hash?: Hash;
  detail?: string;
};

type TxContext = {
  /** Returns true when the transaction was mined successfully. */
  send: (label: string, action: (client: WalletClient) => Promise<Hash>) => Promise<boolean>;
  busy: boolean;
};

const Ctx = createContext<TxContext | null>(null);
let nextId = 1;

export function TxProvider({ children }: { children: ReactNode }) {
  const { client } = useWallet();
  const queryClient = useQueryClient();
  const [notices, setNotices] = useState<Notice[]>([]);

  const patch = (id: number, change: Partial<Notice>) =>
    setNotices((list) => list.map((n) => (n.id === id ? { ...n, ...change } : n)));
  const dismiss = (id: number) => setNotices((list) => list.filter((n) => n.id !== id));

  const send = useCallback<TxContext["send"]>(
    async (label, action) => {
      if (!client) return false;
      const id = nextId++;
      setNotices((list) => [...list.filter(n => n.status === "pending" || n.status === "signing"), { id, label, status: "signing" }]);
      try {
        await ensureChain(client);
        const hash = await action(client);
        patch(id, { status: "pending", hash });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        const ok = receipt.status === "success";
        patch(id, { status: ok ? "confirmed" : "failed", detail: ok ? undefined : "The contract rejected it." });
        await queryClient.invalidateQueries();
        if (ok) setTimeout(() => dismiss(id), 5500);
        return ok;
      } catch (err) {
        patch(id, { status: "failed", detail: explainError(err) });
        return false;
      }
    },
    [client, queryClient],
  );

  const busy = notices.some((n) => n.status === "signing" || n.status === "pending");
  const words = { signing: "Waiting for signature", pending: "Waiting for the chain", confirmed: "Confirmed", failed: "Failed" };

  return (
    <Ctx.Provider value={{ send, busy }}>
      {children}
      <div className="notices" aria-live="polite">
        {notices.map((n) => {
          const url = n.hash ? txUrl(n.hash) : null;
          return (
            <div key={n.id} className={`notice notice-${n.status}`}>
              <div className="notice-main">
                <strong>{n.label}</strong>
                <span className="notice-status">{words[n.status]}</span>
                {n.detail && <p className="notice-detail">{n.detail}</p>}
                {n.hash &&
                  (url ? (
                    <a className="mono" href={url} target="_blank" rel="noreferrer">
                      View {shortHash(n.hash)} on Etherscan
                    </a>
                  ) : (
                    <span className="mono">{shortHash(n.hash)}</span>
                  ))}
              </div>
              <button className="notice-close" onClick={() => dismiss(n.id)} aria-label="Dismiss">
                ×
              </button>
            </div>
          );
        })}
      </div>
    </Ctx.Provider>
  );
}

export function useTx(): TxContext {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useTx must be used inside TxProvider");
  return ctx;
}
