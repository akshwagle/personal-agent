import { join } from "node:path";
import { privateDataDir } from "../src/data-dir.js";
import { createStore } from "../src/store.js";

const [command, id, ...extra] = process.argv.slice(2);
if (extra.length || (command === "revoke" ? !/^[a-f0-9-]{36}$/.test(id ?? "") : id || !["pair", "devices"].includes(command))) {
  console.error("Usage: npm run mobile:device -- pair | devices | revoke DEVICE_ID");
  process.exitCode = 1;
} else {
  const store = createStore(join(privateDataDir(), "tasks.sqlite"));
  try {
    if (command === "pair") {
      const { code, expiresAt } = store.mobile.createPairing();
      console.log(`Pairing code ${code}\nExpires ${new Date(expiresAt).toLocaleString()}`);
    } else if (command === "devices") {
      console.table(store.mobile.devices().map(({ id, name, created, revoked }) => ({ id, name, paired: new Date(created).toLocaleString(), active: revoked === null })));
    } else if (store.mobile.revoke(id)) {
      console.log("Device revoked.");
    } else {
      console.error("No active device matched that ID.");
      process.exitCode = 1;
    }
  } finally {
    store.close();
  }
}
