import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from "viem";
import { rusd, shortAddress } from "./format";

/** Turns a failed call or transaction into one plain sentence. */
export function explainError(err: unknown): string {
  if (err instanceof BaseError) {
    if (err.walk((e) => e instanceof UserRejectedRequestError)) return "You cancelled the request in your wallet.";
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? revert.reason ?? "reverted";
      const args = (revert.data?.args ?? []) as readonly unknown[];
      switch (name) {
        case "DailyBudgetExceeded":
          return `DailyBudgetExceeded: asked for ${rusd(args[0] as bigint)} RUSD, only ${rusd(args[1] as bigint)} left today.`;
        case "MerchantCapExceeded":
          return `MerchantCapExceeded: asked for ${rusd(args[1] as bigint)} RUSD, only ${rusd(args[2] as bigint)} left for this merchant today.`;
        case "WalletPaused":
          return "WalletPaused: the owner has paused this wallet.";
        case "MerchantNotAllowed":
          return `MerchantNotAllowed: ${shortAddress(String(args[0]))} is not on the allowlist.`;
        case "NotOwner":
          return "NotOwner: only the wallet's owner can do this.";
        case "NotMerchant":
          return "NotMerchant: only the channel's merchant can close it.";
        case "NothingToSettle":
          return "NothingToSettle: this voucher was already paid out.";
        case "ZeroAmount":
          return "ZeroAmount: enter an amount above zero.";
        default:
          return `${name}${args.length ? `(${args.map(String).join(", ")})` : ""}`;
      }
    }
    return err.shortMessage;
  }
  return err instanceof Error ? err.message : String(err);
}
