/**
 * OAuth Authorization Handler
 * 
 * Implements the /authorize endpoint for MCP OAuth 2.1 Authorization Code flow.
 * Users authenticate with a one-time pairing code shown on their KOReader
 * device (or, for older plugins, the device ID and permanent passcode).
 */

import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import type { Env } from "./types";
import { DEMO_DEVICE_ID, DEMO_VIEW_ID_PATTERN, SETUP_URL, demoEnabled, demoOpening } from "./demo";
import { ICON_PNG_BASE64 } from "./icon";
import { generateAppKey, publicJwk, upgradedKeyId, type AppKey } from "./memory-crypto";

interface AuthEnv extends Env {
  OAUTH_PROVIDER: OAuthHelpers;
}

const app = new Hono<{ Bindings: AuthEnv }>();

/**
 * Extract device ID from OAuth resource URL
 * e.g., "https://relay.example.com/my-kindle/mcp" -> "my-kindle"
 */
function extractDeviceIdFromResource(resource: string | undefined): string | null {
  if (!resource) return null;
  try {
    const url = new URL(resource);
    const parts = url.pathname.split("/").filter(Boolean);
    // Expect path like /{deviceId}/mcp or /{deviceId}/.well-known/...
    if (parts.length >= 1) {
      const deviceId = parts[0].toLowerCase();
      // Validate format (hyphen at end to avoid regex /v flag issues)
      if (/^[a-z0-9][a-z0-9\-]{4,22}[a-z0-9]$/i.test(deviceId)) {
        return deviceId;
      }
    }
  } catch {
    // Invalid URL
  }
  return null;
}

/** Escape text for HTML element content and quoted attribute values */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const DEVICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{4,22}[a-z0-9]$/i;

interface LoginPageOptions {
  oauthState: string;
  clientName?: string;
  error?: string;
  lockedDeviceId?: string;
  legacyDeviceId?: string;
  showLegacy?: boolean;
  /** Offer "Try it with a sample book" */
  offerDemo?: boolean;
}

/** Light page styles shared by the sign-in page and the demo preview */
const BASE_STYLES = `
      * { box-sizing: border-box; }
      body {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: #f6f7f9; min-height: 100vh; margin: 0; padding: 24px;
        display: flex; align-items: center; justify-content: center; color: #111827;
      }
      .card {
        background: #fff; border-radius: 12px; padding: 28px; width: 100%; max-width: 420px;
        box-shadow: 0 10px 30px rgba(0,0,0,0.08);
      }
      h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; }
      .subtitle { color: #4b5563; margin: 0 0 20px; font-size: 14px; line-height: 1.5; }
      .error {
        background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c;
        padding: 10px 12px; border-radius: 8px; margin-bottom: 16px; font-size: 13px;
      }
      button {
        width: 100%; margin-top: 18px; padding: 11px 20px; border: none; border-radius: 8px;
        background: #111827; color: #fff; font-size: 15px; font-weight: 500; cursor: pointer;
      }
      button:disabled { background: #6b7280; cursor: progress; }
      button.secondary { background: #fff; color: #111827; border: 1px solid #d1d5db; }
      a { color: #1d4ed8; }`;

/** Disable a form's button once it is sent, and show that it was */
const SUBMIT_ONCE_SCRIPT = `
      document.querySelectorAll("form[data-once]").forEach(function (form) {
        var button = form.querySelector("button[type=submit]");
        var label = button.textContent;
        var sent = false;
        form.addEventListener("submit", function (event) {
          if (sent) { event.preventDefault(); return; }
          sent = true;
          button.disabled = true;
          button.textContent = form.getAttribute("data-once");
        });
        // Coming back to this page from the browser history: allow a new try
        window.addEventListener("pageshow", function (event) {
          if (event.persisted) { sent = false; button.disabled = false; button.textContent = label; }
        });
      });`;

function renderLoginPage(opts: LoginPageOptions): string {
  const client = opts.clientName ? escapeHtml(opts.clientName.slice(0, 80)) : "Your AI app";
  const legacyOpen = opts.showLegacy || !!opts.lockedDeviceId;
  const deviceIdField = opts.lockedDeviceId
    ? `<input type="hidden" name="device_id" value="${escapeHtml(opts.lockedDeviceId)}">
       <div class="device-info">Connecting to device: <code>${escapeHtml(opts.lockedDeviceId)}</code></div>`
    : `<div class="form-group">
         <label for="device_id">Device ID</label>
         <input type="text" id="device_id" name="device_id" placeholder="e.g., kindle-a1b2c3d4"
           value="${escapeHtml(opts.legacyDeviceId || "")}" autocomplete="username"
           autocapitalize="none" spellcheck="false">
       </div>`;

  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Connect to KOReader</title>
    <link rel="icon" href="/favicon.png" type="image/png">
    <style>
${BASE_STYLES}
      .form-group { margin-bottom: 14px; }
      label { display: block; font-weight: 500; margin-bottom: 6px; color: #374151; font-size: 13px; }
      input[type="text"], input[type="password"] {
        width: 100%; padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 8px;
        font-size: 15px; background: #fff;
      }
      input.code {
        font-size: 28px; letter-spacing: 0.3em; text-align: center; padding: 12px;
        font-family: "SF Mono", Monaco, Menlo, monospace;
      }
      input:focus { outline: none; border-color: #111827; box-shadow: 0 0 0 3px rgba(17,24,39,0.08); }
      .hint { font-size: 12px; color: #6b7280; margin-top: 6px; }
      details { margin-top: 22px; border-top: 1px solid #e5e7eb; padding-top: 14px; }
      summary { cursor: pointer; font-size: 13px; color: #4b5563; }
      details .form-group:first-of-type { margin-top: 14px; }
      .device-info {
        background: #f9fafb; border: 1px solid #e5e7eb; padding: 10px 12px; border-radius: 8px;
        margin: 14px 0; font-size: 13px; color: #4b5563;
      }
      code { font-family: "SF Mono", Monaco, monospace; background: #e5e7eb; padding: 2px 6px; border-radius: 4px; color: #111827; }
      .demo-offer { margin-top: 22px; border-top: 1px solid #e5e7eb; padding-top: 16px; }
      .demo-offer p { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }
      .demo-offer button { margin-top: 12px; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Connect to KOReader</h1>
      <p class="subtitle">${client} wants to read the book open on your e-reader.
        On the reader, open <strong>MCP server &rsaquo; Connect an AI app</strong> and enter the code it shows.</p>

      ${opts.error ? `<div class="error">${escapeHtml(opts.error)}</div>` : ""}

      <form method="POST" action="/authorize" id="signin" data-once="Connecting\u2026">
        <input type="hidden" name="oauth_state" value="${escapeHtml(opts.oauthState)}">

        <div class="form-group">
          <label for="pairing_code">Pairing code</label>
          <input type="text" class="code" id="pairing_code" name="pairing_code"
            inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,16}" maxlength="16"
            placeholder="000 000" ${legacyOpen ? "" : "autofocus"}>
          <p class="hint">6 digits, valid for 10 minutes.</p>
        </div>

        <details ${legacyOpen ? "open" : ""}>
          <summary>Older plugin? Use device ID and passcode</summary>
          ${deviceIdField}
          <div class="form-group">
            <label for="passcode">Passcode</label>
            <input type="password" id="passcode" name="passcode" inputmode="numeric"
              pattern="[0-9]{6}" maxlength="6" autocomplete="current-password">
          </div>
        </details>

        <button type="submit" id="connect">Connect</button>
      </form>

      ${opts.offerDemo ? `<form method="POST" action="/authorize" class="demo-offer">
        <input type="hidden" name="oauth_state" value="${escapeHtml(opts.oauthState)}">
        <input type="hidden" name="step" value="demo-preview">
        <p><strong>No KOReader at hand?</strong> Try it first with a sample book on a demo reader.</p>
        <button type="submit" class="secondary">Try it with a sample book</button>
      </form>` : ""}
    </div>
    <script>
      (function () {
        var code = document.getElementById("pairing_code");
        // Show the code as "123 456", like the reader does (longer codes stay as typed)
        code.addEventListener("input", function () {
          var digits = code.value.replace(/\\D/g, "");
          if (digits.length <= 6) {
            code.value = digits.length > 3 ? digits.slice(0, 3) + " " + digits.slice(3) : digits;
          }
        });
        // A code works once: submit it only once, and show that it was sent
        ${SUBMIT_ONCE_SCRIPT}
      })();
    </script>
  </body>
</html>`;
}

/** The e-reader, drawn like the one on the plugin's website */
const READER_STYLES = `
      /* The e-reader, drawn like the one on the plugin's website */
      .reader {
        position: relative; padding: 4.5% 4.5% 10%; border-radius: 22px; background: #2b2b29;
        box-shadow: 0 18px 36px -18px rgba(0,0,0,0.5);
      }
      .screen {
        container-type: inline-size; aspect-ratio: 3 / 4; overflow: hidden; position: relative;
        background: #e9e9e2; color: #1c1c1c;
      }
      .page {
        height: 100%; display: flex; flex-direction: column; padding: 3cqw 7cqw 0; font-family: "Iowan Old Style", Georgia, serif; font-size: 4.4cqw; line-height: 1.5;
      }
      .head, .status { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 3.1cqw; line-height: 1.2; }
      .head { margin-bottom: 4cqw; }
      .mcp {
        position: absolute; top: 2.4cqw; right: 3cqw; font-family: -apple-system, BlinkMacSystemFont, sans-serif;
        font-size: 2.9cqw; font-weight: 600; display: flex; align-items: center; gap: 0.8cqw;
      }
      .mcp svg { width: 4.4cqw; height: 3.2cqw; fill: currentColor; }
      .chapter { margin: 0 0 3cqw; font-size: 4.8cqw; text-align: center; font-weight: 600; }
      .text { flex: 1; overflow: hidden; text-align: justify; hyphens: auto; }
      .text p { margin: 0; }
      .text p + p { text-indent: 1.3em; }
      .status { padding: 1.6cqw 0 2cqw; text-align: center; }
      .status::before { content: ""; display: block; height: 0.5cqw; margin-bottom: 1.2cqw; background: linear-gradient(to right, #1c1c1c var(--progress, 2%), #b9b9b1 0); }
      .brand {
        position: absolute; inset: auto 0 0; height: 10%; display: grid; place-items: center;
        color: #8d8d86; font-size: 11px; font-weight: 600; letter-spacing: 0.14em;
      }
      .text mark { background: conic-gradient(rgba(28,28,28,0.45) 25%, transparent 0) 0 0 / 0.9cqw 0.9cqw; color: inherit; }
      .turn {
        position: absolute; top: 0; bottom: 0; width: auto; margin: 0; padding: 0; border: 0; border-radius: 0;
        background: transparent; color: #1c1c1c; cursor: pointer; display: flex; align-items: center;
        -webkit-tap-highlight-color: transparent;
      }
      .turn.prev { left: 0; width: 20%; justify-content: flex-start; }
      .turn.next { right: 0; width: 20%; justify-content: flex-end; }
      .turn span {
        font-size: 9cqw; line-height: 1; width: 7cqw; text-align: center; opacity: 0; transition: opacity 0.15s;
      }
      .turn:hover span, .turn:focus-visible span { opacity: 0.55; }
      .turn:focus-visible { outline: none; }
      /* button:disabled in the base styles would paint the disabled side grey */
      .turn:disabled { cursor: default; background: transparent; }
      .turn:disabled span { opacity: 0 !important; }
      @media (hover: none) { .turn span { opacity: 0.25; } }
      .text mark.has-note::after { content: "\\270E"; font-size: 0.9em; margin-left: 0.2em; }
`;

/** An e-reader showing a page; `text` is HTML (escaped by the caller) */
function readerMarkup(opts: { head: string; text: string; status: string; progress: number; id?: string; turns?: boolean }): string {
  // With `turns`, taps on the left side go back and on the right side forward
  const turns = opts.turns
    ? `<button type="button" class="turn prev" data-by="-1" aria-label="Previous page"><span>&lsaquo;</span></button>
          <button type="button" class="turn next" data-by="1" aria-label="Next page"><span>&rsaquo;</span></button>`
    : "";
  return `<div class="reader"${opts.turns ? "" : ` aria-hidden="true"`}>
        <div class="screen"><div class="page" style="--progress: ${Math.max(1, Math.round(opts.progress))}%">
          <div class="head">${escapeHtml(opts.head)}</div>
          <span class="mcp">MCP <svg viewBox="0 0 22 16"><path d="M6 15.5a5 5 0 0 1-.8-9.9A6.5 6.5 0 0 1 17.6 7 4.3 4.3 0 0 1 17 15.5z"/></svg></span>
          <div class="text" lang="en"${opts.id ? ` id="${opts.id}-text"` : ""}>${opts.text}</div>
          <div class="status"${opts.id ? ` id="${opts.id}-status"` : ""}>${escapeHtml(opts.status)}</div>
        </div>${turns}</div>
        <span class="brand">KOReader</span>
      </div>`;
}

/** Things to ask the demo reader, shown before connecting to it */
const DEMO_PROMPTS = [
  "What am I reading in KOReader? Explain this page in a few sentences.",
  "Find where Alice cries a pool of tears and take me there.",
  "Highlight Alice's line about a book without pictures and add a note on why it matters.",
  "Quiz me on the first chapter.",
];

/** The prompts as buttons that copy themselves, to paste into a chat */
function promptList(): string {
  return `<ul class="prompts">${DEMO_PROMPTS.map(p =>
    `<li><button type="button" class="copy" title="Copy">` +
    `<span class="words">${escapeHtml(p)}</span><span class="hint">Copy</span></button></li>`).join("")}</ul>`;
}

/** Looks of promptList(); the page sets the card colour with --prompt-bg */
const PROMPT_STYLES = `
      .prompts { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 8px; }
      .prompts .copy {
        display: flex; align-items: flex-start; gap: 10px; width: 100%; margin: 0; padding: 9px 12px;
        background: var(--prompt-bg, #f3f4f6); color: inherit; border: 1px solid transparent; border-radius: 10px;
        font: inherit; font-size: 14px; font-weight: 400; line-height: 1.4; text-align: left; cursor: copy;
        box-shadow: var(--prompt-shadow, none);
      }
      .prompts .copy:hover, .prompts .copy:focus-visible { border-color: #d1d5db; }
      .prompts .copy .words { flex: 1; }
      .prompts .copy .hint { flex: none; font-size: 12px; color: #9ca3af; padding-top: 1px; }
      .prompts .copy:not(:hover):not(:focus-visible):not(.done) .hint { visibility: hidden; }
      .prompts .copy.done .hint { color: #16a34a; visibility: visible; }
      @media (hover: none) { .prompts .copy .hint { visibility: visible !important; } }`;

/** Copy a prompt when it is tapped, and say so for a moment */
const PROMPT_SCRIPT = `
      document.querySelectorAll(".prompts .copy").forEach(function (button) {
        var hint = button.querySelector(".hint");
        var text = button.querySelector(".words").textContent;
        function fallback() {
          var area = document.createElement("textarea");
          area.value = text; area.style.position = "fixed"; area.style.opacity = "0";
          document.body.appendChild(area); area.select();
          var ok = false;
          try { ok = document.execCommand("copy"); } catch (e) {}
          area.remove();
          return ok;
        }
        function done(ok) {
          hint.textContent = ok ? "Copied" : "Select to copy";
          button.classList.add("done");
          setTimeout(function () { hint.textContent = "Copy"; button.classList.remove("done"); }, 1600);
        }
        button.addEventListener("click", function () {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallback()); });
          } else {
            done(fallback());
          }
        });
      });`;

/**
 * The step between "Try it with a sample book" and connecting: the demo
 * reader as it would look, and what to ask it. Connecting happens only
 * from here, so the page doesn't vanish into the app before it is read.
 */
function renderDemoPage(opts: { oauthState: string; clientName?: string; error?: string; view?: string }): string {
  const client = opts.clientName ? escapeHtml(opts.clientName.slice(0, 80)) : "your AI app";
  // The demo page's ID, made now so the button can open it in a new tab
  // while this window goes back to the app
  const view = opts.view && DEMO_VIEW_ID_PATTERN.test(opts.view) ? opts.view : crypto.randomUUID();
  const book = demoOpening();
  const chapterName = book.chapter.replace(/^CHAPTER [IVXLC]+\.\s*/, "");
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Try KOReader with a sample book</title>
    <link rel="icon" href="/favicon.png" type="image/png">
    <style>
      ${BASE_STYLES}
      .card { max-width: 820px; display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: 32px; align-items: center; }
      @media (max-width: 680px) {
        .card { grid-template-columns: 1fr; gap: 22px; padding: 22px; }
        .reader { width: min(100%, 250px); margin: 0 auto; }
      }
      ${READER_STYLES}
      ${PROMPT_STYLES}
      .note { font-size: 12.5px; color: #6b7280; line-height: 1.5; margin: 0; }
      .back { display: block; text-align: center; margin-top: 12px; font-size: 13px; color: #4b5563; }
    </style>
  </head>
  <body>
    <main class="card">
      ${readerMarkup({
        head: book.title,
        text: `<p class="chapter">${escapeHtml(book.chapter)}</p>` + book.paragraphs.map(p => `<p>${escapeHtml(p)}</p>`).join(""),
        status: `${chapterName} · 1 / ${book.totalPages}`,
        progress: 100 / book.totalPages,
      })}
      <div>
        <h1>Try it with a sample book</h1>
        <p class="subtitle">This demo reader has <em>${escapeHtml(book.title)}</em> open at the first page.
          Connect it to ${client}, then ask about the book in a chat. For example:</p>
        ${promptList()}
        <p class="note">The reader opens in a new tab, where you can watch it turn pages and show
          highlights while you chat. (If it doesn't open, ask ${client} for the demo reader's link.)
          To use your own reader later, <a href="${SETUP_URL}" target="_blank" rel="noopener">install the KOReader plugin</a>,
          then disconnect and reconnect this connector in ${client} and enter the code from your reader.</p>
        ${opts.error ? `<div class="error" style="margin-top:16px">${escapeHtml(opts.error)}</div>` : ""}
        <form method="POST" action="/authorize" data-once="Connecting…" id="connect-demo">
          <input type="hidden" name="oauth_state" value="${escapeHtml(opts.oauthState)}">
          <input type="hidden" name="step" value="demo">
          <input type="hidden" name="view" value="${view}">
          <button type="submit">Connect and open the reader</button>
        </form>
        <a class="back" href="javascript:history.back()">Back to the pairing code</a>
      </div>
    </main>
    <script>
      ${SUBMIT_ONCE_SCRIPT}
      ${PROMPT_SCRIPT}
      // This window goes back to the app; the reader stays open in a tab of its own
      document.getElementById("connect-demo").addEventListener("submit", function () {
        try { window.open("/demo/${view}", "_blank"); } catch (e) { /* blocked: the app can give the link */ }
      });
    </script>
  </body>
</html>`;
}

/** The demo is offered unless it is off, or the sign-in is for one particular reader */
function offersDemo(env: Env, lockedDeviceId: string | undefined): boolean {
  return demoEnabled(env) && (!lockedDeviceId || lockedDeviceId === DEMO_DEVICE_ID);
}

function encodeOAuthState(info: AuthRequest): string {
  return btoa(JSON.stringify(info));
}

/**
 * GET /authorize - OAuth authorization endpoint
 *
 * Shows the sign-in form: a one-time pairing code from the reader, or (for
 * older plugins) the device ID and permanent passcode.
 */
app.get("/authorize", async (c) => {
  const oauthReqInfo: AuthRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  const clientInfo = await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
  if (!clientInfo) {
    return c.text("Invalid client_id", 400);
  }

  const resource = Array.isArray(oauthReqInfo.resource) ? oauthReqInfo.resource[0] : oauthReqInfo.resource;
  const resourceDeviceId = extractDeviceIdFromResource(resource);

  return c.html(renderLoginPage({
    oauthState: encodeOAuthState(oauthReqInfo),
    clientName: clientInfo.clientName,
    lockedDeviceId: resourceDeviceId || undefined,
    offerDemo: offersDemo(c.env, resourceDeviceId || undefined),
  }));
});

/**
 * POST /authorize - Handle the sign-in form
 *
 * Resolves the device from the pairing code (or device ID + passcode),
 * then completes the OAuth flow. Errors re-render the form in place.
 */
app.post("/authorize", async (c) => {
  const formData = await c.req.formData();
  const field = (name: string) => {
    const value = formData.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const oauthState = field("oauth_state");
  const pairingCode = field("pairing_code").replace(/\s+/g, "");
  const deviceIdInput = field("device_id").toLowerCase();
  const passcode = field("passcode");
  const step = field("step");

  if (!oauthState) {
    return c.text("Missing OAuth state", 400);
  }
  let oauthReqInfo: AuthRequest;
  try {
    oauthReqInfo = JSON.parse(atob(oauthState));
  } catch {
    return c.text("Invalid OAuth state", 400);
  }
  const clientInfo = await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
  if (!clientInfo) {
    return c.text("Invalid client_id", 400);
  }
  const resource = Array.isArray(oauthReqInfo.resource) ? oauthReqInfo.resource[0] : oauthReqInfo.resource;
  const lockedDeviceId = extractDeviceIdFromResource(resource) || undefined;

  const fail = (error: string, status: 400 | 401 | 429 | 500 = 401, showLegacy = false) => c.html(renderLoginPage({
    oauthState,
    clientName: clientInfo.clientName,
    error,
    lockedDeviceId,
    legacyDeviceId: deviceIdInput,
    showLegacy,
    offerDemo: offersDemo(c.env, lockedDeviceId),
  }), status);

  // "Try it with a sample book": first the demo reader and what to ask it
  const wantsDemo = (step === "demo-preview" || step === "demo") && offersDemo(c.env, lockedDeviceId);
  if (step === "demo-preview" && wantsDemo) {
    return c.html(renderDemoPage({ oauthState, clientName: clientInfo.clientName }));
  }

  let deviceId: string;
  let demo = false;
  let demoView = "";
  try {
    if (step === "demo" && wantsDemo) {
      // Anyone can do this, so it is counted per IP and relay-wide
      const stub = c.env.PAIRING_INDEX.get(c.env.PAIRING_INDEX.idFromName("global"));
      const res = await stub.fetch(new Request("http://internal/demo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ip: c.req.header("CF-Connecting-IP") || "unknown" }),
      }));
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        return c.html(renderDemoPage({
          oauthState,
          clientName: clientInfo.clientName,
          view: field("view"),
          error: body.error || "The demo isn't available right now. Please try again later.",
        }), res.status === 429 ? 429 : 503);
      }
      demo = true;
      deviceId = DEMO_DEVICE_ID;
      const requestedView = field("view");
      demoView = DEMO_VIEW_ID_PATTERN.test(requestedView) ? requestedView : crypto.randomUUID();
    } else if (pairingCode) {
      const stub = c.env.PAIRING_INDEX.get(c.env.PAIRING_INDEX.idFromName("global"));
      const res = await stub.fetch(new Request("http://internal/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: pairingCode,
          ip: c.req.header("CF-Connecting-IP") || "unknown",
          deviceId: lockedDeviceId,
        }),
      }));
      const body = await res.json() as { deviceId?: string; error?: string };
      if (!res.ok || !body.deviceId) {
        return fail(body.error || "That code didn't work. Get a new one on your reader.", res.status === 429 ? 429 : 401);
      }
      deviceId = body.deviceId;
    } else {
      deviceId = lockedDeviceId || deviceIdInput;
      if (!deviceId || !passcode) {
        return fail("Enter the pairing code shown on your reader.", 400, !!(deviceIdInput || passcode));
      }
      if (!DEVICE_ID_PATTERN.test(deviceId)) {
        return fail("Invalid device ID or passcode.", 401, true);
      }
      const stub = c.env.MCP_RELAY.get(c.env.MCP_RELAY.idFromName(deviceId));
      const res = await stub.fetch(new Request(`http://internal/${deviceId}/verify-passcode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode }),
      }));
      if (!res.ok) {
        let message = "Invalid device ID or passcode.";
        try {
          const body = await res.json() as { error?: string };
          if (body?.error) message = body.error;
        } catch {
          // keep the generic message
        }
        return fail(message, res.status === 429 ? 429 : 401, true);
      }
    }
  } catch (error) {
    console.error("Sign-in verification error:", error);
    return fail("Couldn't check the code. Please try again.", 500);
  }

  const clientName = (clientInfo.clientName || "").slice(0, 80);
  try {
    // Offline memory: each paired app gets a key pair. The private key goes
    // into the grant's props (stored encrypted with the app's token); the
    // device's object gets the public key once the grant exists, so
    // snapshots are encrypted for this app from then on. See memory-crypto.ts.
    let memoryKey: AppKey | undefined;
    if (!demo) {
      try {
        memoryKey = await generateAppKey();
      } catch (error) {
        // Pairing must not fail over this
        console.error("Offline memory: could not create an app key:", error);
      }
    }

    const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
      request: oauthReqInfo,
      userId: deviceId,
      metadata: {
        label: `KOReader: ${deviceId}`,
        deviceId,
        clientName,
        method: demo ? "demo" : pairingCode ? "pairing-code" : "passcode",
        // Lets "disconnect" remove the app's public key too
        ...(memoryKey ? { memoryKeyId: memoryKey.id } : {}),
      },
      scope: oauthReqInfo.scope,
      // demoSession marks demo grants and keeps each one's demo state apart
      props: demo ? { deviceId, demoSession: demoView } : { deviceId, ...(memoryKey ? { memoryKey } : {}) },
    });
    console.log(JSON.stringify({ event: "authorize", deviceId, method: demo ? "demo" : pairingCode ? "pairing-code" : "passcode", clientName }));
    if (memoryKey) {
      // Only now that the grant exists: a key without one could never be
      // used, but snapshots would still be kept for it
      try {
        const stub = c.env.MCP_RELAY.get(c.env.MCP_RELAY.idFromName(deviceId));
        await stub.fetch(new Request(`http://internal/${deviceId}/app-key`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: memoryKey.id, jwk: publicJwk(memoryKey.jwk) }),
        }));
      } catch (error) {
        // Not fatal: the object also learns the key from the app's first request
        console.error("Offline memory: could not register an app key:", error);
      }
    }
    // Tell the reader, so it can close the pairing code and show who connected
    if (!demo) {
      const stub = c.env.MCP_RELAY.get(c.env.MCP_RELAY.idFromName(deviceId));
      c.executionCtx.waitUntil(stub.fetch(new Request(`http://internal/${deviceId}/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "app_connected", name: clientName || "An AI app" }),
      }))
        .then(res => res.json() as Promise<Record<string, unknown>>)
        .then(result => console.log(JSON.stringify({ event: "notify", deviceId, ...result })))
        .catch(error => console.error("notify error:", error)));
    }
    return c.redirect(redirectTo, 302);
  } catch (error) {
    console.error("completeAuthorization error:", error);
    return c.text(`Failed to complete authorization: ${error instanceof Error ? error.message : "Unknown error"}`, 500);
  }
});

// ============================================
// Device endpoints for pairing and connected apps
// (authenticated with the device secret via the device's Durable Object)
// ============================================

/** Authenticate a device request; returns the device ID or an error response */
async function authenticateDeviceRequest(
  c: { req: { header: (name: string) => string | undefined }; env: AuthEnv },
  options: { enablePairingCodes?: boolean } = {},
): Promise<{ deviceId: string } | { error: Response }> {
  const deviceId = (c.req.header("X-Device-Id") || "").trim().toLowerCase();
  if (!DEVICE_ID_PATTERN.test(deviceId) || deviceId.toLowerCase() === DEMO_DEVICE_ID) {
    return { error: Response.json({ error: "X-Device-Id is required", code: "MISSING_DEVICE_ID" }, { status: 400 }) };
  }
  const stub = c.env.MCP_RELAY.get(c.env.MCP_RELAY.idFromName(deviceId));
  const res = await stub.fetch(new Request(`http://internal/${deviceId}/device-auth`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": c.req.header("Authorization") || "",
    },
    body: JSON.stringify(options),
  }));
  if (!res.ok) {
    // Buffered, so the device gets a Content-Length response rather than a stream
    return { error: new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json" } }) };
  }
  return { deviceId };
}

/**
 * POST /pairing-code - Device asks for a one-time pairing code
 * Headers: X-Device-Id, Authorization: Device <secret>
 * Response: { code, expiresAt, expiresIn, relayUrl }
 */
app.post("/pairing-code", async (c) => {
  const auth = await authenticateDeviceRequest(c, { enablePairingCodes: true });
  if ("error" in auth) return auth.error;
  const stub = c.env.PAIRING_INDEX.get(c.env.PAIRING_INDEX.idFromName("global"));
  const res = await stub.fetch(new Request("http://internal/mint", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: auth.deviceId }),
  }));
  const body = await res.json() as Record<string, unknown>;
  if (res.ok) body.relayUrl = `${new URL(c.req.url).origin}/mcp`;
  return c.json(body, res.status as 200);
});

/**
 * GET /connected-apps - Device lists the AI apps it has authorized
 * Response: { apps: [{ id, name, connectedAt }] }
 */
app.get("/connected-apps", async (c) => {
  const auth = await authenticateDeviceRequest(c);
  if ("error" in auth) return auth.error;
  const apps: { id: string; name: string; connectedAt: number }[] = [];
  const clientNames = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const page = await c.env.OAUTH_PROVIDER.listUserGrants(auth.deviceId, { limit: 100, cursor });
    for (const grant of page.items) {
      let name = typeof grant.metadata?.clientName === "string" ? grant.metadata.clientName : "";
      if (!name) {
        if (!clientNames.has(grant.clientId)) {
          const client = await c.env.OAUTH_PROVIDER.lookupClient(grant.clientId);
          clientNames.set(grant.clientId, client?.clientName || "Unknown app");
        }
        name = clientNames.get(grant.clientId)!;
      }
      apps.push({ id: grant.id, name, connectedAt: grant.createdAt });
    }
    cursor = page.cursor;
  } while (cursor && apps.length < 500);
  apps.sort((a, b) => b.connectedAt - a.connectedAt);
  return c.json({ apps });
});

/**
 * DELETE /connected-apps/:id - Device disconnects an AI app (revokes its grant and tokens)
 */
app.delete("/connected-apps/:id", async (c) => {
  const auth = await authenticateDeviceRequest(c);
  if ("error" in auth) return auth.error;
  const grantId = c.req.param("id");

  // Offline memory: the app's key IDs, found while the grant still exists.
  // An app paired with offline memory has its ID in the grant's metadata;
  // one that got its key later, at a token refresh, has a derived ID.
  const memoryKeyIds: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await c.env.OAUTH_PROVIDER.listUserGrants(auth.deviceId, { limit: 100, cursor });
    const grant = page.items.find(item => item.id === grantId);
    if (grant) {
      if (typeof grant.metadata?.memoryKeyId === "string") memoryKeyIds.push(grant.metadata.memoryKeyId);
      memoryKeyIds.push(await upgradedKeyId(auth.deviceId, grant.clientId));
      break;
    }
    cursor = page.cursor;
  } while (cursor);

  // The keys go first: if that fails the grant is still there, and the
  // reader can simply try again. The other way round, a failure would leave
  // a key (and the saved copy kept for it) that nothing can find any more.
  const stub = c.env.MCP_RELAY.get(c.env.MCP_RELAY.idFromName(auth.deviceId));
  for (const id of memoryKeyIds) {
    const removed = await stub.fetch(new Request(`http://internal/${auth.deviceId}/app-key`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    }));
    if (!removed.ok) {
      console.error(`Offline memory: could not remove an app key (HTTP ${removed.status})`);
      return c.json({ error: "Couldn't disconnect the app. Please try again.", code: "DISCONNECT_FAILED" }, 502);
    }
  }

  // Revoking deletes the grant and its tokens, and with them the only copy
  // of the app's private key: it can never open a snapshot again
  await c.env.OAUTH_PROVIDER.revokeGrant(grantId, auth.deviceId);
  return c.json({ ok: true });
});

/**
 * The demo reader's own page: the reader as the signed-in app leaves it,
 * kept up to date while it is open.
 */
function renderDemoViewPage(view: string): string {
  const book = demoOpening();
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>KOReader demo reader</title>
    <link rel="icon" href="/favicon.png" type="image/png">
    <meta name="robots" content="noindex">
    <style>
      ${BASE_STYLES}
      body { align-items: flex-start; }
      .layout { width: 100%; max-width: 980px; display: grid; grid-template-columns: minmax(0, 11fr) minmax(0, 9fr); gap: 36px; align-items: start; }
      @media (max-width: 760px) { .layout { grid-template-columns: 1fr; gap: 20px; } }
      ${READER_STYLES}
      .reader { width: min(100%, 520px); margin: 0 auto; }
      .page { font-size: 3.6cqw; }
      .text { overflow-y: auto; scrollbar-width: none; }
      .side h1 { margin-bottom: 8px; }
      .side p { color: #4b5563; font-size: 14px; line-height: 1.5; margin: 0 0 12px; }
      .live { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: #4b5563; margin-bottom: 14px; }
      .live::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: #16a34a; }
      .live.paused::before { background: #9ca3af; }
      .live button { width: auto; margin: 0 0 0 4px; padding: 2px 10px; font-size: 12.5px; }
      ${PROMPT_STYLES}
      .prompts { --prompt-bg: #fff; --prompt-shadow: 0 1px 3px rgba(0,0,0,0.06); margin-bottom: 18px; }
      .notes { display: grid; gap: 8px; margin: 0 0 18px; padding: 0; list-style: none; }
      .notes li { background: #fffbea; border: 1px solid #f3e3a6; border-radius: 10px; padding: 9px 12px; font-size: 13.5px; line-height: 1.45; white-space: pre-wrap; }
      .notes q { display: block; color: #6b7280; font-style: italic; margin-bottom: 4px; }
      .small { font-size: 12.5px !important; color: #6b7280 !important; }
      .switch, .ended { border-top: 1px solid #e5e7eb; padding-top: 14px; margin-top: 4px; }
      .switch button, .ended button { margin-top: 8px; }
      .ended { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 12px 14px; margin-bottom: 12px; }
    </style>
  </head>
  <body>
    <div class="layout">
      ${readerMarkup({ id: "reader", head: book.title, text: "", status: "", progress: 0, turns: true })}
      <div class="side">
        <h1>The demo reader</h1>
        <div class="live" id="live">Live</div>
        <p>This is the e-reader your AI app is connected to. Keep this tab open next to your chat: when the
          assistant turns a page or saves a highlight, it shows up here, as it would on your own reader.
          Tap the sides of the page to turn it yourself, then ask about "this page".</p>
        <p><strong>Try asking:</strong></p>
        ${promptList()}
        <div id="notes-box" hidden>
          <p><strong>Highlights and notes on this page</strong></p>
          <ul class="notes" id="notes"></ul>
        </div>
        <div class="switch" id="switch">
          <p><strong>Ready for your own books?</strong> <a href="${SETUP_URL}" target="_blank" rel="noopener">Install the KOReader plugin</a>
            and turn on its MCP server. Then switch this connector over to your reader:</p>
          <button type="button" class="secondary" id="switch-start">Switch to my own reader</button>
          <div id="switch-confirm" hidden>
            <p class="small">This ends the demo. The next time your AI app talks to KOReader, it asks you to sign in again:
              enter the code from your reader (<strong>MCP server &rsaquo; Connect an AI app</strong>).</p>
            <button type="button" id="switch-yes">End the demo</button>
            <button type="button" class="secondary" id="switch-no">Keep trying the demo</button>
          </div>
        </div>
        <div class="ended" id="ended" hidden>
          <p><strong>The demo has ended.</strong> Next time you ask your AI app about your book, it asks you to sign in
            again (in Claude, it may show the connector as needing to reconnect). On the sign-in page, enter the code
            from your reader: <strong>MCP server &rsaquo; Connect an AI app</strong>.</p>
          <p class="small">No sign-in prompt? Disconnect and reconnect the connector in your AI app instead.
            Haven't set up your reader yet? Follow the <a href="${SETUP_URL}" target="_blank" rel="noopener">setup guide</a>.</p>
        </div>
        <p class="small">The demo is forgotten after a day without use.</p>
      </div>
    </div>
    <script>
      ${PROMPT_SCRIPT}
      (function () {
        var stateUrl = "/demo/${view}/state";
        var text = document.getElementById("reader-text");
        var status = document.getElementById("reader-status");
        var page = text.closest(".page");
        var live = document.getElementById("live");
        var notesBox = document.getElementById("notes-box");
        var notes = document.getElementById("notes");
        var version = -1, shownPage = 0, idleSince = Date.now(), timer = null;
        var POLL_MS = 3000, IDLE_MS = 15 * 60 * 1000;

        function el(tag, cls, content) {
          var node = document.createElement(tag);
          if (cls) node.className = cls;
          if (content !== undefined) node.textContent = content;
          return node;
        }
        function render(s) {
          text.textContent = "";
          notes.textContent = "";
          var noted = 0;
          s.paragraphs.forEach(function (runs, i) {
            var p = el("p", i === 0 && s.chapterStart ? "chapter" : "");
            runs.forEach(function (run) {
              if (run.mark) {
                var m = el("mark", run.note ? "has-note" : "", run.text);
                p.appendChild(m);
                var item = el("li");
                item.appendChild(el("q", "", run.text));
                if (run.note) item.appendChild(document.createTextNode(run.note));
                notes.appendChild(item);
                noted++;
              } else {
                p.appendChild(document.createTextNode(run.text));
              }
            });
            text.appendChild(p);
          });
          notesBox.hidden = noted === 0;
          status.textContent = s.chapter + " · " + s.page + " / " + s.totalPages;
          page.style.setProperty("--progress", Math.max(1, Math.round(100 * s.page / s.totalPages)) + "%");
          // Bring the first highlight into view, else the top of a new page
          var mark = text.querySelector("mark");
          if (mark) text.scrollTop = Math.max(0, mark.offsetTop - text.offsetTop - text.clientHeight / 3);
          else if (s.page !== shownPage) text.scrollTop = 0;
          shownPage = s.page;
          prev.disabled = s.page <= 1 || s.ended;
          next.disabled = s.page >= s.totalPages || s.ended;
          if (s.ended) showEnded();
        }
        var ended = false;
        function showEnded() {
          ended = true;
          clearTimeout(timer);
          document.getElementById("switch").hidden = true;
          document.getElementById("ended").hidden = false;
          live.className = "live paused";
          live.textContent = "Demo ended";
        }
        document.getElementById("switch-start").onclick = function () {
          this.hidden = true;
          document.getElementById("switch-confirm").hidden = false;
        };
        document.getElementById("switch-no").onclick = function () {
          document.getElementById("switch-confirm").hidden = true;
          document.getElementById("switch-start").hidden = false;
        };
        document.getElementById("switch-yes").onclick = function () {
          var button = this;
          button.disabled = true;
          fetch("/demo/${view}/end", { method: "POST" })
            .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
            .then(function (s) { version = s.version; render(s); })
            .catch(function () { button.disabled = false; });
        };
        var prev = document.querySelector(".turn.prev");
        var next = document.querySelector(".turn.next");
        function turn(by) {
          if (ended) return;
          idleSince = Date.now();
          setLive(true);
          fetch("/demo/${view}/turn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ by: by }) })
            .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
            .then(function (s) { version = s.version; render(s); })
            .catch(function () {});
        }
        [prev, next].forEach(function (button) {
          button.addEventListener("click", function () { turn(Number(button.getAttribute("data-by"))); });
          // The sides cover the edge of the text: let it scroll from there too
          button.addEventListener("wheel", function (event) { text.scrollTop += event.deltaY; }, { passive: true });
        });
        document.addEventListener("keydown", function (event) {
          if (event.target.closest && event.target.closest("input, textarea")) return;
          if (event.key === "ArrowLeft" || event.key === "PageUp") turn(-1);
          if (event.key === "ArrowRight" || event.key === "PageDown" || event.key === " ") { event.preventDefault(); turn(1); }
        });
        function setLive(on) {
          live.className = on ? "live" : "live paused";
          live.textContent = on ? "Live" : "Paused";
          if (!on) {
            var resume = el("button", "secondary", "Resume");
            resume.type = "button";
            resume.onclick = function () { idleSince = Date.now(); setLive(true); poll(); };
            live.appendChild(resume);
          }
        }
        function poll() {
          clearTimeout(timer);
          if (document.hidden || ended) return;
          if (Date.now() - idleSince > IDLE_MS) { setLive(false); return; }
          fetch(stateUrl, { cache: "no-store" })
            .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
            .then(function (s) {
              if (s.version !== version) { version = s.version; idleSince = Date.now(); render(s); }
            })
            .catch(function () {})
            .then(function () { timer = setTimeout(poll, POLL_MS); });
        }
        document.addEventListener("visibilitychange", function () {
          if (!document.hidden && !ended) { idleSince = Date.now(); setLive(true); poll(); }
        });
        poll();
      })();
    </script>
  </body>
</html>`;
}

/**
 * GET /demo/:view - The demo reader's page; GET /demo/:view/state - what it shows
 */
app.get("/demo/:view", (c) => {
  const view = c.req.param("view");
  if (!demoEnabled(c.env) || !DEMO_VIEW_ID_PATTERN.test(view)) return c.text("Not Found", 404);
  return c.html(renderDemoViewPage(view));
});
app.post("/demo/:view/end", async (c) => {
  const view = c.req.param("view");
  if (!demoEnabled(c.env) || !DEMO_VIEW_ID_PATTERN.test(view)) return c.json({ error: "Not Found" }, 404);
  const stub = c.env.DEMO_READERS.get(c.env.DEMO_READERS.idFromName(view));
  const res = await stub.fetch(new Request("http://internal/end", { method: "POST" }));
  return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
});
app.post("/demo/:view/turn", async (c) => {
  const view = c.req.param("view");
  if (!demoEnabled(c.env) || !DEMO_VIEW_ID_PATTERN.test(view)) return c.json({ error: "Not Found" }, 404);
  const stub = c.env.DEMO_READERS.get(c.env.DEMO_READERS.idFromName(view));
  const res = await stub.fetch(new Request("http://internal/turn", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: await c.req.text(),
  }));
  return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
});
app.get("/demo/:view/state", async (c) => {
  const view = c.req.param("view");
  if (!demoEnabled(c.env) || !DEMO_VIEW_ID_PATTERN.test(view)) return c.json({ error: "Not Found" }, 404);
  const stub = c.env.DEMO_READERS.get(c.env.DEMO_READERS.idFromName(view));
  const res = await stub.fetch(new Request("http://internal/state"));
  return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
});

/**
 * GET /favicon.ico, /favicon.png - The plugin's icon, which AI apps show
 * next to the connector
 */
const iconBytes = Uint8Array.from(atob(ICON_PNG_BASE64), ch => ch.charCodeAt(0));
for (const path of ["/favicon.ico", "/favicon.png"]) {
  app.get(path, () => new Response(iconBytes, {
    headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
  }));
}

/**
 * GET / - Home page with instructions
 */
app.get("/", (c) => {
  const baseUrl = new URL(c.req.url).origin;
  
  return c.html(`
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>MCP Relay for KOReader</title>
        <link rel="icon" href="/favicon.png" type="image/png">
        <style>
          * { box-sizing: border-box; }
          body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            background: #f5f5f5;
            min-height: 100vh;
            margin: 0;
            padding: 40px 20px;
          }
          .container {
            max-width: 700px;
            margin: 0 auto;
          }
          .card {
            background: white;
            border-radius: 8px;
            padding: 32px;
            box-shadow: 0 2px 8px rgba(0,0,0,0.1);
            margin-bottom: 24px;
          }
          h1 {
            margin: 0 0 8px;
            color: #1a1a1a;
            font-size: 24px;
          }
          h2 {
            color: #333;
            font-size: 16px;
            margin: 24px 0 12px;
            font-weight: 600;
          }
          .subtitle {
            color: #666;
            font-size: 15px;
            margin-bottom: 24px;
          }
          .endpoint {
            background: #f9f9f9;
            padding: 8px 12px;
            border-radius: 4px;
            margin: 6px 0;
            font-family: "SF Mono", Monaco, monospace;
            font-size: 13px;
            display: flex;
            align-items: center;
            gap: 8px;
          }
          .method {
            background: #e5e5e5;
            color: #333;
            padding: 2px 6px;
            border-radius: 3px;
            font-weight: 600;
            font-size: 11px;
          }
          .method.get { background: #dcfce7; color: #166534; }
          .method.post { background: #dbeafe; color: #1e40af; }
          ol {
            line-height: 1.8;
            padding-left: 20px;
          }
          code {
            background: #f0f0f0;
            padding: 2px 6px;
            border-radius: 3px;
            font-family: "SF Mono", Monaco, monospace;
            font-size: 13px;
          }
          .url-box {
            background: #1a1a1a;
            color: #4ade80;
            padding: 12px 16px;
            border-radius: 6px;
            font-family: "SF Mono", Monaco, monospace;
            font-size: 14px;
            margin: 12px 0;
            word-break: break-all;
          }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="card">
            <h1>MCP Relay for KOReader</h1>
            <p class="subtitle">Connect AI assistants to your e-reader via the Model Context Protocol</p>
            
            <h2>Quick Start</h2>
            <ol>
              <li>Enable the MCP server in KOReader (Menu → Tools → MCP server) with the cloud relay on</li>
              <li>Add this URL to your AI app as a custom connector:</li>
            </ol>
            
            <div class="url-box">${baseUrl}/mcp</div>
            
            <ol start="3">
              <li>When the app asks you to sign in, open <strong>MCP server → Connect an AI app</strong> on the reader and enter the 6-digit code it shows</li>
            </ol>

            <h2>OAuth Endpoints</h2>
            <div class="endpoint"><span class="method get">GET</span> /.well-known/oauth-authorization-server</div>
            <div class="endpoint"><span class="method post">POST</span> /oauth/token</div>
            <div class="endpoint"><span class="method post">POST</span> /oauth/register</div>

            <h2>Device Endpoints</h2>
            <div class="endpoint"><span class="method post">POST</span> /mcp</div>
            <div class="endpoint"><span class="method get">GET</span> /status</div>
          </div>
        </div>
      </body>
    </html>
  `);
});

/**
 * GET /mcp/.well-known/oauth-protected-resource
 * OAuth Protected Resource Metadata for the unified /mcp endpoint
 */
app.get("/mcp/.well-known/oauth-protected-resource", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    resource: origin, // see protectedResourceMetadata in index.ts
    authorization_servers: [origin],
    scopes_supported: ["mcp:access"],
    bearer_methods_supported: ["header"],
  });
});

/**
 * Catch-all for other routes - pass through to Durable Objects
 */
app.all("/:deviceId/*", async (c) => {
  const deviceId = c.req.param("deviceId");
  
  // Validate deviceId format
  if (!/^[a-z0-9][a-z0-9-]{4,22}[a-z0-9]$/i.test(deviceId)) {
    return c.json({
      error: {
        code: "INVALID_DEVICE_ID",
        message: "Invalid device ID format",
      }
    }, 400);
  }

  const url = new URL(c.req.url);
  const action = url.pathname.split("/").filter(Boolean)[1] || "";

  // The per-device MCP path is not an OAuth-protected route, so it can't be
  // served here: MCP clients must use the unified /mcp endpoint.
  if (action === "mcp") {
    return c.json({
      jsonrpc: "2.0",
      error: { code: -32600, message: `Use ${url.origin}/mcp as the MCP server URL` },
      id: null,
    }, 404);
  }

  // Internal-only endpoints are never reachable from outside, and the demo
  // reader has no device endpoints (nobody may register or poll as it).
  // Snapshots and goodbyes exist only as /snapshot and /bye (index.ts),
  // where their size is checked before they are read.
  if (["verify-passcode", "device-auth", "app-key", "notify", "snapshot", "bye"].includes(action)
      || deviceId.toLowerCase() === DEMO_DEVICE_ID) {
    return c.json({ error: { code: "NOT_FOUND", message: "Not Found" } }, 404);
  }

  // Get Durable Object for this device
  const doId = c.env.MCP_RELAY.idFromName(deviceId);
  const stub = c.env.MCP_RELAY.get(doId);

  // Forward request to Durable Object
  // Add headers for DO; never pass through a client-supplied authentication marker
  const headers = new Headers(c.req.raw.headers);
  headers.delete("X-OAuth-Authenticated");
  headers.delete("X-Memory-Key-Id");
  headers.delete("X-Memory-Public-Key");
  headers.set("X-Relay-Base-URL", url.origin);

  return stub.fetch(new Request(url.toString(), {
    method: c.req.method,
    headers,
    body: c.req.raw.body,
  }));
});

export { app as AuthHandler };
