import assert from "node:assert/strict";
import test from "node:test";
import { createReceiver, deriveKey, generateIdentity, seal as nodeSeal } from "../src/e2e.js";
import { deriveKey as webDeriveKey, generateIdentity as webIdentity, open as webOpen, seal as webSeal } from "../public/mobile/relay.js";
import { createRoom } from "../relay/worker/src/room.js";

const pairId = "q".repeat(22);
const TOKEN = "t".repeat(32);

// The phone's rule from the plan: keep the last accepted counter per direction (localStorage on the phone), drop any counter <= it.
function phoneReceiver(key, store) {
  return {
    async accept(text) {
      let envelope;
      try { envelope = JSON.parse(text); } catch { return null; }
      const last = store.get("to-phone") ?? -1;
      if (!Number.isInteger(envelope?.c) || envelope.c <= last) return null;
      try {
        const detail = await webOpen(key, envelope.s, { pairId, direction: "to-phone", counter: envelope.c });
        store.set("to-phone", envelope.c);
        return detail;
      } catch { return null; }
    },
  };
}

test("rejects a detail sealed for the wrong direction or with a reused counter", async () => {
  const mac = generateIdentity();
  const phone = await webIdentity();
  const macKey = deriveKey(mac.privateKey, phone.publicKey, pairId);
  const webKey = await webDeriveKey(phone.privateKey, mac.publicKey, pairId);
  const offer = { type: "offer", sdp: "v=0\r\n" };

  // Every room message is JSON.stringify({ c: counter, s: seal(...) }), and the room carries it unchanged.
  const room = createRoom();
  const toMac = []; const toPhone = [];
  room.join("mac", TOKEN, m => toMac.push(m), { claim: true });
  room.join("phone", TOKEN, m => toPhone.push(m));

  // Phone (browser seal) -> Mac (Node createReceiver).
  const fromPhone = async (detail, direction, c) => JSON.stringify({ c, s: await webSeal(webKey, detail, { pairId, direction, counter: c }) });
  assert.equal(room.deliver("phone", TOKEN, await fromPhone(offer, "to-laptop", 1)), "sent");
  assert.equal(room.deliver("phone", TOKEN, await fromPhone(offer, "to-phone", 2)), "sent", "The room cannot tell; the receiver must.");
  assert.equal(room.deliver("phone", TOKEN, await fromPhone({ type: "ice", candidate: "c1" }, "to-laptop", 3)), "sent");
  const macReceiver = createReceiver(macKey, { pairId, direction: "to-laptop" });
  const macAccept = text => { const { c, s } = JSON.parse(text); try { return macReceiver.accept(s, c); } catch { return null; } };
  assert.deepEqual(macAccept(toMac[0]), offer);
  assert.equal(macAccept(toMac[1]), null, "Sealed for the wrong direction.");
  assert.equal(macAccept(toMac[0]), null, "Replayed counter.");
  assert.deepEqual(macAccept(toMac[2]), { type: "ice", candidate: "c1" });
  assert.equal(macAccept(toMac[2]), null);
  const forgedCounter = JSON.stringify({ c: 9, s: JSON.parse(toMac[2]).s });
  assert.equal(macAccept(forgedCounter), null, "A counter is bound into the seal; relabelling fails.");
  assert.deepEqual(macAccept(await fromPhone({ type: "ice", candidate: "c2" }, "to-laptop", 10)), { type: "ice", candidate: "c2" }, "A failed relabel does not burn the counter.");

  // Mac (Node seal) -> phone (browser open with the stored-counter rule).
  const store = new Map();
  const phoneRx = phoneReceiver(webKey, store);
  const fromMac = (detail, direction, c) => JSON.stringify({ c, s: nodeSeal(macKey, detail, { pairId, direction, counter: c }) });
  const answer = { type: "answer", sdp: "v=0\r\n" };
  assert.equal(room.deliver("mac", TOKEN, fromMac(answer, "to-phone", 1)), "sent");
  assert.deepEqual(await phoneRx.accept(toPhone[0]), answer);
  assert.equal(await phoneRx.accept(toPhone[0]), null, "Replayed counter.");
  assert.equal(await phoneRx.accept(fromMac(answer, "to-laptop", 2)), null, "Sealed for the wrong direction.");
  assert.equal(await phoneRx.accept(fromMac(answer, "to-phone", 1)), null, "A fresh seal with a reused counter.");
  assert.equal(await phoneRx.accept(JSON.stringify({ c: 5, s: nodeSeal(Buffer.alloc(32, 7), answer, { pairId, direction: "to-phone", counter: 5 }) })), null, "Sealed with another key.");
  assert.equal(store.get("to-phone"), 1);
  assert.deepEqual(await phoneRx.accept(fromMac({ type: "ice", candidate: "m1" }, "to-phone", 2)), { type: "ice", candidate: "m1" });
  assert.equal(store.get("to-phone"), 2);
});
