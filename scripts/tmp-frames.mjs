import { loadCredentialsForAccount, listAccounts, streamChat } from "../lib/index.js";
const a = listAccounts()[0];
const creds = loadCredentialsForAccount(a.id);
try {
  const r = await streamChat("hi", { modelKey: "0", credentials: creds, taskMode: false,
    callbacks: { onEvent: (e) => console.log("  event", e) } });
  console.log("OK:", (r.text||"").slice(0,100));
} catch (e) {
  console.log("ERR:", e.message);
  console.log("meta:", JSON.stringify(e.meta ?? e.code ?? null));
}
