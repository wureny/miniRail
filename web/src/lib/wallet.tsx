// Connects a signer: MetaMask (or any injected wallet) on Sepolia, plus built-in
// test accounts when the app points at the local chain.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { createWalletClient, custom, http, numberToHex, type Address, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { LOCAL_ACCOUNTS, LOCAL_RPC, chain, isLocal } from "./chain";

type Eip1193 = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
};
const injected = (): Eip1193 | undefined => (window as unknown as { ethereum?: Eip1193 }).ethereum;

type WalletContext = {
  address?: Address;
  /** "Owner", "Merchant"... when a local test account is active. */
  localRole?: string;
  client?: WalletClient;
  hasInjected: boolean;
  connecting: boolean;
  error?: string;
  connect: () => Promise<void>;
  connectLocal: (role: string) => void;
  disconnect: () => void;
};

const Ctx = createContext<WalletContext | null>(null);

async function switchToAppChain(eth: Eip1193) {
  const chainId = numberToHex(chain.id);
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (err) {
    if ((err as { code?: number }).code !== 4902) throw err;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId,
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: chain.rpcUrls.default.http,
        },
      ],
    });
  }
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [address, setAddress] = useState<Address>();
  const [localRole, setLocalRole] = useState<string>();
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string>();

  const connect = useCallback(async () => {
    const eth = injected();
    if (!eth) {
      setError("No browser wallet found. Install MetaMask to sign transactions.");
      return;
    }
    setConnecting(true);
    setError(undefined);
    try {
      const accounts = (await eth.request({ method: "eth_requestAccounts" })) as Address[];
      await switchToAppChain(eth);
      setLocalRole(undefined);
      setAddress(accounts[0]);
    } catch (err) {
      setError((err as { message?: string }).message ?? "Could not connect the wallet.");
    } finally {
      setConnecting(false);
    }
  }, []);

  const connectLocal = useCallback((role: string) => {
    const entry = LOCAL_ACCOUNTS.find((a) => a.role === role);
    if (!entry || !isLocal) return;
    setError(undefined);
    setLocalRole(role);
    setAddress(privateKeyToAccount(entry.key).address);
  }, []);

  const disconnect = useCallback(() => {
    setAddress(undefined);
    setLocalRole(undefined);
  }, []);

  // Follow account switches in the browser wallet, and restore a previous connection.
  useEffect(() => {
    const eth = injected();
    if (!eth) return;
    if (!isLocal) {
      eth
        .request({ method: "eth_accounts" })
        .then((accounts) => {
          const list = accounts as Address[];
          if (list.length) setAddress((current) => current ?? list[0]);
        })
        .catch(() => {});
    }
    const onAccounts = (accounts: unknown) => {
      const list = accounts as Address[];
      setLocalRole((role) => {
        if (!role) setAddress(list[0]);
        return role;
      });
    };
    eth.on?.("accountsChanged", onAccounts);
    return () => eth.removeListener?.("accountsChanged", onAccounts);
  }, []);

  const client = useMemo<WalletClient | undefined>(() => {
    if (!address) return undefined;
    if (localRole) {
      const entry = LOCAL_ACCOUNTS.find((a) => a.role === localRole)!;
      return createWalletClient({ account: privateKeyToAccount(entry.key), chain, transport: http(LOCAL_RPC) });
    }
    const eth = injected();
    if (!eth) return undefined;
    return createWalletClient({ account: address, chain, transport: custom(eth) });
  }, [address, localRole]);

  const value: WalletContext = {
    address,
    localRole,
    client,
    hasInjected: Boolean(injected()),
    connecting,
    error,
    connect,
    connectLocal,
    disconnect,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletContext {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useWallet must be used inside WalletProvider");
  return ctx;
}

/** Makes sure the browser wallet is on the app's chain right before sending. */
export async function ensureChain(client: WalletClient) {
  if (client.account?.type === "local") return;
  const eth = injected();
  if (!eth) return;
  const current = (await eth.request({ method: "eth_chainId" })) as string;
  if (parseInt(current, 16) !== chain.id) await switchToAppChain(eth);
}
