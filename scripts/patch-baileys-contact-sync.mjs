import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const file = require.resolve("@whiskeysockets/baileys/lib/Utils/chat-utils.js");
const source = readFileSync(file, "utf8");

// Baileys 6.17.16 drops ContactAction.lidJid. Remove this patch when upgrading
// to a release that preserves it, and keep the contact sync regression test.
const original = "ev.emit('contacts.upsert', [{ id, name: action.contactAction.fullName }]);";
const patched = "ev.emit('contacts.upsert', [{ id, name: action.contactAction.fullName, ...(action.contactAction.lidJid ? { lid: action.contactAction.lidJid } : {}) }]);";

if (!source.includes(patched)) {
  if (source.indexOf(original) < 0 || source.indexOf(original) !== source.lastIndexOf(original)) {
    throw new Error("Baileys contact sync changed; check whether the LID patch is still needed.");
  }
  writeFileSync(file, source.replace(original, patched));
}
