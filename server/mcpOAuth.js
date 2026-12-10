import Datastore from "nedb";
import express from "express";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

// Separat OAuth-lager. Befintliga Pulstavla-konton och deras vanliga JWT ändras inte.
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
const randomToken = () => randomBytes(32).toString("base64url");
const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const html = (title, body) => `<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)} – Pulstavlan</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f5f8;color:#182230;font:16px system-ui,sans-serif}
main{width:min(440px,calc(100% - 32px));background:white;border:1px solid #dce2e9;border-radius:14px;padding:28px;box-shadow:0 12px 36px #17203312}
h1{font-size:23px;margin:0 0 8px}p{line-height:1.5;color:#4b5563}label{display:block;font-weight:600;margin:16px 0 6px}
input{width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:8px;font:inherit}
button{width:100%;margin-top:18px;padding:12px;border:0;border-radius:8px;background:#1d4ed8;color:white;font:inherit;font-weight:650;cursor:pointer}
button.secondary{background:#e8edf4;color:#182230}small{color:#64748b}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;

const sendPage = (res, title, body, status = 200) => {
  res.status(status).set({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action *; base-uri 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  }).send(html(title, body));
};

const findOne = (db, query) => new Promise((resolve, reject) => {
  db.findOne(query, (err, doc) => err ? reject(err) : resolve(doc || null));
});
const updateOne = (db, query, update) => new Promise((resolve, reject) => {
  db.update(query, update, {}, (err, count) => err ? reject(err) : resolve(count));
});

export function registerMcpOAuth(app, { usersDB, settingsDB, dbDir, bcrypt }) {
  const configuredBase = process.env.MCP_PUBLIC_BASE_URL;
  if (!configuredBase || !configuredBase.trim()) {
    console.warn("MCP/OAuth är inaktiverat: MCP_PUBLIC_BASE_URL saknas. Övriga Pulstavla-funktioner startar som vanligt.");
    return {
      issuer: null,
      resource: null,
      verifyAccessToken: async () => null,
      getConnectionStatus: async (userIds) =>
        Object.fromEntries((Array.isArray(userIds) ? userIds : []).map((id) => [String(id), false])),
    };
  }
  const baseUrl = configuredBase.replace(/\/+$/, "");
  let parsedBase;
  try { parsedBase = new URL(baseUrl); } catch { throw new Error("MCP_PUBLIC_BASE_URL är inte en giltig URL."); }
  if (parsedBase.protocol !== "https:" || parsedBase.pathname !== "/" || parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash) {
    throw new Error("MCP_PUBLIC_BASE_URL måste vara en HTTPS-origin utan sökväg, användaruppgifter, query eller fragment.");
  }

  const issuer = baseUrl;
  const resource = `${baseUrl}/mcp`;
  const authDb = new Datastore({ filename: path.join(dbDir, "mcpOAuth.db"), autoload: true });
  authDb.persistence.setAutocompactionInterval(5 * 60 * 1000 + 310000);
  const removeExpiredOAuthRecords = () => {
    authDb.remove({ expiresAt: { $lte: Date.now() } }, { multi: true }, (err) => {
      if (err) console.error("Kunde inte rensa utgångna MCP OAuth-poster:", err);
    });
  };
  removeExpiredOAuthRecords();
  const oauthCleanupTimer = setInterval(removeExpiredOAuthRecords, 60 * 60 * 1000);
  oauthCleanupTimer.unref?.();
  const cimdCache = new Map();
  const loginAttempts = new Map();

  async function isAllowed(userId) {
    const setting = await findOne(settingsDB, { key: "mcpAllowedUsers" });
    return Array.isArray(setting?.value) && setting.value.includes(userId);
  }

  async function getClient(clientId) {
    const cached = cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.metadata;

    let clientUrl;
    try { clientUrl = new URL(clientId); } catch { throw new Error("Ogiltigt client_id."); }
    if (
      clientUrl.protocol !== "https:" ||
      clientUrl.hostname !== "chatgpt.com" ||
      clientUrl.port ||
      clientUrl.username ||
      clientUrl.password ||
      clientUrl.search ||
      clientUrl.hash ||
      !/^\/oauth\/(?:[A-Za-z0-9_-]+\/)?client\.json$/.test(clientUrl.pathname)
    ) throw new Error("Endast ChatGPT:s officiella klientmetadata stöds.");

    const response = await fetch(clientUrl.href, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error("Kunde inte verifiera OAuth-klienten.");
    const declaredLength = Number(response.headers.get("content-length") || 0);
    if (declaredLength > 32768) throw new Error("Klientmetadata är för stor.");
    const raw = await response.text();
    if (raw.length > 32768) throw new Error("Klientmetadata är för stor.");

    let metadata;
    try { metadata = JSON.parse(raw); } catch { throw new Error("Klientmetadata är inte giltig JSON."); }
    if (
      metadata.client_id !== clientId ||
      !Array.isArray(metadata.redirect_uris) ||
      metadata.redirect_uris.length === 0 ||
      metadata.redirect_uris.length > 10
    ) throw new Error("Klientmetadata saknar giltig identitet eller redirect URI.");

    const methods = metadata.token_endpoint_auth_methods_supported ||
      (metadata.token_endpoint_auth_method ? [metadata.token_endpoint_auth_method] : []);
    if (methods.length && !methods.includes("none")) {
      throw new Error("OAuth-klienten stöder inte publik tokenväxling.");
    }
    const redirectUris = metadata.redirect_uris.filter((uri) => {
      try {
        const parsed = new URL(uri);
        return parsed.protocol === "https:" && parsed.hostname === "chatgpt.com" &&
          !parsed.username && !parsed.password && !parsed.hash;
      } catch { return false; }
    });
    if (redirectUris.length !== metadata.redirect_uris.length) {
      throw new Error("Klientens redirect URI är inte tillåten.");
    }

    cimdCache.set(clientId, { metadata, expiresAt: Date.now() + 5 * 60 * 1000 });
    return metadata;
  }

  function oauthError(res, error, description, status = 400) {
    res.set("Cache-Control", "no-store").status(status).json({
      error,
      error_description: description,
    });
  }

  function redirectError(res, transaction, error) {
    const target = new URL(transaction.redirectUri);
    target.searchParams.set("error", error);
    if (transaction.state) target.searchParams.set("state", transaction.state);
    target.searchParams.set("iss", issuer);
    return res.redirect(302, target.href);
  }

  function validateScope(scope) {
    const values = String(scope || "pulstavla:read").trim().split(/\s+/).filter(Boolean);
    const allowed = new Set(["pulstavla:read", "pulstavla:write"]);
    if (!values.includes("pulstavla:read") || values.some((value) => !allowed.has(value))) return null;
    if (new Set(values).size !== values.length) return null;
    return values.join(" ");
  }

  app.get("/.well-known/oauth-protected-resource", (req, res) => {
    res.set("Cache-Control", "public, max-age=300").json({
      resource,
      authorization_servers: [issuer],
      scopes_supported: ["pulstavla:read", "pulstavla:write"],
      bearer_methods_supported: ["header"],
    });
  });

  app.get("/.well-known/oauth-authorization-server", (req, res) => {
    res.set("Cache-Control", "public, max-age=300").json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ["pulstavla:read", "pulstavla:write"],
    });
  });

  app.get("/oauth/authorize", async (req, res) => {
    console.info("[MCP OAuth] authorize:start");
    try {
      const clientId = String(req.query.client_id || "");
      const redirectUri = String(req.query.redirect_uri || "");
      const responseType = String(req.query.response_type || "");
      const state = String(req.query.state || "");
      const challenge = String(req.query.code_challenge || "");
      const method = String(req.query.code_challenge_method || "");
      const requestedResource = String(req.query.resource || "");
      const scope = validateScope(req.query.scope);

      if (!clientId || !redirectUri || responseType !== "code" || !state ||
          state.length > 1024 || method !== "S256" ||
          !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
          requestedResource !== resource || !scope) {
        return oauthError(res, "invalid_request", "OAuth-begäran saknar giltiga parametrar.");
      }

      const metadata = await getClient(clientId);
      if (!metadata.redirect_uris.includes(redirectUri)) {
        return oauthError(res, "invalid_request", "Redirect URI matchar inte klientmetadata.");
      }

      const transactionId = randomToken();
      const transaction = {
        kind: "authorization_request",
        transactionId,
        clientId,
        clientName: String(metadata.client_name || metadata.client_name_localized?.sv || "ChatGPT").slice(0, 100),
        redirectUri,
        state,
        codeChallenge: challenge,
        scope,
        resource,
        createdAt: Date.now(),
        expiresAt: Date.now() + 10 * 60 * 1000,
        userId: null,
        completedAt: null,
      };
      await new Promise((resolve, reject) => authDb.insert(transaction, (err) => err ? reject(err) : resolve()));
      console.info("[MCP OAuth] authorize:transaction-created", { expiresInSeconds: 600 });
      authDb.remove({ kind: "authorization_request", expiresAt: { $lte: Date.now() } }, { multi: true }, () => {});

      const body = `<p>Logga in med ditt personliga Pulstavla-konto för att fortsätta till <strong>${escapeHtml(transaction.clientName)}</strong>.</p>
<form method="post" action="/oauth/login">
<input type="hidden" name="transactionId" value="${escapeHtml(transactionId)}">
<label for="username">Användarnamn</label><input id="username" name="username" autocomplete="username" required>
<label for="password">Lösenord</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Logga in</button></form>
<p><small>Endast konton som administratören har godkänt kan ansluta.</small></p>`;
      return sendPage(res, "Anslut ChatGPT", body);
    } catch (error) {
      console.warn("MCP OAuth authorize:", error.message);
      return sendPage(res, "Kunde inte starta anslutningen",
        "<p>Klientens identitet eller OAuth-begäran kunde inte verifieras. Stäng fönstret och försök igen.</p>", 400);
    }
  });

  app.post("/oauth/login", express.urlencoded({ extended: false, limit: "8kb" }), async (req, res) => {
    console.info("[MCP OAuth] login:start", { hasTransactionId: Boolean(req.body?.transactionId) });
    try {
      const transactionId = String(req.body?.transactionId || "");
      const transaction = await findOne(authDb, {
        kind: "authorization_request", transactionId, expiresAt: { $gt: Date.now() },
      });
      console.info("[MCP OAuth] login:transaction-lookup", { found: Boolean(transaction), alreadyAuthenticated: Boolean(transaction?.userId) });
      if (!transaction || transaction.userId) {
        return sendPage(res, "Inloggningen har gått ut", "<p>Starta anslutningen igen från ChatGPT.</p>", 400);
      }

      const username = String(req.body?.username || "").trim();
      const password = String(req.body?.password || "");
      if (!username || !password || username.length > 100 || password.length > 1024) {
        return sendPage(res, "Inloggningen misslyckades", "<p>Användarnamn eller lösenord är felaktigt.</p>", 401);
      }

      const ip = req.ip || req.socket.remoteAddress || "unknown";
      const attemptKey = `${ip}:${username.toLowerCase()}`;
      for (const [key, value] of loginAttempts) {
        if (value.resetAt <= Date.now()) loginAttempts.delete(key);
      }
      const attempts = loginAttempts.get(attemptKey);
      if (attempts && attempts.resetAt > Date.now() && attempts.count >= 8) {
        return sendPage(res, "För många försök", "<p>Vänta 15 minuter och försök igen.</p>", 429);
      }

      const user = await findOne(usersDB, { username });
      const passwordOk = user?.password ? await bcrypt.compare(password, user.password) : false;
      if (!user || !passwordOk) {
        const entry = attempts && attempts.resetAt > Date.now()
          ? attempts : { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
        entry.count += 1;
        loginAttempts.set(attemptKey, entry);
        return sendPage(res, "Inloggningen misslyckades", "<p>Användarnamn eller lösenord är felaktigt.</p>", 401);
      }
      loginAttempts.delete(attemptKey);

      if (!(await isAllowed(user._id))) {
        return sendPage(res, "Åtkomst nekad", "<p>Det här Pulstavla-kontot har inte fått behörighet att ansluta till ChatGPT. Kontakta en administratör.</p>", 403);
      }

      const linkedCount = await updateOne(authDb,
        { _id: transaction._id, kind: "authorization_request", userId: null, expiresAt: { $gt: Date.now() } },
        { $set: { userId: user._id, userTokenVersion: user.tokenVersion || 0, authenticatedAt: Date.now() } }
      );
      console.info("[MCP OAuth] login:transaction-linked", { updated: linkedCount === 1 });

      const requestedPermissions = [
        ...(transaction.scope.split(/\\s+/).includes("pulstavla:read")
          ? ["Läsa information som ditt Pulstavla-konto har rätt att se"] : []),
        ...(transaction.scope.split(/\\s+/).includes("pulstavla:write")
          ? ["Skapa och redigera aktiviteter, mätprotokoll och sparade checklistor samt låna och återlämna mätverktyg i Pulstavlan"] : []),
      ];
      const permissionList = requestedPermissions.map((permission) => `<li>${escapeHtml(permission)}</li>`).join("");
      const body = `<p><strong>${escapeHtml(user.name || user.username)}</strong>, du är inloggad i Pulstavlan.</p>
<p><strong>${escapeHtml(transaction.clientName)}</strong> begär åtkomst till dina Pulstavla-uppgifter med följande behörigheter:</p>
<ul>${permissionList}</ul>
${transaction.scope.split(/\\s+/).includes("pulstavla:write") ? "" : "<p><strong>Skrivbehörighet ingår inte i denna begäran.</strong> Klienten har endast begärt läsbehörighet.</p>"}
<p>ChatGPT får inte ditt Pulstavla-lösenord. Du kan återkalla åtkomsten genom att ta bort användaren från MCP-behörighetslistan.</p>
<form method="post" action="/oauth/consent">
<input type="hidden" name="transactionId" value="${escapeHtml(transactionId)}">
<button type="submit" name="decision" value="approve">Godkänn åtkomst</button>
<button class="secondary" type="submit" name="decision" value="deny">Avböj</button>
</form>`;
      return sendPage(res, "Godkänn ChatGPT", body);
    } catch (error) {
      console.error("MCP OAuth login:", error);
      return sendPage(res, "Ett fel uppstod", "<p>Kunde inte slutföra inloggningen. Försök igen.</p>", 500);
    }
  });

  app.post("/oauth/consent", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    console.info("[MCP OAuth] consent:start", { hasTransactionId: Boolean(req.body?.transactionId), decision: req.body?.decision === "approve" ? "approve" : req.body?.decision === "deny" ? "deny" : "other" });
    try {
      const transactionId = String(req.body?.transactionId || "");
      const decision = String(req.body?.decision || "");
      const transaction = await findOne(authDb, {
        kind: "authorization_request", transactionId, completedAt: null, expiresAt: { $gt: Date.now() },
      });
      console.info("[MCP OAuth] consent:transaction-lookup", { found: Boolean(transaction), hasUser: Boolean(transaction?.userId) });
      if (!transaction || !transaction.userId) {
        return sendPage(res, "Begäran har gått ut", "<p>Starta anslutningen igen från ChatGPT.</p>", 400);
      }

      if (decision !== "approve") return redirectError(res, transaction, "access_denied");

      const user = await findOne(usersDB, { _id: transaction.userId });
      if (!user || (user.tokenVersion || 0) !== (transaction.userTokenVersion || 0) ||
          !(await isAllowed(transaction.userId))) {
        return sendPage(res, "Åtkomst nekad", "<p>Kontots behörighet har ändrats. Starta om anslutningen.</p>", 403);
      }

      const claimedTransaction = await updateOne(authDb, {
        _id: transaction._id, completedAt: null, expiresAt: { $gt: Date.now() },
      }, { $set: { completedAt: Date.now() } });
      console.info("[MCP OAuth] consent:transaction-claimed", { updated: claimedTransaction === 1 });
      if (!claimedTransaction) {
        return sendPage(res, "Begäran har redan hanterats", "<p>Starta anslutningen igen från ChatGPT.</p>", 409);
      }

      const code = randomToken();
      await new Promise((resolve, reject) => authDb.insert({
        kind: "authorization_code",
        tokenHash: sha256(code),
        userId: user._id,
        userTokenVersion: user.tokenVersion || 0,
        clientId: transaction.clientId,
        redirectUri: transaction.redirectUri,
        codeChallenge: transaction.codeChallenge,
        scope: transaction.scope,
        resource: transaction.resource,
        createdAt: Date.now(),
        expiresAt: Date.now() + 2 * 60 * 1000,
        usedAt: null,
      }, (err) => err ? reject(err) : resolve()));

      console.info("[MCP OAuth] consent:authorization-code-created");
      const target = new URL(transaction.redirectUri);
      target.searchParams.set("code", code);
      target.searchParams.set("state", transaction.state);
      target.searchParams.set("iss", issuer);

      // Logga redirectens destination utan att exponera authorization code eller state.
      const safeRedirectTarget = `${target.origin}${target.pathname}`;
      console.info("[MCP OAuth] consent:redirect-prepared", {
        status: 302,
        destination: safeRedirectTarget,
        queryParameters: [...target.searchParams.keys()],
      });
      res.once("finish", () => {
        console.info("[MCP OAuth] consent:redirect-finished", {
          status: res.statusCode,
          destination: safeRedirectTarget,
        });
      });
      res.once("close", () => {
        if (!res.writableEnded) {
          console.warn("[MCP OAuth] consent:redirect-connection-closed", {
            status: res.statusCode,
            headersSent: res.headersSent,
          });
        }
      });
      return res.redirect(302, target.href);
    } catch (error) {
      console.error("MCP OAuth consent:", error);
      return sendPage(res, "Ett fel uppstod", "<p>Kunde inte slutföra godkännandet.</p>", 500);
    }
  });

  app.post("/oauth/token", express.urlencoded({ extended: false, limit: "8kb" }), async (req, res) => {
    console.info("[MCP OAuth] token:start", { grantType: String(req.body?.grant_type || "missing") });
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
    try {
      const grantType = String(req.body?.grant_type || "");
      const clientId = String(req.body?.client_id || "");
      const requestedResource = String(req.body?.resource || "");
      if (!clientId || requestedResource !== resource) {
        return oauthError(res, "invalid_request", "client_id eller resource är ogiltig.");
      }
      const metadata = await getClient(clientId);
      if (!metadata) return oauthError(res, "invalid_client", "OAuth-klienten kunde inte verifieras.", 401);

      if (grantType === "authorization_code") {
        const code = String(req.body?.code || "");
        const redirectUri = String(req.body?.redirect_uri || "");
        const verifier = String(req.body?.code_verifier || "");
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
          return oauthError(res, "invalid_grant", "Ogiltig PKCE-verifier.");
        }
        const codeRecord = await findOne(authDb, {
          kind: "authorization_code", tokenHash: sha256(code), clientId,
          redirectUri, resource, usedAt: null, expiresAt: { $gt: Date.now() },
        });
        if (!codeRecord || sha256(verifier) !== codeRecord.codeChallenge) {
          return oauthError(res, "invalid_grant", "Auktoriseringskoden eller PKCE-verifieringen är ogiltig.");
        }
        const claimed = await updateOne(authDb, {
          _id: codeRecord._id, usedAt: null, expiresAt: { $gt: Date.now() },
        }, { $set: { usedAt: Date.now() } });
        if (!claimed) return oauthError(res, "invalid_grant", "Auktoriseringskoden har redan använts.");

        const user = await findOne(usersDB, { _id: codeRecord.userId });
        if (!user || (user.tokenVersion || 0) !== (codeRecord.userTokenVersion || 0) ||
            !(await isAllowed(codeRecord.userId))) {
          return oauthError(res, "access_denied", "Pulstavla-kontots MCP-behörighet har återkallats.", 403);
        }
        return res.json(await issueTokenPair(codeRecord, clientId));
      }

      if (grantType === "refresh_token") {
        const refreshToken = String(req.body?.refresh_token || "");
        const tokenHash = sha256(refreshToken);
        const record = await findOne(authDb, { kind: "refresh_token", tokenHash, clientId, resource });
        if (!record) return oauthError(res, "invalid_grant", "Refresh token är ogiltig.");
        if (record.revokedAt || record.expiresAt <= Date.now()) {
          if (record.familyId) {
            await updateOne(authDb, { familyId: record.familyId, kind: { $in: ["access_token", "refresh_token"] } }, { $set: { revokedAt: Date.now() } });
          }
          return oauthError(res, "invalid_grant", "Refresh token har återkallats eller gått ut.");
        }
        const claimed = await updateOne(authDb, {
          _id: record._id, revokedAt: null, expiresAt: { $gt: Date.now() },
        }, { $set: { revokedAt: Date.now() } });
        if (!claimed) return oauthError(res, "invalid_grant", "Refresh token har redan använts.");
        const user = await findOne(usersDB, { _id: record.userId });
        if (!user || (user.tokenVersion || 0) !== (record.userTokenVersion || 0) ||
            !(await isAllowed(record.userId))) {
          await updateOne(authDb, { familyId: record.familyId }, { $set: { revokedAt: Date.now() } });
          return oauthError(res, "access_denied", "Pulstavla-kontots MCP-behörighet har återkallats.", 403);
        }
        return res.json(await issueTokenPair(record, clientId, record.familyId));
      }

      return oauthError(res, "unsupported_grant_type", "Grant type stöds inte.");
    } catch (error) {
      console.error("MCP OAuth token:", error);
      return oauthError(res, "server_error", "Kunde inte utfärda åtkomsttoken.", 500);
    }
  });

  async function issueTokenPair(source, clientId, familyId = randomToken()) {
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const now = Date.now();
    const shared = {
      userId: source.userId,
      userTokenVersion: source.userTokenVersion || 0,
      clientId,
      scope: source.scope,
      resource,
      familyId,
      createdAt: now,
    };
    await new Promise((resolve, reject) => authDb.insert([
      { ...shared, kind: "access_token", tokenHash: sha256(accessToken), expiresAt: now + 60 * 60 * 1000, revokedAt: null },
      { ...shared, kind: "refresh_token", tokenHash: sha256(refreshToken), expiresAt: now + 30 * 24 * 60 * 60 * 1000, revokedAt: null },
    ], (err) => err ? reject(err) : resolve()));
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refreshToken,
      scope: source.scope,
    };
  }

  app.post("/oauth/revoke", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    try {
      const token = String(req.body?.token || "");
      const clientId = String(req.body?.client_id || "");
      if (token && clientId) {
        await getClient(clientId);
        const tokenHash = sha256(token);
        const record = await findOne(authDb, { tokenHash, clientId, kind: { $in: ["access_token", "refresh_token"] } });
        if (record && !record.revokedAt) {
          await updateOne(authDb, { familyId: record.familyId, kind: { $in: ["access_token", "refresh_token"] } }, { $set: { revokedAt: Date.now() } });
        }
      }
      res.set({ "Cache-Control": "no-store", Pragma: "no-cache" }).sendStatus(200);
    } catch (error) {
      console.error("MCP OAuth revoke:", error);
      res.sendStatus(200);
    }
  });

  async function verifyAccessToken(token) {
    if (typeof token !== "string" || token.length < 40 || token.length > 200) return null;
    const record = await findOne(authDb, {
      kind: "access_token",
      tokenHash: sha256(token),
      resource,
      revokedAt: null,
      expiresAt: { $gt: Date.now() },
    });
    if (!record) return null;
    const user = await findOne(usersDB, { _id: record.userId });
    if (!user || (user.tokenVersion || 0) !== (record.userTokenVersion || 0) ||
        !(await isAllowed(record.userId))) return null;
    return {
      id: user._id,
      username: user.username,
      name: user.name,
      role: user.role,
      scope: record.scope,
      clientId: record.clientId,
    };
  }

  async function getConnectionStatus(userIds) {
    const ids = Array.isArray(userIds) ? userIds : [];
    const records = await new Promise((resolve, reject) => {
      authDb.find({
        kind: "refresh_token",
        userId: { $in: ids },
        revokedAt: null,
        expiresAt: { $gt: Date.now() },
      }, (err, docs) => err ? reject(err) : resolve(docs || []));
    });
    const connectedIds = new Set();
    for (const record of records) {
      const user = await findOne(usersDB, { _id: record.userId });
      if (user && (user.tokenVersion || 0) === (record.userTokenVersion || 0) &&
          await isAllowed(record.userId)) {
        connectedIds.add(record.userId);
      }
    }
    return Object.fromEntries(ids.map((id) => [id, connectedIds.has(id)]));
  }

  return { issuer, resource, verifyAccessToken, getConnectionStatus };
}
