import { loadCredentialsForAccount, listAccounts } from "../lib/index.js";
const a = listAccounts()[0];
const creds = loadCredentialsForAccount(a.id);
console.log("creds ok:", creds.ok);
