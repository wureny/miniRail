export const X402_VERSION = 1;
export const SCHEME = "minirail-channel";

/** EIP-712 types of a voucher. Must match VOUCHER_TYPEHASH in PaymentChannel.sol. */
export const voucherTypes = {
  Voucher: [
    { name: "channelId", type: "uint256" },
    { name: "cumulativeAmount", type: "uint256" },
  ],
} as const;

export function voucherDomain(chainId: number, verifyingContract: `0x${string}`) {
  return { name: "MiniRail PaymentChannel", version: "1", chainId, verifyingContract } as const;
}
