/**
 * Self-test for the service-account key reader (src/lib/private-key.ts): the same key comes out
 * however a copy of .env.local mangled it. Uses a key made here (never a real one).
 *   npx tsx scripts/private-key-selftest.ts
 */
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { normalizePrivateKey, privateKeyProblem } from "@/lib/private-key";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

const BS = String.fromCharCode(92);
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const der = (k: string) => createPrivateKey(k).export({ type: "pkcs8", format: "der" }).toString("hex");
const want = der(pem);
const oneLine = pem.trim().split("\n").join(`${BS}n`);

const forms: [string, string][] = [
  ["real line breaks", pem],
  ["single line with \\n, in double quotes (the usual .env form)", `"${oneLine}"`],
  ["single line with \\n, no quotes", oneLine],
  ["doubled escapes \\\\n", `"${pem.trim().split("\n").join(`${BS}${BS}n`)}"`],
  ["Windows line breaks", pem.split("\n").join("\r\n")],
  ["escaped Windows line breaks \\r\\n", pem.trim().split("\n").join(`${BS}r${BS}n`)],
  ["line breaks turned into spaces", pem.trim().split("\n").join(" ")],
  ["two layers of quotes", `'"${oneLine}"'`],
  ["spaces around it", `   ${oneLine}   `],
  ["the whole JSON key file", JSON.stringify({ type: "service_account", client_email: "x@example.iam.gserviceaccount.com", private_key: pem })],
  ["base64-encoded", Buffer.from(pem).toString("base64")],
];

for (const [name, form] of forms) {
  test(`reads the key: ${name}`, () => {
    const k = normalizePrivateKey(form);
    assert.equal(der(k), want);
    assert.equal(privateKeyProblem(form), "");
  });
}

test("an empty or broken key says what is wrong (never OpenSSL's DECODER message alone)", () => {
  assert.match(privateKeyProblem(""), /empty/);
  assert.match(privateKeyProblem("not a key"), /isn't a private key/);
  const cut = pem.replace(/[A-Za-z0-9+/]{40}\n/, "\n");
  assert.match(privateKeyProblem(cut), /can't be read .*Copy "private_key" again/);
  assert.equal(normalizePrivateKey(undefined), "");
});

for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n  ${(e as Error).stack ?? (e as Error).message}`);
    process.exitCode = 1;
  }
}
console.log(`${passed} of ${tests.length} private key tests passed`);
