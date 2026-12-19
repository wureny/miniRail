import { PiBookOpen, PiStack, PiStorefront, PiWallet, PiSignOut, PiFlask } from "react-icons/pi";
import { FaEthereum } from "react-icons/fa6";
import { LocalDemo } from "./components/LocalDemo";
import { lazy, Suspense, useEffect, useState } from "react";
import { LOCAL_ACCOUNTS, deployment, isLocal, networkLabel } from "./lib/chain";
import { sameAddress, shortAddress } from "./lib/format";
import { useWalletState } from "./lib/hooks";
import { useWallet } from "./lib/wallet";
import { How } from "./views/How";

import { Owner } from "./views/Owner";

const Merchant = lazy(() => import("./views/Merchant").then(({ Merchant }) => ({ default: Merchant })));

const ROUTES = [
  { hash: "#/how", label: "How it works", icon: PiBookOpen },
  { hash: "#/owner", label: "Owner console", icon: PiStack },
  { hash: "#/merchant", label: "Merchant dashboard", icon: PiStorefront },
] as const;
type Route = (typeof ROUTES)[number]["hash"];

function useRoute(): Route {
  const read = (): Route => (ROUTES.find((r) => r.hash === window.location.hash)?.hash ?? "#/how");
  const [route, setRoute] = useState<Route>(read);
  useEffect(() => {
    const onChange = () => {
      setRoute(read());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

export function App() {
  const route = useRoute();

  return (
    <>
      <aside className="sidebar">
        <a className="wordmark" href="#/how">
          <img src="/rail.png" alt="" />MiniRail
        </a>
        <nav aria-label="Pages">
          {ROUTES.map((r) => (
            <a key={r.hash} href={r.hash} aria-current={route === r.hash ? "page" : undefined}>
              <r.icon />{r.label}
            </a>
          ))}
        </nav>
        {isLocal && deployment && <LocalDemo />}
        <div className="top-end">
          <span className="network">{isLocal ? <PiFlask /> : <FaEthereum />}{networkLabel}</span>
          {deployment && <Connect />}
        </div>
      </aside>

      <main>
        {!deployment ? (
          <div className="page">
            <p className="note">
              No contracts deployed on {networkLabel} yet. Run npm run deploy:{isLocal ? "local" : "sepolia"} and reload.
            </p>
          </div>
        ) : route === "#/owner" ? (
          <Owner />
        ) : route === "#/merchant" ? (
          <Suspense fallback={<div className="page">Loading merchant…</div>}><Merchant /></Suspense>
        ) : (
          <How />
        )}
      </main>


    </>
  );
}

function Connect() {
  const { address, localRole, connect, connectLocal, disconnect, connecting, hasInjected, error } = useWallet();
  const wallet = useWalletState();

  const role = !address
    ? null
    : sameAddress(address, wallet.data?.owner)
      ? "Owner"
      : sameAddress(address, deployment!.merchant)
        ? "Merchant"
        : sameAddress(address, wallet.data?.agent)
          ? "Agent key"
          : "Visitor";

  return (
    <div className="account">
      {isLocal && (
        <select
          className="role"
          value={localRole ?? ""}
          onChange={(e) => e.target.value ? connectLocal(e.target.value) : disconnect()}
          aria-label="Use a local test account"
        >
          <option value="">{localRole ? "Disconnect" : "Use a test account…"}</option>
          {LOCAL_ACCOUNTS.map((a) => (
            <option key={a.role} value={a.role}>{a.role}</option>
          ))}
        </select>
      )}
      {address ? (
        <div className="account-id" title={role ?? ""}>
          <PiWallet />{shortAddress(address)}
          <button className="link" aria-label="Disconnect" onClick={disconnect}><PiSignOut /></button>
        </div>
      ) : (hasInjected || !isLocal) && (
        <button className="btn primary" onClick={connect} disabled={connecting}>
          {connecting ? "Connecting…" : "Connect wallet"}
        </button>
      )}
      {error && <span className="red">{error}</span>}
    </div>
  );
}
