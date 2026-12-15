const { spawn, execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

const DATA_DIR = path.resolve(process.env.PULSTAVLA_DATA_DIR || path.join(process.env.ProgramData || "C:\\ProgramData", "Pulstavlan"));
const CONFIG_PATH = path.join(DATA_DIR, "service-config.json");
const LOG_DIR = path.join(DATA_DIR, "logs");
const LOG_PATH = path.join(LOG_DIR, "service.log");
let serverProcess = null;
let stopping = false;

function rotateServiceLog() {
  try {
    if (!fs.existsSync(LOG_PATH) || fs.statSync(LOG_PATH).size < 5 * 1024 * 1024) return;
    for (let index = 5; index >= 1; index--) {
      const source = index === 1 ? LOG_PATH : LOG_PATH + "." + (index - 1);
      const target = LOG_PATH + "." + index;
      if (fs.existsSync(source)) {
        if (fs.existsSync(target)) fs.unlinkSync(target);
        fs.renameSync(source, target);
      }
    }
  } catch {}
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    rotateServiceLog();
    fs.appendFileSync(LOG_PATH, line + "\r\n", "utf8");
  } catch (error) {
    process.stderr.write(line + " (loggfel: " + error.message + ")\r\n");
  }
  process.stdout.write(line + "\r\n");
}

function loadConfig() {
  const defaults = {
    port: 3000,
    allowLan: false,
    automaticBackupEnabled: false,
    backupDirectory: path.join(DATA_DIR, "backups"),
    mcpPublicBaseUrl: process.env.MCP_PUBLIC_BASE_URL || "",
  };
  try {
    const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
    const port = Number(saved.port);
    return {
      ...defaults,
      ...saved,
      port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : defaults.port,
      allowLan: saved.allowLan === true,
      automaticBackupEnabled: saved.automaticBackupEnabled === true,
      backupDirectory: typeof saved.backupDirectory === "string" && saved.backupDirectory.trim()
        ? saved.backupDirectory.trim()
        : defaults.backupDirectory,
    };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaults, null, 2) + "\n", { flag: "wx" });
    return defaults;
  }
}

function ensureServiceControlToken() {
  const tokenPath = path.join(DATA_DIR, ".service-control-token");
  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const token = crypto.randomBytes(48).toString("hex");
  fs.writeFileSync(tokenPath, token, { mode: 0o600 });
  return token;
}

function requestGracefulShutdown() {
  const config = loadConfig();
  const tokenPath = path.join(DATA_DIR, ".service-control-token");
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  const markerPath = path.join(DATA_DIR, ".service-stop-requested");
  fs.writeFileSync(markerPath, JSON.stringify({ token, requestedAt: Date.now() }), "utf8");
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: "127.0.0.1",
      port: config.port,
      path: "/_internal/service-shutdown",
      method: "POST",
      rejectUnauthorized: false,
      headers: { "x-pulstavla-service-token": token },
    }, (response) => {
      response.resume();
      if (response.statusCode === 202) resolve();
      else {
        try { fs.unlinkSync(markerPath); } catch {}
        reject(new Error("Servern accepterade inte den kontrollerade avstängningen (HTTP " + response.statusCode + ")."));
      }
    });
    request.setTimeout(8000, () => request.destroy(new Error("Timeout vid kontrollerad avstängning.")));
    request.once("error", (error) => {
      try { fs.unlinkSync(markerPath); } catch {}
      reject(error);
    });
    request.end();
  });
}

function consumeGracefulStopMarker() {
  const markerPath = path.join(DATA_DIR, ".service-stop-requested");
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    const token = fs.readFileSync(path.join(DATA_DIR, ".service-control-token"), "utf8").trim();
    fs.unlinkSync(markerPath);
    return marker.token === token && Date.now() - Number(marker.requestedAt) < 60000;
  } catch {
    return false;
  }
}

function ensureSecret() {
  const secretPath = path.join(DATA_DIR, ".jwt-secret");
  try {
    const secret = fs.readFileSync(secretPath, "utf8").trim();
    if (secret.length >= 32) return secret;
    throw new Error("JWT-hemligheten är ogiltig. Filen .jwt-secret behöver granskas.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const secret = crypto.randomBytes(48).toString("hex");
  fs.writeFileSync(secretPath, secret, { flag: "wx", mode: 0o600 });
  return secret;
}

function hasExistingUsers() {
  const usersFile = path.join(DATA_DIR, "db", "users.db");
  try {
    return fs.readFileSync(usersFile, "utf8").split(/\r?\n/).some((line) => {
      if (!line.trim()) return false;
      try {
        const record = JSON.parse(line);
        return typeof record.username === "string" && Boolean(record.password);
      } catch {
        return false;
      }
    });
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function getLanAddresses() {
  return [...new Set(Object.values(os.networkInterfaces()).flat()
    .filter((item) => item && item.family === "IPv4" && !item.internal)
    .map((item) => item.address))];
}

function ensureCertificates(addresses) {
  const certificateDir = path.join(DATA_DIR, "certificates");
  fs.mkdirSync(certificateDir, { recursive: true });
  const passPath = path.join(certificateDir, ".pfx-password");
  let passphrase;
  try {
    passphrase = fs.readFileSync(passPath, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    passphrase = crypto.randomBytes(32).toString("base64url");
    fs.writeFileSync(passPath, passphrase, { flag: "wx", mode: 0o600 });
  }

  const resourcesDir = path.join(path.dirname(process.execPath), "resources");
  const script = path.join(resourcesDir, "service", "create-certificates.ps1");
  const pfxPath = path.join(certificateDir, "server.pfx");
  const cerPath = path.join(certificateDir, "pulstavla-root.cer");
  log("Uppdaterar TLS-certifikat för tjänstekontot och aktuella nätverksadresser.");
  execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
    "-CertificateDir", certificateDir,
    "-IpAddresses", ["127.0.0.1", ...addresses].join(","),
    "-Passphrase", passphrase,
  ], { windowsHide: true, stdio: "pipe" });
  if (!fs.existsSync(pfxPath) || !fs.existsSync(cerPath)) {
    throw new Error("TLS-certifikaten kunde inte skapas.");
  }
  return { pfxPath, passphrase };
}

function waitForServer(url, timeoutMs = 45000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (stopping || !serverProcess || serverProcess.exitCode !== null) {
        reject(new Error("Serverprocessen avslutades under uppstart."));
        return;
      }
      const request = https.get(url, { rejectUnauthorized: false }, (response) => {
        response.resume();
        if (response.statusCode === 200) return resolve();
        retry();
      });
      request.setTimeout(1500, () => request.destroy());
      request.on("error", retry);
      function retry() {
        if (Date.now() - startedAt >= timeoutMs) {
          reject(new Error("Pulstavlans server svarade inte inom 45 sekunder."));
        } else {
          setTimeout(check, 500);
        }
      }
    };
    check();
  });
}

function getInitialAdminPassword() {
  const filePath = path.join(DATA_DIR, "initial-admin-password.txt");
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const match = content.match(/^Lösenord:\s*(.+)$/m);
    if (match && match[1].trim().length >= 12) return match[1].trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return crypto.randomBytes(18).toString("base64url");
}

function writeInitialAdminInstructions(password) {
  const filePath = path.join(DATA_DIR, "initial-admin-password.txt");
  const content = [
    "Pulstavlan – första inloggningen",
    "",
    "Användarnamn: admin",
    `Lösenord: ${password}`,
    "",
    "Logga in och byt lösenord. Radera sedan denna fil.",
    "Filen är avsedd att endast vara åtkomlig för Windows-administratörer.",
    "",
  ].join("\r\n");
  fs.writeFileSync(filePath, content, "utf8");
  log("Första administratörens inloggningsuppgifter har sparats i initial-admin-password.txt.");
}

async function start() {
  if (process.platform !== "win32") throw new Error("Pulstavlans tjänsteversion kan endast köras i Windows.");
  for (const directory of ["db", "docs", "uploads", "quality-records", "logs", "certificates", "backups"]) {
    fs.mkdirSync(path.join(DATA_DIR, directory), { recursive: true });
  }

  const config = loadConfig();
  const addresses = config.allowLan ? getLanAddresses() : [];
  const certificates = ensureCertificates(addresses);
  const firstRun = !hasExistingUsers();
  const initialPassword = firstRun ? getInitialAdminPassword() : null;
  const serviceControlToken = ensureServiceControlToken();
  const origin = `https://127.0.0.1:${config.port}`;
  const allowedOrigins = [origin, ...addresses.map((address) => `https://${address}:${config.port}`)];
  const serverPath = path.join(path.dirname(process.execPath), "resources", "app.asar", "server.js");
  if (!fs.existsSync(serverPath)) throw new Error("server.js saknas i den installerade Pulstavlan-versionen: " + serverPath);

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    PULSTAVLA_DATA_DIR: DATA_DIR,
    JWT_SECRET: ensureSecret(),
    PORT: String(config.port),
    HOST: config.allowLan ? "0.0.0.0" : "127.0.0.1",
    CORS_ORIGINS: allowedOrigins.join(","),
    TLS_PFX_PATH: certificates.pfxPath,
    TLS_PFX_PASSPHRASE: certificates.passphrase,
    PULSTAVLA_SERVICE_CONTROL_TOKEN: serviceControlToken,
  };
  if (typeof config.mcpPublicBaseUrl === "string" && config.mcpPublicBaseUrl.trim()) {
    env.MCP_PUBLIC_BASE_URL = config.mcpPublicBaseUrl.trim();
  }
  if (firstRun) {
    writeInitialAdminInstructions(initialPassword);
    env.INITIAL_ADMIN_USERNAME = "admin";
    env.INITIAL_ADMIN_PASSWORD = initialPassword;
    env.INITIAL_ADMIN_NAME = "Administratör";
  }

  log(`Startar Pulstavlan Server. Port=${config.port}, LAN=${config.allowLan ? "på" : "av"}, datakatalog=${DATA_DIR}`);
  serverProcess = spawn(process.execPath, [serverPath], {
    cwd: DATA_DIR,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProcess.stdout.on("data", (chunk) => log("[server] " + chunk.toString().trimEnd()));
  serverProcess.stderr.on("data", (chunk) => log("[serverfel] " + chunk.toString().trimEnd()));
  serverProcess.once("error", (error) => {
    log("Kunde inte starta serverprocessen: " + (error.stack || error.message));
    if (!stopping) process.exitCode = 1;
  });
  serverProcess.once("exit", (code, signal) => {
    log(`Serverprocessen avslutades. Kod=${code}, signal=${signal || "ingen"}`);
    if (!stopping) {
      if (consumeGracefulStopMarker()) {
        stopping = true;
        process.exitCode = 0;
      } else {
        process.exitCode = code && code !== 0 ? code : 1;
      }
      setImmediate(() => process.exit(process.exitCode));
    }
  });

  await waitForServer(`${origin}/health`);
  log(`Pulstavlan är redo: ${origin}`);
}

async function stop(signal, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  log(`Mottog ${signal}. Stänger Pulstavlans server.`);
  const child = serverProcess;
  if (child && child.exitCode === null) {
    await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, 12000);
      child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
      try { child.kill("SIGTERM"); } catch { resolve(); }
    });
  }
  process.exit(exitCode);
}

process.on("SIGTERM", () => { void stop("SIGTERM"); });
process.on("SIGINT", () => { void stop("SIGINT"); });
process.on("uncaughtException", (error) => {
  log("Ohanterat fel i tjänsteprocessen: " + (error.stack || error.message));
  void stop("uncaughtException", 1);
});

if (process.argv.includes("--stop")) {
  requestGracefulShutdown().then(() => process.exit(0)).catch((error) => {
    process.stderr.write("Kontrollerad avstängning misslyckades: " + error.message + "\r\n");
    process.exit(1);
  });
} else {
  start().catch((error) => {
    log("Tjänsten kunde inte starta: " + (error.stack || error.message));
    void stop("startup-failure", 1);
  });
}
