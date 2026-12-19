// The wire format between agent and merchant.
//
// It follows the shape of Coinbase's x402 protocol (HTTP 402 response with an `accepts`
// list, payment sent back in an `X-PAYMENT` header as base64 JSON), but defines its OWN
// payment scheme, "minirail-channel". It is not the official x402 "exact" scheme and does
// not use an x402 facilitator.
import type { Address, Hex } from "viem";

import { SCHEME } from "./voucher.js";
export * from "./voucher.js";

/** One entry of the `accepts` list in a 402 response. */
export type PaymentRequirements = {
  scheme: typeof SCHEME;
  network: string;
  chainId: number;
  /** Price of this request in the token's smallest unit. */
  maxAmountRequired: string;
  resource: string;
  description: string;
  /** Merchant address the channel must pay to. */
  payTo: Address;
  /** Token address. */
  asset: Address;
  extra: {
    channelContract: Address;
    /** Channels that expire sooner than this many seconds from now are refused. */
    minSecondsToExpiry: number;
  };
};

export type PaymentRequiredBody = {
  x402Version: number;
  error: string;
  accepts: PaymentRequirements[];
  /** Set when a payment was sent but refused, so the client can resynchronise. */
  channelState?: { channelId: string; cumulativeAmount: string };
};

/** Decoded content of the X-PAYMENT header. */
export type PaymentPayload = {
  x402Version: number;
  scheme: typeof SCHEME;
  network: string;
  payload: {
    channelId: string;
    /** Total owed on this channel after this request. */
    cumulativeAmount: string;
    signature: Hex;
  };
};

export const encodeHeader = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

export function decodeHeader<T>(header: string): T {
  return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as T;
}
