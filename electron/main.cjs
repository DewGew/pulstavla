const { app, BrowserWindow, clipboard, dialog, Menu, Tray, nativeImage, shell } = require("electron");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { execFileSync } = require("node:child_process");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const tar = require("tar");

let serverProcess;
let mainWindow;
let trayIcon = null;
let shutdownRequested = false;
let serverStopRequested = false;
let appDataPath;
let serverOrigin;
let serverPort;
let mobileCertificatePath;
let networkAccessEnabled = false;
let configuredServerPort = null;
let serverStartupLogPath;
let backupSchedule = {
  enabled: false,
  directory: "",
  lastBackupAt: null,
  lastBackupPath: null,
  lastBackupError: null,
};
let backupScheduleTimer = null;
let automaticBackupRunning = false;
let serviceMode = false;
let serviceDataPath = null;
const SERVICE_NAME = "PulstavlanService";

function getServiceConfigPath() {
  return path.join(serviceDataPath || path.join(process.env.ProgramData || "C:\\ProgramData", "Pulstavlan"), "service-config.json");
}

function readServiceConfig() {
  const saved = JSON.parse(fs.readFileSync(getServiceConfigPath(), "utf8").replace(/^\uFEFF/, ""));
  return {
    port: Number.isInteger(Number(saved.port)) && Number(saved.port) >= 1024 && Number(saved.port) <= 65535 ? Number(saved.port) : 3000,
    allowLan: saved.allowLan === true,
    automaticBackupEnabled: saved.automaticBackupEnabled === true,
    backupDirectory: typeof saved.backupDirectory === "string" && saved.backupDirectory.trim()
      ? saved.backupDirectory.trim()
      : path.join(serviceDataPath, "backups"),
    mcpPublicBaseUrl: typeof saved.mcpPublicBaseUrl === "string" && saved.mcpPublicBaseUrl.trim()
      ? saved.mcpPublicBaseUrl.trim()
      : (process.env.MCP_PUBLIC_BASE_URL || ""),
  };
}

function writeServiceConfig(patch) {
  const next = { ...readServiceConfig(), ...patch };
  fs.writeFileSync(getServiceConfigPath(), JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

function detectInstalledService() {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("sc.exe", ["query", SERVICE_NAME], { windowsHide: true, stdio: "pipe", encoding: "utf8" });
    return true;
  } catch (error) {
    const output = String(error.stdout || "") + String(error.stderr || "");
    if (output.includes("1060") || output.toLowerCase().includes("does not exist")) return false;
    throw error;
  }
}

function getServiceState() {
  try {
    const output = execFileSync("sc.exe", ["query", SERVICE_NAME], { windowsHide: true, stdio: "pipe", encoding: "utf8" });
    if (/STATE\s*:\s*4\s+RUNNING/i.test(output)) return "RUNNING";
    if (/STATE\s*:\s*1\s+STOPPED/i.test(output)) return "STOPPED";
    if (/STATE\s*:\s*2\s+START_PENDING/i.test(output)) return "START_PENDING";
    if (/STATE\s*:\s*3\s+STOP_PENDING/i.test(output)) return "STOP_PENDING";
    return "PENDING";
  } catch (error) {
    const output = String(error.stdout || "") + String(error.stderr || "");
    if (output.includes("1060") || output.toLowerCase().includes("does not exist")) return "NOT_INSTALLED";
    throw error;
  }
}

function runElevatedServiceCommand(command) {
  const ps = "$p = Start-Process -FilePath 'sc.exe' -ArgumentList '" + command + " " + SERVICE_NAME +
    "' -Verb RunAs -Wait -PassThru; if ($p.ExitCode -ne 0) { exit $p.ExitCode }";
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    windowsHide: true,
    stdio: "pipe",
  });
}

function configureServiceFirewall(enabled, port = configuredServerPort || 3000) {
  if (!serviceMode) return;
  const deleteRule = "Start-Process -FilePath 'netsh.exe' -ArgumentList 'advfirewall firewall delete rule name=PulstavlanServer' -Verb RunAs -Wait -PassThru | Out-Null";
  const addRule = "Start-Process -FilePath 'netsh.exe' -ArgumentList 'advfirewall firewall add rule name=PulstavlanServer dir=in action=allow protocol=TCP localport=" + port + " profile=private' -Verb RunAs -Wait -PassThru";
  const ps = enabled
    ? deleteRule + "; $p = " + addRule + "; if ($p.ExitCode -ne 0) { exit $p.ExitCode }"
    : deleteRule;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    windowsHide: true,
    stdio: "pipe",
  });
}

async function waitForServiceState(expected, timeoutMs = 30000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (getServiceState() === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("Pulstavlan-tjänsten nådde inte status " + expected + " inom tidsgränsen.");
}

function writeServerStartupLog(message) {
  if (!serverStartupLogPath) return;
  try {
    fs.appendFileSync(serverStartupLogPath, `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch (error) {
    console.error("Kunde inte skriva Pulstavlans serverlogg:", error);
  }
}

const DATABASE_FILES = [
  "users.db",
  "presence.db",
  "settings.db",
  "notifications.db",
  "orders.db",
  "productionOrders.db",
  "greenCross.db",
  "activities.db",
  "widgets.db",
  "structuredWidgets.db",
  "drawings.db",
  "matprotokoll.db",
  "measuringTools.db",
  "checklist.db",
  "kpis.db",
  "kpiValues.db",
];

// Auditloggen infördes senare och kan saknas i äldre backuper.
const OPTIONAL_DATABASE_FILES = ["auditLog.db", "qualityRecords.db", "mcpOAuth.db"];
const ALLOWED_DATABASE_FILES = [...DATABASE_FILES, ...OPTIONAL_DATABASE_FILES];

const DATA_DIRECTORIES = ["db", "docs", "uploads", "quality-records"];

function loadOrCreateSecret(dataPath) {
  const secretPath = path.join(dataPath, ".jwt-secret");
  try {
    const existing = fs.readFileSync(secretPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const secret = crypto.randomBytes(48).toString("hex");
  const temporaryPath = `${secretPath}.tmp`;
  fs.writeFileSync(temporaryPath, secret, { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(temporaryPath, secretPath);
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch {}
    if (error.code !== "EEXIST") throw error;
    return fs.readFileSync(secretPath, "utf8").trim();
  }
  return secret;
}

function createInitialPassword() {
  return crypto.randomBytes(18).toString("base64url");
}

function hasExistingUsers(usersFile) {
  try {
    const lines = fs.readFileSync(usersFile, "utf8").split(/\r?\n/);
    return lines.some((line) => {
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
  const interfaces = os.networkInterfaces();
  return [...new Set(Object.values(interfaces).flat().filter((item) =>
    item && item.family === "IPv4" && !item.internal
  ).map((item) => item.address))];
}

function loadServerPortSetting() {
  if (serviceMode) {
    try { configuredServerPort = readServiceConfig().port; }
    catch (error) { console.error("Kunde inte läsa tjänstens portinställning:", error); configuredServerPort = 3000; }
    return;
  }
  const settingPath = path.join(app.getPath("userData"), "server-port.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(settingPath, "utf8"));
    const port = Number(parsed.port);
    configuredServerPort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Kunde inte läsa portinställningen:", error);
    configuredServerPort = null;
  }
}

function saveServerPortSetting(port) {
  if (serviceMode) writeServiceConfig({ port: port || 3000 });
  else {
    const settingPath = path.join(app.getPath("userData"), "server-port.json");
    fs.writeFileSync(settingPath, JSON.stringify({ port }), { mode: 0o600 });
  }
  configuredServerPort = port;
}

function loadNetworkAccessSetting() {
  if (serviceMode) {
    try { networkAccessEnabled = readServiceConfig().allowLan; }
    catch (error) { console.error("Kunde inte läsa tjänstens nätverksinställning:", error); networkAccessEnabled = false; }
    return;
  }
  const settingPath = path.join(app.getPath("userData"), "network-access.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(settingPath, "utf8"));
    networkAccessEnabled = parsed.enabled === true;
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Kunde inte läsa nätverksinställningen:", error);
    networkAccessEnabled = false;
  }
}

function saveNetworkAccessSetting(enabled) {
  if (serviceMode) writeServiceConfig({ allowLan: enabled });
  else {
    const settingPath = path.join(app.getPath("userData"), "network-access.json");
    fs.writeFileSync(settingPath, JSON.stringify({ enabled }), { mode: 0o600 });
  }
  networkAccessEnabled = enabled;
}

function loadBackupScheduleSetting() {
  if (serviceMode) {
    try {
      const config = readServiceConfig();
      const statusPath = path.join(serviceDataPath, "backup-status.json");
      let status = {};
      try { status = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch {}
      backupSchedule = {
        enabled: config.automaticBackupEnabled,
        directory: config.backupDirectory,
        lastBackupAt: typeof status.lastBackupAt === "string" ? status.lastBackupAt : null,
        lastBackupPath: typeof status.lastBackupPath === "string" ? status.lastBackupPath : null,
        lastBackupError: typeof status.lastBackupError === "string" ? status.lastBackupError : null,
      };
    } catch (error) { console.error("Kunde inte läsa tjänstens backupinställning:", error); }
    return;
  }
  const settingPath = path.join(app.getPath("userData"), "backup-schedule.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(settingPath, "utf8"));
    backupSchedule = {
      enabled: parsed.enabled === true,
      directory: typeof parsed.directory === "string" ? parsed.directory.trim() : "",
      lastBackupAt: typeof parsed.lastBackupAt === "string" ? parsed.lastBackupAt : null,
      lastBackupPath: typeof parsed.lastBackupPath === "string" ? parsed.lastBackupPath : null,
      lastBackupError: typeof parsed.lastBackupError === "string" ? parsed.lastBackupError : null,
    };
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Kunde inte läsa backupinställningen:", error);
  }
}

function saveBackupScheduleSetting() {
  if (serviceMode) {
    writeServiceConfig({
      automaticBackupEnabled: backupSchedule.enabled,
      backupDirectory: backupSchedule.directory || path.join(serviceDataPath, "backups"),
    });
    return;
  }
  const settingPath = path.join(app.getPath("userData"), "backup-schedule.json");
  fs.writeFileSync(settingPath, JSON.stringify(backupSchedule, null, 2), { mode: 0o600 });
}

function writeAutomaticBackupLog(message) {
  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(
      path.join(logDir, "automatic-backup.log"),
      `[${new Date().toISOString()}] ${message}\n`,
      "utf8"
    );
  } catch (error) {
    console.error("Kunde inte skriva backup-loggen:", error);
  }
}

function getNextAutomaticBackupDate(from = new Date()) {
  const next = new Date(from);
  next.setHours(3, 0, 0, 0);
  if (next <= from) next.setDate(next.getDate() + 1);
  return next;
}

function formatBackupDate(value) {
  if (!value) return "Aldrig";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Okänt" : date.toLocaleString("sv-SE");
}

function removeExpiredAutomaticBackups(directory, now = Date.now()) {
  const retentionMs = 60 * 24 * 60 * 60 * 1000;
  const cutoff = now - retentionMs;
  const pattern = /^pulstavla-auto-backup-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.tar\.gz$/;
  let removed = 0;

  try {
    for (const name of fs.readdirSync(directory)) {
      const match = name.match(pattern);
      if (!match) continue;

      const timestamp = new Date(match[1].replace(
        /T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
        "T$1:$2:$3.$4Z"
      )).getTime();
      if (!Number.isFinite(timestamp) || timestamp >= cutoff) continue;

      const archivePath = path.join(directory, name);
      const archiveStat = fs.lstatSync(archivePath);
      if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) continue;

      fs.unlinkSync(archivePath);
      const checksumPath = archivePath + ".sha256";
      try {
        const checksumStat = fs.lstatSync(checksumPath);
        if (checksumStat.isFile() && !checksumStat.isSymbolicLink()) {
          fs.unlinkSync(checksumPath);
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }

      removed += 1;
      writeAutomaticBackupLog("Tog bort automatisk backup äldre än 60 dagar: " + archivePath);
    }
  } catch (error) {
    writeAutomaticBackupLog("VARNING – kunde inte rensa utgångna automatiska backuper: " + (error.stack || error.message));
  }

  return removed;
}

function ensureTlsCertificates(addresses) {
  const dir = path.join(app.getPath("userData"), "certificates");
  fs.mkdirSync(dir, { recursive: true });
  const passPath = path.join(dir, ".pfx-password");
  let passphrase;
  try { passphrase = fs.readFileSync(passPath, "utf8").trim(); }
  catch (error) { if (error.code !== "ENOENT") throw error; passphrase = crypto.randomBytes(32).toString("base64url"); fs.writeFileSync(passPath, passphrase, { flag: "wx", mode: 0o600 }); }
  const pfxPath = path.join(dir, "server.pfx");
  mobileCertificatePath = path.join(dir, "pulstavla-root.cer");
  const script = app.isPackaged
    ? path.join(process.resourcesPath, "service", "create-certificates.ps1")
    : path.join(app.getAppPath(), "electron", "create-certificates.ps1");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-CertificateDir", dir, "-IpAddresses", ["127.0.0.1", ...addresses].join(","), "-Passphrase", passphrase], { windowsHide: true, stdio: "pipe" });
  return { pfxPath, passphrase };
}

function reserveLocalPort(preferredPort = null) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(preferredPort || 0, networkAccessEnabled ? "0.0.0.0" : "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function waitForServer(url, child, timeoutMs = 30000) {
  const startedAt = Date.now();
  const serverLabel = serviceMode ? "Pulstavlans Windows-tjänst" : "Pulstavlans lokala server";
  const logPath = serviceMode
    ? path.join(serviceDataPath, "logs", "service.log")
    : (serverStartupLogPath || "loggfilen kunde inte skapas");
  return new Promise((resolve, reject) => {
    const check = () => {
      if (child.exitCode !== null) {
        reject(new Error(`${serverLabel} avslutades under uppstart. Se serverloggen: ${logPath}`));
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
          reject(new Error(`${serverLabel} svarade inte inom tidsgränsen. Se serverloggen: ${logPath}`));
        } else {
          setTimeout(check, 350);
        }
      }
    };
    check();
  });
}

async function startLocalServer() {
  if (serviceMode) {
    const config = readServiceConfig();
    configuredServerPort = config.port;
    networkAccessEnabled = config.allowLan;
    serverPort = config.port;
    serverOrigin = `https://127.0.0.1:${serverPort}`;
    appDataPath = serviceDataPath;
    mobileCertificatePath = path.join(serviceDataPath, "certificates", "pulstavla-root.cer");
    let state = getServiceState();
    if (state === "NOT_INSTALLED") throw new Error("Pulstavlan-tjänsten är inte installerad.");
    if (state === "STOPPED") {
      runElevatedServiceCommand("start");
      await waitForServiceState("RUNNING");
    } else if (state === "STOP_PENDING") {
      await waitForServiceState("STOPPED");
      runElevatedServiceCommand("start");
      await waitForServiceState("RUNNING");
    } else if (state !== "RUNNING") {
      await waitForServiceState("RUNNING");
    }
    await waitForServer(`${serverOrigin}/health`, { exitCode: null }, 45000);

    // Tjänstevärden skapar lösenordsfilen vid första uppstarten.
    // Läs den här så att kontrollpanelen kan visa samma engångsdialog som desktopläget.
    const initialPasswordPath = path.join(serviceDataPath, "initial-admin-password.txt");
    const initialPasswordShownPath = path.join(serviceDataPath, ".import-staging", ".initial-admin-password-shown");
    let firstRun = false;
    let initialPassword = null;
    // Kontrollpanelen körs som den inloggade användaren, inte som LocalSystem.
    // Läs därför inte users.db här: databasen är avsiktligt skyddad för tjänsten.
    // Den separata instruktionfilen får en uttrycklig läsregel i installationsskriptet.
    if (!fs.existsSync(initialPasswordShownPath)) {
      try {
        const instructions = fs.readFileSync(initialPasswordPath, "utf8");
        const match = instructions.match(/^Lösenord:\s*(.+)$/m);
        if (match && match[1].trim().length >= 12) {
          initialPassword = match[1].trim();
          firstRun = true;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }

    return { origin: serverOrigin, firstRun, initialPassword };
  }
  const appPath = app.getAppPath();
  const dataPath = path.join(app.getPath("userData"), "data");
  appDataPath = dataPath;
  const dbPath = path.join(dataPath, "db");
  fs.mkdirSync(dbPath, { recursive: true });

  const firstRun = !hasExistingUsers(path.join(dbPath, "users.db"));
  const jwtSecret = loadOrCreateSecret(dataPath);
  const initialPassword = firstRun ? createInitialPassword() : null;
  const port = await reserveLocalPort(configuredServerPort);
  const lanAddresses = networkAccessEnabled ? getLanAddresses() : [];
  const certificates = ensureTlsCertificates(lanAddresses);
  const origin = `https://127.0.0.1:${port}`;
  serverOrigin = origin;
  serverPort = port;
  const allowedOrigins = [origin, ...lanAddresses.map((address) => `https://${address}:${port}`)];

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    PULSTAVLA_DATA_DIR: dataPath,
    JWT_SECRET: jwtSecret,
    PORT: String(port),
    HOST: networkAccessEnabled ? "0.0.0.0" : "127.0.0.1",
    CORS_ORIGINS: allowedOrigins.join(","),
    TLS_PFX_PATH: certificates.pfxPath,
    TLS_PFX_PASSPHRASE: certificates.passphrase,
  };

  if (firstRun) {
    env.INITIAL_ADMIN_USERNAME = "admin";
    env.INITIAL_ADMIN_PASSWORD = initialPassword;
    env.INITIAL_ADMIN_NAME = "Administratör";
  }

  const serverPath = path.join(appPath, "server.js");
  const logDir = path.join(app.getPath("userData"), "logs");
  fs.mkdirSync(logDir, { recursive: true });
  serverStartupLogPath = path.join(logDir, "server-startup.log");
  writeServerStartupLog("--- Startar lokal server ---");
  writeServerStartupLog(`App-sökväg: ${appPath}`);
  writeServerStartupLog(`Serverfil: ${serverPath}`);
  writeServerStartupLog(`Serverfil finns: ${fs.existsSync(serverPath)}`);
  writeServerStartupLog(`Arbetskatalog: ${app.getPath("userData")}`);
  writeServerStartupLog(`Körbar fil: ${process.execPath}`);
  writeServerStartupLog(`Paketerad app: ${app.isPackaged}`);
  writeServerStartupLog(`Electron-version: ${process.versions.electron || "saknas"}`);
  writeServerStartupLog(`Node-version: ${process.versions.node || "saknas"}`);
  writeServerStartupLog(`Port: ${port}`);
  serverStopRequested = false;
  serverProcess = spawn(process.execPath, [serverPath], {
    cwd: app.getPath("userData"),
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  serverProcess.stdout.on("data", (chunk) => {
    writeServerStartupLog(`[stdout] ${chunk.toString().trimEnd()}`);
  });
  serverProcess.stderr.on("data", (chunk) => {
    writeServerStartupLog(`[stderr] ${chunk.toString().trimEnd()}`);
  });

  serverProcess.once("error", (error) => {
    writeServerStartupLog(`Processfel: ${error.stack || error.message}`);
    dialog.showErrorBox(
      "Pulstavlan kunde inte starta",
      `${error.message}\n\nServerlogg: ${serverStartupLogPath}`
    );
    app.quit();
  });

  serverProcess.once("exit", (code, signal) => {
    const expectedStop = serverStopRequested;
    writeServerStartupLog(`Serverprocess avslutades. Kod: ${code}; signal: ${signal || "ingen"}; förväntat stopp: ${expectedStop}`);
    if (!shutdownRequested && !expectedStop && code !== 0) {
      dialog.showErrorBox(
        "Pulstavlans server stängdes",
        `Den lokala servern avslutades oväntat (kod ${code}).\n\nServerlogg: ${serverStartupLogPath}`
      );
      app.quit();
    }
    if (expectedStop) serverStopRequested = false;
  });

  await waitForServer(`${origin}/health`, serverProcess);
  return { origin, firstRun, initialPassword };
}


function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

async function inspectBackupArchive(archivePath) {
  const stat = fs.statSync(archivePath);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 2 * 1024 * 1024 * 1024) {
    throw new Error("Backupfilen är tom eller större än tillåtna 2 GB.");
  }

  const checksumPath = `${archivePath}.sha256`;
  if (fs.existsSync(checksumPath)) {
    const checksumText = fs.readFileSync(checksumPath, "utf8");
    const expected = checksumText.trim().split(/\s+/)[0]?.toLowerCase();
    if (!expected) throw new Error("Kontrollfilen .sha256 har fel format.");
    const actual = sha256File(archivePath);
    if (actual !== expected) throw new Error("Backupens SHA-256-kontroll misslyckades. Filen kan vara skadad.");
  }

  const allowedDirectories = DATA_DIRECTORIES;
  const seenDatabaseFiles = new Set();
  const seenPaths = new Set();
  let totalSize = 0;
  let seenDbDirectory = false;

  await tar.t({
    file: archivePath,
    strict: true,
    onentry(entry) {
      const entryPath = String(entry.path || "").replace(/\/+$/, "");
      const parts = entryPath.split("/");
      if (!entryPath || entryPath.includes("\\") || entryPath.startsWith("/") || /^[a-zA-Z]:/.test(entryPath) ||
          parts.some((part) => !part || part === "." || part === "..")) {
        throw new Error(`Ogiltig sökväg i backupen: ${entryPath}`);
      }

      const root = parts[0];
      if (!allowedDirectories.includes(root)) {
        throw new Error(`Backupen innehåller en otillåten sökväg: ${entryPath}`);
      }

      const isDirectory = entry.type === "Directory";
      if (!isDirectory && entry.type !== "File" && entry.type !== "OldFile") {
        throw new Error(`Otillåten filtyp i backupen: ${entryPath}`);
      }

      if (root === "db") {
        if (parts.length === 1) {
          if (!isDirectory) throw new Error("Ogiltig katalogpost i backupen.");
          seenDbDirectory = true;
        } else {
          if (parts.length !== 2 || isDirectory || !ALLOWED_DATABASE_FILES.includes(parts[1])) {
            throw new Error(`Otillåten databasfil i backupen: ${entryPath}`);
          }
          if (seenDatabaseFiles.has(parts[1])) {
            throw new Error(`Databasfilen förekommer flera gånger: ${parts[1]}`);
          }
          seenDatabaseFiles.add(parts[1]);
        }
      }

      if (seenPaths.has(entryPath)) throw new Error(`Sökvägen förekommer flera gånger i backupen: ${entryPath}`);
      seenPaths.add(entryPath);
      if (!isDirectory) {
        totalSize += Number(entry.size || 0);
        if (totalSize > 2 * 1024 * 1024 * 1024) {
          throw new Error("Backupens uppackade innehåll är större än 2 GB.");
        }
      }
    },
  });

  const missing = DATABASE_FILES.filter((name) => !seenDatabaseFiles.has(name));
  if (!seenDbDirectory || missing.length) {
    throw new Error(`Backupen saknar obligatoriska databasfiler: ${missing.join(", ") || "db/"}`);
  }
}
function validateDatabaseFiles(dbPath) {
  for (const name of ALLOWED_DATABASE_FILES) {
    const filePath = path.join(dbPath, name);
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch (error) {
      if (error.code === "ENOENT" && OPTIONAL_DATABASE_FILES.includes(name)) continue;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Databasfilen är inte en vanlig fil: ${name}`);
    }
    if (stat.size > 200 * 1024 * 1024) {
      throw new Error(`Databasfilen är större än tillåtna 200 MB: ${name}`);
    }
    const content = fs.readFileSync(filePath, "utf8");
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        throw new Error(`Databasfilen ${name} innehåller ogiltig data på rad ${index + 1}.`);
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        throw new Error(`Databasfilen ${name} innehåller en ogiltig post på rad ${index + 1}.`);
      }
    }
  }
}

async function stopLocalServer() {
  if (serviceMode) {
    let state = getServiceState();
    if (state === "NOT_INSTALLED") throw new Error("Pulstavlan-tjänsten är inte installerad.");
    if (state === "START_PENDING") {
      await waitForServiceState("RUNNING", 45000);
      state = "RUNNING";
    }
    if (state === "RUNNING") {
      runElevatedServiceCommand("stop");
      await waitForServiceState("STOPPED", 45000);
    } else if (state === "STOP_PENDING" || state === "PENDING") {
      await waitForServiceState("STOPPED", 45000);
    }
    return;
  }
  const child = serverProcess;
  if (!child || child.exitCode !== null) {
    serverProcess = null;
    return;
  }
  serverStopRequested = true;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error("Den lokala servern stängdes inte i tid. Databaserna har inte ändrats."));
    }, 15000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    try {
      child.kill();
    } catch (error) {
      clearTimeout(timeout);
      reject(error);
    }
  });
  serverStopRequested = false;
  serverProcess = null;
}

async function createVerifiedDataBackup(backupDir, stamp) {
  // I tjänsteläge ska säkerhetskopian alltid utgå från den gemensamma
  // datakatalogen, inte från kontrollpanelens eventuella lokala datakatalog.
  const dataRoot = serviceMode ? serviceDataPath : appDataPath;
  if (!dataRoot) throw new Error("Pulstavlans datakatalog kunde inte fastställas.");

  const directories = DATA_DIRECTORIES.filter((name) =>
    fs.existsSync(path.join(dataRoot, name)) &&
    fs.statSync(path.join(dataRoot, name)).isDirectory()
  );
  if (!directories.includes("db")) {
    throw new Error(
      `Kan inte skapa säkerhetskopia: databasmappen saknas i "${dataRoot}".`
    );
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const archivePath = path.join(backupDir, `pulstavla-before-import-${stamp}.tar.gz`);
  await tar.c({ gzip: true, file: archivePath, cwd: dataRoot }, directories);
  await tar.t({ file: archivePath, strict: true });
  const checksum = sha256File(archivePath);
  fs.writeFileSync(`${archivePath}.sha256`, `${checksum}  ${path.basename(archivePath)}\n`, { flag: "wx" });
  return archivePath;
}
async function exportDatabaseBackup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const defaultName = `pulstavla-backup-${stamp}.tar.gz`;
  const selected = await dialog.showSaveDialog(mainWindow, {
    title: "Spara Pulstavla-backup",
    defaultPath: path.join(app.getPath("documents"), defaultName),
    buttonLabel: "Skapa backup",
    filters: [{ name: "Pulstavla backup", extensions: ["tar.gz"] }],
  });
  if (selected.canceled || !selected.filePath) return;

  let archivePath = selected.filePath;
  if (!archivePath.toLowerCase().endsWith(".tar.gz")) archivePath += ".tar.gz";
  const checksumPath = `${archivePath}.sha256`;
  let serverStopped = false;

  try {
    await stopLocalServer();
    serverStopped = true;

    validateDatabaseFiles(path.join(appDataPath, "db"));
    const directories = DATA_DIRECTORIES
      .filter((name) => fs.existsSync(path.join(appDataPath, name)));
    if (!directories.includes("db")) {
      throw new Error("Databasmappen saknas. Ingen backup har skapats.");
    }

    await tar.c({ gzip: true, file: archivePath, cwd: appDataPath }, directories);
    await tar.t({ file: archivePath, strict: true });

    const checksum = sha256File(archivePath);
    fs.writeFileSync(
      checksumPath,
      `${checksum}  ${path.basename(archivePath)}\n`
    );
  } finally {
    if (serverStopped) {
      const { origin } = await startLocalServer();
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(origin);
      }
    }
  }

  await dialog.showMessageBox(mainWindow, {
    type: "info",
    title: "Backup klar",
    message: "Pulstavlans backup har skapats och verifierats.",
    detail: `Backupfil: ${archivePath}\nKontrollsumma: ${checksumPath}`,
    buttons: ["OK"],
    noLink: true,
  });
}

async function performAutomaticBackup() {
  if (automaticBackupRunning) return;
  automaticBackupRunning = true;
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const backupDirectory = backupSchedule.directory;
  let serverStopped = false;
  let archivePath = null;

  try {
    if (!backupDirectory) throw new Error("Ingen backupmapp har valts.");
    const resolvedBackupDirectory = path.resolve(backupDirectory);
    const insideDataDirectory = DATA_DIRECTORIES.some((name) => {
      const dataDirectory = path.resolve(appDataPath, name);
      const relative = path.relative(dataDirectory, resolvedBackupDirectory);
      return relative === "" || (
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      );
    });
    if (insideDataDirectory) {
      throw new Error("Välj en backupmapp utanför Pulstavlans mappar db, docs, uploads och quality-records.");
    }
    writeAutomaticBackupLog(`Startar schemalagd backup till: ${backupDirectory}`);

    await stopLocalServer();
    serverStopped = true;

    const dbPath = path.join(appDataPath, "db");
    validateDatabaseFiles(dbPath);
    const directories = DATA_DIRECTORIES.filter((name) =>
      fs.existsSync(path.join(appDataPath, name))
    );
    if (!directories.includes("db")) {
      throw new Error("Databasmappen saknas. Ingen backup har skapats.");
    }

    // Skapa målmappen först när backupen körs. En frånkopplad nätverksenhet
    // ger därmed ett tydligt fel utan att påverka befintliga backupfiler.
    fs.mkdirSync(backupDirectory, { recursive: true });
    archivePath = path.join(backupDirectory, `pulstavla-auto-backup-${stamp}.tar.gz`);
    await tar.c({ gzip: true, file: archivePath, cwd: appDataPath }, directories);
    await tar.t({ file: archivePath, strict: true });

    const checksumPath = `${archivePath}.sha256`;
    const checksum = sha256File(archivePath);
    fs.writeFileSync(checksumPath, `${checksum}  ${path.basename(archivePath)}\n`);

    backupSchedule.lastBackupAt = new Date().toISOString();
    backupSchedule.lastBackupPath = archivePath;
    backupSchedule.lastBackupError = null;
    saveBackupScheduleSetting();
    const removedBackups = removeExpiredAutomaticBackups(backupDirectory);
    writeAutomaticBackupLog(`Backup klar och verifierad: ${archivePath}. Rensade ${removedBackups} automatiska backup(er) äldre än 60 dagar.`);
  } catch (error) {
    if (archivePath) {
      try { fs.rmSync(archivePath, { force: true }); } catch {}
      try { fs.rmSync(`${archivePath}.sha256`, { force: true }); } catch {}
    }
    backupSchedule.lastBackupError = error.message;
    saveBackupScheduleSetting();
    writeAutomaticBackupLog(`BACKUPFEL: ${error.stack || error.message}`);
    throw error;
  } finally {
    try {
      if (serverStopped) {
        const { origin } = await startLocalServer();
        if (mainWindow && !mainWindow.isDestroyed()) {
          await mainWindow.loadURL(origin);
        }
        writeAutomaticBackupLog("Pulstavlans lokala server har startats igen.");
      }
    } catch (restartError) {
      writeAutomaticBackupLog(`ALLVARLIGT FEL – servern kunde inte startas igen: ${restartError.stack || restartError.message}`);
      dialog.showErrorBox(
        "Pulstavlan kunde inte starta igen efter backup",
        `${restartError.message}\n\nServerlogg: ${serverStartupLogPath || "saknas"}`
      );
      app.quit();
    } finally {
      automaticBackupRunning = false;
    }
  }
}

function scheduleNextAutomaticBackup() {
  if (serviceMode) return;
  if (backupScheduleTimer) {
    clearTimeout(backupScheduleTimer);
    backupScheduleTimer = null;
  }
  if (!backupSchedule.enabled || !backupSchedule.directory || shutdownRequested) return;

  const nextRun = getNextAutomaticBackupDate();
  const delay = Math.max(1000, nextRun.getTime() - Date.now());
  backupScheduleTimer = setTimeout(async () => {
    backupScheduleTimer = null;
    try {
      await performAutomaticBackup();
    } catch {
      // Felet sparas i status och logg. Nästa försök sker nästa dag kl. 03.00.
    } finally {
      scheduleNextAutomaticBackup();
    }
  }, delay);
}

async function setAutomaticBackupEnabled(enabled) {
  if (enabled && !backupSchedule.directory) {
    const selected = await dialog.showOpenDialog(mainWindow, {
      title: "Välj mapp för automatiska säkerhetskopior",
      properties: ["openDirectory", "createDirectory"],
    });
    if (selected.canceled || !selected.filePaths.length) {
      backupSchedule.enabled = false;
      installApplicationMenu();
      return;
    }
    backupSchedule.directory = selected.filePaths[0];
  }

  backupSchedule.enabled = enabled;
  backupSchedule.lastBackupError = null;
  saveBackupScheduleSetting();
  scheduleNextAutomaticBackup();
  installApplicationMenu();

  await dialog.showMessageBox(mainWindow, {
    type: "info",
    title: enabled ? "Automatisk backup aktiverad" : "Automatisk backup inaktiverad",
    message: enabled
      ? "Pulstavlan skapar nu en backup varje dag kl. 03.00."
      : "Schemalagd backup är avstängd.",
    detail: enabled
      ? `Backupmapp: ${backupSchedule.directory}\nNästa backup: ${formatBackupDate(getNextAutomaticBackupDate())}\n\nMappen måste vara tillgänglig när backupen körs.${serviceMode ? " Backupen körs som LocalSystem; använd inte en nätverksenhet som bara är ansluten i ditt användarkonto." : ""}`
      : "Befintliga backupfiler påverkas inte.",
    buttons: ["OK"],
    noLink: true,
  });
}

async function chooseAutomaticBackupDirectory() {
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: "Välj mapp för automatiska säkerhetskopior",
    properties: ["openDirectory", "createDirectory"],
  });
  if (selected.canceled || !selected.filePaths.length) return;

  backupSchedule.directory = selected.filePaths[0];
  saveBackupScheduleSetting();
  scheduleNextAutomaticBackup();
  installApplicationMenu();
  await dialog.showMessageBox(mainWindow, {
    type: "info",
    title: "Backupmapp sparad",
    message: "Mappen för automatiska säkerhetskopior har uppdaterats.",
    detail: backupSchedule.directory,
    buttons: ["OK"],
    noLink: true,
  });
}

async function showAutomaticBackupStatus() {
  const nextRun = backupSchedule.enabled && backupSchedule.directory
    ? formatBackupDate(getNextAutomaticBackupDate())
    : "Inte schemalagd";
  const detail = [
    `Status: ${backupSchedule.enabled ? "Aktiverad" : "Inaktiverad"}`,
    `Tidpunkt: Varje dag kl. 03.00 (Windows lokal tid)`,
    "Lagringstid: 60 dagar (äldre automatiska backuper rensas efter en lyckad backup)",
    `Backupmapp: ${backupSchedule.directory || "Inte vald"}`,
    `Nästa backup: ${nextRun}`,
    `Senaste lyckade backup: ${formatBackupDate(backupSchedule.lastBackupAt)}`,
    `Senaste backupfil: ${backupSchedule.lastBackupPath || "Ingen"}`,
    `Senaste fel: ${backupSchedule.lastBackupError || "Inget"}`,
    `Logg: ${path.join(app.getPath("userData"), "logs", "automatic-backup.log")}`,
  ].join("\n");
  await dialog.showMessageBox(mainWindow, {
    type: backupSchedule.lastBackupError ? "warning" : "info",
    title: "Status för automatisk backup",
    message: backupSchedule.enabled ? "Daglig backup är aktiverad." : "Daglig backup är inaktiverad.",
    detail,
    buttons: ["OK"],
    noLink: true,
  });
}

async function importDatabaseBackup() {
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: "Välj Pulstavla-backup",
    properties: ["openFile"],
    filters: [{ name: "Pulstavla backup", extensions: ["gz", "tgz"] }],
  });
  if (selected.canceled || !selected.filePaths.length) return;

  const archivePath = selected.filePaths[0];
  if (!archivePath.toLowerCase().endsWith(".tar.gz") && !archivePath.toLowerCase().endsWith(".tgz")) {
    throw new Error("Välj en backupfil med ändelsen .tar.gz eller .tgz.");
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stageRoot = serviceMode ? path.join(appDataPath, ".import-staging") : appDataPath;
  const stagePath = path.join(stageRoot, `.import-stage-${stamp}`);
  const stageDirectories = DATA_DIRECTORIES;
  const livePaths = Object.fromEntries(stageDirectories.map((name) => [name, path.join(appDataPath, name)]));
  // I tjänsteläge körs kontrollpanelen som den inloggade standardanvändaren,
  // som avsiktligt saknar skrivbehörighet till den skyddade backups-mappen.
  // Importens återställningskopior läggs därför i .import-staging, som har
  // begränsad Modify-behörighet för lokala användare.
  const backupDir = serviceMode
    ? path.join(stageRoot, `.import-recovery-${stamp}`)
    : path.join(appDataPath, "backups");
  const previousDir = path.join(backupDir, `data-before-import-${stamp}`);
  const failedDir = path.join(backupDir, `data-import-failed-${stamp}`);
  const previousMoved = [];
  let serverStopped = false;

  try {
    const inspectedArchiveHash = sha256File(archivePath);
    await inspectBackupArchive(archivePath);
    fs.mkdirSync(stagePath, { recursive: true });
    await tar.x({
      file: archivePath,
      cwd: stagePath,
      strict: true,
      filter(entryPath, entry) {
        const normalized = String(entryPath).replace(/\/+$/, "");
        const parts = normalized.split("/");
        if (!stageDirectories.includes(parts[0]) || parts.some((part) => !part || part === "." || part === "..")) return false;
        return entry?.type === "Directory" || entry?.type === "File" || entry?.type === "OldFile";
      },
    });
    if (sha256File(archivePath) !== inspectedArchiveHash) {
      throw new Error("Backupfilen ändrades under importkontrollen. Ingen data har ersatts.");
    }
    validateDatabaseFiles(path.join(stagePath, "db"));

    const includedDirectories = stageDirectories.filter((name) => fs.existsSync(path.join(stagePath, name)));
    const confirm = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: "Ersätt Windows-data?",
      message: "Databaser, dokument och uppladdade filer som finns i backupen kommer att ersätta motsvarande Windows-mappar.",
      detail: `Importen omfattar: ${includedDirectories.join(", ")}. Mappar som saknas i backupen lämnas orörda. En separat säkerhetskopia av befintliga mappar skapas automatiskt före bytet. Befintligt innehåll i mappar som importeras ersätts.`,
      buttons: ["Avbryt", "Säkerhetskopiera och importera"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (confirm.response !== 1) return;

    await stopLocalServer();
    serverStopped = true;

    const savedArchive = await createVerifiedDataBackup(backupDir, stamp);
    fs.mkdirSync(previousDir, { recursive: true });

    try {
      // Flytta undan befintliga mappar som faktiskt finns med i arkivet.
      for (const name of includedDirectories) {
        if (fs.existsSync(livePaths[name])) {
          fs.renameSync(livePaths[name], path.join(previousDir, name));
          previousMoved.push(name);
        }
      }

      // Lägg in de validerade mapparna från den temporära uppackningen.
      for (const name of includedDirectories) {
        fs.renameSync(path.join(stagePath, name), livePaths[name]);
      }

      const { origin } = await startLocalServer();
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(origin);
      } else {
        createWindow(origin);
      }
      serverStopped = false;
      await dialog.showMessageBox(mainWindow, {
        type: "info",
        title: "Backupimport klar",
        message: "Backupen har importerats och Pulstavlan har startats om.",
        detail: `Säkerhetskopia av tidigare Windows-data:\n${savedArchive}\n\nImporterade mappar: ${includedDirectories.join(", ")}\nBackupfil: ${path.basename(archivePath)}`,
        buttons: ["OK"],
        noLink: true,
      });
    } catch (importError) {
      await stopLocalServer();
      fs.mkdirSync(failedDir, { recursive: true });

      // Flytta undan importerade mappar och återställ föregående version.
      for (const name of includedDirectories) {
        if (fs.existsSync(livePaths[name])) {
          fs.renameSync(livePaths[name], path.join(failedDir, name));
        }
      }
      for (const name of previousMoved) {
        const savedPath = path.join(previousDir, name);
        if (fs.existsSync(savedPath)) {
          fs.renameSync(savedPath, livePaths[name]);
        }
      }

      const { origin: restoredOrigin } = await startLocalServer();
      if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(restoredOrigin);
      serverStopped = false;
      throw new Error(`Importen misslyckades. Tidigare Windows-data har återställts. Orsak: ${importError.message}`);
    }
  } finally {
    if (serverStopped) {
      try { await startLocalServer(); } catch (error) {
        dialog.showErrorBox("Pulstavlan kunde inte starta igen", error.message);
      }
    }
    try { fs.rmSync(stagePath, { recursive: true, force: true }); } catch {}
  }
}
async function setServerPort(port) {
  const previous = configuredServerPort;
  try {
    if (serviceMode) {
      // Tjänstens stop-kommando måste använda den gamla porten tills servern har stängts.
      await stopLocalServer();
      saveServerPortSetting(port);
    } else {
      saveServerPortSetting(port);
      await stopLocalServer();
    }
    if (serviceMode && networkAccessEnabled) configureServiceFirewall(true, port || 3000);
    const result = await startLocalServer();
    if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(result.origin);
    const addresses = networkAccessEnabled ? getLanAddresses() : [];
    const detail = addresses.length ? ('Port ' + serverPort + ' används nu.\n\nAdress för andra enheter:\n' + addresses.map((address) => 'https://' + address + ':' + serverPort).join('\n')) : ('Pulstavlan använder nu port ' + serverPort + '.');
    await dialog.showMessageBox(mainWindow, { type: 'info', title: 'Serverport ändrad', message: 'Pulstavlan använder port ' + serverPort + '.', detail, buttons: ['OK'], noLink: true });
  } catch (error) {
    try {
      await stopLocalServer();
      saveServerPortSetting(previous);
      if (serviceMode && networkAccessEnabled) configureServiceFirewall(true, previous || 3000);
      const restored = await startLocalServer();
      if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(restored.origin);
    } catch (restoreError) {
      dialog.showErrorBox('Kunde inte återställa Pulstavlan', restoreError.message);
      app.quit();
      return;
    }
    const message = error.code === 'EADDRINUSE' ? ('Port ' + port + ' används redan av ett annat program. Välj en annan port.') : error.message;
    dialog.showErrorBox('Kunde inte ändra serverport', message);
  }
}

function showServerPortDialog() {
  return new Promise((resolve) => {
    const dialogWindow = new BrowserWindow({
      parent: mainWindow, modal: true, width: 430, height: 270, resizable: false,
      minimizable: false, maximizable: false, autoHideMenuBar: true, title: 'Välj serverport',
      webPreferences: {
        preload: path.join(app.getAppPath(), 'electron', 'port-dialog-preload.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); if (!dialogWindow.isDestroyed()) dialogWindow.close(); };
    const submit = (event, value) => {
      if (event.sender !== dialogWindow.webContents) return;
      if (value === null) { finish(null); return; }
      if (value === "auto") { finish(0); return; }
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) { dialogWindow.webContents.send('pulstavla-port-dialog-error', 'Ange ett heltal mellan 1024 och 65535.'); return; }
      finish(port);
    };
    const cancel = (event) => { if (event.sender === dialogWindow.webContents) finish(null); };
    const { ipcMain } = require('electron');
    ipcMain.on('pulstavla-port-dialog-submit', submit);
    ipcMain.on('pulstavla-port-dialog-cancel', cancel);
    dialogWindow.on('closed', () => { ipcMain.removeListener('pulstavla-port-dialog-submit', submit); ipcMain.removeListener('pulstavla-port-dialog-cancel', cancel); finish(null); });
    const current = configuredServerPort || 'Automatiskt (ledig port)';
    const html = '<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Välj serverport</title><style>body{font:14px Segoe UI,Arial,sans-serif;padding:22px;color:#222}label{display:block;font-weight:600;margin:12px 0 6px}input{box-sizing:border-box;width:100%;padding:10px;font-size:16px}p{color:#555;line-height:1.4}.actions{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}button{padding:9px 16px;cursor:pointer}#error{color:#b42318;min-height:18px}</style></head><body><h2>Serverport</h2><p>Nuvarande inställning: ' + current + '. Ange ett portnummer mellan 1024 och 65535. Lämna fältet tomt för automatisk port.</p><label for="port">Portnummer</label><input id="port" type="number" min="1024" max="65535" placeholder="Automatiskt" value="' + (configuredServerPort || '') + '"><div id="error" role="alert"></div><div class="actions"><button id="cancel" type="button">Avbryt</button><button id="save" type="button">Spara</button></div><script>const port=document.getElementById("port");document.getElementById("save").onclick=()=>{const value=port.value.trim();if(!value){window.portDialog.submit("auto");return;}const number=Number(value);if(!Number.isInteger(number)||number<1024||number>65535){document.getElementById("error").textContent="Ange ett heltal mellan 1024 och 65535.";return;}window.portDialog.submit(number)};document.getElementById("cancel").onclick=()=>window.portDialog.cancel();window.portDialog.onError(message=>document.getElementById("error").textContent=message);window.addEventListener("keydown",e=>{if(e.key==="Enter")document.getElementById("save").click();if(e.key==="Escape")window.portDialog.cancel()});</script></body></html>';
    dialogWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  });
}

async function chooseServerPort() {
  const selected = await showServerPortDialog();
  if (selected === null) return;
  await setServerPort(selected === 0 ? null : selected);
}

async function setNetworkAccessEnabled(enabled) {
  const previous = networkAccessEnabled;
  try {
    saveNetworkAccessSetting(enabled);
    await stopLocalServer();
    if (serviceMode) configureServiceFirewall(enabled, configuredServerPort || 3000);
    const { origin } = await startLocalServer();
    if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(origin);
    const addresses = getLanAddresses();
    const details = enabled
      ? (addresses.length
        ? `Andra enheter på nätverket kan använda:\n${addresses.map((address) => `https://${address}:${serverPort}`).join("\n")}\n\nInstallera först rotcertifikatet via Hjälp → Visa certifikat för mobil. ${serviceMode ? "En brandväggsregel för privata nätverk har skapats automatiskt." : "Om Windows-brandväggen frågar, tillåt åtkomst på privata nätverk."}`
        : "Ingen aktiv IPv4-adress hittades. Kontrollera att datorn är ansluten till nätverket.")
      : "Pulstavlan är nu endast tillgänglig från den här datorn.";
    await dialog.showMessageBox(mainWindow, {
      type: "info",
      title: "Nätverksinställning ändrad",
      message: enabled ? "Åtkomst från lokalt nätverk är aktiverad." : "Åtkomst från lokalt nätverk är avstängd.",
      detail: details,
      buttons: ["OK"],
      noLink: true,
    });
  } catch (error) {
    try {
      await stopLocalServer();
      saveNetworkAccessSetting(previous);
      if (serviceMode) configureServiceFirewall(previous, configuredServerPort || 3000);
      const { origin } = await startLocalServer();
      if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(origin);
    } catch (restoreError) {
      dialog.showErrorBox("Kunde inte återställa Pulstavlan", restoreError.message);
      app.quit();
    }
    dialog.showErrorBox("Kunde inte ändra nätverksinställningen", error.message);
  }
}

function getPreferredAccessOrigin() {
  if (networkAccessEnabled && serverPort) {
    const address = getLanAddresses()[0];
    if (address) return `https://${address}:${serverPort}`;
  }
  return serverOrigin;
}

function installApplicationMenu() {
  const template = [
    ...(serviceMode ? [{
      label: "Pulstavlan Server",
      submenu: [
        {
          label: "Visa tjänstestatus",
          click: () => dialog.showMessageBox(mainWindow, {
            type: "info",
            title: "Pulstavlan Server",
            message: "Tjänstestatus: " + getServiceState(),
            detail: "Tjänsten körs oberoende av att kontrollpanelen är öppen.",
            buttons: ["OK"],
            noLink: true,
          }),
        },
        {
          label: "Starta server",
          click: async () => {
            try {
              const { origin } = await startLocalServer();
              if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(origin);
            } catch (error) {
              dialog.showErrorBox("Kunde inte starta Pulstavlan Server", error.message);
            }
          },
        },
        {
          label: "Stoppa server",
          click: async () => {
            try {
              await stopLocalServer();
              await dialog.showMessageBox(mainWindow, {
                type: "info",
                title: "Pulstavlan Server stoppad",
                message: "Servern är stoppad. Kontrollpanelen är fortfarande öppen.",
                buttons: ["OK"],
                noLink: true,
              });
            } catch (error) {
              dialog.showErrorBox("Kunde inte stoppa Pulstavlan Server", error.message);
            }
          },
        },
        { type: "separator" },
        {
          label: "Öppna Windows Tjänster",
          click: () => spawn("mmc.exe", ["services.msc"], { detached: true, stdio: "ignore", windowsHide: true }).unref(),
        },
      ],
    }] : []),
    {
      label: "Arkiv",
      submenu: [
        {
          label: "Skapa backup…",
          click: () => exportDatabaseBackup().catch((error) => {
            dialog.showErrorBox("Backupen misslyckades", error.message);
          }),
        },
        {
          label: "Automatisk backup kl. 03.00",
          type: "checkbox",
          checked: backupSchedule.enabled,
          click: (item) => setAutomaticBackupEnabled(item.checked).catch((error) => {
            dialog.showErrorBox("Kunde inte ändra backupschemat", error.message);
          }),
        },
        {
          label: "Välj backupmapp…",
          click: () => chooseAutomaticBackupDirectory().catch((error) => {
            dialog.showErrorBox("Kunde inte välja backupmapp", error.message);
          }),
        },
        {
          label: "Visa backupstatus",
          click: () => showAutomaticBackupStatus().catch((error) => {
            dialog.showErrorBox("Kunde inte visa backupstatus", error.message);
          }),
        },
        { type: "separator" },
        {
          label: "Importera backup…",
          click: () => importDatabaseBackup().catch((error) => {
            dialog.showErrorBox("Backupimporten misslyckades", error.message);
          }),
        },
        { type: "separator" },
        { role: "quit", label: "Avsluta" },
      ],
    },
    {
      label: "Inställningar",
      submenu: [
        {
          label: "Välj serverport…",
          click: () => chooseServerPort().catch((error) => dialog.showErrorBox("Kunde inte välja serverport", error.message)),
        },
        { type: "separator" },
        {
          label: "Tillåt åtkomst från lokalt nätverk",
          type: "checkbox",
          checked: networkAccessEnabled,
          click: (item) => setNetworkAccessEnabled(item.checked),
        },
      ],
    },
    {
      label: "Hjälp",
      submenu: [
        {
          label: "Visa certifikat för mobil",
          click: async () => {
            if (!mobileCertificatePath || !fs.existsSync(mobileCertificatePath)) {
              dialog.showErrorBox("Certifikatet saknas", "Starta om Pulstavlan och försök igen.");
              return;
            }
            shell.showItemInFolder(mobileCertificatePath);
            await dialog.showMessageBox(mainWindow, {
              type: "info",
              title: "Installera Pulstavlans certifikat",
              message: "Överför filen pulstavla-root.cer till mobilen och installera den.",
              detail: "På iPhone: öppna certifikatfilen och följ installationsanvisningen under Inställningar → Allmänt → VPN och enhetshantering. Gå sedan till Inställningar → Allmänt → Om → Inställningar för certifikattillit och aktivera full tillit för Pulstavlans rotcertifikat.",
              buttons: ["OK"],
              noLink: true,
            });
          },
        },
        {
          label: "Öppna webbgränssnitt",
          click: () => {
            const accessOrigin = getPreferredAccessOrigin();
            if (accessOrigin) shell.openExternal(accessOrigin).catch((error) => {
              dialog.showErrorBox("Kunde inte öppna Pulstavlan", error.message);
            });
          },
        },
        {
          label: "Kopiera adress till webbgränssnitt",
          click: () => {
            const accessOrigin = getPreferredAccessOrigin();
            if (accessOrigin) clipboard.writeText(accessOrigin);
          },
        },
        { type: "separator" },
        {
          label: "Öppna Låna mätverktyg",
          click: () => {
            if (serverOrigin) {
              const loanUrl = new URL("/låna", getPreferredAccessOrigin()).toString();
              shell.openExternal(loanUrl).catch((error) => {
                dialog.showErrorBox("Kunde inte öppna Låna mätverktyg", error.message);
              });
            }
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function showControlPanel() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (serverOrigin) createWindow(serverOrigin);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function buildTrayMenu() {
  let state = "UNKNOWN";
  try { state = getServiceState(); } catch {}
  const running = state === "RUNNING";
  const refreshMenu = () => {
    if (trayIcon && !trayIcon.isDestroyed()) trayIcon.setContextMenu(buildTrayMenu());
  };
  return Menu.buildFromTemplate([
    { label: "Pulstavlan", enabled: false },
    { label: "Tjänstestatus: " + ({
      RUNNING: "Körs",
      STOPPED: "Stoppad",
      START_PENDING: "Startar",
      STOP_PENDING: "Stoppar",
      NOT_INSTALLED: "Inte installerad",
    }[state] || "Okänd"), enabled: false },
    { type: "separator" },
    { label: "Öppna kontrollpanelen", click: showControlPanel },
    { label: "Starta tjänsten", enabled: !running && state !== "START_PENDING" && state !== "STOP_PENDING" && state !== "NOT_INSTALLED", click: async () => {
      try {
        const { origin } = await startLocalServer();
        if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(origin);
        refreshMenu();
      } catch (error) {
        dialog.showErrorBox("Kunde inte starta Pulstavlan Server", error.message);
        refreshMenu();
      }
    } },
    { label: "Stoppa tjänsten", enabled: running, click: async () => {
      try {
        await stopLocalServer();
        refreshMenu();
      } catch (error) {
        dialog.showErrorBox("Kunde inte stoppa Pulstavlan Server", error.message);
        refreshMenu();
      }
    } },
    { type: "separator" },
    { label: "Avsluta kontrollpanelen", click: () => app.quit() },
  ]);
}

function createTrayIcon() {
  if (!serviceMode || trayIcon) return;
  const icon = nativeImage.createFromDataURL("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAdElEQVR4nO3OWw7AIAhEUXbRPbkc95+0/z5GaADRMAl/tfcQRd5T6qtxW6K/MNZxiPCKTxFhAaOpA9CHMwCaGCEFcHc3gPsmAQm4F8AZ+u/ZgBVsFVYBaFwCEhAHgBBWAGoXFmB1HcATMYx7IWDcCiOKeu8DQw2MyOWTrikAAAAASUVORK5CYII=");
  trayIcon = new Tray(icon.resize({ width: 16, height: 16 }));
  trayIcon.setToolTip("Pulstavlan – kontrollpanel");
  trayIcon.on("click", showControlPanel);
  trayIcon.on("double-click", showControlPanel);
  trayIcon.on("right-click", () => trayIcon.popUpContextMenu(buildTrayMenu()));
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    webPreferences: {
      preload: path.join(app.getAppPath(), "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("close", (event) => {
    if (serviceMode && !shutdownRequested) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  mainWindow.loadURL(url);
}

app.on("certificate-error", (event, webContents, url, error, certificate, callback) => {
  let parsed;
  try { parsed = new URL(url); } catch { callback(false); return; }
  if (parsed.protocol === "https:" && parsed.hostname === "127.0.0.1" && Number(parsed.port) === serverPort) { event.preventDefault(); callback(true); }
  else callback(false);
});

app.whenReady().then(async () => {
  try {
    serviceMode = detectInstalledService();
    if (serviceMode) serviceDataPath = path.join(process.env.ProgramData || "C:\\ProgramData", "Pulstavlan");
  } catch (error) {
    dialog.showErrorBox("Kunde inte kontrollera Pulstavlan-tjänsten", error.message);
    app.quit();
    return;
  }
  loadNetworkAccessSetting();
  loadServerPortSetting();
  loadBackupScheduleSetting();
  installApplicationMenu();
  try {
    const { origin, firstRun, initialPassword } = await startLocalServer();
    createWindow(origin);
    if (serviceMode) createTrayIcon();
    scheduleNextAutomaticBackup();

    if (firstRun) {
      const result = await dialog.showMessageBox({
        type: "info",
        title: "Första inloggningen",
        message: "Ett administratörskonto har skapats.",
        detail: `Användarnamn: admin\nLösenord: ${initialPassword}\n\nKlicka på ”Kopiera lösenord” för att kopiera det till urklipp. Spara det på en säker plats. Det visas inte igen.`,
        buttons: ["Kopiera lösenord", "Stäng"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });

      if (serviceMode) {
        try {
          fs.writeFileSync(path.join(serviceDataPath, ".import-staging", ".initial-admin-password-shown"), new Date().toISOString(), { flag: "wx" });
        } catch (error) {
          if (error.code !== "EEXIST") writeServerStartupLog(`Kunde inte markera visad admininformation: ${error.message}`);
        }
      }

      if (result.response === 0) {
        try {
          clipboard.writeText(initialPassword);
          await dialog.showMessageBox({
            type: "info",
            title: "Lösenord kopierat",
            message: "Administratörens lösenord har kopierats.",
            detail: "Klistra in det i inloggningen och spara det på en säker plats.",
            buttons: ["OK"],
            noLink: true,
          });
        } catch (error) {
          dialog.showErrorBox("Kunde inte kopiera lösenordet", error.message);
        }
      }
    }
  } catch (error) {
    dialog.showErrorBox("Pulstavlan kunde inte starta", error.message);
    app.quit();
  }
});

app.on("before-quit", () => {
  shutdownRequested = true;
  if (backupScheduleTimer) {
    clearTimeout(backupScheduleTimer);
    backupScheduleTimer = null;
  }
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill();
  }
});

app.on("window-all-closed", () => {
  if (!serviceMode) app.quit();
});

app.on("activate", () => {
  if (serviceMode) showControlPanel();
});
