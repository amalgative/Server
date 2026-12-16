/**
 * Built-in `GET /login` HTML page for self-hosted Email OTP & OIDC sign-in.
 * Self-contained HTML/CSS/JS with zero external assets, matching /admin styling.
 */

export const LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Amalgative Server — Sign In</title>
<style>
  :root {
    --bg: #0f1115; --panel: #171a21; --line: #262b36; --text: #e6e9ef;
    --muted: #8b93a6; --accent: #4c9aff; --bad: #ff6b6b; --good: #3fd293;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: var(--bg); color: var(--text); min-height: 100vh; display: flex;
         align-items: center; justify-content: center; padding: 20px; }
  main { width: 100%; max-width: 480px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 24px; }
  h1 { margin: 0 0 6px; font-size: 18px; }
  p { margin: 8px 0; }
  .muted { color: var(--muted); font-size: 13px; }
  label { display: block; font-size: 12px; color: var(--muted); margin-top: 14px; margin-bottom: 4px; }
  input { width: 100%; padding: 9px 11px; border: 1px solid var(--line); border-radius: 6px;
          background: var(--bg); color: var(--text); font: inherit; }
  button, a.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px;
                  padding: 9px 14px; border-radius: 6px; border: 1px solid var(--accent);
                  background: var(--accent); color: #09111f; font: 600 13px/1 inherit;
                  cursor: pointer; text-decoration: none; }
  button.ghost { background: transparent; color: var(--text); border-color: var(--line); }
  button.danger { background: transparent; color: var(--bad); border-color: var(--bad); }
  button:disabled { opacity: 0.55; cursor: default; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
  .hidden { display: none; }
  .msg { font-size: 13px; min-height: 18px; margin-top: 10px; }
  .msg.err { color: var(--bad); }
  .msg.ok { color: var(--good); }
  .divider { border: 0; border-top: 1px solid var(--line); margin: 18px 0; }
  textarea.tok { width: 100%; height: 74px; margin-top: 8px; padding: 8px; border-radius: 6px;
                 border: 1px solid var(--line); background: var(--bg); color: var(--good);
                 font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; resize: none; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>Amalgative Server Sign In</h1>
    <p class="muted" id="subtitle">Checking server authentication options…</p>

    <div id="offBox" class="hidden">
      <p class="muted">This server is running in zero-config LAN join-code mode (<code>AMED_AUTH_MODE=off</code>). No sign-in account is required; connect directly from Redline, Draft, or Sequence with the room join code.</p>
    </div>

    <div id="sessionBox" class="hidden">
      <hr class="divider" />
      <p><b>Signed in as</b> <code id="sessionIdentity"></code> <span class="muted" id="sessionProvider"></span></p>
      <div id="appRedirectRow" class="row hidden">
        <a id="openAppBtn" class="btn" href="#">Open in Amalgative App</a>
      </div>
      <p class="muted">Copy your vouched session token below and paste it as your server credential or join token in Amalgative Redline, Draft, or Sequence:</p>
      <textarea id="tokenBox" class="tok" readonly></textarea>
      <div class="row">
        <button id="copyTokenBtn" type="button">Copy token</button>
        <button id="logoutOthersBtn" type="button" class="ghost">Sign out other devices</button>
        <button id="logoutBtn" type="button" class="danger">Sign out</button>
      </div>
      <p class="msg" id="sessionMsg" role="status"></p>
      <div id="sessionsWrap" class="hidden" style="margin-top:14px">
        <p class="muted" style="margin-bottom:6px">Active sessions for your account:</p>
        <div id="sessionsList" class="muted" style="font-size:12px"></div>
      </div>
    </div>

    <div id="loginControls" class="hidden">
      <div id="oidcSection" class="hidden">
        <hr class="divider" />
        <p class="muted" id="oidcLabel">Single Sign-On</p>
        <div class="row">
          <a id="oidcBtn" class="btn" href="/auth/oidc/start">Sign in with SSO</a>
        </div>
      </div>

      <div id="emailSection" class="hidden">
        <hr class="divider" />
        <div id="emailStep1">
          <label for="emailInput">Email address</label>
          <input id="emailInput" type="email" placeholder="you@firm.example" autocomplete="email" />
          <div class="row">
            <button id="sendCodeBtn" type="button">Send 6-digit sign-in code</button>
          </div>
        </div>
        <div id="emailStep2" class="hidden">
          <p class="muted">Enter the 6-digit code sent to <code id="sentTo"></code>:</p>
          <label for="otpInput">Verification code</label>
          <input id="otpInput" type="text" inputmode="numeric" maxlength="10" placeholder="123456" autocomplete="one-time-code" />
          <div class="row">
            <button id="verifyCodeBtn" type="button">Verify &amp; sign in</button>
            <button id="backEmailBtn" type="button" class="ghost">Use another email</button>
          </div>
        </div>
        <p class="msg" id="emailMsg" role="status"></p>
      </div>
    </div>
  </div>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  let activeToken = "";
  let challengeId = "";
  let challengeEmail = "";

  function say(id, text, cls) {
    const el = $(id);
    el.textContent = text || "";
    el.className = "msg" + (cls ? " " + cls : "");
  }

  function safeAppRedirect(raw) {
    if (!raw) return "";
    if (/^amalgative-(redline|draft|sequence):\/\//i.test(raw)) return raw;
    try {
      const u = new URL(raw);
      if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return u.toString();
    } catch { /* ignore */ }
    return "";
  }

  async function loadOwnSessions(token) {
    try {
      const res = await fetch("/auth/sessions", { headers: { authorization: "Bearer " + token } });
      if (!res.ok) return;
      const data = await res.json();
      const rows = Array.isArray(data && data.sessions) ? data.sessions : [];
      const listEl = $("sessionsList");
      listEl.textContent = "";
      if (rows.length === 0) {
        $("sessionsWrap").classList.add("hidden");
        return;
      }
      for (const s of rows) {
        const line = document.createElement("div");
        line.style.padding = "3px 0";
        const lastSeen = s.lastSeen ? new Date(s.lastSeen).toLocaleString() : "";
        line.textContent = (s.current ? "This session" : "Session") + " · " + (s.provider || "auth") + (lastSeen ? " · last seen " + lastSeen : "");
        listEl.appendChild(line);
      }
      $("sessionsWrap").classList.remove("hidden");
    } catch { /* ignore */ }
  }

  function showSession(token, session) {
    activeToken = token;
    $("tokenBox").value = token;
    $("sessionIdentity").textContent = session.identity || "";
    $("sessionProvider").textContent = session.provider ? "(" + session.provider + ")" : "";
    const appTarget = safeAppRedirect(new URLSearchParams(location.search).get("app_redirect") || "");
    if (appTarget) {
      const sep = appTarget.includes("#") ? "&" : "#";
      $("openAppBtn").href = appTarget + sep + "token=" + encodeURIComponent(token);
      $("appRedirectRow").classList.remove("hidden");
    } else {
      $("appRedirectRow").classList.add("hidden");
    }
    $("sessionBox").classList.remove("hidden");
    $("loginControls").classList.add("hidden");
    void loadOwnSessions(token);
  }

  async function init() {
    if (location.hash && location.hash.startsWith("#token=")) {
      const candidate = decodeURIComponent(location.hash.slice("#token=".length));
      history.replaceState(null, "", location.pathname + location.search);
      if (candidate.startsWith("ams_")) {
        const res = await fetch("/auth/session", { headers: { authorization: "Bearer " + candidate } });
        if (res.ok) {
          const data = await res.json();
          if (data && data.session) {
            showSession(candidate, data.session);
          }
        }
      }
    }

    const cfgRes = await fetch("/auth/config");
    if (!cfgRes.ok) {
      $("subtitle").textContent = "Could not load server auth configuration.";
      return;
    }
    const cfg = await cfgRes.json();
    if (cfg.mode === "off") {
      $("subtitle").textContent = "Authentication is disabled on this server.";
      $("offBox").classList.remove("hidden");
      return;
    }

    const domainNote = Array.isArray(cfg.allowedDomains) && cfg.allowedDomains.length
      ? " Allowed domains: " + cfg.allowedDomains.join(", ") + "."
      : "";
    $("subtitle").textContent =
      (cfg.mode === "required" ? "Sign-in required to join collaboration rooms." : "Optional sign-in is enabled.") + domainNote;

    if (!activeToken) {
      $("loginControls").classList.remove("hidden");
    }
    if (cfg.oidcEnabled) {
      $("oidcSection").classList.remove("hidden");
      if (cfg.oidcIssuer) {
        try {
          $("oidcLabel").textContent = "Single Sign-On via " + new URL(cfg.oidcIssuer).host;
        } catch {
          $("oidcLabel").textContent = "Single Sign-On";
        }
      }
    }
    if (cfg.emailEnabled) {
      $("emailSection").classList.remove("hidden");
    }
  }

  $("sendCodeBtn").addEventListener("click", async () => {
    const email = $("emailInput").value.trim();
    if (!email) return say("emailMsg", "Enter your email address.", "err");
    $("sendCodeBtn").disabled = true;
    say("emailMsg", "Sending verification code…");
    try {
      const r = await fetch("/auth/email/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) return say("emailMsg", b.error || ("Request failed (HTTP " + r.status + ")"), "err");
      challengeId = b.challengeId;
      challengeEmail = email;
      $("sentTo").textContent = email;
      $("emailStep1").classList.add("hidden");
      $("emailStep2").classList.remove("hidden");
      say("emailMsg", "Check your inbox (and spam folder) for the 6-digit code.", "ok");
      $("otpInput").focus();
    } finally {
      $("sendCodeBtn").disabled = false;
    }
  });

  $("verifyCodeBtn").addEventListener("click", async () => {
    const code = $("otpInput").value.trim();
    if (!code) return say("emailMsg", "Enter the 6-digit code.", "err");
    $("verifyCodeBtn").disabled = true;
    try {
      const r = await fetch("/auth/email/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId, email: challengeEmail, code }),
      });
      const b = await r.json().catch(() => ({}));
      if (!r.ok || !b.token) return say("emailMsg", b.error || ("Verification failed (HTTP " + r.status + ")"), "err");
      say("emailMsg", "");
      showSession(b.token, b.session || { identity: challengeEmail, provider: "email" });
    } finally {
      $("verifyCodeBtn").disabled = false;
    }
  });

  $("backEmailBtn").addEventListener("click", () => {
    $("emailStep2").classList.add("hidden");
    $("emailStep1").classList.remove("hidden");
    $("otpInput").value = "";
    say("emailMsg", "");
  });

  $("copyTokenBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(activeToken);
      say("sessionMsg", "Copied session token to clipboard.", "ok");
    } catch {
      $("tokenBox").select();
      say("sessionMsg", "Selected — press Ctrl/Cmd+C to copy.", "ok");
    }
  });

  $("logoutOthersBtn").addEventListener("click", async () => {
    if (!activeToken) return;
    $("logoutOthersBtn").disabled = true;
    try {
      const r = await fetch("/auth/logout-others", { method: "POST", headers: { authorization: "Bearer " + activeToken } });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) return say("sessionMsg", (b && b.error) || "Could not sign out other sessions.", "err");
      say("sessionMsg", "Signed out " + (b.revoked || 0) + " other session(s).", "ok");
      void loadOwnSessions(activeToken);
    } finally {
      $("logoutOthersBtn").disabled = false;
    }
  });

  $("logoutBtn").addEventListener("click", async () => {
    if (!activeToken) return;
    await fetch("/auth/logout", { method: "POST", headers: { authorization: "Bearer " + activeToken } }).catch(() => {});
    activeToken = "";
    $("tokenBox").value = "";
    $("appRedirectRow").classList.add("hidden");
    $("sessionsWrap").classList.add("hidden");
    $("sessionBox").classList.add("hidden");
    $("loginControls").classList.remove("hidden");
    say("sessionMsg", "");
  });

  void init();
</script>
</body>
</html>
`;
