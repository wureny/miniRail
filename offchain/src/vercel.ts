// Runs the merchant API as one Vercel Function. scripts/build-vercel.mjs bundles this file.
//
// A function has no disk of its own, so the vouchers are kept in a private Vercel Blob store
// (one small JSON object). Each running instance works from memory and writes the object after
// every change. This is enough for a demo with one agent; a real merchant would use a database.
import { getRequestListener } from "@hono/node-server";
import { get, put } from "@vercel/blob";
import { waitUntil } from "@vercel/functions";
import { createMerchantApp, stateName, type State } from "./app.js";

let latest: State | null = null;
let writing: Promise<void> | null = null;

/** Writes the newest state. Changes that arrive during a write are covered by one more write. */
async function flush() {
  while (latest) {
    const body = JSON.stringify(latest);
    latest = null;
    try {
      await put(stateName, body, { access: "private", allowOverwrite: true, contentType: "application/json" });
    } catch (err) {
      console.error("could not save merchant state", (err as Error).name);
    }
  }
  writing = null;
}

const app = createMerchantApp({
  async load() {
    const saved = await get(stateName, { access: "private", useCache: false });
    if (!saved || saved.statusCode !== 200) return null;
    return (await new Response(saved.stream).json()) as State;
  },
  save(state) {
    latest = state;
    writing ??= flush();
    // Keeps the function alive until the write has finished, without delaying the response.
    waitUntil(writing);
  },
});

export default getRequestListener(app.fetch);
