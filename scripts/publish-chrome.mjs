// Uploads a zip to the Chrome Web Store and submits it for review (Chrome Web Store API v2),
// signing in as the service account linked in the Developer Dashboard. No dependencies.
//
//   node scripts/publish-chrome.mjs dist.zip    upload + submit for review
//   node scripts/publish-chrome.mjs --status    only print the item's status (safe credentials check)
//
// Env: CWS_SERVICE_ACCOUNT_KEY (the service account's JSON key, as a string), CWS_PUBLISHER_ID, CWS_EXTENSION_ID
// Docs: https://developer.chrome.com/docs/webstore/using-api

import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

const API_URL = "https://chromewebstore.googleapis.com";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const UPLOAD_POLL_INTERVAL_MS = 5_000;
const UPLOAD_POLL_ATTEMPTS = 24; // ~2 minutes; uploads usually finish synchronously
// The v2 reference uses both spellings for an upload that is still processing.
const UPLOAD_IN_PROGRESS = new Set(["IN_PROGRESS", "UPLOAD_IN_PROGRESS"]);

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

// Exchange a JWT signed with the service account key for an access token. Doing this directly
// (instead of via IAM Credentials) means the service account needs no extra Google Cloud roles.
// https://developers.google.com/identity/protocols/oauth2/service-account#httprest
async function getAccessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (part) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT", kid: key.private_key_id })}.${encode({
    iss: key.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url");

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`Could not get an access token (${res.status}): ${JSON.stringify(body)}`);
  }
  return body.access_token;
}

function createClient(token, itemName) {
  return async function call(method, path, body) {
    const url = path === "upload" ? `${API_URL}/upload/v2/${itemName}:upload` : `${API_URL}/v2/${itemName}:${path}`;
    const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}` }, body });
    const text = await res.text();
    if (!res.ok) throw new Error(`${path} failed (${res.status}): ${text}`);
    return text ? JSON.parse(text) : {};
  };
}

async function waitForUpload(call) {
  for (let attempt = 1; attempt <= UPLOAD_POLL_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, UPLOAD_POLL_INTERVAL_MS));
    const status = await call("GET", "fetchStatus");
    const state = status.lastAsyncUploadState;
    console.log(`  upload state: ${state}`);
    if (state === "SUCCEEDED") return;
    if (!UPLOAD_IN_PROGRESS.has(state)) throw new Error(`Upload did not succeed: ${JSON.stringify(status)}`);
  }
  throw new Error("Timed out waiting for the upload to finish processing");
}

async function main() {
  const [arg] = process.argv.slice(2);
  if (!arg) throw new Error("Usage: node scripts/publish-chrome.mjs <path-to-zip> | --status");

  const key = JSON.parse(requireEnv("CWS_SERVICE_ACCOUNT_KEY"));
  const itemName = `publishers/${requireEnv("CWS_PUBLISHER_ID")}/items/${requireEnv("CWS_EXTENSION_ID")}`;
  const call = createClient(await getAccessToken(key), itemName);
  console.log(`Signed in as ${key.client_email}`);

  if (arg === "--status") {
    console.log(JSON.stringify(await call("GET", "fetchStatus"), null, 2));
    return;
  }

  console.log(`Uploading ${arg}…`);
  const upload = await call("POST", "upload", await readFile(arg));
  console.log(`  upload state: ${upload.uploadState}${upload.crxVersion ? `, version ${upload.crxVersion}` : ""}`);
  if (UPLOAD_IN_PROGRESS.has(upload.uploadState)) {
    await waitForUpload(call);
  } else if (upload.uploadState !== "SUCCEEDED") {
    throw new Error(`Upload did not succeed: ${JSON.stringify(upload)}`);
  }

  console.log("Submitting for review…");
  const published = await call("POST", "publish");
  console.log(`  state: ${published.state}`);
  if (published.warningInfo) console.log(`  warnings: ${JSON.stringify(published.warningInfo)}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
