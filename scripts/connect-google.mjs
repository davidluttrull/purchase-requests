// Connects the purchase request Worker to Google as business@indianachristianacademy.org,
// so it can send email, file receipts in the Business Office drive and read
// the old Sheet for the one-time import.
//
//   node scripts/connect-google.mjs ~/Downloads/client_secret_XXXX.json
//
// Opens a Google sign-in page. Sign in as business@indianachristianacademy.org and click
// Allow. The script then saves three secrets straight into Cloudflare
// (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN). Nothing secret is
// printed or written to disk.

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { spawnSync, execFile } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const SCOPE = "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/drive";
const SENDER = "business@indianachristianacademy.org";
const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const file = process.argv[2];
if (!file) {
  console.error("Give the path to the client JSON file you downloaded from Google Cloud.");
  process.exit(1);
}
const raw = JSON.parse(readFileSync(file, "utf8"));
const client = raw.installed || raw.web;
if (!client?.client_id || !client?.client_secret) {
  console.error("That file doesn't look like a Google OAuth client file (Desktop app type).");
  process.exit(1);
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const state = b64url(randomBytes(16));

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname !== "/callback") { res.writeHead(404).end(); return; }
  const done = (msg) => { res.writeHead(200, { "Content-Type": "text/html" }).end(`<p style="font:16px system-ui;padding:24px">${msg}</p>`); };
  if (url.searchParams.get("state") !== state) { done("That sign-in link didn't match. Run the script again."); return; }
  const code = url.searchParams.get("code");
  if (!code) { done("Google didn't give permission (" + (url.searchParams.get("error") || "unknown") + "). Run the script again."); finish(1); return; }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: client.client_id, client_secret: client.client_secret,
      redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: verifier,
    }),
  });
  const tokens = await tokenRes.json();
  if (!tokenRes.ok || !tokens.refresh_token) {
    done("Google sign-in didn't finish. Check the terminal.");
    console.error("Token step failed:", tokens.error_description || tokens.error || "no refresh token returned");
    finish(1);
    return;
  }

  // Confirm which account signed in: email comes from it and receipts are
  // filed as it, so the wrong account isn't saved.
  const about = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", {
    headers: { Authorization: "Bearer " + tokens.access_token },
  }).then((r) => r.json()).catch(() => ({}));
  const prof = { emailAddress: about.user && about.user.emailAddress };
  if (!prof.emailAddress || prof.emailAddress.toLowerCase() !== SENDER) {
    done(`You signed in as ${prof.emailAddress || "an unknown account"}, not ${SENDER}. Nothing was saved. Run the script again and pick ${SENDER}.`);
    console.error(`Signed in as ${prof.emailAddress || "an unknown account"}, not ${SENDER}. Nothing was saved.`);
    finish(1);
    return;
  }

  done("Connected. You can close this tab and go back to the terminal.");
  for (const [name, value] of [
    ["GOOGLE_CLIENT_ID", client.client_id],
    ["GOOGLE_CLIENT_SECRET", client.client_secret],
    ["GOOGLE_REFRESH_TOKEN", tokens.refresh_token],
  ]) {
    const r = spawnSync("npx", ["wrangler", "secret", "put", name], { cwd: projectDir, input: value, encoding: "utf8" });
    if (r.status !== 0) { console.error(`Saving ${name} to Cloudflare failed:\n${r.stderr}`); finish(1); return; }
    console.log(`Saved ${name} to Cloudflare.`);
  }
  console.log(`\nDone. The purchase request Worker now works as ${prof.emailAddress || SENDER}.`);
  console.log("You can delete the downloaded client JSON file now.");
  finish(0);
});

let redirectUri = "";
function finish(code) { server.close(); setTimeout(() => process.exit(code), 200); }

server.listen(0, "127.0.0.1", () => {
  redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.search = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirectUri, response_type: "code", scope: SCOPE,
    access_type: "offline", prompt: "consent", login_hint: SENDER, state,
    code_challenge: challenge, code_challenge_method: "S256",
  });
  console.log(`Opening Google sign-in. Sign in as ${SENDER} and click Allow.\nIf no browser opens, paste this link into one:\n${auth}\n`);
  execFile("open", [auth.toString()]);
});
