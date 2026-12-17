export const contactsWriteScope = "https://www.googleapis.com/auth/contacts";

const bindingPattern = /^[a-f0-9]{48}$/;
const resourcePattern = /^people\/c[A-Za-z0-9_-]{1,100}$/;
const sourcePattern = /^[A-Za-z0-9_-]{1,150}$/;
const etagPattern = /^[\x21-\x7e]{1,512}$/;
const emailPattern = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const phonePattern = /^\+?[0-9][0-9 ().-]{2,32}$/;
const nameControls = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
const allowedFields = ["names", "emailAddresses", "phoneNumbers"];
const nameFields = ["givenName", "familyName", "middleName", "honorificPrefix", "honorificSuffix", "unstructuredName",
  "phoneticFullName", "phoneticGivenName", "phoneticFamilyName", "phoneticMiddleName", "phoneticHonorificPrefix", "phoneticHonorificSuffix"];
const outputFields = {
  names: new Set(["metadata", "displayName", "displayNameLastFirst"]),
  emailAddresses: new Set(["metadata", "formattedType"]),
  phoneNumbers: new Set(["metadata", "formattedType", "canonicalForm"]),
};
const activeAccounts = new Set();

const errors = {
  contacts_write_setup: "Link a verified Google Contacts write connection on the Mac first.",
  contacts_write_identity: "Google could not confirm the approved Contacts account, write permission and no-charge tier.",
  contacts_write_scope: "Approve the exact Google account, contact and field values.",
  contacts_write_stale: "The selected contact changed or its original source could not be verified. Review it and approve the update again.",
  contacts_write_busy: "A Contacts operation for this account is still running.",
  contacts_write_cancelled: "The Contacts action stopped before making changes.",
  contacts_write_unavailable: "Google could not confirm the selected contact. Check the connection before trying again.",
  contacts_write_unknown: "Google may have saved the change. Check the selected account’s contacts before authorizing another change.",
};

export class ContactsWriteError extends Error {
  constructor(code) {
    super(errors[code]);
    this.name = "ContactsWriteError";
    this.code = code;
  }
}

const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const plain = value => !!value && typeof value === "object" && !Array.isArray(value);

function email(value) {
  if (!matches(emailPattern, value) || value.length > 254) return false;
  const [localPart] = value.split("@");
  return !localPart.startsWith(".") && !localPart.endsWith(".") && !localPart.includes("..");
}

function name(value) {
  if (typeof value !== "string" || value.length > 100 || !value.isWellFormed() || nameControls.test(value)) return null;
  return value.trim();
}

function phone(value) {
  if (!matches(phonePattern, value)) return false;
  const digits = value.replace(/\D/g, "").length;
  return digits >= 3 && digits <= 18;
}

function normalizedFields(value, before = false) {
  if (!plain(value) || !Object.keys(value).length || Object.keys(value).some(field => !allowedFields.includes(field))) return null;
  const fields = {};
  if (Object.hasOwn(value, "names")) {
    if (!Array.isArray(value.names) || value.names.length > 1 || (!before && !value.names.length)) return null;
    fields.names = [];
    if (value.names.length) {
      const input = value.names[0];
      if (!plain(input) || Object.keys(input).some(key => !nameFields.includes(key))) return null;
      const exact = {};
      for (const key of nameFields) {
        if (!Object.hasOwn(input, key)) continue;
        const entry = name(input[key]);
        if (entry === null) return null;
        if (entry) exact[key] = entry;
      }
      if (!Object.keys(exact).length) return null;
      fields.names.push(exact);
    }
  }
  for (const [field, valid] of [["emailAddresses", email], ["phoneNumbers", phone]]) {
    if (!Object.hasOwn(value, field)) continue;
    const entries = value[field];
    if (!Array.isArray(entries) || entries.length > 3 || (!before && !entries.length)) return null;
    const optional = field === "emailAddresses" ? ["type", "displayName"] : ["type"];
    const seen = new Set();
    fields[field] = [];
    for (const item of entries) {
      if (!plain(item) || !Object.hasOwn(item, "value") || !valid(item.value) ||
          Object.keys(item).some(key => key !== "value" && !optional.includes(key))) return null;
      const key = field === "emailAddresses" ? item.value.toLowerCase() : item.value.replace(/\D/g, "");
      if (seen.has(key)) return null;
      seen.add(key);
      const exact = { value: item.value };
      for (const property of optional) {
        if (!Object.hasOwn(item, property)) continue;
        const entry = name(item[property]);
        if (entry === null) return null;
        if (entry) exact[property] = entry;
      }
      fields[field].push(exact);
    }
  }
  return fields;
}

export const contactsWriteFields = value => normalizedFields(value);

function source(person) {
  const sources = person?.metadata?.sources;
  if (!Array.isArray(sources) || person.metadata.deleted === true) return null;
  const contacts = sources.filter(item => item?.type === "CONTACT");
  const only = contacts[0];
  return contacts.length === 1 && matches(sourcePattern, only.id) && matches(etagPattern, only.etag) ? only : null;
}

function scopeStop(signal) {
  if (signal?.aborted) throw new ContactsWriteError("contacts_write_cancelled");
}

function savedFieldsMatch(person, contactSource, fields) {
  const serialize = rows => JSON.stringify(rows.map(entry => JSON.stringify(Object.entries(entry).sort())).sort());
  for (const [field, expected] of Object.entries(fields)) {
    const entries = Object.hasOwn(person, field) ? person[field] : [];
    if (!Array.isArray(entries) || entries.length > 20 || entries.some(entry => entry?.metadata?.source?.type !== "CONTACT" ||
      entry.metadata.source.id !== contactSource.id)) return false;
    const projected = entries.map(entry => Object.fromEntries(Object.entries(entry).filter(([key]) => !outputFields[field].has(key))));
    if (serialize(projected) !== serialize(expected)) return false;
  }
  return true;
}

// Only an explicitly installed transport can verify a link or invoke the
// documented People API. The transport retains any provider approval steps.
export function createContactsWriter({ transport } = {}) {
  const supported = ["list", "verify", "get", "create", "update"].every(method => typeof transport?.[method] === "function");

  function list() {
    if (!supported) return [];
    try {
      const rows = transport.list();
      if (!Array.isArray(rows)) return [];
      const links = rows.filter(link => matches(bindingPattern, link?.bindingId) && email(link.actor));
      return links.filter(link => links.filter(other => other.bindingId === link.bindingId).length === 1)
        .map(({ bindingId, actor }) => ({ bindingId, actor }));
    } catch {
      return [];
    }
  }

  async function mutate(operation, input) {
    const { bindingId, actor, fields: proposed, previousFields, resourceName, sourceId, etag, signal, begin } = input ?? {};
    const fields = contactsWriteFields(proposed);
    const update = operation === "update";
    const before = update ? normalizedFields(previousFields, true) : null;
    if (!fields || !matches(bindingPattern, bindingId) || !email(actor) || typeof begin !== "function" ||
        (update ? !matches(resourcePattern, resourceName) || !matches(sourcePattern, sourceId) || !matches(etagPattern, etag) ||
          !before || Object.keys(before).length !== Object.keys(fields).length || Object.keys(before).some(field => !Object.hasOwn(fields, field))
          : resourceName !== undefined || sourceId !== undefined || etag !== undefined || previousFields !== undefined)) {
      throw new ContactsWriteError("contacts_write_scope");
    }
    if (!supported) throw new ContactsWriteError("contacts_write_setup");
    const checkBinding = () => {
      scopeStop(signal);
      if (!list().some(link => link.bindingId === bindingId && link.actor === actor)) throw new ContactsWriteError("contacts_write_scope");
    };
    checkBinding();
    const account = actor.toLowerCase();
    if (activeAccounts.has(account)) throw new ContactsWriteError("contacts_write_busy");
    activeAccounts.add(account);
    try {
      const request = { bindingId, actor, signal };
      let verified;
      try { verified = await transport.verify({ ...request }); }
      catch {
        scopeStop(signal);
        throw new ContactsWriteError("contacts_write_identity");
      }
      if (verified?.bindingId !== bindingId || verified.actor !== actor ||
          verified.scope !== contactsWriteScope || verified.standardTier !== true) {
        throw new ContactsWriteError("contacts_write_identity");
      }
      const personFields = ["metadata", ...Object.keys(fields)].join(",");
      let payload = { ...request, person: structuredClone(fields), personFields, sources: ["READ_SOURCE_TYPE_CONTACT"] };
      if (update) {
        checkBinding();
        let current;
        try {
          current = await transport.get({ ...request, resourceName, personFields, sources: ["READ_SOURCE_TYPE_CONTACT"] });
        } catch {
          scopeStop(signal);
          throw new ContactsWriteError("contacts_write_unavailable");
        }
        const contact = source(current);
        if (current?.resourceName !== resourceName || contact?.id !== sourceId || contact.etag !== etag || !savedFieldsMatch(current, contact, before)) {
          throw new ContactsWriteError("contacts_write_stale");
        }
        payload = {
          ...payload, resourceName, updatePersonFields: Object.keys(fields).join(","),
          person: { ...payload.person, resourceName, metadata: { sources: [{ type: "CONTACT", id: sourceId, etag }] } },
        };
      }
      checkBinding();
      if (begin() !== true) throw new ContactsWriteError("contacts_write_scope");
      try {
        const saved = await transport[operation](payload);
        const contact = source(saved);
        if (!matches(resourcePattern, saved?.resourceName) || !contact ||
            (update && (saved.resourceName !== resourceName || contact.id !== sourceId)) ||
            !savedFieldsMatch(saved, contact, fields)) throw new ContactsWriteError("contacts_write_unknown");
        checkBinding();
        const confirmed = await transport.get({ ...request, resourceName: saved.resourceName, personFields, sources: ["READ_SOURCE_TYPE_CONTACT"] });
        checkBinding();
        const confirmedSource = source(confirmed);
        if (confirmed?.resourceName !== saved.resourceName || confirmedSource?.id !== contact.id || confirmedSource.etag !== contact.etag ||
            !savedFieldsMatch(confirmed, confirmedSource, fields)) throw new ContactsWriteError("contacts_write_unknown");
        return { resourceName: saved.resourceName, sourceId: contact.id, etag: contact.etag };
      } catch {
        throw new ContactsWriteError("contacts_write_unknown");
      }
    } finally {
      activeAccounts.delete(account);
    }
  }

  return { list, create: input => mutate("create", input), update: input => mutate("update", input) };
}
