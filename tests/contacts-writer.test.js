import assert from "node:assert/strict";
import test from "node:test";
import { contactsWriteFields, contactsWriteScope, createContactsWriter } from "../src/contacts-writer.js";

const link = { bindingId: "a".repeat(48), actor: "owner@example.invalid" };
const target = { resourceName: "people/c111", sourceId: "111", etag: "revision-1" };
const other = { resourceName: "people/c222", sourceId: "222", etag: "revision-1" };
const fields = { names: [{ givenName: "Fixture", familyName: "Contact" }], phoneNumbers: [{ value: "+1 555 555 0101" }] };
const attestation = { ...link, scope: contactsWriteScope, standardTier: true };

function source(id, etag, type = "CONTACT") {
  return { type, id, etag };
}

function person(item, values = fields, revision = item.etag) {
  const contact = source(item.sourceId, revision);
  return {
    resourceName: item.resourceName, metadata: { sources: [contact, source("9988", "", "PROFILE")] },
    ...Object.fromEntries(Object.entries(values).map(([field, rows]) => [field, rows.map(row => ({
      ...row, metadata: { source: contact },
    }))])),
  };
}

function fixture(overrides = {}) {
  const calls = [];
  const saved = new Map([[target.resourceName, person(target)]]);
  const save = value => {
    saved.set(value.resourceName, structuredClone(value));
    return value;
  };
  const transport = {
    list: () => [{ ...link, credential: "not returned" }],
    async verify() { calls.push("verify"); return attestation; },
    async get({ resourceName }) { calls.push("get"); return structuredClone(saved.get(resourceName)); },
    async create() { calls.push("create"); return save(person(other)); },
    async update() { calls.push("update"); return save(person(target, fields, "revision-2")); },
    ...overrides,
  };
  const writer = createContactsWriter({ transport });
  return { writer, transport, calls, save, begin() { calls.push("begin"); return true; } };
}

test("Contacts accepts bounded replacement fields only and exposes no implicit writer", async () => {
  for (const input of [
    null, {}, { biographies: [{ value: "unapproved" }] }, { names: [{ givenName: "A" }, { givenName: "B" }] },
    { names: [{ givenName: "Invalid\n name" }] }, { names: [{ givenName: " ", familyName: "" }] },
    { names: [{ givenName: "Name", displayName: "different" }] }, { emailAddresses: [{ value: "invalid@example" }] },
    { emailAddresses: [{ value: "valid@example.invalid", metadata: { sourceId: "unapproved" } }] },
    { phoneNumbers: [{ value: "+1 555 555 0101" }, { value: "15555550101" }] }, { phoneNumbers: [] },
  ]) assert.equal(contactsWriteFields(input), null);
  assert.deepEqual(contactsWriteFields({ names: [{ givenName: "  Test  " }] }), { names: [{ givenName: "Test" }] });
  assert.deepEqual(contactsWriteFields(fields), fields);
  const writer = createContactsWriter();
  assert.deepEqual(writer.list(), []);
  await assert.rejects(writer.create({ ...link, fields, begin() { assert.fail("No transport"); } }), { code: "contacts_write_setup" });
});

test("Contacts creates one new contact even when a different contact has the same name", async () => {
  const f = fixture();
  f.transport.create = async ({ person: request, personFields, sources, ...account }) => {
    f.calls.push("create");
    assert.deepEqual(account, { ...link, signal: undefined });
    assert.deepEqual(request, fields);
    assert.equal(personFields, "metadata,names,phoneNumbers");
    assert.deepEqual(sources, ["READ_SOURCE_TYPE_CONTACT"]);
    return f.save(person(other));
  };
  assert.deepEqual(f.writer.list(), [link]);
  assert.deepEqual(await f.writer.create({ ...link, fields, begin: f.begin }), other);
  assert.deepEqual(f.calls, ["verify", "begin", "create", "get"]);
});

test("Contacts updates the approved resource ID with its fresh source etag and an exact field mask", async () => {
  const selected = { phoneNumbers: [{ value: "+1 555 555 0199" }] };
  const f = fixture();
  let saved = false;
  f.transport.get = async ({ resourceName, personFields, sources }) => {
    f.calls.push("get");
    assert.equal(resourceName, target.resourceName);
    assert.equal(personFields, "metadata,phoneNumbers");
    assert.deepEqual(sources, ["READ_SOURCE_TYPE_CONTACT"]);
    return saved ? person(target, selected, "revision-2") : person(target, { names: fields.names });
  };
  f.transport.update = async ({ resourceName, person: request, personFields, updatePersonFields }) => {
    f.calls.push("update");
    assert.equal(resourceName, target.resourceName);
    assert.equal(personFields, "metadata,phoneNumbers");
    assert.equal(updatePersonFields, "phoneNumbers");
    assert.deepEqual(request, {
      resourceName, ...selected, metadata: { sources: [source(target.sourceId, target.etag)] },
    });
    // Another resource has the same name but must never be written.
    assert.equal(person(other).names[0].givenName, fields.names[0].givenName);
    saved = true;
    return person(target, { ...fields, ...selected }, "revision-2");
  };
  assert.deepEqual(await f.writer.update({ ...link, ...target, fields: selected, previousFields: { phoneNumbers: [] }, begin: f.begin }), { ...target, etag: "revision-2" });
  assert.deepEqual(f.calls, ["verify", "get", "begin", "update", "get"]);
});

test("Contacts refuses a stale etag, another person's resource, or an ambiguous source before dispatch", async () => {
  for (const response of [
    person(target, fields, "revision-2"), person(other), { ...person(target), metadata: { sources: [source("111", "revision-1", "PROFILE")] } },
    { ...person(target), metadata: { sources: [source("111", "revision-1"), source("222", "revision-1")] } },
  ]) {
    const f = fixture({ get: async () => response });
    await assert.rejects(f.writer.update({ ...link, ...target, fields, previousFields: fields, begin: f.begin }), { code: "contacts_write_stale" });
    assert.deepEqual(f.calls, ["verify"]);
  }
  const f = fixture();
  await assert.rejects(f.writer.update({ ...link, ...target, resourceName: "people/me", fields, previousFields: fields, begin: f.begin }), { code: "contacts_write_scope" });
  await assert.rejects(f.writer.create({ ...link, ...target, fields, previousFields: fields, begin: f.begin }), { code: "contacts_write_scope" });
  assert.deepEqual(f.calls, []);
});

test("Contacts verifies all writable attributes of the reviewed before-and-after field arrays", async () => {
  const previousFields = {
    names: [{ givenName: "Fixture", middleName: "Middle", familyName: "Contact", honorificPrefix: "Dr." }],
    phoneNumbers: [{ value: "+1 555 555 0101", type: "mobile" }, { value: "+1 555 555 0102", type: "work" }],
    emailAddresses: [{ value: "fixture@example.invalid", type: "work", displayName: "Fixture work" }],
  };
  const replacement = { ...previousFields, phoneNumbers: [
    { value: "+1 555 555 0199", type: "mobile" }, previousFields.phoneNumbers[1],
  ] };
  function observed(values, revision = target.etag) {
    const response = person(target, values, revision);
    response.names[0].displayName = "Dr. Fixture Contact";
    response.phoneNumbers = response.phoneNumbers.reverse().map(row => ({ ...row, canonicalForm: row.value.replace(/ /g, ""),
      formattedType: row.type }));
    return response;
  }
  let checks = 0;
  const f = fixture({ get: async () => ++checks === 2 ? observed(replacement, "revision-2") : observed(previousFields), async update({ person: proposed }) {
    f.calls.push("update");
    assert.deepEqual(proposed.names, replacement.names);
    assert.deepEqual(proposed.phoneNumbers, replacement.phoneNumbers);
    assert.deepEqual(proposed.emailAddresses, replacement.emailAddresses);
    return observed(replacement, "revision-2");
  } });
  const approved = { ...link, ...target, fields: replacement, previousFields, begin: f.begin };
  assert.deepEqual(await f.writer.update(approved), { ...target, etag: "revision-2" });
  const omittedLabels = { ...previousFields, phoneNumbers: previousFields.phoneNumbers.map(({ value }) => ({ value })) };
  await assert.rejects(f.writer.update({ ...approved, previousFields: omittedLabels }), { code: "contacts_write_stale" });
  await assert.rejects(f.writer.update({ ...approved, previousFields: undefined }), { code: "contacts_write_scope" });
  assert.deepEqual(f.calls, ["verify", "begin", "update", "verify"]);
  const missingNameComponent = { ...replacement, names: [{ givenName: "Fixture", familyName: "Contact" }] };
  const changed = fixture({ get: async () => observed(previousFields), update: async () => observed(missingNameComponent, "revision-2") });
  await assert.rejects(changed.writer.update({ ...approved, begin: changed.begin }), { code: "contacts_write_unknown" });
});

test("Contacts rejects wrong permissions, a swapped binding, and a declined or cancelled start", async () => {
  const wrong = fixture({ verify: async () => ({ ...attestation, scope: "https://www.googleapis.com/auth/contacts.readonly" }) });
  await assert.rejects(wrong.writer.create({ ...link, fields, begin: wrong.begin }), { code: "contacts_write_identity" });
  assert.deepEqual(wrong.calls, []);

  let saved = [link];
  const swapped = fixture({
    list: () => saved,
    async get() { saved = [{ ...link, bindingId: "b".repeat(48) }]; return person(target); },
  });
  await assert.rejects(swapped.writer.update({ ...link, ...target, fields, previousFields: fields, begin: swapped.begin }), { code: "contacts_write_scope" });
  assert.deepEqual(swapped.calls, ["verify"]);

  const stopped = fixture();
  await assert.rejects(stopped.writer.create({ ...link, fields, begin: () => false }), { code: "contacts_write_scope" });
  await assert.rejects(stopped.writer.create({ ...link, fields, signal: AbortSignal.abort(), begin: stopped.begin }), {
    code: "contacts_write_cancelled",
  });
  assert.deepEqual(stopped.calls, ["verify"]);
});

test("Contacts serializes mutations for the same Google account while a receipt is pending", async () => {
  let acknowledge;
  let dispatch;
  const dispatched = new Promise(resolve => { dispatch = resolve; });
  const f = fixture({ async create() {
    dispatch();
    return new Promise(resolve => { acknowledge = () => resolve(f.save(person(other))); });
  } });
  const pending = f.writer.create({ ...link, fields, begin: f.begin });
  await dispatched;
  const second = fixture();
  await assert.rejects(second.writer.update({ ...link, ...target, fields, previousFields: fields, begin: second.begin }), { code: "contacts_write_busy" });
  assert.deepEqual(second.calls, []);
  acknowledge();
  await pending;
  await second.writer.update({ ...link, ...target, fields, previousFields: fields, begin: second.begin });
});

test("Contacts treats mismatched or missing provider receipts as uncertain without retry", async () => {
  for (const result of [
    person(other),
    person(target, { ...fields, phoneNumbers: [{ value: "+1 555 555 0299" }] }),
    { ...person(target), phoneNumbers: [{ value: fields.phoneNumbers[0].value, metadata: { source: source("other", "etag", "PROFILE") } }] },
    new Error("Sensitive provider detail"),
  ]) {
    let posts = 0;
    const f = fixture({ async update() { posts++; if (result instanceof Error) throw result; return result; } });
    await assert.rejects(f.writer.update({ ...link, ...target, fields, previousFields: fields, begin: f.begin }), problem =>
      problem.code === "contacts_write_unknown" && !problem.message.includes("Sensitive provider detail"));
    assert.equal(posts, 1);
    assert.deepEqual(f.calls, ["verify", "get", "begin"]);
  }
});

test("a Contacts creation receipt requires an independent contact-only read of the saved version and fields", async () => {
  const mismatches = [undefined, person(target), person({ ...other, sourceId: "333" }), person(other, fields, "later-revision"),
    person(other, { ...fields, phoneNumbers: [{ value: "+1 555 555 0102" }] }), new Error("private transport error")];
  for (const response of mismatches) {
    const f = fixture({ async get(request) {
      f.calls.push("get");
      assert.deepEqual(request, { ...link, signal: undefined, resourceName: other.resourceName,
        personFields: "metadata,names,phoneNumbers", sources: ["READ_SOURCE_TYPE_CONTACT"] });
      if (response instanceof Error) throw response;
      return response;
    } });
    await assert.rejects(f.writer.create({ ...link, fields, begin: f.begin }), error =>
      error.code === "contacts_write_unknown" && !error.message.includes("private transport error"));
    assert.deepEqual(f.calls, ["verify", "begin", "create", "get"]);
  }
});

test("a Contacts update response cannot verify a change when the persisted resource still has the previous fields", async () => {
  const proposed = { phoneNumbers: [{ value: "+1 555 555 0199" }] };
  let posts = 0;
  const f = fixture({ async update() { posts++; return person(target, proposed, "revision-2"); } });
  await assert.rejects(f.writer.update({ ...link, ...target, fields: proposed, previousFields: { phoneNumbers: fields.phoneNumbers }, begin: f.begin }),
    { code: "contacts_write_unknown" });
  assert.equal(posts, 1);
  assert.deepEqual(f.calls, ["verify", "get", "begin", "get"]);
});

test("lost or revoked Contacts link after mutation dispatch cannot verify the receipt", async () => {
  for (const duringReadback of [false, true]) {
    let linked = true;
    let posts = 0;
    const f = fixture({ list: () => linked ? [link] : [], async create() {
      posts++;
      if (!duringReadback) linked = false;
      return person(other);
    }, async get() {
      f.calls.push("get");
      linked = false;
      return person(other);
    } });
    await assert.rejects(f.writer.create({ ...link, fields, begin: f.begin }), { code: "contacts_write_unknown" });
    assert.equal(posts, 1);
    assert.deepEqual(f.calls, duringReadback ? ["verify", "begin", "get"] : ["verify", "begin"]);
  }
});
