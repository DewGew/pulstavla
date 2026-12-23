import express from "express";
import Datastore from "nedb";
import cors from "cors";
import http from "node:http";
import https from "node:https";
import { Server } from "socket.io";
import multer from "multer";
import path from "path";
import fs from "fs";
import { randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "url";
import registerKpis from "./server/kpis.js";
import { registerMcpOAuth } from "./server/mcpOAuth.js";
import { registerMcpServer } from "./server/mcpServer.js";
import { installPluginArchive } from "./server/pluginPackages.js";
import { BUILTIN_PLUGINS, PLUGIN_PERMISSION_CATALOG, toPublicPluginRecord, withBuiltinPluginDefaults } from "./shared/pluginContract.js";

// PORT kan vara 0 i desktop-läge för att låta operativsystemet välja en ledig port.
let PORT;
if (process.env.PORT !== undefined) {
  PORT = Number(process.env.PORT);
} else {
  try {
    ({ PORT } = await import("./src/config.local.js"));
  } catch {
    PORT = 3000;
  }
}

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET måste anges som en hemlig sträng på minst 32 tecken.");
}
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { load } from "cheerio"; // ESM-kompatibel

const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Standardläge behåller projektets nuvarande katalogstruktur. Desktop-versionen
// anger PULSTAVLA_DATA_DIR så att all användardata hamnar utanför programfilerna.
const DATA_DIR = path.resolve(process.env.PULSTAVLA_DATA_DIR || process.cwd());
const DB_DIR = path.join(DATA_DIR, "db");
const uploadDir = path.join(DATA_DIR, "uploads");
const docsDir = path.join(DATA_DIR, "docs");
const documentControlDir = path.join(DATA_DIR, "document-control");
const qualityRecordDir = path.join(DATA_DIR, "quality-records");
const pluginInstallDir = path.join(DATA_DIR, "plugins");
const pluginDataDir = path.join(DATA_DIR, "plugin-data");
const distDir = path.join(__dirname, "dist");

for (const directory of [DB_DIR, uploadDir, docsDir, documentControlDir, qualityRecordDir, pluginInstallDir, pluginDataDir]) {
  fs.mkdirSync(directory, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const unique =
      Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
});

// Kontrollera filsignatur efter uppladdning, inte bara filändelsen.
// Radera tillfälliga uppladdningar när importens HTTP-svar är färdigt.
// Då hinner Excel-filen användas under hela importen, men blir inte kvar på servern.
function cleanupUploadAfterResponse(req, res, next) {
  const uploadedPath = req.file?.path;
  if (uploadedPath) {
    res.once("finish", () => {
      fs.unlink(uploadedPath, (err) => {
        if (err && err.code !== "ENOENT") {
          console.error("Kunde inte radera tillfällig importfil:", err);
        }
      });
    });
  }
  next();
}

function validateUploadedFile(allowedExtensions) {
  return (req, res, next) => {
    if (!req.file) return res.status(400).json({ error: "Ingen fil skickades." });
    const ext = path.extname(req.file.originalname || req.file.filename).slice(1).toLowerCase();
    const allowed = allowedExtensions[ext];
    const header = Buffer.alloc(16);
    let fd;
    try {
      fd = fs.openSync(req.file.path, "r");
      fs.readSync(fd, header, 0, header.length, 0);
    } catch {
      return res.status(400).json({ error: "Kunde inte läsa uppladdad fil." });
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    const signatures = {
      png: header.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
      jpg: header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff,
      jpeg: header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff,
      webp: header.toString("ascii",0,4) === "RIFF" && header.toString("ascii",8,12) === "WEBP",
      gif: header.toString("ascii",0,3) === "GIF",
      pdf: header.toString("ascii",0,5) === "%PDF-",
      docx: header[0] === 0x50 && header[1] === 0x4b,
      xlsx: header[0] === 0x50 && header[1] === 0x4b,
      doc: header.subarray(0,8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1])),
      xls: header.subarray(0,8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1])),
      csv: !header.includes(0),
      md: !header.includes(0)
    };
    if (!allowed || !signatures[ext]) {
      fs.unlink(req.file.path, () => {});
      return res.status(415).json({ error: "Filinnehållet stämmer inte med en tillåten filtyp." });
    }
    next();
  };
}
const imageFileTypes = { png:true, jpg:true, jpeg:true, webp:true, gif:true };
const documentFileTypes = { pdf:true, doc:true, docx:true, xls:true, xlsx:true, png:true, jpg:true, jpeg:true, md:true };
const spreadsheetFileTypes = { xls:true, xlsx:true };
const kpiImportFileTypes = { xls:true, xlsx:true, csv:true };

function cleanText(html) {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[^>]+(>|$)/g, "")
    .trim();
}

Date.prototype.getWeek = function () {
  const date = new Date(Date.UTC(this.getFullYear(), this.getMonth(), this.getDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
};

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const chatGptOrigins = new Set([
  "https://chatgpt.com",
  "https://chat.openai.com",
]);

app.use((req, res, next) => {
  const isMcpRoute =
    req.path === "/mcp" ||
    req.path.startsWith("/oauth/") ||
    req.path === "/.well-known/oauth-protected-resource" ||
    req.path === "/.well-known/oauth-authorization-server";
  cors({
    origin(origin, callback) {
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        (isMcpRoute && (origin === "null" || chatGptOrigins.has(origin)))
      ) {
        return callback(null, true);
      }
      console.warn("CORS nekad:", {
        origin,
        method: req.method,
        path: req.originalUrl,
        isMcpRoute,
      });
      return callback(new Error("Origin tillåts inte av CORS"));
    },
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization"],
  })(req, res, next);
});
app.use(express.json());

// Den publika logotypen exponeras separat; dokumenten i docs är privata.
app.get("/brand-logo", (req, res) => {
  // Dokument och logotyp ligger i programmets dataområde i Electron,
  // inte i den paketerade applikationsmappen.
  res.sendFile(path.join(DATA_DIR, "docs", "logo.png"), (err) => {
    if (err && !res.headersSent) res.sendStatus(404);
  });
});

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Token saknas" });
  }

  try {
    const decoded = jwt.verify(authHeader.slice(7), JWT_SECRET);
    usersDB.findOne({ _id: decoded.id }, (err, user) => {
      if (err) return res.status(500).json({ error: "Kunde inte verifiera inloggningen." });
      if (!user || (decoded.tokenVersion || 0) !== (user.tokenVersion || 0)) {
        return res.status(401).json({ error: "Inloggningen har återkallats. Logga in igen." });
      }
      req.user = { ...decoded, username: user.username, name: user.name, role: user.role };
      next();
    });
  } catch {
    res.status(401).json({ error: "Ogiltig token" });
  }
}

function requireAdmin(req, res, next) {
  if (!["admin", "suAdmin"].includes(req.user.role)) {
    return res.sendStatus(403);
  }
  next();
}

function requireSuAdmin(req, res, next) {
  if (req.user.role !== "suAdmin") {
    return res.sendStatus(403);
  }
  next();
}

function requireEditor(req, res, next) {
  if (!["user", "admin", "suAdmin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Du saknar behörighet att ändra information." });
  }
  next();
}

function requireMeasuringControlAccess(req, res, next) {
  if (["admin", "suAdmin"].includes(req.user.role)) return next();
  settingsDB.findOne({ key: "measuringToolsControlUsers" }, (err, setting) => {
    if (err) return res.status(500).json({ error: "Kunde inte kontrollera behörigheten." });
    const allowedIds = Array.isArray(setting?.value) ? setting.value : [];
    if (!allowedIds.includes(req.user.id)) {
      return res.status(403).json({ error: "Du saknar behörighet att registrera kalibrering och kontroll." });
    }
    next();
  });
}

// Lokal hälsokontroll används av skrivbordsstartaren för att vänta in servern.
let adminBootstrapReady = Promise.resolve();

app.get("/health", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    await adminBootstrapReady;
    res.json({ status: "ok" });
  } catch {
    res.status(503).json({ status: "starting", error: "Användardatabasen kunde inte initieras." });
  }
});

/* ---------------- HTTP SERVER + WEBSOCKET ---------------- */
export const server = process.env.TLS_PFX_PATH
  ? https.createServer({
      pfx: fs.readFileSync(process.env.TLS_PFX_PATH),
      passphrase: process.env.TLS_PFX_PASSPHRASE,
    }, app)
  : http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*" },
});

// Lägg autentiserade sockets i ett användarrum så att alla kan kopplas ned
// utan att hämta och iterera över samtliga sockets.
function disconnectUserSockets(userId) {
  try {
    io.in(`user:${userId}`).disconnectSockets(true);
    return true;
  } catch (err) {
    console.error("Kunde inte koppla ned användarens WebSocket-sessioner:", err);
    return false;
  }
}

// Alla WebSocket-anslutningar måste autentiseras med samma JWT som API:t.
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error("Autentisering krävs"));
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    usersDB.findOne({ _id: decoded.id }, (err, user) => {
      if (err || !user || (decoded.tokenVersion || 0) !== (user.tokenVersion || 0)) {
        return next(new Error("Inloggningen har återkallats"));
      }
      settingsDB.findOne({ key: "maintenanceMode" }, (settingsErr, setting) => {
        if (settingsErr || (setting?.value === true && user.role !== "suAdmin")) {
          return next(new Error("Pulstavlan genomgår underhåll. Prova igen om en stund"));
        }
        socket.user = { ...decoded, username: user.username, role: user.role };
        next();
      });
    });
  } catch {
    next(new Error("Ogiltig token"));
  }
});

/* ---------------- USERS DATABASE ---------------- */
const usersDB = new Datastore({ filename: path.join(DB_DIR, "users.db"), autoload: true });
usersDB.persistence.setAutocompactionInterval(5 * 60 * 1000);

// Skapa aldrig förutsägbara standardkonton. En tom databas kan bootstrappas
// med INITIAL_ADMIN_USERNAME och INITIAL_ADMIN_PASSWORD i servermiljön.
adminBootstrapReady = new Promise((resolve, reject) => {
  usersDB.count({}, async (err, count) => {
    if (err) {
      console.error("Kunde inte kontrollera användardatabasen:", err);
      reject(err);
      return;
    }
    if (count !== 0) {
      resolve();
      return;
    }

    const username = process.env.INITIAL_ADMIN_USERNAME;
    const password = process.env.INITIAL_ADMIN_PASSWORD;
    if (!username || !password || password.length < 12) {
      console.warn("Inga användare finns. Ange INITIAL_ADMIN_USERNAME och INITIAL_ADMIN_PASSWORD (minst 12 tecken) för första administratören.");
      resolve();
      return;
    }

    try {
      const hashedPassword = await bcrypt.hash(password, 12);
      usersDB.insert({
        username,
        password: hashedPassword,
        role: "suAdmin",
        email: process.env.INITIAL_ADMIN_EMAIL || "",
        name: process.env.INITIAL_ADMIN_NAME || username,
      }, (insertErr) => {
        if (insertErr) {
          console.error("Kunde inte skapa första administratören:", insertErr);
          reject(insertErr);
        } else {
          console.log("Första Super Admin-kontot skapades från miljövariabler.");
          resolve();
        }
      });
    } catch (hashErr) {
      console.error("Kunde inte lösenordshasha första administratören:", hashErr);
      reject(hashErr);
    }
  });
});

/* ---------------- PRESENCE DATABASE ---------------- */
const presenceDB = new Datastore({ filename: path.join(DB_DIR, "presence.db"), autoload: true });
presenceDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 30000);

// Initiera default närvaro om tom
usersDB.find({}, (err, users) => {
  if (err) return;
  users.forEach((u) => {
    presenceDB.findOne({ username: u.username }, (err, doc) => {
      if (!doc) {
        presenceDB.insert({ username: u.username, present: false, online: false });
      }
    });
  });
});

/* ---------------- SETTINGS DATABASE ---------------- */
const settingsDB = new Datastore({
  filename: path.join(DB_DIR, "settings.db"),
  autoload: true,
});

settingsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 60000);

/* ---------------- UNDERHÅLLSLÄGE ---------------- */
// Appens HTML och statiska resurser får laddas, men alla API-anrop kräver
// en giltig suAdmin-session när underhållsläget är aktivt.
app.use((req, res, next) => {
  const pathName = req.path;
  let decodedPath = pathName;
  try { decodedPath = decodeURIComponent(pathName); } catch {}
  if (
    pathName === "/maintenance-status" ||
    pathName === "/health" ||
    pathName === "/login" ||
    pathName === "/" ||
    decodedPath === "/låna" ||
    pathName.startsWith("/assets/") ||
    ["/favicon.ico", "/vite.svg", "/manifest.webmanifest"].includes(pathName)
  ) return next();

  settingsDB.findOne({ key: "maintenanceMode" }, (settingsErr, setting) => {
    if (settingsErr) return res.status(503).json({ error: "Kunde inte kontrollera underhållsläget." });
    if (setting?.value !== true) return next();

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return res.status(503).json({ maintenance: true, error: "Pulstavlan genomgår underhåll. Prova igen om en stund." });
    }

    let decoded;
    try {
      decoded = jwt.verify(authHeader.slice(7), JWT_SECRET);
    } catch {
      return res.status(503).json({ maintenance: true, error: "Pulstavlan genomgår underhåll. Prova igen om en stund." });
    }

    usersDB.findOne({ _id: decoded.id }, (userErr, user) => {
      if (
        userErr ||
        !user ||
        (decoded.tokenVersion || 0) !== (user.tokenVersion || 0) ||
        user.role !== "suAdmin"
      ) {
        return res.status(503).json({ maintenance: true, error: "Pulstavlan genomgår underhåll. Prova igen om en stund." });
      }
      req.user = { ...decoded, username: user.username, name: user.name, role: user.role };
      next();
    });
  });
});

app.get("/maintenance-status", (req, res) => {
  settingsDB.findOne({ key: "maintenanceMode" }, (err, setting) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa underhållsstatus." });
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      res.set("Cache-Control", "no-store");
      return res.json({ maintenance: setting?.value === true, isSuAdmin: false, sessionValid: false });
    }
    try {
      const decoded = jwt.verify(authHeader.slice(7), JWT_SECRET);
      usersDB.findOne({ _id: decoded.id }, (userErr, user) => {
        const sessionValid = !userErr && Boolean(user) &&
          (decoded.tokenVersion || 0) === (user.tokenVersion || 0);
        const isSuAdmin = sessionValid && user.role === "suAdmin";
        res.set("Cache-Control", "no-store");
        res.json({ maintenance: setting?.value === true, isSuAdmin, sessionValid });
      });
    } catch {
      res.set("Cache-Control", "no-store");
      res.json({ maintenance: setting?.value === true, isSuAdmin: false, sessionValid: false });
    }
  });
});

app.put("/system/maintenance", requireAuth, requireSuAdmin, (req, res) => {
  const enabled = req.body?.enabled === true;
  settingsDB.update(
    { key: "maintenanceMode" },
    { $set: { key: "maintenanceMode", value: enabled, updatedAt: Date.now(), updatedBy: req.user.id } },
    { upsert: true },
    (err) => {
      if (err) return res.status(500).json({ error: "Kunde inte ändra underhållsläget." });
      const finish = () => {
        auditLogDB.insert({
          timestamp: Date.now(), actor: req.user.name || req.user.username,
          actorId: req.user.id, actorRole: req.user.role,
          action: enabled ? "Aktiverade underhållsläge" : "Avaktiverade underhållsläge",
          area: "system", entityType: "System", entityLabel: "Underhållsläge",
          method: "PUT", statusCode: 200,
        });
        io.emit("maintenanceModeChanged", { enabled });
        res.json({ success: true, enabled });
      };
      if (!enabled) return finish();

      // Återkalla alla vanliga användares sessioner och WebSocket-anslutningar.
      usersDB.find({ role: { $ne: "suAdmin" } }, (usersErr, users) => {
        if (usersErr) return res.status(500).json({ error: "Underhållsläget aktiverades men användarsessionerna kunde inte hämtas." });
        let remaining = users.length;
        const complete = () => {
          const usernames = (users || []).map((user) => user.username).filter(Boolean);
          if (!usernames.length) return finish();
          presenceDB.update({ username: { $in: usernames } }, { $set: { online: false } }, { multi: true }, () => {
            usernames.forEach((username) => io.emit("onlineUpdated", { username, online: false }));
            finish();
          });
        };
        if (!remaining) return complete();
        users.forEach((user) => {
          usersDB.update({ _id: user._id }, { $inc: { tokenVersion: 1 } }, {}, () => {
            disconnectUserSockets(user._id);
            remaining -= 1;
            if (remaining === 0) complete();
          });
        });
      });
    }
  );
});

app.post("/system/logout-all", requireAuth, requireSuAdmin, (req, res) => {
  usersDB.update({}, { $inc: { tokenVersion: 1 } }, { multi: true }, (err) => {
    if (err) return res.status(500).json({ error: "Kunde inte logga ut alla användare." });
    io.disconnectSockets(true);
    presenceDB.update({}, { $set: { online: false } }, { multi: true }, () => {
      presenceDB.find({}, (presenceErr, entries) => {
        (entries || []).forEach((entry) => io.emit("onlineUpdated", { username: entry.username, online: false }));
        auditLogDB.insert({
          timestamp: Date.now(), actor: req.user.name || req.user.username,
          actorId: req.user.id, actorRole: req.user.role,
          action: "Loggade ut samtliga användare", area: "system",
          entityType: "Användarsessioner", entityLabel: "Alla användare",
          method: "POST", statusCode: 200,
        });
        res.json({ success: true, count: "all" });
      });
    });
  });
});

/* ---------------- NOTIFICATIONS DATABASE ---------------- */
const notificationsDB = new Datastore({ filename: path.join(DB_DIR, "notifications.db"), autoload: true });
notificationsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 65000);

/* ---------------- AUDIT LOG DATABASE ---------------- */
const auditLogDB = new Datastore({ filename: path.join(DB_DIR, "auditLog.db"), autoload: true });
auditLogDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 70000);
const pluginsDB = new Datastore({ filename: path.join(DB_DIR, "plugins.db"), autoload: true });
pluginsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 71000);

// Första plugin-API-operationen är endast en diagnostisk ping.
// Den kräver en vanlig Pulstavla-session och verifierar pluginets aktiva status.
// Inga användaruppgifter eller verksamhetsdata returneras.
app.post("/plugins/:id/api/ping", requireAuth, (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) {
    return res.status(400).json({ error: "Ogiltigt plugin-ID." });
  }
  pluginsDB.findOne({ id }, (findError, plugin) => {
    if (findError) return res.status(500).json({ error: "Kunde inte kontrollera pluginets status." });
    if (!plugin || plugin.enabled !== true || plugin.hasServerCode === true) {
      return res.status(404).json({ error: "Pluginet är inte tillgängligt." });
    }
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      operation: "ping",
      plugin: {
        id: plugin.id,
        name: plugin.name,
        apiVersion: Number.isInteger(plugin.apiVersion) ? plugin.apiVersion : 1,
      },
      serverTime: new Date().toISOString(),
    });
  });
});

// Gemensam serverkontroll för alla dataoperationer i plugin-API:t.
// Manifestet måste begära behörigheten och superadministratören måste ha godkänt den.
const pluginApiRequestWindows = new Map();
function requirePluginApiPermission(permission) {
  return (req, res, next) => {
    const id = String(req.params.id || "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) {
      return res.status(400).json({ error: "Ogiltigt plugin-ID." });
    }
    const now = Date.now();
    const rateKey = `${req.user.id}:${id}`;
    const recent = (pluginApiRequestWindows.get(rateKey) || []).filter((timestamp) => now - timestamp < 60000);
    if (recent.length >= 60) return res.status(429).json({ error: "Pluginet har gjort för många API-anrop. Försök igen om en minut." });
    recent.push(now);
    pluginApiRequestWindows.set(rateKey, recent);
    if (pluginApiRequestWindows.size > 5000) {
      for (const [key, timestamps] of pluginApiRequestWindows) {
        if (!timestamps.some((timestamp) => now - timestamp < 60000)) pluginApiRequestWindows.delete(key);
      }
    }
    pluginsDB.findOne({ id }, (pluginError, plugin) => {
      if (pluginError) return res.status(500).json({ error: "Kunde inte kontrollera pluginets behörighet." });
      if (!plugin || plugin.enabled !== true || plugin.hasServerCode === true) {
        return res.status(404).json({ error: "Pluginet är inte tillgängligt." });
      }
      const requested = Array.isArray(plugin.permissions) ? plugin.permissions : [];
      const approved = Array.isArray(plugin.approvedPermissions) ? plugin.approvedPermissions : [];
      if (!requested.includes(permission) || !approved.includes(permission)) {
        return res.status(403).json({ error: `Pluginet saknar godkänd behörighet: ${permission}.` });
      }
      req.plugin = plugin;
      next();
    });
  };
}

// Plugin-API-routes ligger före den generella audit-middleware i servern,
// så skrivoperationer registrerar uttryckligen en dataminimerad audit-händelse.
function recordPluginApiAudit(req, action, entityType, entityId, entityLabel, statusCode = 200) {
  auditLogDB.insert({
    timestamp: Date.now(),
    actor: req.user?.name || req.user?.username || "Plugin API",
    actorId: req.user?.id || null,
    actorRole: req.user?.role || null,
    action,
    area: "plugins",
    entityType,
    entityId: entityId || null,
    entityLabel: entityLabel || "",
    details: ["Ändring via godkänt plugin-API", `Plugin: ${req.plugin?.name || req.params.id}`],
    endpoint: req.path,
    method: req.method,
    statusCode,
  }, (err) => {
    if (err) console.error("Kunde inte logga plugin-API-ändring:", err);
  });
}

// Läs endast den inloggade användarens begränsade profil.
app.post("/plugins/:id/api/profile", requireAuth, requirePluginApiPermission("profile.read"), (req, res) => {
  usersDB.findOne({ _id: req.user.id }, (userError, user) => {
    if (userError) return res.status(500).json({ error: "Kunde inte läsa profiluppgifterna." });
    if (!user) return res.status(404).json({ error: "Användaren hittades inte." });
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      operation: "profile.read",
      profile: {
        username: typeof user.username === "string" ? user.username : "",
        name: typeof user.name === "string" ? user.name : "",
        role: typeof user.role === "string" ? user.role : "",
      },
    });
  });
});

// Aktivitetsläsning följer samma åtkomstnivå som Pulstavlans befintliga /activities.
// Modellen saknar ägar-ID, därför används ingen påhittad filtrering per användare.
app.post("/plugins/:id/api/activities", requireAuth, requirePluginApiPermission("activities.read"), (req, res) => {
  activitiesDB.find({})
    .sort({ sticky: -1, createdAt: -1 })
    .limit(500)
    .exec((err, docs) => {
      if (err) return res.status(500).json({ error: "Kunde inte läsa aktiviteter." });
      const activities = (docs || []).map((activity) => ({
        id: activity._id,
        title: activity.title || "",
        category: activity.category || "",
        deadline: activity.deadline || "",
        responsible: activity.responsible || "",
        description: activity.description || "",
        image: activity.image || null,
        attachments: Array.isArray(activity.attachments) ? activity.attachments.map((file) => ({
          id: file.id || "",
          name: file.name || "",
          filename: file.filename || "",
          url: file.url || "",
          mimeType: file.mimeType || "",
          size: Number(file.size) || 0,
        })) : [],
        flag: activity.flag || "",
        crossId: activity.crossId || "",
        sticky: activity.sticky === true,
        done: activity.done === true,
        createdAt: activity.createdAt || null,
        createdBy: activity.createdBy || "",
        comments: Array.isArray(activity.comments) ? activity.comments.map((comment) => ({
          id: comment.id || "",
          text: comment.text || "",
          author: comment.author || "",
          createdAt: comment.createdAt || null,
        })) : [],
      }));
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, operation: "activities.read", activities, limit: 500, truncated: docs.length === 500 });
    });
});

// Skapa eller uppdatera en aktivitet. Fältlistan är avsiktligt begränsad:
// pluginet kan inte skriva kommentarer, bilagor, ägar-ID eller interna metadata.
app.post("/plugins/:id/api/activities/write", requireAuth, requirePluginApiPermission("activities.write"), requireEditor, (req, res) => {
  const input = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const action = input.action === "update" ? "update" : input.action === undefined || input.action === "create" ? "create" : "";
  if (!action) return res.status(400).json({ error: "action måste vara create eller update." });
  const allowedFields = ["title", "category", "deadline", "responsible", "description", "image", "flag", "crossId", "sticky", "done"];
  const fields = {};
  for (const key of allowedFields) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (["sticky", "done"].includes(key)) {
      if (typeof value !== "boolean") return res.status(400).json({ error: `${key} måste vara true eller false.` });
      fields[key] = value;
      continue;
    }
    if (key === "image") {
      if (value !== null && (typeof value !== "string" || value.length > 500)) return res.status(400).json({ error: "Ogiltig bildreferens." });
      fields[key] = value;
      continue;
    }
    if (typeof value !== "string") return res.status(400).json({ error: `${key} måste vara text.` });
    const max = key === "description" ? 5000 : key === "title" ? 200 : key === "responsible" ? 120 : 100;
    if (value.length > max) return res.status(400).json({ error: `${key} är för långt.` });
    fields[key] = value.trim();
  }
  if (action === "create") {
    if (!fields.title) return res.status(400).json({ error: "Titel krävs." });
    const record = {
      title: fields.title,
      category: fields.category || "",
      deadline: fields.deadline || "",
      responsible: fields.responsible || "",
      description: fields.description || "",
      image: fields.image ?? null,
      flag: fields.flag || "",
      crossId: fields.crossId || "",
      sticky: fields.sticky === true,
      done: fields.done === true,
      createdAt: Date.now(),
      createdBy: req.user.name || req.user.username,
    };
    return activitiesDB.insert(record, (err, saved) => {
      if (err) return res.status(500).json({ error: "Kunde inte skapa aktiviteten." });
      recordPluginApiAudit(req, "Skapade aktivitet via plugin-API", "Activity", saved._id, saved.title, 201);
      io.emit("activitiesUpdated");
      res.set("Cache-Control", "no-store");
      res.status(201).json({ ok: true, operation: "activities.write", action, activity: { id: saved._id, title: saved.title } });
    });
  }
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id || id.length > 100) return res.status(400).json({ error: "Ett giltigt aktivitets-ID krävs vid update." });
  if (!Object.keys(fields).length) return res.status(400).json({ error: "Minst ett ändringsfält krävs." });
  activitiesDB.findOne({ _id: id }, (findErr, activity) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa aktiviteten." });
    if (!activity) return res.status(404).json({ error: "Aktiviteten hittades inte." });
    if (activity.sticky && fields.done === true) return res.status(400).json({ error: "Sticky-aktiviteter kan inte markeras som klara." });
    activitiesDB.update({ _id: id }, { $set: { ...fields, updatedAt: Date.now(), updatedBy: req.user.name || req.user.username } }, {}, (updateErr, count) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte uppdatera aktiviteten." });
      if (!count) return res.status(404).json({ error: "Aktiviteten hittades inte." });
      recordPluginApiAudit(req, "Uppdaterade aktivitet via plugin-API", "Activity", id, activity.title);
      io.emit("activitiesUpdated");
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, operation: "activities.write", action, id });
    });
  });
});

// Kundorderläsning använder samma inloggningsnivå som /orders och returnerar endast importerade orderfält.
app.post("/plugins/:id/api/orders", requireAuth, requirePluginApiPermission("orders.read"), (req, res) => {
  ordersDB.find({ Leveransdatum: { $ne: null } }).sort({ Leveransdatum: 1 }).limit(5000).exec((err, docs) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa ordrar." });
    const orders = (docs || []).map((order) => ({
      articleNumber: order.Artikelnr || "",
      description: order.Benämning || "",
      orderNumber: order.Ordernr || "",
      customerName: order.Kundnamn || "",
      deliveryDate: order.Leveransdatum || null,
      quantity: order.Antal ?? null,
    }));
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, operation: "orders.read", orders, limit: 5000, truncated: docs.length === 5000 });
  });
});

// Dokumentmetadata är läsbar för inloggade användare enligt befintligt dokumentregister.
// Revisionsfiler, arbetsflöden, händelselogg och opublicerade filvägar exponeras inte.
app.post("/plugins/:id/api/documents", requireAuth, requirePluginApiPermission("documents.read"), (req, res) => {
  documentControlDB.find({
    recordType: { $nin: ["revision", "counter", "event", "quality-record-counter"] },
    status: { $ne: "deleted" },
  }).sort({ updatedAt: -1 }).limit(1000).exec((err, docs) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa dokumentregistret." });
    // documentControlDB also contains internal workflow/counter records.
    // Only expose actual document entries in the plugin API.
    const documentRecords = (docs || []).filter((doc) =>
      String(doc.documentNumber || "").trim() && String(doc.title || "").trim()
    );
    const documents = documentRecords.map((doc) => ({
      documentId: doc.documentId || "",
      documentNumber: doc.documentNumber || "",
      title: doc.title || "",
      category: doc.category || "",
      owner: doc.owner || "",
      description: doc.description || "",
      originalFileName: doc.originalFileName || doc.fileName || "",
      status: doc.status || "",
      revision: doc.revision || "",
      publishedRevision: doc.publishedRevision || "",
      publishedAt: doc.publishedAt || null,
      hasPublishedFile: Boolean(doc.publishedFileName && !["archived", "deleted"].includes(doc.status)),
      createdAt: doc.createdAt || null,
      updatedAt: doc.updatedAt || null,
      createdBy: doc.createdBy || "",
      updatedBy: doc.updatedBy || "",
    }));
    fs.readdir(docsDir, { withFileTypes: true }, (fileErr, entries) => {
      if (fileErr) return res.status(500).json({ error: "Kunde inte läsa dokumentmappen." });
      const registeredNames = new Set((docs || []).map((doc) => doc.fileName).filter(Boolean));
      const availableFiles = entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith("revision-"))
        .map((entry) => entry.name)
        .filter((name) => documentControlAllowedExtensions.has(path.extname(name).toLowerCase()) && !registeredNames.has(name))
        .sort((a, b) => a.localeCompare(b, "sv"));
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, operation: "documents.read", documents, availableFiles, limit: 1000, truncated: docs.length === 1000 });
    });
  });
});

// Registrera en befintlig fil i docs-mappen som styrt dokument.
// Operationen flyttar, skriver eller laddar inte upp filer; samma adminregel som befintlig registrering gäller.
app.post("/plugins/:id/api/documents/write", requireAuth, requirePluginApiPermission("documents.write"), requireAdmin, (req, res) => {
  const input = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const title = String(input.title || "").trim();
  const category = String(input.category || "").trim();
  const fileName = String(input.fileName || "").trim();
  const requestedNumber = String(input.documentNumber || "").trim();
  const owner = String(input.owner || "").trim();
  const description = String(input.description || "").trim();
  if (!title || title.length > 200 || !Object.hasOwn(DOCUMENT_NUMBER_PREFIXES, category) ||
      fileName.length > 255 || fileName !== path.basename(fileName) || fileName.includes("\\") ||
      !documentControlAllowedExtensions.has(path.extname(fileName).toLowerCase()) ||
      requestedNumber.length > 80 || owner.length > 120 || description.length > 1000) {
    return res.status(400).json({ error: "Ogiltiga dokumentuppgifter eller filtyp." });
  }
  if (!fs.existsSync(path.join(docsDir, fileName))) return res.status(404).json({ error: "Den befintliga filen finns inte i dokumentmappen." });
  const createRecord = (documentNumber) => {
    documentControlDB.findOne({ $or: [{ fileName }, { documentNumber }] }, (findErr, existing) => {
      if (findErr) return res.status(500).json({ error: "Kunde inte kontrollera dokumentregistret." });
      if (existing) return res.status(409).json({ error: "Filen eller dokumentnumret är redan registrerat." });
      const now = new Date().toISOString();
      const record = {
        documentId: randomUUID(), documentNumber, title, category, owner, description,
        fileName, initialFileName: fileName, currentFileName: fileName,
        fileStorage: "documents", currentFileStorage: "documents",
        status: "needs-review", revision: "00", createdAt: now, updatedAt: now,
        createdBy: req.user.name || req.user.username, updatedBy: req.user.name || req.user.username,
      };
      documentControlDB.insert(record, (insertErr, saved) => {
        if (insertErr) return res.status(500).json({ error: "Kunde inte registrera dokumentet." });
        recordPluginApiAudit(req, "Registrerade dokument via plugin-API", "Document", saved.documentId, saved.documentNumber + " – " + saved.title, 201);
        res.set("Cache-Control", "no-store");
        res.status(201).json({ ok: true, operation: "documents.write", document: { documentId: saved.documentId, documentNumber: saved.documentNumber, title: saved.title } });
      });
    });
  };
  if (requestedNumber) return createRecord(requestedNumber);
  nextDocumentNumber(category, (numberErr, generatedNumber) => {
    if (numberErr) return res.status(500).json({ error: "Kunde inte generera dokumentnummer." });
    createRecord(generatedNumber);
  });
});

// Läs revisionshistorik utan att exponera interna filvägar eller arbetsflödesobjekt.
app.post("/plugins/:id/api/documents/revisions", requireAuth, requirePluginApiPermission("documents.read"), (req, res) => {
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  if (!documentId || documentId.length > 100) return res.status(400).json({ error: "Ett giltigt dokument-ID krävs." });
  documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
    if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc || doc.status === "deleted") return res.status(404).json({ error: "Dokumentet hittades inte." });
    documentControlDB.find({ recordType: "revision", documentId }).sort({ createdAt: -1 }).exec((historyErr, revisions) => {
      if (historyErr) return res.status(500).json({ error: "Kunde inte läsa revisionshistoriken." });
      const safeRevisions = (revisions || []).map((revision) => ({
        revisionId: revision.revisionId || "",
        revision: revision.revision || "",
        changeDescription: revision.changeDescription || "",
        createdAt: revision.createdAt || null,
        createdBy: revision.createdBy || "",
        originalFileName: revision.originalFileName || "",
        isInitial: false,
        isCurrent: (doc.currentFileName || doc.fileName) === revision.fileName,
        isPublished: Boolean(doc.publishedFileName && doc.publishedFileName === revision.fileName),
      }));
      const initialFileName = doc.initialFileName || doc.fileName;
      if (initialFileName && !revisions.some((revision) => revision.isInitial)) {
        safeRevisions.push({
          revisionId: "initial",
          revision: "00",
          changeDescription: "Ursprunglig fil vid registrering",
          createdAt: doc.createdAt || null,
          createdBy: doc.createdBy || "",
          originalFileName: doc.originalFileName || initialFileName,
          isInitial: true,
          isCurrent: (doc.currentFileName || doc.fileName) === initialFileName,
          isPublished: Boolean(doc.publishedFileName && doc.publishedFileName === initialFileName),
        });
      }
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, operation: "documents.revisions.read", documentId, revisions: safeRevisions });
    });
  });
});

// Ladda upp ett nytt styrt dokument. Filen får ett internt unikt namn och skrivs aldrig över.
app.post("/plugins/:id/api/documents/upload", requireAuth, requirePluginApiPermission("documents.write"), requireAdmin, (req, res) => {
  const controlledStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, documentControlDir),
    filename: (_req, file, cb) => cb(null, "controlled-" + randomUUID() + path.extname(file.originalname).toLowerCase()),
  });
  const controlledUpload = multer({ storage: controlledStorage, limits: { fileSize: 5 * 1024 * 1024 } }).single("file");
  controlledUpload(req, res, (uploadErr) => {
    if (uploadErr) return res.status(uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "Filen får vara högst 5 MB." : "Uppladdningen kunde inte läsas." });
    if (!req.file) return res.status(400).json({ error: "Välj en dokumentfil." });
    validateUploadedFile(documentFileTypes)(req, res, () => {
      const title = String(req.body?.title || "").trim();
      const category = String(req.body?.category || "").trim();
      const requestedNumber = String(req.body?.documentNumber || "").trim();
      const owner = String(req.body?.owner || "").trim();
      const description = String(req.body?.description || "").trim();
      if (!title || title.length > 200 || !Object.hasOwn(DOCUMENT_NUMBER_PREFIXES, category) ||
          requestedNumber.length > 80 || owner.length > 120 || description.length > 1000) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: "Ogiltiga dokumentuppgifter." });
      }
      const createRecord = (documentNumber) => {
        documentControlDB.findOne({ documentNumber }, (findErr, existing) => {
          if (findErr || existing) {
            fs.unlink(req.file.path, () => {});
            return res.status(findErr ? 500 : 409).json({ error: findErr ? "Kunde inte kontrollera dokumentnumret." : "Dokumentnumret används redan." });
          }
          const now = new Date().toISOString();
          const originalFileName = Buffer.from(req.file.originalname, "latin1").toString("utf8");
          const record = {
            documentId: randomUUID(), documentNumber, title, category, owner, description,
            fileName: req.file.filename, initialFileName: req.file.filename, currentFileName: req.file.filename,
            fileStorage: "document-control", initialFileStorage: "document-control", currentFileStorage: "document-control",
            originalFileName, status: "needs-review", revision: "00",
            createdAt: now, updatedAt: now,
            createdBy: req.user.name || req.user.username, updatedBy: req.user.name || req.user.username,
          };
          documentControlDB.insert(record, (insertErr, saved) => {
            if (insertErr) {
              fs.unlink(req.file.path, () => {});
              return res.status(500).json({ error: "Filen laddades upp men dokumentposten kunde inte sparas." });
            }
            recordPluginApiAudit(req, "Laddade upp nytt dokument via plugin-API", "Document", saved.documentId, saved.documentNumber + " – " + saved.title, 201);
            res.set("Cache-Control", "no-store");
            res.status(201).json({ ok: true, operation: "documents.upload", document: { documentId: saved.documentId, documentNumber: saved.documentNumber, title: saved.title } });
          });
        });
      };
      const allocateNumber = () => nextDocumentNumber(category, (numberErr, generatedNumber) => {
        if (numberErr) {
          fs.unlink(req.file.path, () => {});
          return res.status(500).json({ error: "Kunde inte generera dokumentnummer." });
        }
        documentControlDB.findOne({ documentNumber: generatedNumber }, (checkErr, duplicate) => {
          if (checkErr) {
            fs.unlink(req.file.path, () => {});
            return res.status(500).json({ error: "Kunde inte kontrollera dokumentnumret." });
          }
          if (duplicate) return allocateNumber();
          createRecord(generatedNumber);
        });
      });
      if (requestedNumber) return createRecord(requestedNumber);
      allocateNumber();
    });
  });
});

// Ladda upp en ny revision. Äldre revisionsfiler behålls och skrivs aldrig över.
app.post("/plugins/:id/api/documents/revisions/upload", requireAuth, requirePluginApiPermission("documents.write"), requireAdmin, (req, res) => {
  const revisionStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, documentControlDir),
    filename: (_req, file, cb) => cb(null, "revision-" + randomUUID() + path.extname(file.originalname).toLowerCase()),
  });
  const revisionUpload = multer({ storage: revisionStorage, limits: { fileSize: 5 * 1024 * 1024 } }).single("file");
  revisionUpload(req, res, (uploadErr) => {
    if (uploadErr) return res.status(uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "Filen får vara högst 5 MB." : "Uppladdningen kunde inte läsas." });
    if (!req.file) return res.status(400).json({ error: "Välj en revisionsfil." });
    validateUploadedFile(documentFileTypes)(req, res, () => {
      const documentId = String(req.body?.documentId || "").trim();
      const revision = String(req.body?.revision || "").trim();
      const changeDescription = String(req.body?.changeDescription || "").trim();
      if (!documentId || documentId.length > 100 || !revision || revision.length > 40 || !changeDescription || changeDescription.length > 2000) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: "Ange dokument-ID, revisionsbeteckning och ändringsbeskrivning." });
      }
      documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
        if (docErr || !doc || ["archived", "deleted"].includes(doc.status)) {
          fs.unlink(req.file.path, () => {});
          return res.status(docErr ? 500 : doc ? 409 : 404).json({ error: docErr ? "Kunde inte läsa dokumentet." : doc ? "Ett arkiverat eller borttaget dokument kan inte få en ny revision." : "Dokumentet hittades inte." });
        }
        documentControlDB.findOne({ documentId, revision, recordType: "revision" }, (duplicateErr, duplicate) => {
          if (duplicateErr || duplicate) {
            fs.unlink(req.file.path, () => {});
            return res.status(duplicateErr ? 500 : 409).json({ error: duplicateErr ? "Kunde inte kontrollera revisionsnumret." : "Revisionsbeteckningen finns redan för dokumentet." });
          }
          const now = new Date().toISOString();
          const revisionRecord = {
            recordType: "revision", revisionId: randomUUID(), documentId, revision,
            fileName: req.file.filename, fileStorage: "document-control",
            originalFileName: Buffer.from(req.file.originalname, "latin1").toString("utf8"),
            changeDescription, createdAt: now, createdBy: req.user.name || req.user.username,
          };
          documentControlDB.insert(revisionRecord, (insertErr) => {
            if (insertErr) {
              fs.unlink(req.file.path, () => {});
              return res.status(500).json({ error: "Kunde inte spara revisionen." });
            }
            documentControlDB.update({ _id: doc._id }, { $set: {
              currentFileName: req.file.filename, currentFileStorage: "document-control",
              revision, status: "needs-review", workflow: null,
              updatedAt: now, updatedBy: req.user.name || req.user.username,
            } }, {}, (updateErr, count) => {
              if (updateErr || !count) return res.status(500).json({ error: "Revisionen sparades men dokumentets aktuella revision kunde inte uppdateras." });
              recordPluginApiAudit(req, "Laddade upp dokumentrevision via plugin-API", "Document", documentId, doc.documentNumber + " – revision " + revision, 201);
              res.set("Cache-Control", "no-store");
              res.status(201).json({ ok: true, operation: "documents.revisions.write", revision: { revisionId: revisionRecord.revisionId, revision, documentId } });
            });
          });
        });
      });
    });
  });
});

// Ladda ner filer via dokument-ID och revisions-ID, aldrig via en fri filväg.
app.post("/plugins/:id/api/documents/file", requireAuth, requirePluginApiPermission("documents.read"), (req, res) => {
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  const revisionId = typeof req.body?.revisionId === "string" ? req.body.revisionId.trim() : "";
  const publishedOnly = req.body?.published === true;
  if (!documentId || documentId.length > 100 || revisionId.length > 100) return res.status(400).json({ error: "Ogiltig dokument- eller revisionsreferens." });
  documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
    if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc || ["archived", "deleted"].includes(doc.status)) return res.status(404).json({ error: "Dokumentet är inte tillgängligt för nedladdning." });
    const isAdmin = ["admin", "suAdmin"].includes(req.user?.role);
    const send = (fileName, storage, originalName) => {
      if (!fileName || path.basename(fileName) !== fileName || !documentControlAllowedExtensions.has(path.extname(fileName).toLowerCase())) {
        return res.status(404).json({ error: "Dokumentfilen hittades inte." });
      }
      const directory = storage === "document-control" ? documentControlDir : docsDir;
      const filePath = path.join(directory, fileName);
      if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Dokumentfilen saknas på servern." });
      res.set("Cache-Control", "no-store");
      res.set("Access-Control-Expose-Headers", "Content-Disposition");
      res.download(filePath, path.basename(originalName || fileName), (downloadErr) => {
        if (downloadErr && !res.headersSent) res.status(500).json({ error: "Kunde inte ladda ner dokumentfilen." });
      });
    };
    if (publishedOnly || !isAdmin) {
      if (!doc.publishedFileName) return res.status(403).json({ error: "Det finns ingen publicerad revision att ladda ner." });
      documentControlDB.findOne({ recordType: "revision", documentId, fileName: doc.publishedFileName }, (revisionErr, publishedRevision) => {
        if (revisionErr) return res.status(500).json({ error: "Kunde inte läsa publicerad revision." });
        send(doc.publishedFileName, doc.publishedFileStorage, publishedRevision?.originalFileName || doc.originalFileName);
      });
      return;
    }
    if (!revisionId) return send(doc.currentFileName || doc.fileName, doc.currentFileStorage || doc.fileStorage, doc.originalFileName);
    if (revisionId === "initial") {
      return send(doc.initialFileName || doc.fileName, doc.initialFileStorage || doc.fileStorage, doc.originalFileName);
    }
    documentControlDB.findOne({ recordType: "revision", documentId, revisionId }, (revisionErr, revisionRecord) => {
      if (revisionErr) return res.status(500).json({ error: "Kunde inte läsa revisionsfilen." });
      if (!revisionRecord) return res.status(404).json({ error: "Revisionen hittades inte." });
      send(revisionRecord.fileName, revisionRecord.fileStorage, revisionRecord.originalFileName);
    });
  });
});

// Mätverktygsläsning motsvarar befintligt register men exkluderar fullständig historik.
app.post("/plugins/:id/api/measuring-tools", requireAuth, requirePluginApiPermission("measuring-tools.read"), (req, res) => {
  measuringToolsDB.find({}).sort({ toolNumber: 1 }).limit(1000).exec((err, tools) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa verktygsregistret." });
    const result = (tools || []).map(({ loanHistory, controlHistory, reservationHistory, ...tool }) => ({
      ...tool,
      controlBlocked: Boolean(tool.controlBlocked || isMeasuringToolControlOverdue(tool)),
      controlBlockReason: isMeasuringToolControlOverdue(tool) ? "Förfallen kontroll" : (tool.controlBlocked ? "Underkänd kontroll" : ""),
    }));
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, operation: "measuring-tools.read", tools: result, limit: 1000, truncated: tools.length === 1000 });
  });
});

// Skapa eller uppdatera grunduppgifter. Utlåning, reservationer och kontrollhistorik
// kan inte ändras via denna operation utan separata, framtida operationer.
app.post("/plugins/:id/api/measuring-tools/write", requireAuth, requirePluginApiPermission("measuring-tools.write"), requireMeasuringControlAccess, (req, res) => {
  const input = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const action = input.action === "update" ? "update" : input.action === undefined || input.action === "create" ? "create" : "";
  if (!action) return res.status(400).json({ error: "action måste vara create eller update." });
  const toolNumber = String(input.toolNumber || "").trim();
  const type = String(input.type || "").trim();
  const description = String(input.description || "").trim();
  const manufacturer = String(input.manufacturer || "").trim();
  const comment = String(input.comment || "").trim();
  const range = String(input.range || "").trim();
  const location = String(input.location || "").trim();
  const controlInterval = input.controlInterval === undefined ? 0 : Number(input.controlInterval);
  const lastControlDate = String(input.lastControlDate || "");
  if (!toolNumber || toolNumber.length > 80 || !type || type.length > 80 || !description || description.length > 200 ||
      manufacturer.length > 120 || comment.length > 1000 || range.length > 120 || location.length > 120 ||
      !Number.isInteger(controlInterval) || controlInterval < 0 || controlInterval > 3650 ||
      (lastControlDate && !/^\d{4}-\d{2}-\d{2}$/.test(lastControlDate))) {
    return res.status(400).json({ error: "Ogiltiga mätverktygsuppgifter." });
  }
  const fields = { toolNumber, type, description, manufacturer, comment, range, location, controlInterval, lastControlDate, updatedAt: Date.now() };
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const saveUpdate = () => {
    measuringToolsDB.findOne({ toolNumber, _id: { $ne: id } }, (findErr, duplicate) => {
      if (findErr) return res.status(500).json({ error: "Kunde inte kontrollera verktygsnumret." });
      if (duplicate) return res.status(409).json({ error: "Verktygsnumret används redan." });
      measuringToolsDB.update({ _id: id }, { $set: fields }, {}, (updateErr, count) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte uppdatera verktyget." });
        if (!count) return res.status(404).json({ error: "Verktyget hittades inte." });
        recordPluginApiAudit(req, "Uppdaterade mätverktyg via plugin-API", "MeasuringTool", id, toolNumber);
        io.emit("measuringToolsUpdated");
        res.set("Cache-Control", "no-store");
        res.json({ ok: true, operation: "measuring-tools.write", action, id });
      });
    });
  };
  if (action === "update") {
    if (!id || id.length > 100) return res.status(400).json({ error: "Ett giltigt verktygs-ID krävs vid update." });
    return saveUpdate();
  }
  measuringToolsDB.findOne({ toolNumber }, (findErr, existing) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte kontrollera verktygsnumret." });
    if (existing) return res.status(409).json({ error: "Verktygsnumret finns redan." });
    const record = { ...fields, status: "Disponibel", activeLoan: null, reservation: null, loanHistory: [], controlHistory: [], reservationHistory: [], createdAt: Date.now() };
    measuringToolsDB.insert(record, (insertErr, saved) => {
      if (insertErr) return res.status(500).json({ error: "Kunde inte skapa verktyget." });
      recordPluginApiAudit(req, "Skapade mätverktyg via plugin-API", "MeasuringTool", saved._id, saved.toolNumber, 201);
      io.emit("measuringToolsUpdated");
      res.set("Cache-Control", "no-store");
      res.status(201).json({ ok: true, operation: "measuring-tools.write", action, id: saved._id, toolNumber: saved.toolNumber });
    });
  });
});

// Registrera inbyggda plugins från det gemensamma pluginregistret.
// Befintliga poster lämnas orörda så att administratörens aktiveringsval bevaras.
for (const builtin of BUILTIN_PLUGINS) {
  pluginsDB.findOne({ id: builtin.id }, (err, existing) => {
    if (err || existing) return;
    pluginsDB.insert({
      ...builtin,
      source: "builtin",
      enabled: true,
      hasServerCode: false,
      serverCodeApproved: false,
      installedAt: new Date().toISOString(),
    }, (insertError) => {
      if (insertError) console.error("Kunde inte registrera inbyggt plugin:", builtin.id, insertError);
    });
  });
}

const pluginArchiveUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
}).single("plugin");

function getPublicLoanSettings(callback) {
  pluginsDB.findOne({ id: "measuring-tools" }, (err, plugin) => {
    if (err) return callback(err);
    callback(null, {
      // Publik utlåning ska vara avstängd om pluginregistret saknar posten.
      pluginEnabled: plugin?.enabled === true,
      publicLoanMenuEnabled: plugin?.publicLoanMenuEnabled !== false,
      publicLoanPageEnabled: plugin?.publicLoanPageEnabled !== false,
    });
  });
}

app.get("/plugins/public-status", (req, res) => {
  getPublicLoanSettings((err, settings) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa lånesidans inställningar." });
    res.set("Cache-Control", "no-store");
    res.json({ enabled: settings.pluginEnabled && settings.publicLoanPageEnabled });
  });
});

app.get("/plugins/active", requireAuth, (req, res) => {
  pluginsDB.find({}, (err, storedPlugins) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa aktiva plugins." });
    const plugins = withBuiltinPluginDefaults(storedPlugins)
      .filter((plugin) => plugin.id !== "document-control")
      .filter((plugin) => plugin.enabled === true && plugin.hasServerCode !== true);
    res.set("Cache-Control", "no-store");
    res.json({ plugins: plugins.map(toPublicPluginRecord) });
  });
});

app.get("/plugins/manage", requireAuth, requireSuAdmin, (req, res) => {
  pluginsDB.find({}, (err, storedPlugins) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa installerade plugins." });
    const plugins = withBuiltinPluginDefaults(storedPlugins)
      .filter((plugin) => plugin.id !== "document-control")
      .sort((a, b) => String(a.name).localeCompare(String(b.name), "sv"));
    res.json({ plugins: plugins.map((plugin) => toPublicPluginRecord(plugin, { includeAdminDetails: true })) });
  });
});

app.post("/plugins/install", requireAuth, requireSuAdmin, (req, res, next) => {
  pluginArchiveUpload(req, res, async (uploadError) => {
    if (uploadError) return res.status(400).json({ error: uploadError.message || "Kunde inte ta emot ZIP-filen." });
    if (!req.file) return res.status(400).json({ error: "Välj en ZIP-fil." });
    if (path.extname(req.file.originalname || "").toLowerCase() !== ".zip") {
      return res.status(415).json({ error: "Pluginet måste laddas upp som en ZIP-fil." });
    }

    let installed;
    try {
      installed = await installPluginArchive(req.file.buffer, pluginInstallDir);
      if (BUILTIN_PLUGINS.some((builtin) => builtin.id === installed.id)) {
        await fs.promises.rm(path.join(pluginInstallDir, installed.id), { recursive: true, force: true }).catch(() => {});
        return res.status(409).json({ error: "Detta ID används redan av ett inbyggt Pulstavla-plugin." });
      }
      pluginsDB.findOne({ id: installed.id }, async (findError, existingPlugin) => {
        if (findError || existingPlugin) {
          await fs.promises.rm(path.join(pluginInstallDir, installed.id), { recursive: true, force: true }).catch(() => {});
          return res.status(existingPlugin ? 409 : 500).json({ error: existingPlugin ? "Ett plugin med detta ID är redan registrerat." : "Kunde inte kontrollera pluginregistret." });
        }
        pluginsDB.insert({ ...installed, source: "zip" }, async (dbError, saved) => {
          if (dbError) {
            await fs.promises.rm(path.join(pluginInstallDir, installed.id), { recursive: true, force: true }).catch(() => {});
            return res.status(500).json({ error: "Pluginet packades upp men kunde inte registreras." });
          }
          auditLogDB.insert({
          timestamp: Date.now(), actor: req.user.name || req.user.username,
          actorId: req.user.id, actorRole: req.user.role,
          action: "Installerade plugin", area: "plugins", entityType: "Plugin",
          entityId: saved.id, entityLabel: saved.name, method: "POST", statusCode: 201,
        });
        res.status(201).json({
          success: true,
          plugin: toPublicPluginRecord(saved),
          message: saved.hasServerCode
            ? "Pluginets gränssnittsfiler installerades. Serverkod har spärrats och kräver separat granskning och driftsättning."
            : "Pluginet installerades. Aktivera det när du vill göra det tillgängligt i menyn.",
          });
        });
      });
    } catch (error) {
      return res.status(400).json({ error: error.message || "Pluginpaketet kunde inte installeras." });
    }
  });
});

app.put("/plugins/:id/enabled", requireAuth, requireSuAdmin, (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  const enabled = req.body?.enabled === true;
  pluginsDB.findOne({ id }, (findError, plugin) => {
    if (findError) return res.status(500).json({ error: "Kunde inte läsa pluginet." });
    if (!plugin) return res.status(404).json({ error: "Pluginet hittades inte." });
    if (plugin.hasServerCode) return res.status(409).json({ error: "Plugin med serverkod kan inte aktiveras från ett ZIP-paket. Serverdelen måste granskas och integreras separat i en betrodd serverversion." });
    pluginsDB.update({ id }, { $set: { enabled, updatedAt: new Date().toISOString(), updatedBy: req.user.id } }, {}, (updateError) => {
      if (updateError) return res.status(500).json({ error: "Kunde inte ändra pluginets status." });
      auditLogDB.insert({
        timestamp: Date.now(), actor: req.user.name || req.user.username,
        actorId: req.user.id, actorRole: req.user.role,
        action: enabled ? "Aktiverade plugin" : "Inaktiverade plugin",
        area: "plugins", entityType: "Plugin", entityId: id,
        entityLabel: plugin.name, method: "PUT", statusCode: 200,
      });
      res.json({ success: true, enabled, message: enabled ? "Pluginet aktiverades." : "Pluginet inaktiverades." });
    });
  });
});

// Godkända behörigheter sparas separat från manifestets önskemål.
// Detta registrerar endast administratörens beslut; det ger ännu ingen API-åtkomst.
app.put("/plugins/:id/permissions", requireAuth, requireSuAdmin, (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  const requested = req.body?.permissions;
  if (!Array.isArray(requested) || requested.length > 20 || requested.some((permission) => typeof permission !== "string")) {
    return res.status(400).json({ error: "Skicka en lista med godkända behörighets-ID:n." });
  }
  const approvedPermissions = [...new Set(requested)];
  if (approvedPermissions.some((permission) => !Object.hasOwn(PLUGIN_PERMISSION_CATALOG, permission))) {
    return res.status(400).json({ error: "Listan innehåller en behörighet som Pulstavlan inte stöder." });
  }
  pluginsDB.findOne({ id }, (findError, plugin) => {
    if (findError) return res.status(500).json({ error: "Kunde inte läsa pluginet." });
    if (!plugin) return res.status(404).json({ error: "Pluginet hittades inte." });
    const requestedPermissions = Array.isArray(plugin.permissions) ? plugin.permissions : [];
    const notRequested = approvedPermissions.filter((permission) => !requestedPermissions.includes(permission));
    if (notRequested.length) return res.status(400).json({ error: "Ett plugin kan endast få godkända behörigheter som det självt har begärt." });
    const previous = Array.isArray(plugin.approvedPermissions) ? plugin.approvedPermissions : [];
    const added = approvedPermissions.filter((permission) => !previous.includes(permission));
    const removed = previous.filter((permission) => !approvedPermissions.includes(permission));
    pluginsDB.update({ id }, {
      $set: { approvedPermissions, permissionsReviewedAt: new Date().toISOString(), permissionsReviewedBy: req.user.id },
    }, {}, (updateError) => {
      if (updateError) return res.status(500).json({ error: "Kunde inte spara pluginets behörighetsbeslut." });
      auditLogDB.insert({
        timestamp: Date.now(), actor: req.user.name || req.user.username,
        actorId: req.user.id, actorRole: req.user.role,
        action: "Ändrade pluginbehörigheter", area: "plugins",
        entityType: "Plugin", entityId: id, entityLabel: plugin.name,
        method: "PUT", statusCode: 200,
        details: [
          ...added.map((permission) => "Godkände: " + permission),
          ...removed.map((permission) => "Återkallade: " + permission),
        ],
      });
      res.json({ success: true, approvedPermissions, message: "Behörighetsbeslutet sparades. Behörigheterna ger ännu ingen åtkomst till Pulstavlans data." });
    });
  });
});
app.put("/plugins/:id/public-access", requireAuth, requireSuAdmin, (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  if (id !== "measuring-tools") return res.status(404).json({ error: "Pluginet har inga publika åtkomstinställningar." });
  const publicLoanMenuEnabled = req.body?.publicLoanMenuEnabled === true;
  const publicLoanPageEnabled = req.body?.publicLoanPageEnabled === true;
  pluginsDB.update({ id }, {
    $set: { publicLoanMenuEnabled, publicLoanPageEnabled, updatedAt: new Date().toISOString(), updatedBy: req.user.id },
  }, {}, (updateError, count) => {
    if (updateError) return res.status(500).json({ error: "Kunde inte spara inställningarna för den publika lånesidan." });
    if (!count) return res.status(404).json({ error: "Mätverktygspluginet hittades inte i registret." });
    auditLogDB.insert({
      timestamp: Date.now(), actor: req.user.name || req.user.username,
      actorId: req.user.id, actorRole: req.user.role,
      action: "Ändrade publik åtkomst för mätverktyg", area: "plugins",
      entityType: "Plugin", entityId: id, entityLabel: "Mätverktyg",
      method: "PUT", statusCode: 200,
      details: [
        `Menyval Låna mätverktyg: ${publicLoanMenuEnabled ? "på" : "av"}`,
        `Publik sida /låna: ${publicLoanPageEnabled ? "på" : "av"}`,
      ],
    });
    res.json({ success: true, publicLoanMenuEnabled, publicLoanPageEnabled });
  });
});

app.put("/plugins/:id/server-approval", requireAuth, requireSuAdmin, (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  const approved = req.body?.approved === true;
  pluginsDB.findOne({ id }, (findError, plugin) => {
    if (findError) return res.status(500).json({ error: "Kunde inte läsa pluginet." });
    if (!plugin) return res.status(404).json({ error: "Pluginet hittades inte." });
    if (!plugin.hasServerCode) return res.status(400).json({ error: "Pluginet innehåller ingen serverkod att granska." });
    pluginsDB.update({ id }, {
      $set: {
        serverCodeApproved: approved,
        serverCodeReviewedAt: approved ? new Date().toISOString() : null,
        serverCodeReviewedBy: approved ? req.user.id : null,
      },
    }, {}, (updateError) => {
      if (updateError) return res.status(500).json({ error: "Kunde inte spara serverkodens granskningsstatus." });
      auditLogDB.insert({
        timestamp: Date.now(), actor: req.user.name || req.user.username,
        actorId: req.user.id, actorRole: req.user.role,
        action: approved ? "Godkände granskning av plugin-serverkod" : "Återkallade granskning av plugin-serverkod",
        area: "plugins", entityType: "Plugin", entityId: id,
        entityLabel: plugin.name, method: "PUT", statusCode: 200,
      });
      res.json({
        success: true,
        approved,
        message: approved
          ? "Granskningen registrerades. Serverkoden körs fortfarande inte från ZIP-filen och måste integreras separat i en betrodd serverversion."
          : "Serverkodens granskningsstatus återkallades.",
      });
    });
  });
});

app.delete("/plugins/:id", requireAuth, requireSuAdmin, (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  pluginsDB.findOne({ id }, async (findError, plugin) => {
    if (findError) return res.status(500).json({ error: "Kunde inte läsa pluginet." });
    if (!plugin) return res.status(404).json({ error: "Pluginet hittades inte." });
    if (plugin.source === "builtin") return res.status(409).json({ error: "Inbyggda plugins kan inte avinstalleras. De kan endast inaktiveras." });
    try {
      await fs.promises.rm(path.join(pluginInstallDir, id), { recursive: true, force: true });
    } catch {
      return res.status(500).json({ error: "Pluginets programfiler kunde inte tas bort." });
    }
    pluginsDB.remove({ id }, {}, (removeError) => {
      if (removeError) return res.status(500).json({ error: "Programfilerna togs bort men pluginregistret kunde inte uppdateras." });
      auditLogDB.insert({
        timestamp: Date.now(), actor: req.user.name || req.user.username,
        actorId: req.user.id, actorRole: req.user.role,
        action: "Avinstallerade plugin", area: "plugins", entityType: "Plugin",
        entityId: id, entityLabel: plugin.name, method: "DELETE", statusCode: 200,
      });
      res.json({ success: true });
    });
  });
});

// Begränsade webbläsarbibliotek som används av statiska pluginer.
app.get("/plugin-vendor/:file", (req, res) => {
  const vendorFiles = {
    "jspdf.umd.min.js": path.join(__dirname, "node_modules", "jspdf", "dist", "jspdf.umd.min.js"),
    "jspdf.plugin.autotable.min.js": path.join(__dirname, "node_modules", "jspdf-autotable", "dist", "jspdf.plugin.autotable.min.js"),
    "pdf-branding.js": path.join(__dirname, "src", "pdfBranding.js"),
  };
  const file = vendorFiles[req.params.file];
  if (!file) return res.sendStatus(404);
  res.set("Cache-Control", "public, max-age=86400");
  res.sendFile(file);
});

// Pluginfiler är statiska tillgångar, inte serverkod. Själva HTML-sidan
// öppnas i en sandboxad iframe utan åtkomst till Pulstavlans DOM eller lagring.
app.get("/plugin-view/:id", (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  pluginsDB.findOne({ id, enabled: true, hasServerCode: { $ne: true } }, (err, plugin) => {
    if (err || !plugin) return res.sendStatus(404);
    res.set("Content-Security-Policy", "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'self'");
    res.set("X-Content-Type-Options", "nosniff");
    const entryPath = path.join(pluginInstallDir, id, plugin.entry || "index.html");
    fs.readFile(entryPath, "utf8", (readError, html) => {
      if (readError) return res.sendStatus(404);
      const baseTag = `<base href="/plugin-assets/${encodeURIComponent(id)}/">`;
      const page = /<head[^>]*>/i.test(html)
        ? html.replace(/<head[^>]*>/i, (head) => head + baseTag)
        : `<!doctype html><html><head>${baseTag}</head><body>${html}</body></html>`;
      res.type("html").send(page);
    });
  });
});

app.use("/plugin-assets/:pluginId", (req, res, next) => {
  const id = String(req.params.pluginId || "").toLowerCase();
  pluginsDB.findOne({ id, enabled: true, hasServerCode: { $ne: true } }, (err, plugin) => {
    if (err || !plugin) return res.sendStatus(404);
    express.static(path.join(pluginInstallDir, id), { index: false, dotfiles: "deny" })(req, res, next);
  });
});


// Beskriv verksamhetshändelser med tydliga namn och begränsade, ofarliga detaljer.
function describeAuditEvent(req) {
  const route = req.path;
  const body = req.body || {};
  const event = {
    action: "",
    area: route.split("/").filter(Boolean)[0] || "system",
    entityType: "",
    entityId: null,
    entityLabel: "",
    details: [],
    changedFields: [],
  };
  const addDetail = (label, value) => {
    if (value === undefined || value === null || value === "") return;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return;
    const text = String(value).trim().slice(0, 160);
    if (text) event.details.push(`${label}: ${text}`);
  };
  const changedKeys = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    return Object.keys(value).filter((key) =>
      !/password|token|secret|employeeNumber|email|image|file|authorization/i.test(key) && !["form", "measurements", "cells", "items", "sections"].includes(key)
    );
  };
  const labels = {
    title: "Titel", category: "Kategori", deadline: "Deadline", responsible: "Ansvarig",
    done: "Klar", sticky: "Fäst", toolNumber: "Verktygsnummer", type: "Typ",
    description: "Benämning", manufacturer: "Tillverkare", range: "Mätområde",
    location: "Placering", controlInterval: "Kontrollintervall", lastControlDate: "Senaste kontroll",
    result: "Resultat", date: "Datum", crossId: "Område", year: "År", month: "Månad",
    machine: "Maskin", week: "Vecka", matprotokollId: "Protokollnummer",
    widgetId: "Widget-ID", textwidgetid: "Widget-ID", role: "Roll", name: "Namn",
  };
  const parts = route.split("/").filter(Boolean);
  if (parts[0] === "public" && parts[1] === "measuring-tools" && parts.length === 4 && ["checkout", "return"].includes(parts[3])) {
    event.area = "measuring-tools";
    event.entityType = "Mätverktyg";
    event.entityId = parts[2];
    event.action = parts[3] === "checkout" ? "Lånade mätverktyg via lånesidan" : "Återlämnade mätverktyg via lånesidan";
  } else if (parts[0] === "measuring-tools" && parts.length === 3 && parts[2] === "reserve" && req.method === "DELETE") {
    event.area = "measuring-tools"; event.entityType = "Mätverktyg"; event.entityId = parts[1];
    event.action = "Hävde reservation av mätverktyg";
  } else if (parts[0] === "measuring-tools" && parts.length === 3 && ["checkout", "return", "reserve", "control"].includes(parts[2]) && req.method === "POST") {
    event.area = "measuring-tools"; event.entityType = "Mätverktyg"; event.entityId = parts[1];
    event.action = ({
      checkout: "Lånade mätverktyg", return: "Återlämnade mätverktyg",
      reserve: "Reserverade mätverktyg", control: "Registrerade kontroll av mätverktyg",
    })[parts[2]];
  } else if (route === "/measuring-tools" && req.method === "POST") {
    event.action = "Skapade mätverktyg"; event.entityType = "Mätverktyg";
  } else if (parts[0] === "measuring-tools" && parts.length === 2 && req.method === "PATCH") {
    event.action = "Ändrade mätverktyg"; event.entityType = "Mätverktyg"; event.entityId = parts[1];
  } else if (route === "/activities" && req.method === "POST") {
    event.action = "Skapade aktivitet"; event.entityType = "Aktivitet";
  } else if (parts[0] === "activities" && parts.length === 2) {
    event.entityType = "Aktivitet"; event.entityId = parts[1];
    event.action = req.method === "PUT" ? "Ändrade aktivitet" : req.method === "DELETE" ? "Raderade aktivitet" : "";
  } else if (parts[0] === "matprotokoll" && parts.length === 2) {
    event.entityType = "Mätprotokoll"; event.entityId = parts[1];
    event.action = req.method === "PUT" ? "Sparade mätprotokoll" : req.method === "DELETE" ? "Raderade mätprotokoll" : "";
  } else if (route === "/documents" && req.method === "POST") {
    event.action = "Laddade upp dokument"; event.entityType = "Dokument";
  } else if (parts[0] === "documents" && parts.length === 2 && req.method === "DELETE") {
    event.action = "Raderade dokument"; event.entityType = "Dokument"; event.entityLabel = decodeURIComponent(parts[1]);
  } else if (route === "/greenCross" && req.method === "POST") {
    event.action = "Ändrade miljö-/säkerhetsregistrering"; event.entityType = "Miljö/Säkerhet";
  } else if (parts[0] === "checklist" && parts.length === 2) {
    event.action = req.method === "POST" ? "Sparade checklista" : req.method === "DELETE" ? "Raderade checklista" : "";
    event.entityType = "Checklista"; event.entityLabel = decodeURIComponent(parts[1]);
  } else if (route === "/widgets" && req.method === "POST") {
    event.action = "Skapade widget"; event.entityType = "Widget";
  } else if (parts[0] === "widgets" && parts.length === 2) {
    event.action = req.method === "PUT" ? "Ändrade widget" : ""; event.entityType = "Widget"; event.entityId = parts[1];
  } else if (route === "/structured-widgets" && req.method === "POST") {
    event.action = "Skapade informationswidget"; event.entityType = "Informationswidget";
  } else if (parts[0] === "structured-widgets" && parts.length === 2) {
    event.action = req.method === "PUT" ? "Ändrade informationswidget" : req.method === "DELETE" ? "Raderade informationswidget" : "";
    event.entityType = "Informationswidget"; event.entityId = parts[1];
  } else if (route === "/users/add" && req.method === "POST") {
    event.action = "Skapade användare"; event.entityType = "Användare";
  } else if (parts[0] === "users" && parts.length === 3 && parts[2] === "role" && req.method === "PUT") {
    event.action = "Ändrade användarroll"; event.entityType = "Användare"; event.entityId = parts[1];
  } else if (parts[0] === "users" && parts.length === 2) {
    event.action = req.method === "PUT" ? "Ändrade användare" : req.method === "DELETE" ? "Raderade användare" : "";
    event.entityType = "Användare"; event.entityId = parts[1];
  } else if (route === "/orders/import" && req.method === "POST") {
    event.action = "Importerade kundorder"; event.entityType = "Kundorder";
  } else if (route === "/production-orders/import" && req.method === "POST") {
    event.action = "Importerade tillverkningsorder"; event.entityType = "Tillverkningsorder";
  } else if (route === "/quality-records/measurement-report" && req.method === "POST") {
    event.action = "Skapade kvalitets-/mätprotokoll"; event.entityType = "Kvalitetsregistrering";
  }
  if (!event.action) return null;

  if (event.entityType === "Mätverktyg") {
    addDetail("Verktygsnummer", body.toolNumber);
    addDetail("Typ", body.type);
    addDetail("Resultat", body.result);
    addDetail("Datum", body.date);
    addDetail("Förfallodatum", body.dueDate);
  } else if (event.entityType === "Aktivitet") {
    addDetail("Aktivitet", body.title);
    addDetail("Kategori", body.category);
    addDetail("Deadline", body.deadline);
    addDetail("Ansvarig", body.responsible);
  } else if (event.entityType === "Mätprotokoll") {
    addDetail("Protokollnummer", body.matprotokollId || event.entityId);
    const formKeys = changedKeys(body.form);
    if (formKeys.length) event.changedFields.push(...formKeys.map((key) => labels[key] || key));
    if (Array.isArray(body.measurements)) addDetail("Antal mätvärden", body.measurements.length);
  } else if (event.entityType === "Miljö/Säkerhet") {
    addDetail("Område", body.crossId); addDetail("Period", [body.year, body.month].filter((v) => v !== undefined).join("-"));
    if (body.cells && typeof body.cells === "object") addDetail("Antal registrerade dagar", Object.keys(body.cells).length);
  } else if (event.entityType === "Checklista") {
    addDetail("Maskin", body.machine || event.entityLabel); addDetail("Vecka", body.week);
  } else if (event.entityType === "Dokument") {
    addDetail("Filnamn", req.file?.filename || req.file?.originalname);
  } else if (event.entityType === "Användare") {
    addDetail("Namn", body.name); addDetail("Roll", body.role);
  } else {
    addDetail("Namn", body.title || body.name);
    addDetail("ID", body.widgetId || body.textwidgetid);
  }

  if (req.method === "PUT" || req.method === "PATCH") {
    const keys = changedKeys(body);
    if (body.form && typeof body.form === "object") keys.push(...changedKeys(body.form).map((key) => `form.${key}`));
    if (body.measurements && Array.isArray(body.measurements)) keys.push("mätvärden");
    if (keys.length) event.changedFields = [...new Set([...event.changedFields, ...keys.map((key) => labels[key] || key)])];
  }

  if (!event.entityLabel) event.entityLabel = body.toolNumber || body.title || body.name || body.widgetId || body.textwidgetid || "";
  if (req.auditEvent && typeof req.auditEvent === "object") {
    Object.assign(event, req.auditEvent);
  }
  if (event.changedFields.length) {
    event.changedFields = [...new Set(event.changedFields)];
    event.details.push(`Fält i uppdateringen: ${event.changedFields.join(", ")}`);
  }
  if (event.entityId && !event.entityLabel) event.details.push(`Objekt-ID: ${event.entityId}`);
  return event;
}

// Registrera bara lyckade verksamhetsändringar. Innehållet i formulär eller filer sparas aldrig.
app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  res.once("finish", () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    const event = describeAuditEvent(req);
    if (!event) return;
    auditLogDB.insert({
      timestamp: Date.now(),
      actor: req.auditEvent?.actorName || req.user?.name || req.user?.username || "Publik lånesida",
      actorId: req.auditEvent?.actorId || req.user?.id || null,
      actorRole: req.user?.role || (req.auditEvent?.actorName ? "public-loan" : null),
      action: event.action,
      area: event.area,
      entityType: event.entityType,
      entityId: event.entityId || null,
      entityLabel: event.entityLabel || "",
      details: event.details || [],
      changedFields: event.changedFields || [],
      endpoint: req.path,
      method: req.method,
      statusCode: res.statusCode,
    }, (err) => {
      if (err) console.error("Kunde inte spara händelselogg:", err);
    });
  });
  next();
});


// Läs inställningar som objekt för interna funktioner.
// autoLogin filtreras alltid bort eftersom den gamla funktionen är avvecklad.
function getSettingsObject(callback) {
  settingsDB.find({}, (err, docs) => {
    if (err) return callback(err);

    const settings = {};
    docs.forEach((setting) => {
      if (setting.key !== "autoLogin") {
        settings[setting.key] = setting.value;
      }
    });

    callback(null, settings);
  });
}

settingsDB.count({}, (err, count) => {
  if (count === 0) {
		const defaults = [
			{
				key: "company",
				value: "Företaget AB",
			},
			{
				key: "system",
				value: {
					apiUrl: "http://api.domain.com",
					wsUrl: "ws://ws.domain.com",
					rotationInterval: 10000,
				},
			},{
				key: "machines",
				value: {
					groups: {
						FRAS: "Fräs",
						SVARV: "Svarv",
						TRUCK: "Truck",
						OVRIGA: "Övriga",
					},
					list: [
						{ name: "Minimill (A01)", group: "FRAS" },
						{ name: "VF2-4axl (B01)", group: "FRAS" },
						{ name: "EC1600 (C01)", group: "FRAS" },
						{ name: "SL30 (E01)", group: "SVARV" },
						{ name: "SL20 (E02)", group: "SVARV" },
						{ name: "Planslip Chevalier (F02)", group: "OVRIGA" },
						{ name: "Kalmar Truck", group: "TRUCK" },
					],
				},
			},
			{
				key: "checklists",
				value: {
					FRAS: {
						weekly: {
							title: "Veckokontroll / Weekly check",
							tasks: [
								"Kolla oljenivån / Check oil levels",
							],
						},
						monthly: {
							title: "Månadskontroll / Monthly check",
							tasks: [
								"Kontrollera nödstopp / Check emergency stop",
							],
						},
						halfyear: {
							title: "Halvårs kontroll / Halfyear check",
							tasks: [
								"Inventera och släng onödigt / Take inventory and throw away unnecessary things",
							],
						},
						yearly: {
							title: "Årlig kontroll / Yearly check",
							tasks: [
								"Kolla oljefilter / Check oil filter",
								"Kontrollera luftfilter / Check air filter",
							],
						},
					},
				},
			},
		];

    settingsDB.insert(defaults, () => {
      console.log("Standardinställningar skapade");
    });
  } else {
    // Ta bort äldre autoLogin-poster som kan innehålla lösenord i klartext.
    settingsDB.remove({ key: "autoLogin" }, { multi: true }, (removeErr, removed) => {
      if (removeErr) {
        console.error("Kunde inte rensa gamla autoLogin-uppgifter:", removeErr);
      } else {
        if (removed) console.log("Gamla autoLogin-inställningar rensades.");
        // Skriv om NeDB-filen så att borttagna klartextlösenord inte ligger kvar i gamla data-block.
        settingsDB.persistence.compactDatafile();
      }
    });
  }
});

import xlsx from "xlsx";

/* ---------------- KUNDORDER DATABASE ---------------- */
const ordersDB = new Datastore({
  filename: path.join(DB_DIR, "orders.db"),
  autoload: true,
});
ordersDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 90000);

/* ---------------- TILLVERKNINGSORDER DATABASE ---------------- */
const productionOrdersDB = new Datastore({
  filename: path.join(DB_DIR, "productionOrders.db"),
  autoload: true,
});
productionOrdersDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 120000);

app.get("/audit-log", requireAuth, requireSuAdmin, (req, res) => {
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 200;
  auditLogDB.find({ entityType: { $exists: true } }).sort({ timestamp: -1 }).limit(limit).exec((err, events) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa händelseloggen." });
    res.set("Cache-Control", "no-store");
    res.json(events || []);
  });
});

app.get("/settings", requireAuth, (req, res) => {
  settingsDB.find({}, (err, docs) => {
    if (err)
      return res.status(500).json({ error: "Kunde inte läsa inställningar" });

    // returnera som objekt istället för array
    const settings = {};
    docs.forEach(s => {
      if (s.key !== "autoLogin" && s.key !== "mcpAllowedUsers" && s.key !== "maintenanceMode") settings[s.key] = s.value;
    });

    res.json(settings);
  });
});

app.get("/settings/:key", requireAuth, requireAdmin, (req, res) => {
  const { key } = req.params;
  if (key === "autoLogin" || key === "maintenanceMode") return res.sendStatus(404);

  settingsDB.findOne({ key }, (err, doc) => {
    if (err)
      return res.status(500).json({ error: "DB-fel" });
    if (!doc)
      return res.status(404).json({ error: "Inställning saknas" });

    res.json(doc.value);
  });
});

app.put("/settings/:key", requireAuth, requireAdmin, (req, res) => {
  const { key } = req.params;
  if (key === "autoLogin" || key === "maintenanceMode") return res.sendStatus(410);
  if (!["machines", "checklists", "system", "quickLinkUrl", "quickLinkLabel", "dashboards"].includes(key) && req.user.role !== "suAdmin") {
    return res.status(403).json({ error: "Endast suAdmin får ändra dessa inställningar." });
  }
  const { value } = req.body;

  if (value === undefined) {
    return res.status(400).json({ error: "value saknas" });
  }

  settingsDB.update(
    { key },
    { $set: { key, value, updatedAt: Date.now() } },
    { upsert: true },
    (err) => {
      if (err)
        return res.status(500).json({ error: "Kunde inte spara inställning" });

      io.emit("settingsUpdated", { key, value });
      res.json({ success: true, key, value });
    }
  );
});

/* ---------------- CHATGPT / MCP SERVER SETTINGS ---------------- */

// MCP är inaktivt som standard om inställningen saknas.
function getMcpServerEnabled(callback) {
  settingsDB.findOne({ key: "mcpServerEnabled" }, (err, setting) => {
    if (err) return callback(err);
    callback(null, setting ? setting.value === true : false);
  });
}

app.get("/mcp/config", requireAuth, requireAdmin, (req, res) => {
  getMcpServerEnabled((err, enabled) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa MCP-inställningen." });
    res.set("Cache-Control", "no-store");
    res.json({ enabled });
  });
});

app.put("/mcp/config", requireAuth, requireSuAdmin, (req, res) => {
  if (typeof req.body?.enabled !== "boolean") {
    return res.status(400).json({ error: "enabled måste vara true eller false." });
  }
  const enabled = req.body.enabled;
  settingsDB.update(
    { key: "mcpServerEnabled" },
    { $set: { key: "mcpServerEnabled", value: enabled, updatedAt: Date.now(), updatedBy: req.user.id } },
    { upsert: true },
    (err) => {
      if (err) return res.status(500).json({ error: "Kunde inte spara MCP-inställningen." });
      io.emit("settingsUpdated", { key: "mcpServerEnabled", value: enabled });
      res.json({ success: true, enabled });
    }
  );
});
// Returnerar endast den inloggade användarens egen AI/MCP-behörighet.
app.get("/mcp/my-access", requireAuth, (req, res) => {
  settingsDB.findOne({ key: "mcpAllowedUsers" }, (accessErr, setting) => {
    if (accessErr) return res.status(500).json({ error: "Kunde inte läsa AI-behörighet." });
    getMcpServerEnabled((enabledErr, enabled) => {
      if (enabledErr) return res.status(500).json({ error: "Kunde inte läsa MCP-inställningen." });
      const allowedIds = Array.isArray(setting?.value) ? setting.value.map(String) : [];
      const canConnect = Boolean(mcpOAuth?.issuer) && enabled && allowedIds.includes(String(req.user.id));
      res.set("Cache-Control", "no-store");
      if (!canConnect) return res.json({ canConnect: false, connected: false });
      mcpOAuth.getConnectionStatus([req.user.id])
        .then((connectionStatus) => {
          res.json({
            canConnect: true,
            connected: connectionStatus[String(req.user.id)] === true,
            mcpUrl: `${mcpOAuth.issuer}/mcp`,
          });
        })
        .catch((statusErr) => {
          console.error("Kunde inte läsa AI-anslutningsstatus:", statusErr);
          res.status(500).json({ error: "Kunde inte läsa AI-anslutningsstatus." });
        });
    });
  });
});

/* ---------------- CHATGPT / MCP ACCESS CONTROL ---------------- */

// Endast administratörer får hantera vilka Pulstavla-konton som får ansluta till MCP.
// Listan är privat och exponeras inte via den generella /settings-endpointen.
app.get("/mcp/access", requireAuth, requireAdmin, (req, res) => {
  settingsDB.findOne({ key: "mcpAllowedUsers" }, (settingsErr, setting) => {
    if (settingsErr) return res.status(500).json({ error: "Kunde inte läsa MCP-behörigheter." });
    usersDB.find({}, (usersErr, users) => {
      if (usersErr) return res.status(500).json({ error: "Kunde inte läsa användare." });
      const allowedIds = Array.isArray(setting?.value) ? setting.value : [];
      res.set("Cache-Control", "no-store");
      mcpOAuth.getConnectionStatus(users.map((user) => user._id))
        .then((connectionStatus) => {
          res.json({
            userIds: allowedIds,
            connectionStatus,
            users: users.map(({ _id, username, name, role }) => ({ _id, username, name, role })),
          });
        })
        .catch((statusErr) => {
          console.error("Kunde inte läsa MCP-anslutningsstatus:", statusErr);
          res.status(500).json({ error: "Kunde inte läsa MCP-anslutningsstatus." });
        });
    });
  });
});

app.put("/mcp/access", requireAuth, requireSuAdmin, (req, res) => {
  const userIds = req.body?.userIds;
  if (!Array.isArray(userIds) || userIds.some((id) => typeof id !== "string" || !id.trim())) {
    return res.status(400).json({ error: "userIds måste vara en lista med användar-ID:n." });
  }
  const uniqueIds = [...new Set(userIds)];
  usersDB.find({ _id: { $in: uniqueIds } }, (usersErr, users) => {
    if (usersErr) return res.status(500).json({ error: "Kunde inte verifiera valda användare." });
    if (users.length !== uniqueIds.length) {
      return res.status(400).json({ error: "En eller flera valda användare finns inte längre." });
    }
    settingsDB.update(
      { key: "mcpAllowedUsers" },
      { $set: { key: "mcpAllowedUsers", value: uniqueIds, updatedAt: Date.now(), updatedBy: req.user.id } },
      { upsert: true },
      (updateErr) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte spara MCP-behörigheter." });
        io.emit("settingsUpdated", { key: "mcpAllowedUsers", value: uniqueIds });
        res.json({ success: true, userIds: uniqueIds });
      }
    );
  });
});

/* ---------------- GENERELLA MEDDELANDEN / AVISERINGAR ---------------- */

// Hämta den inloggade användarens inkorg.
app.get("/notifications", requireAuth, (req, res) => {
  notificationsDB.find({ recipientId: req.user.id }).sort({ createdAt: -1 }).exec((err, messages) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa meddelanden." });
    res.json(messages);
  });
});

// Antal olästa meddelanden till menyindikatorn.
app.get("/notifications/unread-count", requireAuth, (req, res) => {
  notificationsDB.count({ recipientId: req.user.id, readAt: null }, (err, count) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa aviseringar." });
    res.json({ count });
  });
});

// Administratörer får en begränsad lista över mottagare.
app.get("/notifications/users", requireAuth, requireAdmin, (req, res) => {
  usersDB.find({}, (err, users) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa användare." });
    res.json(users.map(({ _id, username, name }) => ({ _id, username, name })));
  });
});

// Skicka ett internt meddelande till valda användare eller alla användare.
app.post("/notifications", requireAuth, requireAdmin, (req, res) => {
  const title = typeof req.body.title === "string" ? req.body.title.trim() : "";
  const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
  const priority = ["info", "important", "urgent"].includes(req.body.priority) ? req.body.priority : "info";
  const recipientIds = Array.isArray(req.body.recipientIds) ? [...new Set(req.body.recipientIds.filter((id) => typeof id === "string" && id))] : [];
  const sendToAll = req.body.sendToAll === true;

  if (!title || title.length > 120 || !message || message.length > 4000) {
    return res.status(400).json({ error: "Ange rubrik och meddelande (max 120 respektive 4000 tecken)." });
  }
  if (!sendToAll && recipientIds.length === 0) {
    return res.status(400).json({ error: "Välj minst en mottagare." });
  }

  const findRecipients = (callback) => {
    if (sendToAll) {
      usersDB.find({}, (err, users) => callback(err, users || []));
    } else {
      usersDB.find({ _id: { $in: recipientIds } }, (err, users) => callback(err, users || []));
    }
  };

  findRecipients((err, users) => {
    if (err) return res.status(500).json({ error: "Kunde inte hitta mottagare." });
    if (!users.length) return res.status(400).json({ error: "Inga giltiga mottagare hittades." });
    const createdAt = Date.now();
    const docs = users.map((recipient) => ({
      recipientId: recipient._id,
      title,
      message,
      priority,
      senderId: req.user.id,
      senderName: req.user.name || req.user.username,
      createdAt,
      readAt: null,
    }));
    notificationsDB.insert(docs, (insertErr, inserted) => {
      if (insertErr) return res.status(500).json({ error: "Kunde inte spara meddelandet." });

      res.status(201).json({ success: true, count: inserted.length });
    });
  });
});

// Markera ett meddelande som läst – endast mottagaren kan ändra det.
app.patch("/notifications/:id/read", requireAuth, (req, res) => {
  notificationsDB.update(
    { _id: req.params.id, recipientId: req.user.id, readAt: null },
    { $set: { readAt: Date.now() } },
    {},
    (err, changed) => {
      if (err) return res.status(500).json({ error: "Kunde inte uppdatera meddelandet." });
      if (!changed) return res.status(404).json({ error: "Meddelandet hittades inte eller är redan läst." });
      res.json({ success: true });
    }
  );
});

app.patch("/notifications/read-all", requireAuth, (req, res) => {
  notificationsDB.update(
    { recipientId: req.user.id, readAt: null },
    { $set: { readAt: Date.now() } },
    { multi: true },
    (err, changed) => {
      if (err) return res.status(500).json({ error: "Kunde inte uppdatera meddelandena." });
      res.json({ success: true, count: changed });
    }
  );
});

// Mottagaren kan endast radera sina egna meddelanden som redan är lästa.
app.delete("/notifications/read", requireAuth, (req, res) => {
  notificationsDB.remove(
    { recipientId: req.user.id, readAt: { $ne: null } },
    { multi: true },
    (err, removed) => {
      if (err) return res.status(500).json({ error: "Kunde inte ta bort lästa meddelanden." });
      res.json({ success: true, count: removed });
    }
  );
});

app.delete("/notifications/:id", requireAuth, (req, res) => {
  notificationsDB.remove(
    { _id: req.params.id, recipientId: req.user.id, readAt: { $ne: null } },
    {},
    (err, removed) => {
      if (err) return res.status(500).json({ error: "Kunde inte ta bort meddelandet." });
      if (!removed) return res.status(404).json({ error: "Meddelandet hittades inte eller är inte läst." });
      res.json({ success: true });
    }
  );
});

// Endpoint för att lista dokumenten
app.get("/documents", requireAuth, (req, res) => {
  const dir = docsDir;

  fs.readdir(dir, { withFileTypes: true }, (err, entries) => {
    if (err) {
      return res.status(500).json({ error: err.message });
    }

    const allowedExtensions = [
      "pdf", "doc", "docx", "xls", "xlsx", "png", "jpg", "jpeg", "md"
    ];

    const documents = entries
      .filter(e => e.isFile() && !e.name.startsWith("revision-"))
      .filter(e => {
        const ext = path.extname(e.name).slice(1).toLowerCase();
        return allowedExtensions.includes(ext);
      })
      .map((file, index) => ({
        id: index + 1,
        name: file.name,
        url: `/documents/${encodeURIComponent(file.name)}`
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "sv"));

    res.json(documents);
  });
});

app.get("/uploads/:name", requireAuth, (req, res) => {
  const fileName = path.basename(req.params.name);
  if (!fileName || fileName !== req.params.name) return res.sendStatus(400);
  res.sendFile(fileName, { root: uploadDir, dotfiles: "deny" }, (err) => {
    if (err && !res.headersSent) res.sendStatus(err.statusCode === 404 ? 404 : 500);
  });
});

app.get("/documents/:name", requireAuth, (req, res) => {
  const fileName = path.basename(req.params.name);
  if (!fileName || fileName !== req.params.name) return res.sendStatus(400);
  res.sendFile(fileName, { root: docsDir, dotfiles: "deny" }, (err) => {
    if (err && !res.headersSent) res.sendStatus(err.statusCode === 404 ? 404 : 500);
  });
});

// Return true when a filename belongs to a registered document or a stored revision.
function isControlledDocumentFile(fileName, callback) {
  documentControlDB.findOne({ $or: [{ fileName }, { currentFileName: fileName }] }, (err, documentRecord) => {
    if (err || documentRecord) return callback(err, Boolean(documentRecord));
    documentControlDB.findOne({ recordType: "revision", fileName }, (revisionErr, revision) => callback(revisionErr, Boolean(revision)));
  });
}

/* Ladda upp dokument till docs med originalnamnet */
app.post("/documents", requireAuth, requireAdmin, (req, res, next) => {
  // Use the shared application data directory.

  fs.mkdirSync(docsDir, { recursive: true });

  const docsStorage = multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, docsDir);
    },
    filename: (req, file, cb) => {
      // Busboy tolkar multipart-filnamn som Latin-1 som standard.
      // Webbläsare skickar UTF-8-bytes, så avkoda innan filen sparas.
      const decodedName = Buffer.from(file.originalname, "latin1").toString("utf8");
      const originalName = path.basename(decodedName);
      if (!originalName || originalName !== decodedName) return cb(new Error("Ogiltigt filnamn."));
      isControlledDocumentFile(originalName, (lookupErr, controlled) => {
        if (lookupErr) return cb(lookupErr);
        if (controlled) return cb(new Error("Filen tillhör ett dokument som är registrerat i dokumentstyrningen. Skapa en ny revision där i stället."));
        cb(null, originalName);
      });
    }
  });

  const docsUpload = multer({
    storage: docsStorage,
    limits: { fileSize: 5 * 1024 * 1024 }
  }).single("file");

  docsUpload(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: "Filen får vara högst 5 MB."
        });
      }

      return res.status(400).json({
        error: err.message
      });
    }

    if (!req.file) {
      return res.status(400).json({
        error: "Ingen fil skickades."
      });
    }

    validateUploadedFile(documentFileTypes)(req, res, (validationErr) => {
      if (validationErr) return next(validationErr);
      res.status(201).json({
        message: "Dokumentet laddades upp.",
        name: req.file.filename,
        url: `/documents/${encodeURIComponent(req.file.filename)}`
      });
    });
  });
});

/* Ta bort dokument från docs */
app.delete("/documents/:name", requireAuth, requireAdmin, (req, res) => {
  const fileName = path.basename(req.params.name);
  const filePath = path.join(docsDir, fileName);
  // Use the shared application data directory.

  // Säkerställ att filen ligger direkt i docs-mappen
  if (!fileName || fileName !== req.params.name || path.dirname(filePath) !== docsDir) {
    return res.status(400).json({ error: "Ogiltigt filnamn." });
  }

  isControlledDocumentFile(fileName, (lookupErr, controlled) => {
    if (lookupErr) return res.status(500).json({ error: "Kunde inte kontrollera dokumentets skyddsstatus." });
    if (controlled) return res.status(409).json({ error: "Filen tillhör ett registrerat dokument eller en revision och kan inte tas bort här. Hantera dokumentet i Dokumentstyrning." });

    fs.unlink(filePath, (err) => {
    if (err) {
      if (err.code === "ENOENT") {
        return res.status(404).json({
          error: "Dokumentet hittades inte."
        });
      }

      console.error("Fel vid borttagning av dokument:", err);

      return res.status(500).json({
        error: "Kunde inte ta bort dokumentet."
      });
    }

    res.json({
      message: "Dokumentet togs bort.",
      name: fileName
    });
    });
  });
});

/* ---------------- LUNCH MENU (weekly, cached) ---------------- */
const LUNCH_SOURCE_URL = "https://www.smakrikt.se/";
const LUNCH_META_PATH = path.join(uploadDir, "lunch-meta.json");
// Extension varies week to week (webp, jpg, png have all shown up), so the
// cache filename is built dynamically from whatever the source actually is —
// see refreshLunchCache().
const LUNCH_IMAGE_BASENAME = "lunch-current";
const LUNCH_CACHE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
let lunchRefreshPromise = null;

function refreshLunchCacheOnce() {
  if (!lunchRefreshPromise) {
    lunchRefreshPromise = refreshLunchCache().finally(() => {
      lunchRefreshPromise = null;
    });
  }
  return lunchRefreshPromise;
}

async function refreshLunchCache() {
  const res = await fetch(LUNCH_SOURCE_URL);
  if (!res.ok) throw new Error(`HTTP ${res.status} vid hämtning av startsidan`);
  const html = await res.text();

  // Hitta den bildadress som Smakrikt för närvarande publicerar.
  const $ = load(html);
  let imageUrl = null;
  $("img").each((_, el) => {
    const src = $(el).attr("src") || $(el).attr("data-src");
    if (src && /Smakrikt-lunch-v\d+(?:_\d+)?-\d{4}\.(webp|jpg|jpeg|png)/i.test(src)) {
      imageUrl = new URL(src, LUNCH_SOURCE_URL).href;
    }
  });
  if (!imageUrl) throw new Error("Kunde inte hitta veckans meny-bild");

  const now = new Date();
  const previousMeta = await readLunchMeta();
  const previousImagePath = previousMeta?.imageFile
    ? path.join(uploadDir, previousMeta.imageFile)
    : null;
  let previousImageExists = false;
  if (previousImagePath) {
    try {
      await fs.promises.access(previousImagePath, fs.constants.R_OK);
      previousImageExists = true;
    } catch {}
  }

  // Om Smakrikt fortfarande publicerar samma bild behöver vi inte ladda ner
  // den igen. Uppdatera bara tidpunkten då källan senast kontrollerades.
  // Samma källa och befintlig fil: uppdatera bara kontrolltidpunkten.

  if (previousMeta?.sourceUrl === imageUrl && previousImageExists) {
    const checkedMeta = {
      ...previousMeta,
      week: now.getWeek(),
      year: now.getFullYear(),
      checkedAt: now.toISOString(),
    };
    await fs.promises.writeFile(LUNCH_META_PATH, JSON.stringify(checkedMeta, null, 2));
    return checkedMeta;
  }

  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) throw new Error(`HTTP ${imgRes.status} vid hämtning av bild`);
  const buffer = Buffer.from(await imgRes.arrayBuffer());

  // Behåll bildens riktiga filändelse.
  const ext = path.extname(new URL(imageUrl).pathname) || ".webp";
  const imageFile = `${LUNCH_IMAGE_BASENAME}${ext}`;
  const imagePath = path.join(uploadDir, imageFile);

  const existing = await fs.promises.readdir(uploadDir).catch(() => []);
  await Promise.all(
    existing
      .filter((f) => f.startsWith(LUNCH_IMAGE_BASENAME) && f !== imageFile)
      .map((f) => fs.promises.unlink(path.join(uploadDir, f)).catch(() => {}))
  );

  await fs.promises.writeFile(imagePath, buffer);

  const timestamp = now.toISOString();
  const meta = {
    week: now.getWeek(),
    year: now.getFullYear(),
    imageFile,
    sourceUrl: imageUrl,
    fetchedAt: timestamp,
    checkedAt: timestamp,
  };
  await fs.promises.writeFile(LUNCH_META_PATH, JSON.stringify(meta, null, 2));
  return meta;
}

async function readLunchMeta() {
  try {
    return JSON.parse(await fs.promises.readFile(LUNCH_META_PATH, "utf-8"));
  } catch {
    return null;
  }
}

app.get("/lunch-image/:name", (req, res) => {
  const name = req.params.name;
  if (!/^lunch-current\.(webp|jpg|jpeg|png)$/i.test(name)) return res.sendStatus(404);
  res.sendFile(name, { root: uploadDir }, (err) => {
    if (err && !res.headersSent) res.sendStatus(404);
  });
});

app.get("/lunch", async (req, res) => {
  const now = new Date();
  const currentWeek = now.getWeek();
  const currentYear = now.getFullYear();

  try {
    const meta = await readLunchMeta();
    const checkedAt = meta?.checkedAt || meta?.fetchedAt;
    const lastCheckedAt = checkedAt ? Date.parse(checkedAt) : NaN;
    const isCurrent = meta &&
      meta.week === currentWeek &&
      meta.year === currentYear &&
      Number.isFinite(lastCheckedAt) &&
      Date.now() - lastCheckedAt < LUNCH_CACHE_CHECK_INTERVAL_MS;

    if (isCurrent) {
      return res.json({ imageUrl: `/lunch-image/${meta.imageFile}`, ...meta });
    }

    // Refresh even during the same week, since the source may update its menu.
    // Share one in-flight refresh between simultaneous dashboard requests.
    const freshMeta = await refreshLunchCacheOnce();
    res.json({ imageUrl: `/lunch-image/${freshMeta.imageFile}`, ...freshMeta });
  } catch (err) {
    console.warn("Kunde inte uppdatera lunch-cache:", err.message);
    const meta = await readLunchMeta();
    if (meta) {
      return res.json({ imageUrl: `/lunch-image/${meta.imageFile}`, ...meta, stale: true });
    }
    res.status(502).json({ error: "Kunde inte hämta veckans lunch" });
  }
});

/* ---------------- PRESENCE ENDPOINT ---------------- */
app.get("/presence/users", requireAuth, (req, res) => {
  usersDB.find({}, (err, docs) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa användare" });
    res.json(docs.map(({ password, ...user }) => ({
      _id: user._id,
      username: user.username,
      name: user.name,
      role: user.role,
    })));
  });
});

app.get("/presence", requireAuth, (req, res) => {
  presenceDB.find({}, (err, docs) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa närvaro" });

    // Normalisera svar: maskiner och användare
    const presenceObj = {};
    docs.forEach((p) => {
      // Om det är en maskin (status finns) returnera objekt, annars boolean
      if (p.status) {
        presenceObj[p.username] = {
          status: p.status,
          operator: p.operator || ""
        };
      } else {
        presenceObj[p.username] = {
					present: p.present || false,
					online: p.online || false,
				};
      }
    });

    res.json(presenceObj);
  });
});

app.post("/presence", requireAuth, requireEditor, (req, res) => {
  const { username, present, status, operator } = req.body;

  if (typeof username !== "string" || !username.trim()) {
    return res.status(400).json({ error: "Username saknas" });
  }
  if (operator !== undefined && (typeof operator !== "string" || operator.length > 100)) {
    return res.status(400).json({ error: "Ogiltig operatör" });
  }

  const updatePresence = (updateObj) => {
    presenceDB.update(
      { username },
      { $set: updateObj },
      { upsert: true },
      (err) => {
        if (err) return res.status(500).json({ error: "Kunde inte uppdatera närvaro" });
        io.emit("presenceUpdated", { username, ...updateObj });
        res.json({ success: true, username, ...updateObj });
      }
    );
  };

  // Maskinstatus får bara användas för maskiner som finns i inställningarna.
  if (status !== undefined) {
    if (!["green", "yellow", "red"].includes(status)) {
      return res.status(400).json({ error: "Ogiltig maskinstatus" });
    }
    return getSettingsObject((err, settings) => {
      if (err) return res.status(500).json({ error: "Kunde inte läsa maskiner" });
      const machineExists = (settings.machines?.list || []).some((machine) => machine.name === username);
      if (!machineExists) return res.status(404).json({ error: "Maskinen hittades inte" });
      const updateObj = { status };
      if (operator !== undefined) updateObj.operator = operator;
      updatePresence(updateObj);
    });
  }

  if (typeof present !== "boolean") {
    return res.status(400).json({ error: "Närvarostatus måste vara true eller false" });
  }

  usersDB.findOne({ username }, (err, targetUser) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa användare" });
    if (!targetUser) return res.status(404).json({ error: "Användaren hittades inte" });
    if (req.user.role === "user" && targetUser.role !== "user") {
      return res.status(403).json({ error: "Du får bara ändra närvaro för produktionsanvändare." });
    }
    updatePresence({ present });
  });
});

/* ---------------- GREEN CROSS DATABASE ---------------- */
const db = new Datastore({ filename: path.join(DB_DIR, "greenCross.db"), autoload: true });
db.persistence.setAutocompactionInterval(5 * 60 * 1000 + 150000);

/* ---------------- ACTIVITIES DATABASE ---------------- */
const activitiesDB = new Datastore({ filename: path.join(DB_DIR, "activities.db"), autoload: true });
activitiesDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 180000);

// Skicka en engångsavisering när en ansvarigs aktivitet passerar deadline.
// Ansvarig i aktivitetsmodellen lagras som användarens visningsnamn.
let checkingOverdueActivities = false;
function notifyOverdueActivities() {
  if (checkingOverdueActivities) return;
  checkingOverdueActivities = true;

  const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  activitiesDB.find({
    done: { $ne: true },
    deadline: { $exists: true, $ne: "" },
    responsible: { $exists: true, $ne: "" },
  }, (activityErr, activities) => {
    if (activityErr) {
      console.error("Kunde inte kontrollera aktivitetsdeadlines:", activityErr);
      checkingOverdueActivities = false;
      return;
    }

    let pending = activities.length;
    if (!pending) {
      checkingOverdueActivities = false;
      return;
    }

    const finishOne = () => {
      pending -= 1;
      if (pending === 0) checkingOverdueActivities = false;
    };

    activities.forEach((activity) => {
      const deadline = String(activity.deadline || "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline) || deadline >= today) {
        finishOne();
        return;
      }

      usersDB.findOne({ name: activity.responsible }, (userErr, responsibleUser) => {
        if (userErr || !responsibleUser) {
          if (userErr) console.error("Kunde inte hitta ansvarig för aktivitet:", userErr);
          finishOne();
          return;
        }

        const previousNotice = activity.overdueNotification;
        if (
          previousNotice?.deadline === deadline &&
          previousNotice?.recipientId === responsibleUser._id
        ) {
          finishOne();
          return;
        }

        const createdAt = Date.now();
        const dateLabel = new Date(deadline + "T00:00:00").toLocaleDateString("sv-SE", {
          timeZone: "Europe/Stockholm",
        });
        const notification = {
          recipientId: responsibleUser._id,
          title: "Deadline passerad – aktivitet ej klar",
          message: `Aktiviteten "${activity.title}" har passerat sin deadline (${dateLabel}) och är fortfarande inte markerad som klar. Vänligen gå in under Aktiviteter och uppdatera statusen.`,
          priority: "important",
          senderId: null,
          senderName: "Pulstavla",
          createdAt,
          readAt: null,
          source: "activity-deadline",
          activityId: activity._id,
        };

        notificationsDB.insert(notification, (insertErr) => {
          if (insertErr) {
            console.error("Kunde inte skicka deadlineavisering:", insertErr);
            finishOne();
            return;
          }

          activitiesDB.update(
            { _id: activity._id },
            { $set: { overdueNotification: { deadline, recipientId: responsibleUser._id, sentAt: createdAt } } },
            {},
            (updateErr) => {
              if (updateErr) console.error("Kunde inte spara status för deadlineavisering:", updateErr);
              finishOne();
            }
          );
        });
      });
    });
  });
}

// Kontrollera direkt vid serverstart och därefter en gång i timmen.
notifyOverdueActivities();
setInterval(notifyOverdueActivities, 60 * 60 * 1000);

/* ---------------- WIDGETS DATABASE ---------------- */
const widgetsDB = new Datastore({filename: path.join(DB_DIR, "widgets.db"), autoload: true });
widgetsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 210000);

/* ---------------- STRUCTURED WIDGETS DATABASE ---------------- */
const structuredWidgetsDB = new Datastore({
  filename: path.join(DB_DIR, "structuredWidgets.db"),
  autoload: true,
});
structuredWidgetsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 240000);

/* ---------------- CHECKLIST DATABASE ---------------- */
const checklistDB = new Datastore({ filename: path.join(DB_DIR, "checklist.db"), autoload: true });
checklistDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 270000);

/* ---------------- MÄTPROTOKOLL DATABASE ---------------- */
// Sparade mätprotokoll (Matprotokoll.jsx). Nya protokoll får unika ID:n
// så flera protokoll kan finnas för samma order och artikel. Äldre poster
// med order_artikel-ID fortsätter att kunna öppnas och uppdateras.
const matprotokollDB = new Datastore({
  filename: path.join(DB_DIR, "matprotokoll.db"),
  autoload: true,
});
matprotokollDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 260000);
 
/* ---------------- DOCUMENT CONTROL DATABASE ---------------- */
// Metadata only: original files remain in the existing docs directory.
const documentControlDB = new Datastore({
  filename: path.join(DB_DIR, "documentControl.db"),
  autoload: true,
});
documentControlDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 280000);

/* ---------------- QUALITY RECORDS DATABASE ---------------- */
const qualityRecordsDB = new Datastore({ filename: path.join(DB_DIR, "qualityRecords.db"), autoload: true });
qualityRecordsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 265000);

/* ---------------- AVVIKELSER ---------------- */
const nonconformitiesDB = new Datastore({ filename: path.join(DB_DIR, "nonconformities.db"), autoload: true });
nonconformitiesDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 266000);

/* ---------------- MÄTVERKTYG DATABASE ---------------- */
const measuringToolsDB = new Datastore({ filename: path.join(DB_DIR, "measuringTools.db"), autoload: true });
measuringToolsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 270000);

/* ---------------- AUTOMATISKA MÄTVERKTYGSAVISERINGAR ---------------- */

// Kalenderdatum i svensk tidszon, oberoende av serverns lokala tidszon.
function measuringToolsToday() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

function measuringToolDateDiffDays(fromDate, toDate) {
  const from = String(fromDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const to = String(toDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!from || !to) return null;
  const fromUtc = Date.UTC(Number(from[1]), Number(from[2]) - 1, Number(from[3]));
  const toUtc = Date.UTC(Number(to[1]), Number(to[2]) - 1, Number(to[3]));
  return Math.round((toUtc - fromUtc) / 86400000);
}

function measuringToolNextControlDate(tool) {
  if (!tool?.lastControlDate || !Number(tool.controlInterval)) return "";
  const match = String(tool.lastControlDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return "";
  const date = new Date(Date.UTC(
    Number(match[1]), Number(match[2]) - 1,
    Number(match[3]) + Number(tool.controlInterval)
  ));
  return date.toISOString().slice(0, 10);
}

function insertMeasuringToolNoticeOnce(recipientId, sourceKey, title, message, priority = "important") {
  if (!recipientId) return;
  notificationsDB.findOne({ sourceKey }, (findErr, existing) => {
    if (findErr) {
      console.error("Kunde inte kontrollera tidigare mätverktygsavisering:", findErr);
      return;
    }
    if (existing) return;
    notificationsDB.insert({
      recipientId, sourceKey, title, message, priority,
      senderId: null, senderName: "Pulstavla",
      createdAt: Date.now(), readAt: null, source: "measuring-tool",
    }, (insertErr) => {
      if (insertErr) console.error("Kunde inte skapa mätverktygsavisering:", insertErr);
    });
  });
}

let checkingMeasuringToolNotices = false;
function notifyMeasuringToolEvents() {
  if (checkingMeasuringToolNotices) return;
  checkingMeasuringToolNotices = true;

  const today = measuringToolsToday();
  settingsDB.findOne({ key: "measuringToolsControlUsers" }, (settingsErr, setting) => {
    if (settingsErr) {
      console.error("Kunde inte läsa kontrollbehörigheter för aviseringar:", settingsErr);
      checkingMeasuringToolNotices = false;
      return;
    }

    const configuredIds = Array.isArray(setting?.value) ? setting.value : [];
    usersDB.find({ role: "suAdmin" }, (suErr, suAdmins) => {
      if (suErr) {
        console.error("Kunde inte läsa suAdmin för mätverktygsaviseringar:", suErr);
        checkingMeasuringToolNotices = false;
        return;
      }
      const controlRecipientIds = [...new Set([
        ...configuredIds,
        ...suAdmins.map((user) => user._id),
      ])];

      measuringToolsDB.find({}, (toolsErr, tools) => {
        if (toolsErr) {
          console.error("Kunde inte läsa mätverktyg för aviseringar:", toolsErr);
          checkingMeasuringToolNotices = false;
          return;
        }

        tools.forEach((tool) => {
          if (["Skrotad", "Saknad"].includes(tool.status)) return;
          const nextControlDate = measuringToolNextControlDate(tool);
          if (nextControlDate) {
            const daysUntilControl = measuringToolDateDiffDays(today, nextControlDate);
            const dateLabel = new Date(nextControlDate + "T12:00:00Z").toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
            const message = `Mätverktyg ${tool.toolNumber} – ${tool.description || tool.type} behöver lämnas till kontrollansvarig. Nästa kontrolldatum: ${dateLabel}.`;

            // Engångsavisering för varje redan förfallet verktyg och mottagare.
            // Nyckeln innehåller kontrolldatum så en ny kontrollperiod kan avisera igen.
            if (daysUntilControl !== null && daysUntilControl < 0) {
              controlRecipientIds.forEach((recipientId) => {
                insertMeasuringToolNoticeOnce(
                  recipientId,
                  `measuring-tool:${tool._id}:control-overdue-initial:${nextControlDate}:${recipientId}`,
                  `Förfallen kontroll: mätverktyg ${tool.toolNumber}`,
                  message
                );
              });
              if (tool.reservation?.userId) {
                insertMeasuringToolNoticeOnce(
                  tool.reservation.userId,
                  `measuring-tool:${tool._id}:control-overdue-initial:${nextControlDate}:reserved:${tool.reservation.userId}`,
                  `Förfallen kontroll: reserverat mätverktyg ${tool.toolNumber}`,
                  message
                );
              }
              if (tool.activeLoan?.borrowerId) {
                insertMeasuringToolNoticeOnce(
                  tool.activeLoan.borrowerId,
                  `measuring-tool:${tool._id}:control-overdue-initial:${nextControlDate}:borrowed:${tool.activeLoan.borrowerId}`,
                  `Förfallen kontroll: lånat mätverktyg ${tool.toolNumber}`,
                  `Mätverktyg ${tool.toolNumber} (${tool.description || tool.type}) som du har lånat behöver lämnas till kontrollansvarig. Nästa kontrolldatum: ${dateLabel}.`
                );
              }
            }

            let eventType = "";
            let eventLabel = "";
            if (daysUntilControl === 7) {
              eventType = "control-upcoming";
              eventLabel = "Kontroll närmar sig";
            } else if (daysUntilControl === 0) {
              eventType = "control-due";
              eventLabel = "Kontroll ska utföras idag";
            } else if (daysUntilControl !== null && daysUntilControl < 0 && Math.abs(daysUntilControl) > 1 && (Math.abs(daysUntilControl) - 1) % 7 === 0) {
              eventType = "control-overdue";
              eventLabel = "Kontroll försenad";
            }

            if (eventType) {
              const dateLabel = new Date(nextControlDate + "T12:00:00Z").toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
              const message = `Mätverktyg ${tool.toolNumber} – ${tool.description || tool.type} behöver lämnas till kontrollansvarig. Nästa kontrolldatum: ${dateLabel}.`;
              controlRecipientIds.forEach((recipientId) => {
                insertMeasuringToolNoticeOnce(
                  recipientId,
                  `measuring-tool:${tool._id}:${eventType}:${nextControlDate}:${recipientId}`,
                  `${eventLabel}: mätverktyg ${tool.toolNumber}`,
                  message
                );
              });
              if (tool.reservation?.userId) {
                insertMeasuringToolNoticeOnce(
                  tool.reservation.userId,
                  `measuring-tool:${tool._id}:${eventType}:${nextControlDate}:reserved:${tool.reservation.userId}`,
                  `${eventLabel}: reserverat mätverktyg ${tool.toolNumber}`,
                  message
                );
              }
              if (tool.activeLoan?.borrowerId) {
                insertMeasuringToolNoticeOnce(
                  tool.activeLoan.borrowerId,
                  `measuring-tool:${tool._id}:${eventType}:${nextControlDate}:borrowed:${tool.activeLoan.borrowerId}`,
                  `${eventLabel}: lånat mätverktyg ${tool.toolNumber}`,
                  `Mätverktyg ${tool.toolNumber} (${tool.description || tool.type}) som du har lånat behöver lämnas till kontrollansvarig. Nästa kontrolldatum: ${dateLabel}.`
                );
              }
            }
          }

          const loan = tool.activeLoan;
          const dueDate = String(loan?.dueDate || "").slice(0, 10);
          if (loan?.borrowerId && /^\d{4}-\d{2}-\d{2}$/.test(dueDate) && dueDate < today) {
            const dateLabel = new Date(dueDate + "T12:00:00Z").toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
            insertMeasuringToolNoticeOnce(
              loan.borrowerId,
              `measuring-tool:${tool._id}:loan-overdue:${dueDate}:${loan.borrowerId}`,
              `Försenad återlämning: mätverktyg ${tool.toolNumber}`,
              `Återlämningsdatum för mätverktyg ${tool.toolNumber} (${tool.description || tool.type}) passerade ${dateLabel}. Vänligen lämna tillbaka verktyget.`
            );
          }
        });

        checkingMeasuringToolNotices = false;
      });
    });
  });
}

// Kör vid serverstart och därefter varje timme.
notifyMeasuringToolEvents();
setInterval(notifyMeasuringToolEvents, 60 * 60 * 1000);

/* ---------------- MÄTVERKTYG ENDPOINTS ---------------- */

// Beräkna om nästa kontroll passerat. Datum hanteras som kalenderdatum i UTC.
function isMeasuringToolControlOverdue(tool) {
  if (!tool?.lastControlDate || !Number(tool.controlInterval)) return false;
  const match = String(tool.lastControlDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const nextDate = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + Number(tool.controlInterval)));
  const today = new Date();
  const todayDate = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return nextDate.getTime() < todayDate;
}

// Publika utlånings-API:er spärras på serversidan när pluginet eller lånesidan är inaktiverad.
function requirePublicLoanPageEnabled(req, res, next) {
  getPublicLoanSettings((err, settings) => {
    if (err) return res.status(503).json({ error: "Kunde inte kontrollera om den publika lånesidan är aktiverad." });
    if (!settings.pluginEnabled || !settings.publicLoanPageEnabled) {
      return res.status(404).json({ error: "Den publika lånesidan är inaktiverad." });
    }
    next();
  });
}

// Beräkna återlämningsdatum två arbetsdagar framåt enligt svensk kalender.
// Lördag och söndag räknas inte som arbetsdagar; svenska helgdagar räknas som vardagar.
function getPublicLoanDueDate(timestamp) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const dateParts = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const date = new Date(Date.UTC(Number(dateParts.year), Number(dateParts.month) - 1, Number(dateParts.day)));
  let workingDays = 0;
  while (workingDays < 2) {
    date.setUTCDate(date.getUTCDate() + 1);
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) workingDays += 1;
  }
  return date.toISOString().slice(0, 10);
}

// Publik utlåning via /lanamatverktyg. Anställningsnummer verifieras mot användarregistret.
const publicLoanAttempts = new Map();
function allowPublicLoanAttempt(key) {
  const now = Date.now();
  const recent = (publicLoanAttempts.get(key) || []).filter((time) => now - time < 10 * 60 * 1000);
  if (recent.length >= 8) return false;
  recent.push(now);
  publicLoanAttempts.set(key, recent);
  return true;
}

app.get("/public/measuring-tools", requirePublicLoanPageEnabled, (req, res) => {
  measuringToolsDB.find({}).sort({ toolNumber: 1 }).exec((err, tools) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa verktygsregistret." });
    const publicTools = tools
      .filter((tool) => {
        const blocked = Boolean(tool.controlBlocked || isMeasuringToolControlOverdue(tool));
        const borrowed = tool.status === "Utlånad" || Boolean(tool.activeLoan);
        const available = tool.status === "Disponibel" && !tool.activeLoan && !tool.reservation && !blocked;
        return available || borrowed;
      })
      .map((tool) => ({
        _id: tool._id,
        toolNumber: tool.toolNumber,
        type: tool.type,
        description: tool.description,
        manufacturer: tool.manufacturer || "",
        comment: tool.comment || "",
        range: tool.range || "",
        location: tool.location || "",
        borrowerName: tool.activeLoan?.borrowerName || "",
        status: tool.activeLoan || tool.status === "Utlånad" ? "Utlånad" : "Disponibel",
      }));
    res.set("Cache-Control", "no-store");
    res.json(publicTools);
  });
});

app.post("/public/measuring-tools/:id/checkout", requirePublicLoanPageEnabled, (req, res) => {
  const employeeNumber = String(req.body?.employeeNumber || "").trim();
  const attemptKey = String(req.ip || "unknown");
  if (!employeeNumber || employeeNumber.length > 40) {
    return res.status(400).json({ error: "Ange ett giltigt anställningsnummer." });
  }
  if (!allowPublicLoanAttempt(attemptKey)) {
    return res.status(429).json({ error: "För många försök. Vänta en stund och försök igen." });
  }
  usersDB.findOne({ employeeNumber }, (userErr, borrower) => {
    if (userErr) return res.status(500).json({ error: "Kunde inte kontrollera anställningsnumret." });
    if (!borrower || borrower.role === "view") {
      return res.status(400).json({ error: "Anställningsnumret kunde inte verifieras." });
    }
    measuringToolsDB.findOne({ _id: req.params.id }, (toolErr, tool) => {
      if (toolErr) return res.status(500).json({ error: "Kunde inte läsa verktyget." });
      if (!tool) return res.status(404).json({ error: "Verktyget hittades inte." });
      if (tool.controlBlocked || isMeasuringToolControlOverdue(tool)) {
        return res.status(409).json({ error: "Verktyget är spärrat och kan inte lånas ut." });
      }
      if (tool.status !== "Disponibel" || tool.activeLoan || tool.reservation) {
        return res.status(409).json({ error: "Verktyget är inte längre ledigt." });
      }
      const checkedOutAt = Date.now();
      const loan = {
        borrowerId: borrower._id,
        borrowerName: borrower.name || borrower.username,
        borrowerUsername: borrower.username,
        checkedOutAt,
        dueDate: getPublicLoanDueDate(checkedOutAt),
        checkedOutBy: "public",
        checkedOutByName: "Publik lånesida",
        note: "",
      };
      measuringToolsDB.update({
        _id: tool._id,
        status: "Disponibel",
        activeLoan: null,
        controlBlocked: { $ne: true },
        $or: [{ reservation: { $exists: false } }, { reservation: null }],
      }, {
        $set: { status: "Utlånad", activeLoan: loan, updatedAt: checkedOutAt },
        $push: { loanHistory: { ...loan, action: "checkout" } },
      }, {}, (updateErr, count) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte registrera utlåningen." });
        if (!count) return res.status(409).json({ error: "Verktyget hann lånas ut av någon annan." });
        req.auditEvent = { actorName: `${borrower.name || borrower.username} (via lånesidan)`, actorId: borrower._id, entityLabel: tool.toolNumber || tool.description, details: [`Låntagare: ${borrower.name || borrower.username}`] };
        io.emit("measuringToolsUpdated");
        res.json({ success: true });
      });
    });
  });
});

app.post("/public/measuring-tools/:id/return", requirePublicLoanPageEnabled, (req, res) => {
  const employeeNumber = String(req.body?.employeeNumber || "").trim();
  const attemptKey = String(req.ip || "unknown");
  if (!employeeNumber || employeeNumber.length > 40) {
    return res.status(400).json({ error: "Ange ett giltigt anställningsnummer." });
  }
  if (!allowPublicLoanAttempt(attemptKey)) {
    return res.status(429).json({ error: "För många försök. Vänta en stund och försök igen." });
  }
  usersDB.findOne({ employeeNumber }, (userErr, borrower) => {
    if (userErr) return res.status(500).json({ error: "Kunde inte kontrollera anställningsnumret." });
    if (!borrower || borrower.role === "view") {
      return res.status(400).json({ error: "Anställningsnumret kunde inte verifieras." });
    }
    measuringToolsDB.findOne({ _id: req.params.id }, (toolErr, tool) => {
      if (toolErr) return res.status(500).json({ error: "Kunde inte läsa verktyget." });
      if (!tool || !tool.activeLoan) return res.status(404).json({ error: "Ingen aktiv utlåning hittades." });
      if (tool.activeLoan.borrowerId !== borrower._id) {
        return res.status(403).json({ error: "Anställningsnumret stämmer inte med låntagaren." });
      }
      const returnedAt = Date.now();
      const returnEntry = {
        ...tool.activeLoan,
        action: "return",
        returnedAt,
        returnedBy: borrower._id,
        returnedByName: borrower.name || borrower.username,
        returnNote: "",
      };
      measuringToolsDB.update({
        _id: tool._id,
        "activeLoan.borrowerId": borrower._id,
      }, {
        $set: { status: "Disponibel", activeLoan: null, updatedAt: returnedAt },
        $push: { loanHistory: returnEntry },
      }, {}, (updateErr, count) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte registrera återlämningen." });
        if (!count) return res.status(409).json({ error: "Utlåningen har redan ändrats." });
        req.auditEvent = { actorName: `${borrower.name || borrower.username} (via lånesidan)`, actorId: borrower._id, entityLabel: tool.toolNumber || tool.description, details: [`Återlämnare: ${borrower.name || borrower.username}`] };
        io.emit("measuringToolsUpdated");
        res.json({ success: true });
      });
    });
  });
});

// Lista verktyg och aktuell utlåning. Förfallen kontroll ger automatisk spärr.
app.get("/measuring-tools", requireAuth, (req, res) => {
  measuringToolsDB.find({}).sort({ toolNumber: 1 }).exec((err, tools) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa verktygsregistret." });
    res.json(tools.map(({ loanHistory, controlHistory, ...tool }) => ({
      ...tool,
      controlBlocked: Boolean(tool.controlBlocked || isMeasuringToolControlOverdue(tool)),
      controlBlockReason: isMeasuringToolControlOverdue(tool) ? "Förfallen kontroll" : (tool.controlBlocked ? "Underkänd kontroll" : ""),
    })));
  });
});

// Lista aktiva användarkonton utan känsliga uppgifter för val vid utlåning och reservation.
app.get("/measuring-tools/users", requireAuth, requireMeasuringControlAccess, (req, res) => {
  usersDB.find({}, (err, docs) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa användare." });
    res.json(docs.filter(({ role }) => role !== "view").map(({ _id, username, name, role }) => ({ _id, username, name, role })));
  });
});

// Returnera den inloggade användarens kontrollbehörighet. Endast admin får se hela listan.
app.get("/measuring-tools/control-access", requireAuth, (req, res) => {
  settingsDB.findOne({ key: "measuringToolsControlUsers" }, (err, setting) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa behörigheterna." });
    const userIds = Array.isArray(setting?.value) ? setting.value : [];
    const isAdmin = ["admin", "suAdmin"].includes(req.user.role);
    res.json({
      userIds: isAdmin ? userIds : [],
      canRegister: isAdmin || userIds.includes(req.user.id),
    });
  });
});

app.put("/measuring-tools/control-access", requireAuth, requireAdmin, (req, res) => {
  const userIds = Array.isArray(req.body?.userIds)
    ? [...new Set(req.body.userIds.map((id) => String(id)))]
    : null;
  if (!userIds || userIds.length > 500) {
    return res.status(400).json({ error: "Ogiltig användarlista." });
  }
  usersDB.find({ _id: { $in: userIds } }, (findErr, users) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte kontrollera användarna." });
    if (users.length !== userIds.length) {
      return res.status(400).json({ error: "En eller flera valda användare finns inte längre." });
    }
    settingsDB.update(
      { key: "measuringToolsControlUsers" },
      { $set: { key: "measuringToolsControlUsers", value: userIds, updatedAt: Date.now() } },
      { upsert: true },
      (updateErr) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte spara behörigheterna." });
        res.json({ success: true, userIds });
      }
    );
  });
});

// Lägg till eller uppdatera verktyg manuellt.
app.post("/measuring-tools", requireAuth, requireMeasuringControlAccess, (req, res) => {
  const input = req.body || {};
  const toolNumber = String(input.toolNumber || "").trim();
  const type = String(input.type || "").trim();
  const description = String(input.description || "").trim();
  if (!toolNumber || !type || !description) {
    return res.status(400).json({ error: "Verktygsnr, typ och benämning måste anges." });
  }
  const doc = {
    toolNumber, type, description,
    manufacturer: String(input.manufacturer || "").trim(),
    comment: String(input.comment || "").trim().slice(0, 1000),
    range: String(input.range || "").trim(),
    location: String(input.location || "").trim(),
    controlInterval: Math.max(0, Number(input.controlInterval) || 0),
    lastControlDate: input.lastControlDate || "",
    status: "Disponibel",
    activeLoan: null,
    loanHistory: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  measuringToolsDB.findOne({ toolNumber }, (findErr, existing) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte kontrollera verktygsnumret." });
    if (existing) return res.status(409).json({ error: "Verktygsnumret finns redan." });
    measuringToolsDB.insert(doc, (insertErr, saved) => {
      if (insertErr) return res.status(500).json({ error: "Kunde inte spara verktyget." });
      io.emit("measuringToolsUpdated");
      res.status(201).json(saved);
    });
  });
});

// Redigera verktygsuppgifter utan att påverka utlånings- eller kontrollhistorik.
app.patch("/measuring-tools/:id", requireAuth, requireMeasuringControlAccess, (req, res) => {
  const input = req.body || {};
  const toolNumber = String(input.toolNumber || "").trim();
  const type = String(input.type || "").trim();
  const description = String(input.description || "").trim();
  if (!toolNumber || !type || !description) {
    return res.status(400).json({ error: "Verktygsnr, typ och benämning måste anges." });
  }
  const fields = {
    toolNumber, type, description,
    manufacturer: String(input.manufacturer || "").trim(),
    comment: String(input.comment || "").trim().slice(0, 1000),
    range: String(input.range || "").trim(),
    location: String(input.location || "").trim(),
    controlInterval: Math.max(0, Number(input.controlInterval) || 0),
    updatedAt: Date.now(),
  };
  if (input.lastControlDate !== undefined) fields.lastControlDate = String(input.lastControlDate || "");
  measuringToolsDB.findOne({ toolNumber, _id: { $ne: req.params.id } }, (findErr, duplicate) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte kontrollera verktygsnumret." });
    if (duplicate) return res.status(409).json({ error: "Verktygsnumret används redan av ett annat verktyg." });
    measuringToolsDB.update({ _id: req.params.id }, { $set: fields }, {}, (updateErr, count) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte uppdatera verktyget." });
      if (!count) return res.status(404).json({ error: "Verktyget hittades inte." });
      io.emit("measuringToolsUpdated");
      res.json({ success: true });
    });
  });
});

// Registrera kalibrering eller kontroll. Åtkomst ges till administratörer och särskilt valda användare.
app.post("/measuring-tools/:id/control", requireAuth, requireMeasuringControlAccess, (req, res) => {
  const type = String(req.body?.type || "");
  const date = String(req.body?.date || "");
  const result = String(req.body?.result || "");
  const allowedTypes = ["Kalibrering", "Kontroll"];
  const allowedResults = ["Godkänd", "Underkänd", "Justerad", "Skrotad", "Saknad"];
  if (!allowedTypes.includes(type) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !allowedResults.includes(result)) {
    return res.status(400).json({ error: "Ange typ, giltigt datum och resultat." });
  }
  const entry = {
    action: "control", type, date, result,
    comment: String(req.body?.comment || "").trim(),
    performedBy: req.user.id,
    performedByName: req.user.name || req.user.username,
    recordedAt: Date.now(),
  };
  const terminalStatus = ["Skrotad", "Saknad"].includes(result) ? result : null;
  measuringToolsDB.findOne({ _id: req.params.id }, (findErr, tool) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa verktyget." });
    if (!tool) return res.status(404).json({ error: "Verktyget hittades inte." });
    if (terminalStatus && tool.activeLoan) {
      return res.status(409).json({ error: "Återlämna verktyget innan det kan markeras som skrotat eller saknat." });
    }
    measuringToolsDB.update({ _id: req.params.id }, {
      $set: {
        lastControlDate: date,
        controlBlocked: result !== "Godkänd",
        // En ny kontroll kan återaktivera ett tidigare skrotat eller saknat verktyg.
        // Underkänd kontroll återställer statusen men behåller utlåningsspärren.
        status: terminalStatus || (["Skrotad", "Saknad"].includes(tool.status) ? "Disponibel" : tool.status),
        updatedAt: Date.now(),
      },
      $push: { controlHistory: entry },
    }, {}, (updateErr, count) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte spara kontrollen." });
      if (!count) return res.status(404).json({ error: "Verktyget hittades inte." });
             req.auditEvent = { entityLabel: tool.toolNumber || tool.description, details: [`Kontroll: ${type}`, `Resultat: ${result}`, `Datum: ${date}`] };
io.emit("measuringToolsUpdated");
      res.json({ success: true });
    });
  });
});

// Låntagaren lånar som standard sig själv. Admin kan välja annat befintligt konto.
app.post("/measuring-tools/:id/checkout", requireAuth, requireEditor, (req, res) => {
  const borrowerId = (["admin", "suAdmin"].includes(req.user.role) && req.body?.borrowerId)
    ? String(req.body.borrowerId) : req.user.id;
  usersDB.findOne({ _id: borrowerId }, (userErr, borrower) => {
    if (userErr || !borrower) return res.status(400).json({ error: "Användaren hittades inte." });
    measuringToolsDB.findOne({ _id: req.params.id }, (toolErr, tool) => {
      if (toolErr) return res.status(500).json({ error: "Kunde inte läsa verktyget." });
      if (!tool) return res.status(404).json({ error: "Verktyget hittades inte." });
      if (tool.controlBlocked || isMeasuringToolControlOverdue(tool)) return res.status(409).json({ error: isMeasuringToolControlOverdue(tool) ? "Verktyget är spärrat eftersom datumet för nästa kontroll har passerat." : "Verktyget är spärrat efter underkänd kontroll och kan inte lånas ut." });
      if (tool.status !== "Disponibel" || tool.activeLoan) return res.status(409).json({ error: "Verktyget är inte tillgängligt." });
      if (tool.reservation && tool.reservation.userId !== borrower._id) {
        return res.status(409).json({ error: `Verktyget är reserverat för ${tool.reservation.userName}.` });
      }
      const loan = {
        borrowerId: borrower._id, borrowerName: borrower.name || borrower.username,
        borrowerUsername: borrower.username, checkedOutAt: Date.now(),
        dueDate: req.body?.dueDate || "", checkedOutBy: req.user.id,
        checkedOutByName: req.user.name || req.user.username,
        note: String(req.body?.note || "").trim(),
      };
      measuringToolsDB.update({
        _id: tool._id,
        status: "Disponibel",
        activeLoan: null,
        controlBlocked: { $ne: true },
      }, {
        $set: { status: "Utlånad", activeLoan: loan, updatedAt: Date.now() },
        $push: { loanHistory: { ...loan, action: "checkout" } },
      }, {}, (updateErr, count) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte registrera utlåningen." });
        if (!count) return res.status(409).json({ error: "Verktyget hann lånas ut av någon annan." });
        req.auditEvent = { entityLabel: tool.toolNumber || tool.description, details: [`Låntagare: ${borrower.name || borrower.username}`] };
        io.emit("measuringToolsUpdated");
        res.json({ success: true });
      });
    });
  });
});

// Reservera ett ledigt mätverktyg tills vidare. Alla användare med redigeringsbehörighet kan välja valfritt användarkonto.
app.post("/measuring-tools/:id/reserve", requireAuth, requireMeasuringControlAccess, (req, res) => {
  const userId = req.body?.userId ? String(req.body.userId) : req.user.id;
  usersDB.findOne({ _id: userId }, (userErr, user) => {
    if (userErr || !user) return res.status(400).json({ error: "Användaren hittades inte." });
    if (user.role === "view") return res.status(403).json({ error: "Reservation kan endast göras för en behörig användare." });
    measuringToolsDB.findOne({ _id: req.params.id }, (toolErr, tool) => {
      if (toolErr) return res.status(500).json({ error: "Kunde inte läsa verktyget." });
      if (!tool) return res.status(404).json({ error: "Verktyget hittades inte." });
      if (tool.status !== "Disponibel" || tool.activeLoan) return res.status(409).json({ error: "Endast lediga verktyg kan reserveras." });
      if (tool.controlBlocked || isMeasuringToolControlOverdue(tool)) return res.status(409).json({ error: "Verktyget är spärrat och kan inte reserveras." });
      if (tool.reservation) return res.status(409).json({ error: `Verktyget är redan reserverat för ${tool.reservation.userName}.` });
      const reservation = {
        userId: user._id, userName: user.name || user.username,
        username: user.username, reservedAt: Date.now(),
        reservedBy: req.user.id, reservedByName: req.user.name || req.user.username,
      };
      measuringToolsDB.update({
        _id: tool._id,
        status: "Disponibel",
        $or: [
          { reservation: { $exists: false } },
          { reservation: null },
        ],
      }, {
        $set: { reservation, updatedAt: Date.now() },
        $push: { reservationHistory: { ...reservation, action: "reserve" } },
      }, {}, (updateErr, count) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte reservera verktyget." });
        if (!count) return res.status(409).json({ error: "Verktyget hann reserveras eller ändras av någon annan." });
                req.auditEvent = { entityLabel: tool.toolNumber || tool.description, details: [`Reserverat för: ${user.name || user.username}`] };
io.emit("measuringToolsUpdated");
        res.json({ success: true, reservation });
      });
    });
  });
});

// Användare med behörighet för mätverktyg kan häva reservationer.
app.delete("/measuring-tools/:id/reserve", requireAuth, requireMeasuringControlAccess, (req, res) => {
  measuringToolsDB.findOne({ _id: req.params.id }, (findErr, tool) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa verktyget." });
    if (!tool?.reservation) return res.status(404).json({ error: "Ingen aktiv reservation hittades." });
    const releasedAt = Date.now();
    const entry = {
      ...tool.reservation, action: "release", releasedAt,
      releasedBy: req.user.id, releasedByName: req.user.name || req.user.username,
    };
    measuringToolsDB.update({ _id: tool._id, "reservation.userId": tool.reservation.userId }, {
      $set: { reservation: null, updatedAt: releasedAt },
      $push: { reservationHistory: entry },
    }, {}, (updateErr, count) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte häva reservationen." });
      if (!count) return res.status(409).json({ error: "Reservationen har redan ändrats." });
            req.auditEvent = { entityLabel: tool.toolNumber || tool.description, details: [`Reservation för: ${tool.reservation.userName || tool.reservation.username}`] };
io.emit("measuringToolsUpdated");
      res.json({ success: true });
    });
  });
});

// Återlämning får registreras av låntagaren eller administratör.
app.post("/measuring-tools/:id/return", requireAuth, requireEditor, (req, res) => {
  measuringToolsDB.findOne({ _id: req.params.id }, (findErr, tool) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa verktyget." });
    if (!tool || !tool.activeLoan) return res.status(404).json({ error: "Ingen aktiv utlåning hittades." });
    const isAdmin = ["admin", "suAdmin"].includes(req.user.role);
    if (!isAdmin && tool.activeLoan.borrowerId !== req.user.id) {
      return res.status(403).json({ error: "Endast låntagaren eller administratör kan registrera återlämning." });
    }
    const returnedAt = Date.now();
    const returnEntry = {
      ...tool.activeLoan, action: "return", returnedAt,
      returnedBy: req.user.id, returnedByName: req.user.name || req.user.username,
      returnNote: String(req.body?.note || "").trim(),
    };
    measuringToolsDB.update({ _id: tool._id, "activeLoan.borrowerId": tool.activeLoan.borrowerId }, {
      $set: { status: "Disponibel", activeLoan: null, updatedAt: returnedAt },
      $push: { loanHistory: returnEntry },
    }, {}, (updateErr, count) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte registrera återlämningen." });
      if (!count) return res.status(409).json({ error: "Utlåningen har redan ändrats." });
      req.auditEvent = { entityLabel: tool.toolNumber || tool.description, details: [`Återlämnare: ${tool.activeLoan.borrowerName || tool.activeLoan.borrowerUsername}`] };
      io.emit("measuringToolsUpdated");
      res.json({ success: true });
    });
  });
});

// Administratörer kan se fullständig utlåningshistorik.
app.get("/measuring-tools/:id/history", requireAuth, requireMeasuringControlAccess, (req, res) => {
  measuringToolsDB.findOne({ _id: req.params.id }, (err, tool) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa historiken." });
    if (!tool) return res.status(404).json({ error: "Verktyget hittades inte." });
    const entries = [...(tool.loanHistory || []), ...(tool.controlHistory || []), ...(tool.reservationHistory || [])]
      .sort((a, b) => (a.recordedAt || a.checkedOutAt || a.returnedAt || a.reservedAt || a.releasedAt || 0) - (b.recordedAt || b.checkedOutAt || b.returnedAt || b.reservedAt || b.releasedAt || 0));
    res.json(entries);
  });
});

/* ---------------- USERS ENDPOINTS ---------------- */
app.get("/users/me", requireAuth, (req, res) => {
  usersDB.findOne({ _id: req.user.id }, (err, user) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa profiluppgifter." });
    if (!user) return res.status(404).json({ error: "Användaren hittades inte." });
    const { password, ...safeUser } = user;
    res.json(safeUser);
  });
});

app.get("/users", requireAuth, requireAdmin, (req, res) => {
  usersDB.find({}, (err, docs) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa användare" });
    res.json(docs.map(({ password, ...user }) => user));
  });
});

app.post("/users/add", requireAuth, requireAdmin, async (req, res) => {
  const { username, password, role, email, name, employeeNumber } = req.body;

  if (!username || !password || !email || !name) {
    return res.status(400).json({ error: "username, password, email och name krävs" });
  }
  if (typeof password !== "string" || password.length < 3) {
    return res.status(400).json({ error: "Lösenord måste vara minst 3 tecken." });
  }
  if (role && !["view", "user", "admin"].includes(role)) {
    return res.status(400).json({ error: "Ogiltig roll. Endast view, user eller admin kan skapas här." });
  }
  const hashedPassword = await bcrypt.hash(password, 12);

  const user = { username, password: hashedPassword, role: role || "user", email, name, employeeNumber: String(employeeNumber || "").trim() };

  usersDB.insert(user, (err, newUser) => {
    if (err) return res.status(500).json({ error: "Kunde inte spara användare" });

    const { password: _password, ...safeUser } = newUser;
    res.json({ success: true, user: safeUser });
  });
});

app.delete("/users/:id", requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;

  usersDB.findOne({ _id: id }, (findErr, targetUser) => {
    if (findErr) return res.status(500).json({ error: "DB-fel" });
    if (!targetUser) return res.status(404).json({ error: "Användare hittades inte" });
    if (targetUser.role === "suAdmin" && req.user.role !== "suAdmin") {
      return res.status(403).json({ error: "Endast Super Admin får radera Super Admin-konton." });
    }

    usersDB.remove({ _id: id }, {}, (err, numRemoved) => {
      if (err) return res.status(500).json({ error: "Kunde inte radera användare" });
      if (numRemoved === 0) return res.status(404).json({ error: "Användare hittades inte" });
      res.json({ success: true, removed: numRemoved });
    });
  });
});

/* ---------------- UPDATE USER ROLE ---------------- */
app.put("/users/:id/role", requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const { role } = req.body;

  if (!["view", "user", "admin", "suAdmin"].includes(role)) return res.status(400).json({ error: "Ogiltig roll" });

  usersDB.findOne({ _id: id }, (err, targetUser) => {
    if (err)
      return res.status(500).json({ error: "DB-fel" });

    if (!targetUser)
      return res.status(404).json({ error: "Användaren hittades inte" });

    // Endast suAdmin får hantera suAdmin-konton eller tilldela suAdmin-roll.
    if ((targetUser.role === "suAdmin" || role === "suAdmin") && req.user.role !== "suAdmin") {
      return res.status(403).json({
        error: "Endast Super Admin får ändra Super Admin.",
      });
    }

    usersDB.update(
      { _id: id },
      { $set: { role }, $inc: { tokenVersion: 1 } },
      {},
      (err, numUpdated) => {
        if (err)
          return res.status(500).json({
            error: "Kunde inte uppdatera roll",
          });

        if (numUpdated === 0)
          return res.status(404).json({
            error: "Användaren hittades inte",
          });

        const socketsDisconnected = disconnectUserSockets(id);
        res.json({
          success: true,
          socketsDisconnected,
          ...(socketsDisconnected ? {} : { warning: "Inloggningen återkallades, men WebSocket-sessionerna kunde inte kopplas ned." })
        });
      }
    );
  });
});
// Återkalla alla aktiva inloggningar för en användare (admin).
app.post("/users/:id/revoke-sessions", requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;

  usersDB.findOne({ _id: id }, (findErr, targetUser) => {
    if (findErr) return res.status(500).json({ error: "DB-fel" });
    if (!targetUser) return res.status(404).json({ error: "Användare hittades inte" });
    if (targetUser.role === "suAdmin" && req.user.role !== "suAdmin") {
      return res.status(403).json({ error: "Endast Super Admin får återkalla Super Admin-konton." });
    }

    usersDB.update({ _id: id }, { $inc: { tokenVersion: 1 } }, {}, (err) => {
      if (err) return res.status(500).json({ error: "Kunde inte återkalla inloggningarna." });

      const socketsDisconnected = disconnectUserSockets(id);

      presenceDB.update(
        { username: targetUser.username },
        { $set: { online: false } },
        {},
        () => {
          io.emit("onlineUpdated", { username: targetUser.username, online: false });
          res.json({
            success: true,
            socketsDisconnected,
            message: "Alla användarens inloggningar har återkallats.",
            ...(socketsDisconnected ? {} : { warning: "Token återkallades, men WebSocket-sessionerna kunde inte kopplas ned." })
          });
        }
      );
    });
  });
});

// ---------------- UPDATE USER ----------------
app.put("/users/:id", requireAuth, (req, res) => {
  const id = req.params.id;
  const isSelf = req.user.id === id;
  const isAdmin = ["admin", "suAdmin"].includes(req.user.role);
  if (!isSelf && !isAdmin) {
    return res.status(403).json({ error: "Du får bara uppdatera din egen profil." });
  }

  const { name, username, email, password, role, employeeNumber, welcomePopupEnabled } = req.body;

  // Skapa ett update-objekt med endast de fält som skickats
  const updateFields = {};
  if (name !== undefined) updateFields.name = name;
  if (username !== undefined) updateFields.username = username;
  if (email !== undefined) updateFields.email = email;
  if (welcomePopupEnabled !== undefined) {
    if (typeof welcomePopupEnabled !== "boolean") {
      return res.status(400).json({ error: "Inställningen för välkomstpopup måste vara true eller false." });
    }
    updateFields.welcomePopupEnabled = welcomePopupEnabled;
  }
  if (employeeNumber !== undefined && isAdmin) updateFields.employeeNumber = String(employeeNumber || "").trim();
  if (role !== undefined) return res.status(400).json({ error: "Ändra roll via /users/:id/role." });
  if (password !== undefined && password !== "") {
    if (password.length < 3) return res.status(400).json({ error: "Lösenord måste vara minst 3 tecken." });
    updateFields.password = bcrypt.hashSync(password, 12);
  }

  usersDB.findOne({ _id: id }, (findErr, targetUser) => {
    if (findErr) return res.status(500).json({ success: false, error: "DB-fel" });
    if (!targetUser) return res.status(404).json({ success: false, error: "Användare hittades inte" });
    if (targetUser.role === "suAdmin" && req.user.role !== "suAdmin") {
      return res.status(403).json({ error: "Endast Super Admin får ändra Super Admin-konton." });
    }

    if (updateFields.password) {
      updateFields.tokenVersion = (targetUser.tokenVersion || 0) + 1;
    }

    usersDB.update({ _id: id }, { $set: updateFields }, {}, (err, numUpdated) => {
      if (err) return res.status(500).json({ success: false, error: "Kunde inte uppdatera användare" });
      if (numUpdated === 0) return res.status(404).json({ success: false, error: "Användare hittades inte" });
      const socketsDisconnected = updateFields.password
        ? disconnectUserSockets(id)
        : undefined;
      res.json({
        success: true,
        updated: { ...updateFields, password: undefined },
        ...(socketsDisconnected === undefined ? {} : {
          socketsDisconnected,
          ...(socketsDisconnected ? {} : { warning: "Lösenordet ändrades och gamla token återkallades, men WebSocket-sessionerna kunde inte kopplas ned." })
        })
      });
    });
  });
});

const loginAttempts = new Map();
function loginRateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const username = String(req.body?.username || "").trim().toLowerCase().slice(0, 100);
  const keys = [
    // IP-gränsen är högre eftersom flera användare kan dela samma nätverk/proxy.
    { key: `ip:${ip}`, limit: 100 },
    { key: `pair:${ip}:${username}`, limit: 10 },
  ];

  // Ta bort utgångna poster så att minnet inte växer obegränsat.
  for (const [key, entry] of loginAttempts) {
    if (now >= entry.resetAt) loginAttempts.delete(key);
  }

  for (const bucket of keys) {
    const entry = loginAttempts.get(bucket.key);
    if (entry && entry.count >= bucket.limit) {
      return res.status(429).json({
        error: "För många inloggningsförsök. Försök igen om 15 minuter.",
      });
    }
  }

  // Registrera bara misslyckade försök, inte normala/successfulla inloggningar.
  req.recordFailedLogin = () => {
    for (const bucket of keys) {
      const entry = loginAttempts.get(bucket.key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
      entry.count += 1;
      loginAttempts.set(bucket.key, entry);
    }
  };
  req.loginAttemptKey = keys[1].key;
  next();
}

app.post("/login", loginRateLimit, (req, res) => {
  const { username, password } = req.body;
  if (typeof username !== "string" || typeof password !== "string" || !username.trim() || !password) {
    return res.status(400).json({ error: "Användarnamn och lösenord krävs." });
  }

  usersDB.findOne({ username: username.trim() }, async (err, user) => {
    if (err) return res.status(500).json({ error: "Serverfel" });
    if (!user) {
      req.recordFailedLogin?.();
      return res.status(401).json({ error: "Fel användarnamn eller lösenord" });
    }

    const ok = await bcrypt.compare(password, user.password);
    if (!ok) {
      req.recordFailedLogin?.();
      return res.status(401).json({ error: "Fel användarnamn eller lösenord" });
    }

    settingsDB.findOne({ key: "maintenanceMode" }, (maintenanceErr, maintenanceSetting) => {
      if (maintenanceErr) return res.status(500).json({ error: "Kunde inte kontrollera underhållsläget." });
      if (maintenanceSetting?.value === true && user.role !== "suAdmin") {
        return res.status(503).json({ maintenance: true, error: "Pulstavlan genomgår underhåll. Prova igen om en stund." });
      }

    if (req.loginAttemptKey) loginAttempts.delete(req.loginAttemptKey);

    // Save last login time
    usersDB.update(
      { _id: user._id },
      { $set: { lastLogin: Date.now() } },
      {}
    );

    const token = jwt.sign(
      {
        id: user._id,
        username: user.username,
        name: user.name,
        role: user.role,
        tokenVersion: user.tokenVersion || 0,
      },
      JWT_SECRET,
      { expiresIn: "30d" }
    );

    // FIX: update presence BEFORE sending response,
    // so the client never receives success before the DB is updated.
    presenceDB.update(
      { username: user.username },
      { $set: { online: true } },
      { upsert: true },
      () => {
        io.emit("onlineUpdated", { username: user.username, online: true });

        res.json({
          success: true,
          token,
          user: {
            _id: user._id,
            username: user.username,
            role: user.role,
            name: user.name,
            email: user.email,
            welcomePopupEnabled: user.welcomePopupEnabled !== false,
          },
        });
      }
    );
    });
  });
});

// Stoppa MCP- och OAuth-trafik när MCP-servern är avstängd.
// Token och behörighetslistor lämnas orörda, så anslutningar kan återupptas när servern aktiveras igen.
app.use((req, res, next) => {
  const isMcpPublicRoute =
    req.path === "/mcp" ||
    req.path.startsWith("/oauth/") ||
    req.path === "/.well-known/oauth-protected-resource" ||
    req.path === "/.well-known/oauth-authorization-server";
  if (!isMcpPublicRoute) return next();

  getMcpServerEnabled((err, enabled) => {
    if (err) {
      console.error("Kunde inte kontrollera om MCP-servern är aktiv:", err);
      return res.status(500).json({ error: "Kunde inte kontrollera MCP-serverns status." });
    }
    if (!enabled) return res.status(503).json({ error: "MCP-servern är inaktiverad i Pulstavlans inställningar." });
    next();
  });
});
// MCP använder ett separat OAuth-tokenlager och Pulstavlans befintliga användar- och behörighetsdata.
const mcpOAuth = registerMcpOAuth(app, { usersDB, settingsDB, dbDir: DB_DIR, bcrypt });
if (mcpOAuth.issuer) {
  registerMcpServer(app, { oauth: mcpOAuth, docsDir, activitiesDB, structuredWidgetsDB, checklistDB, settingsDB, matprotokollDB, measuringToolsDB, presenceDB, usersDB, ordersDB, productionOrdersDB, greenCrossDB: db, auditLogDB, isMeasuringToolControlOverdue, io });
} else {
  console.warn("MCP-servern registreras inte eftersom MCP_PUBLIC_BASE_URL saknas.");
}

app.post("/logout", requireAuth, (req, res) => {
  const username = req.user.username;

  // Öka tokenVersion: alla JWT för användaren blir ogiltiga omedelbart.
  usersDB.update(
    { _id: req.user.id },
    { $inc: { tokenVersion: 1 } },
    {},
    (authErr) => {
      if (authErr) return res.status(500).json({ error: "Kunde inte återkalla inloggningen." });

      // Ogiltigförklara JWT och koppla ned användarens öppna sockets.
      const socketsDisconnected = disconnectUserSockets(req.user.id);

      presenceDB.update(
        { username },
        { $set: { online: false } },
        {},
        () => {
          io.emit("onlineUpdated", { username, online: false });
          res.json({
            success: true,
            socketsDisconnected,
            ...(socketsDisconnected ? {} : { warning: "Token återkallades, men WebSocket-sessionerna kunde inte kopplas ned." })
          });
        }
      );
    }
  );
});

io.on("connection", (socket) => {
  socket.join(`user:${socket.user.id}`);
  console.log("WS client connected:", socket.id);

  socket.on("registerUser", () => {
    const username = socket.user.username;
    if (!username) return;
    socket.username = username;

    presenceDB.update(
      { username },
      { $set: { online: true } },
      { upsert: true }
    );

    io.emit("onlineUpdated", { username, online: true });
  });

  socket.on("disconnect", () => {
    if (socket.username) {
      presenceDB.update(
        { username: socket.username },
        { $set: { online: false } },
        {},
        () => {
          io.emit("onlineUpdated", {
            username: socket.username,
            online: false,
          });
        }
      );
    }

    console.log("WS client disconnected:", socket.id);
  });
});

/* ---------------- GREEN CROSS ENDPOINTS ---------------- */
app.get("/greenCross/:crossId/:year/:month", requireAuth, (req, res) => {
  const crossId = req.params.crossId;
  const year = Number(req.params.year);
  const month = Number(req.params.month);

  db.findOne({ crossId, year, month }, (err, doc) => {
    if (err) return res.status(500).send(err);
    res.json(doc || { crossId, year, month, cells: [] });
  });
});

app.post("/greenCross", requireAuth, requireEditor, (req, res) => {
  const { crossId, year, month, cells } = req.body;

  db.update(
    { crossId, year, month },
    { $set: { cells } },
    { upsert: true },
    (err, numReplaced, upsert) => {
      if (err) return res.status(500).send(err);

      io.emit("greenCrossUpdate", { crossId, year, month, cells });

      res.json({
        ok: true,
        updated: numReplaced,
        createdNew: upsert ? true : false,
      });
    }
  );
});

/* ---------------- ACTIVITIES ENDPOINTS ---------------- */

// Kommentarer på aktiviteter. Alla inloggade användare får kommentera.
app.post("/activities/:id/comments", requireAuth, (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Kommentaren får inte vara tom." });
  if (text.length > 3000) return res.status(400).json({ error: "Kommentaren får vara högst 3000 tecken." });

  activitiesDB.findOne({ _id: req.params.id }, (findErr, activity) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa aktiviteten." });
    if (!activity) return res.status(404).json({ error: "Aktiviteten hittades inte." });
    if (activity.sticky) return res.status(403).json({ error: "Kommentarer är avstängda för fastnålad aktivitet." });

    const comment = {
      id: randomUUID(),
      text,
      author: req.user.name || req.user.username || "Användare",
      authorId: req.user.id,
      createdAt: Date.now(),
    };
    activitiesDB.update({ _id: activity._id }, { $push: { comments: comment } }, {}, (updateErr) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte spara kommentaren." });
      req.auditEvent = { entityLabel: activity.title, action: "Kommenterade aktivitet" };
      io.emit("activitiesUpdated");
      res.status(201).json({ success: true, comment });
    });
  });
});

// Ladda upp flera bilagor till en aktivitet (max 10 filer, 10 MB per fil).
const activityAttachmentTypes = {
  ...documentFileTypes,
  webp: true,
  gif: true,
  csv: true,
};
const activityAttachmentUpload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
}).array("files", 10);

app.post("/activities/attachments/upload", requireAuth, requireEditor, (req, res) => {
  activityAttachmentUpload(req, res, (uploadErr) => {
    if (uploadErr) {
      const status = uploadErr.code === "LIMIT_FILE_SIZE" || uploadErr.code === "LIMIT_FILE_COUNT" ? 413 : 400;
      return res.status(status).json({
        error: uploadErr.code === "LIMIT_FILE_SIZE"
          ? "Varje bilaga får vara högst 10 MB."
          : uploadErr.code === "LIMIT_FILE_COUNT"
            ? "Du kan ladda upp högst 10 bilagor åt gången."
            : uploadErr.message,
      });
    }
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: "Välj minst en bilaga." });

    const signatures = {
      png: (h) => h.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
      jpg: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
      jpeg: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
      webp: (h) => h.toString("ascii", 0, 4) === "RIFF" && h.toString("ascii", 8, 12) === "WEBP",
      gif: (h) => h.toString("ascii", 0, 3) === "GIF",
      pdf: (h) => h.toString("ascii", 0, 5) === "%PDF-",
      docx: (h) => h[0] === 0x50 && h[1] === 0x4b,
      xlsx: (h) => h[0] === 0x50 && h[1] === 0x4b,
      doc: (h) => h.subarray(0, 8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1])),
      xls: (h) => h.subarray(0, 8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1])),
      csv: (h) => !h.includes(0),
    };

    const metadata = [];
    let invalid = false;
    for (const file of files) {
      const ext = path.extname(file.originalname || file.filename).slice(1).toLowerCase();
      const header = Buffer.alloc(16);
      let fd;
      try {
        fd = fs.openSync(file.path, "r");
        fs.readSync(fd, header, 0, header.length, 0);
      } catch {
        invalid = true;
        break;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      if (!activityAttachmentTypes[ext] || !signatures[ext]?.(header)) {
        invalid = true;
        break;
      }
      const originalName = Buffer.from(file.originalname || file.filename, "latin1").toString("utf8");
      metadata.push({
        id: randomUUID(),
        name: path.basename(originalName),
        filename: file.filename,
        url: `/uploads/${encodeURIComponent(file.filename)}`,
        mimeType: file.mimetype || "application/octet-stream",
        size: file.size,
      });
    }

    if (invalid) {
      files.forEach((file) => fs.unlink(file.path, () => {}));
      return res.status(415).json({ error: "En eller flera bilagor har en filtyp eller ett filinnehåll som inte tillåts." });
    }
    res.status(201).json({ attachments: metadata });
  });
});

// Hämta alla aktiviteter
app.get("/activities", requireAuth, (req, res) => {
  activitiesDB.find({})
    .sort({ sticky: -1, createdAt: -1 })
    .exec((err, docs) => {
      if (err) return res.status(500).json({ error: "Kunde inte läsa aktiviteter" });
      res.json(docs);
    });
});

// Skapa aktivitet (nu med responsible)
app.post("/activities", requireAuth, requireEditor, (req, res) => {
	const { title, category, deadline, responsible, description, image, attachments, flag, crossId, sticky } = req.body;

	if (!title) return res.status(400).json({ error: "Titel krävs" });

	const newTask = {
		title,
		category,
		deadline,
		responsible,
		description: description || "",
		image: image || null,
    attachments: Array.isArray(attachments) ? attachments : [],
		flag,
		crossId,
		 sticky: sticky || false,
		createdAt: Date.now(),
		createdBy: req.user.name,
	};

	activitiesDB.insert(newTask, (err, doc) => {
	  if (err) return res.status(500).json({ error: "Kunde inte spara" });

	  io.emit("activitiesUpdated");
	  res.json(doc);
    });
});

// Uppdatera aktivitet (inkl responsible)
app.put("/activities/:id", requireAuth, requireEditor, (req, res) => {
  const id = req.params.id;

  activitiesDB.findOne({ _id: id }, (err, task) => {
		if (err || !task)
			return res.status(404).json({ error: "Aktivitet hittades inte" });

		// 🔒 Stoppa att sticky markeras som klar
		if (task.sticky && req.body.done === true) {
			return res.status(400).json({
				error: "Sticky-aktiviteter kan inte markeras som klara",
			});
		}

    const changes = { ...req.body };
    delete changes._id;
    delete changes.comments;
    const oldAttachmentNames = new Set((task.attachments || []).map((item) => item.filename).filter(Boolean));
    const newAttachmentNames = new Set((Array.isArray(changes.attachments) ? changes.attachments : task.attachments || []).map((item) => item.filename).filter(Boolean));
    const removedAttachmentNames = [...oldAttachmentNames].filter((name) => !newAttachmentNames.has(name));

		activitiesDB.update(
			{ _id: id },
			{ $set: changes },
			{},
			(err) => {
				if (err)
					return res.status(500).json({ error: "Kunde inte uppdatera" });

        removedAttachmentNames.forEach((name) => {
          const safeName = path.basename(name);
          if (safeName === name) fs.unlink(path.join(uploadDir, safeName), (unlinkErr) => {
            if (unlinkErr && unlinkErr.code !== "ENOENT") console.error("Kunde inte ta bort aktivitetsbilaga:", unlinkErr);
          });
        });
        req.auditEvent = { entityLabel: task.title, action: "Uppdaterade aktivitet" };
				io.emit("activitiesUpdated");
				res.json({ success: true });
			}
		);
	});
});

// Ta bort aktivitet
app.delete("/activities/:id", requireAuth, requireEditor, (req, res) => {
  const id = req.params.id;

  activitiesDB.findOne({ _id: id }, (findErr, task) => {
    if (!findErr && task) req.auditEvent = { entityLabel: task.title };
    activitiesDB.remove({ _id: id }, {}, (err) => {
      if (err) return res.status(500).json({ error: "Kunde inte radera" });

      io.emit("activitiesUpdated");

      res.json({ success: true });
    });
  });
});

/* ---------------- WIDGETS ENDPOINTS ---------------- */
// Hämta alla widgets
app.get("/widgets", requireAuth, (req, res) => {
  widgetsDB.find({}, (err, docs) => {
    if (err) return res.status(500).json({ error: "Fel vid hämtning av widgets" });
    res.json(docs);
  });
});

// Hämta widget med textwidgetid
app.get("/widgets/:textwidgetid", requireAuth, (req, res) => {
  const id = req.params.textwidgetid;
  widgetsDB.findOne({ textwidgetid: id }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Fel vid hämtning" });
    if (!doc) return res.status(404).json({ error: "Widget hittades inte" });
    res.json(doc);
  });
});

// Skapa widget (om den inte finns)
app.post("/widgets", requireAuth, requireEditor, (req, res) => {
  const { textwidgetid, title = "", text = "" } = req.body;
  if (!textwidgetid) return res.status(400).json({ error: "textwidgetid krävs" });

  const widget = { textwidgetid, title, text, createdAt: Date.now() };

  widgetsDB.insert(widget, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte skapa widget" });
    io.emit("widgetCreated", doc);
    res.json(doc);
  });
});

// Uppdatera widget
app.put("/widgets/:textwidgetid", requireAuth, requireEditor, (req, res) => {
  const id = req.params.textwidgetid;
  const { title, text } = req.body;

  const updatedBy = req.user.name

  widgetsDB.update(
    { textwidgetid: id },
    {
      $set: {
        title,
        text,
        updatedBy,
        updatedAt: Date.now(),
      },
    },
    { upsert: true },
    (err) => {
      if (err)
        return res.status(500).json({ error: "Kunde inte spara" });

      io.emit("widgetUpdated", {
        textwidgetid: id,
        title,
        text,
        updatedBy,
        updatedAt: Date.now(),
      });

      res.json({ success: true });
    }
  );
});


app.get("/structured-widgets/:widgetId", requireAuth, (req, res) => {
  const { widgetId } = req.params;

  structuredWidgetsDB.findOne({ widgetId }, (err, doc) => {
    if (err) return res.status(500).json({ error: "DB-fel" });
    if (!doc) return res.status(404).json({ error: "Widget saknas" });
    res.json(doc);
  });
});

app.post("/structured-widgets", requireAuth, requireEditor, (req, res) => {
  const { widgetId, title = "", sections = [] } = req.body;

  if (!widgetId)
    return res.status(400).json({ error: "widgetId krävs" });

  const widget = {
    widgetId,
    title,
    sections,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  structuredWidgetsDB.insert(widget, (err, doc) => {
    if (err)
      return res.status(500).json({ error: "Kunde inte skapa widget" });

    io.emit("structuredWidgetCreated", doc);
    res.json(doc);
  });
});

app.put("/structured-widgets/:widgetId", requireAuth, requireEditor, (req, res) => {
  const { widgetId } = req.params;
  const { title, sections } = req.body;

  const updatedBy = req.user.name;

  structuredWidgetsDB.update(
    { widgetId },
    {
      $set: {
        title,
        sections,
        updatedBy,
        updatedAt: Date.now(),
      },
    },
    { upsert: true },
    (err) => {
      if (err)
        return res.status(500).json({ error: "Kunde inte spara widget" });

      io.emit("structuredWidgetUpdated", {
        widgetId,
        title,
        sections,
        updatedBy,
        updatedAt: Date.now(),
      });

      res.json({ success: true });
    }
  );
});

app.delete("/structured-widgets/:widgetId", requireAuth, requireEditor, (req, res) => {
  structuredWidgetsDB.remove(
    { widgetId: req.params.widgetId },
    {},
    (err, numRemoved) => {
      if (err)
        return res.status(500).json({ error: "Kunde inte ta bort" });
      res.json({ success: true, removed: numRemoved });
    }
  );
});


/* ---------------- DOCUMENT CONTROL ENDPOINTS ---------------- */
const documentControlAllowedExtensions = new Set([
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".png", ".jpg", ".jpeg", ".md"
]);

// List registered records and existing files that have not yet been registered.
app.get("/document-control/documents", requireAuth, (req, res) => {
  documentControlDB.find({ recordType: { $nin: ["revision", "counter", "event", "quality-record-counter"] }, status: { $ne: "deleted" } }).sort({ updatedAt: -1 }).exec((dbErr, documents) => {
    if (dbErr) return res.status(500).json({ error: "Kunde inte läsa dokumentregistret." });

    fs.readdir(docsDir, { withFileTypes: true }, (fileErr, entries) => {
      if (fileErr) return res.status(500).json({ error: "Kunde inte läsa dokumentmappen." });
      const files = entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith("revision-"))
        .map((entry) => entry.name)
        .filter((name) => documentControlAllowedExtensions.has(path.extname(name).toLowerCase()))
        .sort((a, b) => a.localeCompare(b, "sv"));
      const registeredNames = new Set(documents.map((doc) => doc.fileName));
      res.json({
        documents,
        availableFiles: files.filter((name) => !registeredNames.has(name)),
      });
    });
  });
});

// Upload a new controlled document directly into its separate storage directory.
app.post("/document-control/documents/upload", requireAuth, requireAdmin, (req, res) => {
  const controlledStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, documentControlDir),
    filename: (_req, file, cb) => cb(null, "controlled-" + randomUUID() + path.extname(file.originalname).toLowerCase()),
  });
  const controlledUpload = multer({ storage: controlledStorage, limits: { fileSize: 5 * 1024 * 1024 } }).single("file");
  controlledUpload(req, res, (uploadErr) => {
    if (uploadErr) return res.status(uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "Filen får vara högst 5 MB." : uploadErr.message });
    if (!req.file) return res.status(400).json({ error: "Välj en dokumentfil." });
    validateUploadedFile(documentFileTypes)(req, res, () => {
      const title = String(req.body?.title || "").trim();
      const category = String(req.body?.category || "").trim();
      const requestedNumber = String(req.body?.documentNumber || "").trim();
      const owner = String(req.body?.owner || "").trim();
      const description = String(req.body?.description || "").trim();
      if (!title || !Object.hasOwn(DOCUMENT_NUMBER_PREFIXES, category) || title.length > 200 || requestedNumber.length > 80 || owner.length > 120 || description.length > 1000) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: "Ange dokumentnamn och kategori. Kontrollera även maxlängderna för övriga fält." });
      }

      const createRecord = (documentNumber) => {
        documentControlDB.findOne({ documentNumber }, (findErr, existing) => {
          if (findErr || existing) {
            fs.unlink(req.file.path, () => {});
            return res.status(findErr ? 500 : 409).json({ error: findErr ? "Kunde inte kontrollera dokumentnumret." : "Dokumentnumret används redan." });
          }
          const now = new Date().toISOString();
          const record = {
            documentId: randomUUID(), documentNumber, title, category, owner, description,
            fileName: req.file.filename, initialFileName: req.file.filename,
            currentFileName: req.file.filename, fileStorage: "document-control",
            currentFileStorage: "document-control",
            originalFileName: Buffer.from(req.file.originalname, "latin1").toString("utf8"),
            status: "needs-review", revision: "00", createdAt: now, updatedAt: now,
            createdBy: req.user.name || req.user.username,
            updatedBy: req.user.name || req.user.username,
          };
          documentControlDB.insert(record, (insertErr, saved) => {
            if (insertErr) {
              fs.unlink(req.file.path, () => {});
              return res.status(500).json({ error: "Filen laddades upp men dokumentposten kunde inte sparas." });
            }
            res.status(201).json(saved);
          });
        });
      };

      if (requestedNumber) return createRecord(requestedNumber);
      const allocateAvailableNumber = () => {
        nextDocumentNumber(category, (numberErr, generatedNumber) => {
          if (numberErr) {
            fs.unlink(req.file.path, () => {});
            return res.status(500).json({ error: "Kunde inte generera dokumentnummer." });
          }
          documentControlDB.findOne({ documentNumber: generatedNumber }, (checkErr, duplicate) => {
            if (checkErr) {
              fs.unlink(req.file.path, () => {});
              return res.status(500).json({ error: "Kunde inte kontrollera dokumentnumret." });
            }
            if (duplicate) return allocateAvailableNumber();
            createRecord(generatedNumber);
          });
        });
      };
      allocateAvailableNumber();
    });
  });
});

// Download a file only when it is referenced by a registered controlled document or revision.
// Non-admin users may download only the latest published revision; admins may access revision history.
// Archived and deleted documents are blocked for everyone.
app.get("/document-control/files/:fileName", requireAuth, (req, res) => {
  const fileName = req.params.fileName;
  if (!fileName || path.basename(fileName) !== fileName || !documentControlAllowedExtensions.has(path.extname(fileName).toLowerCase())) return res.sendStatus(404);
  const isAdmin = ["admin", "suAdmin"].includes(req.user?.role);
  documentControlDB.findOne({ recordType: "revision", fileName }, (revisionErr, revision) => {
    if (revisionErr) return res.status(500).json({ error: "Kunde inte läsa revisionsfilen." });
    const checkAndSend = (doc, fileRecord) => {
      if (!doc || ["archived", "deleted"].includes(doc.status)) return res.status(403).json({ error: "Arkiverade dokument är spärrade för nedladdning." });
      if (!isAdmin && (doc.status !== "published" || doc.publishedFileName !== fileName)) return res.status(403).json({ error: "Endast senaste publicerade revisionen kan laddas ner." });
      const storageType = fileRecord?.fileStorage || (doc.publishedFileName === fileName ? doc.publishedFileStorage : doc.fileStorage);
      const filePath = path.join(storageType === "document-control" ? documentControlDir : docsDir, fileName);
      if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Filen saknas på servern." });
      res.download(filePath, path.basename(fileRecord?.originalFileName || doc.originalFileName || fileName));
    };
    if (revision) return documentControlDB.findOne({ documentId: revision.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
      if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
      checkAndSend(doc, revision);
    });
    documentControlDB.findOne({ recordType: { $nin: ["revision", "counter", "event"] }, $or: [{ fileName }, { initialFileName: fileName }, { currentFileName: fileName }, { publishedFileName: fileName }] }, (docErr, doc) => {
      if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
      checkAndSend(doc, null);
    });
  });
});
// Register metadata for an existing file. This does not move, copy, or modify the file.
const DOCUMENT_NUMBER_PREFIXES = {
  POL: "POL", // Policy och mål
  KM: "KM",   // Kvalitetsmanual
  PRO: "PRO", // Processbeskrivningar
  RUT: "RUT", // Rutiner
  INS: "INS", // Instruktioner
  SPE: "SPE", // Specifikationer
  PLA: "PLA", // Planer
  MAL: "MAL", // Mallar och formulär
  ORG: "ORG", // Organisation och roller
  EXT: "EXT", // Externa dokument
};

function nextDocumentNumber(category, callback) {
  const prefix = DOCUMENT_NUMBER_PREFIXES[category] || "OVR";
  const counterKey = category;
  documentControlDB.update(
    { recordType: "counter", counterKey },
    { $inc: { value: 1 } },
    { upsert: true, returnUpdatedDocs: true },
    (err, _count, updated) => {
      if (err) return callback(err);
      const counter = Array.isArray(updated) ? updated[0] : updated;
      if (!counter || !Number.isFinite(counter.value)) return callback(new Error("Kunde inte skapa dokumentnummer."));
      callback(null, prefix + "-" + String(counter.value).padStart(3, "0"));
    }
  );
}

app.post("/document-control/documents", requireAuth, requireAdmin, (req, res) => {
  const requestedNumber = String(req.body?.documentNumber || "").trim();
  const title = String(req.body?.title || "").trim();
  const category = String(req.body?.category || "").trim();
  const fileName = String(req.body?.fileName || "").trim();
  const owner = String(req.body?.owner || "").trim();
  const description = String(req.body?.description || "").trim();

  if (!title || !Object.hasOwn(DOCUMENT_NUMBER_PREFIXES, category) || !fileName) {
    return res.status(400).json({ error: "Titel, kategori och befintlig fil måste anges." });
  }
  if (fileName !== path.basename(fileName) || fileName.includes("\\") || fileName.includes("/")) {
    return res.status(400).json({ error: "Ogiltigt filnamn." });
  }
  if (!documentControlAllowedExtensions.has(path.extname(fileName).toLowerCase())) {
    return res.status(400).json({ error: "Filtypen stöds inte i dokumentregistret." });
  }
  if (!fs.existsSync(path.join(docsDir, fileName))) {
    return res.status(404).json({ error: "Filen finns inte längre i dokumentmappen." });
  }

  const createRecord = (documentNumber) => {
    documentControlDB.findOne({
      $or: [{ fileName }, ...(documentNumber ? [{ documentNumber }] : [])],
    }, (findErr, existing) => {
      if (findErr) return res.status(500).json({ error: "Kunde inte kontrollera dokumentregistret." });
      if (existing) {
        return res.status(409).json({
          error: existing.fileName === fileName ? "Filen är redan registrerad." : "Dokumentnumret används redan.",
        });
      }

      const now = new Date().toISOString();
      const record = {
        documentId: randomUUID(),
        documentNumber,
        title,
        category,
        owner,
        description,
        fileName,
        initialFileName: fileName,
        currentFileName: fileName,
        status: "needs-review",
        revision: "00",
        createdAt: now,
        updatedAt: now,
        createdBy: req.user.name,
        updatedBy: req.user.name,
      };
      documentControlDB.insert(record, (insertErr, saved) => {
        if (insertErr) return res.status(500).json({ error: "Kunde inte registrera dokumentet." });
        res.status(201).json(saved);
      });
    });
  };

  if (requestedNumber) return createRecord(requestedNumber);

  const allocateAvailableNumber = () => {
    nextDocumentNumber(category, (numberErr, generatedNumber) => {
      if (numberErr) return res.status(500).json({ error: "Kunde inte generera dokumentnummer." });
      documentControlDB.findOne({ documentNumber: generatedNumber }, (checkErr, duplicateNumber) => {
        if (checkErr) return res.status(500).json({ error: "Kunde inte kontrollera det automatiska dokumentnumret." });
        if (duplicateNumber) return allocateAvailableNumber();
        createRecord(generatedNumber);
      });
    });
  };
  allocateAvailableNumber();
});

// Download only the latest published revision. Drafts and archived documents are blocked.
app.get("/document-control/documents/:documentId/latest-download", requireAuth, (req, res) => {
  documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, documentRecord) => {
    if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!documentRecord) return res.status(404).json({ error: "Dokumentet hittades inte." });
    if (documentRecord.status !== "published" || !documentRecord.publishedFileName) {
      return res.status(403).json({ error: "Nedladdning är endast tillåten för senaste publicerade revisionen. Arkiverade dokument är spärrade." });
    }

    const fileName = documentRecord.publishedFileName;
    if (path.basename(fileName) !== fileName || !documentControlAllowedExtensions.has(path.extname(fileName).toLowerCase())) {
      return res.status(404).json({ error: "Det finns ingen tillgänglig publicerad dokumentfil." });
    }

    const sendFile = (revisionRecord) => {
      const filePath = path.join(documentRecord.publishedFileStorage === "document-control" ? documentControlDir : docsDir, fileName);
      if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Den senaste publicerade dokumentfilen saknas på servern." });
      res.download(filePath, path.basename(revisionRecord?.originalFileName || documentRecord.originalFileName || fileName), (downloadErr) => {
        if (downloadErr && !res.headersSent) res.status(500).json({ error: "Kunde inte ladda ner dokumentfilen." });
      });
    };

    documentControlDB.findOne({ recordType: "revision", documentId: documentRecord.documentId, fileName }, (revisionErr, revisionRecord) => {
      if (revisionErr) return res.status(500).json({ error: "Kunde inte läsa revisionsfilen." });
      sendFile(revisionRecord);
    });
  });
});

// Read revision history for one registered document.
app.get("/document-control/documents/:documentId/revisions", requireAuth, (req, res) => {
  documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, documentRecord) => {
    if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!documentRecord) return res.status(404).json({ error: "Dokumentet hittades inte." });
    documentControlDB.find({ recordType: "revision", documentId: req.params.documentId }).sort({ createdAt: -1 }).exec((historyErr, revisions) => {
      if (historyErr) return res.status(500).json({ error: "Kunde inte läsa revisionshistoriken." });
      const initialFile = documentRecord.initialFileName || documentRecord.fileName;
      res.json({ document: documentRecord, revisions: [...revisions, ...(initialFile && !revisions.some((revision) => revision.isInitial) ? [{ revisionId: "initial", revision: "Befintlig", fileName: initialFile, changeDescription: "Befintlig fil vid registrering", createdAt: documentRecord.createdAt, createdBy: documentRecord.createdBy, isInitial: true }] : [])] });
    });
  });
});

// Upload a new revision to a unique filename; never overwrite an existing revision.
app.post("/document-control/documents/:documentId/revisions", requireAuth, requireAdmin, (req, res) => {
  const revisionStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, documentControlDir),
    filename: (_req, file, cb) => cb(null, "revision-" + req.params.documentId + "-" + Date.now() + "-" + randomUUID() + path.extname(file.originalname).toLowerCase()),
  });
  const revisionUpload = multer({ storage: revisionStorage, limits: { fileSize: 5 * 1024 * 1024 } }).single("file");
  revisionUpload(req, res, (uploadErr) => {
    if (uploadErr) return res.status(uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "Filen får vara högst 5 MB." : uploadErr.message });
    if (!req.file) return res.status(400).json({ error: "Välj en revisionsfil." });
    validateUploadedFile(documentFileTypes)(req, res, () => {
      const revision = String(req.body?.revision || "").trim();
      const changeDescription = String(req.body?.changeDescription || "").trim();
      if (!revision || revision.length > 40 || !changeDescription || changeDescription.length > 2000) {
        fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: "Ange revisionsbeteckning (max 40 tecken) och ändringsbeskrivning (max 2000 tecken)." });
      }
      documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, documentRecord) => {
        if (docErr || !documentRecord) {
          fs.unlink(req.file.path, () => {});
          return res.status(docErr ? 500 : 404).json({ error: docErr ? "Kunde inte läsa dokumentet." : "Dokumentet hittades inte." });
        }
        if (documentRecord.status === "archived" || documentRecord.status === "deleted") {
          fs.unlink(req.file.path, () => {});
          return res.status(409).json({ error: "Ett arkiverat eller borttaget dokument kan inte få en ny revision." });
        }
        documentControlDB.findOne({ documentId: req.params.documentId, revision, recordType: "revision" }, (duplicateErr, duplicate) => {
          if (duplicateErr || duplicate) {
            fs.unlink(req.file.path, () => {});
            return res.status(duplicateErr ? 500 : 409).json({ error: duplicateErr ? "Kunde inte kontrollera revisionsnumret." : "Revisionsbeteckningen finns redan för dokumentet." });
          }
          const now = new Date().toISOString();
          const revisionRecord = { recordType: "revision", revisionId: randomUUID(), documentId: req.params.documentId, revision, fileName: req.file.filename, fileStorage: "document-control", originalFileName: Buffer.from(req.file.originalname, "latin1").toString("utf8"), changeDescription, createdAt: now, createdBy: req.user.name || req.user.username };
          documentControlDB.insert(revisionRecord, (insertErr) => {
            if (insertErr) { fs.unlink(req.file.path, () => {}); return res.status(500).json({ error: "Kunde inte spara revisionen." }); }
            // Update only the document's main register record, never related history/event records.
            documentControlDB.update({ _id: documentRecord._id }, { $set: {
              currentFileName: req.file.filename,
              currentFileStorage: "document-control",
              revision,
              status: "needs-review",
              workflow: null,
              updatedAt: now,
              updatedBy: req.user.name || req.user.username
            } }, {}, (updateErr, updatedCount) => {
              if (updateErr || !updatedCount) return res.status(500).json({ error: "Revisionen sparades men dokumentets aktuella revision kunde inte uppdateras." });
              res.status(201).json({ ...revisionRecord, status: "needs-review" });
            });
          });
        });
      });
    });
  });
});


// Return only the exact published revision of a controlled template.
app.get("/document-control/templates/:documentNumber/published", requireAuth, (req, res) => {
  const documentNumber = String(req.params.documentNumber || "").trim();
  documentControlDB.findOne({ documentNumber, category: "MAL", status: "published", publishedFileName: { $exists: true, $ne: "" } }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa den publicerade dokumentmallen." });
    if (!doc) return res.status(404).json({ error: "Ingen godkänd och publicerad revision hittades för " + documentNumber + "." });
    documentControlDB.findOne({ recordType: "revision", documentId: doc.documentId, fileName: doc.publishedFileName }, (revisionErr, revisionRecord) => {
      if (revisionErr) return res.status(500).json({ error: "Kunde inte läsa mallrevisionen." });
      res.json({ documentId: doc.documentId, documentNumber: doc.documentNumber, title: doc.title, owner: doc.owner || "", createdBy: doc.createdBy || "", revisionId: revisionRecord?.revisionId || "initial", revision: doc.publishedRevision || revisionRecord?.revision || "00", publishedAt: doc.publishedAt || null, approvedAt: doc.workflow?.approvedAt || doc.publishedAt || null, fileName: doc.publishedFileName });
    });
  });
});

/* ---------------- DOCUMENT REVIEW & APPROVAL ---------------- */
function documentControlNotify(userIds, title, message) {
  const ids = [...new Set((userIds || []).filter((id) => typeof id === "string" && id))];
  if (!ids.length) return;
  const createdAt = Date.now();
  notificationsDB.insert(ids.map((recipientId) => ({
    recipientId, title, message, priority: "important",
    senderId: "system", senderName: "Pulstavla – dokumentstyrning",
    createdAt, readAt: null
  })), (err) => {
    if (err) console.error("Kunde inte skicka dokumentavisering:", err);
  });
}

function documentControlEvent(documentId, eventType, details, req, callback) {
  documentControlDB.insert({
    recordType: "event", eventId: randomUUID(), documentId, eventType, details,
    actorId: req.user.id, actorName: req.user.name || req.user.username,
    createdAt: new Date().toISOString()
  }, callback || (() => {}));
}

// Archive a published document without deleting its revisions or files.
app.post("/document-control/documents/:documentId/archive", requireAuth, requireAdmin, (req, res) => {
  documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (findErr, doc) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    if (doc.status !== "published" || !doc.publishedAt) {
      return res.status(409).json({ error: "Endast publicerade dokument kan arkiveras." });
    }
    const now = new Date().toISOString();
    documentControlDB.update({ _id: doc._id, status: "published" }, {
      $set: { status: "archived", archivedAt: now, archivedBy: req.user.name || req.user.username, updatedAt: now, updatedBy: req.user.name || req.user.username }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte arkivera dokumentet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera sidan." });
      documentControlEvent(doc.documentId, "document-archived", { documentNumber: doc.documentNumber, title: doc.title }, req, (eventErr) => {
        if (eventErr) return res.status(500).json({ error: "Dokumentet arkiverades, men händelsen kunde inte loggas." });
        res.json({ success: true, status: "archived" });
      });
    });
  });
});

// Soft-delete an unpublished document. Metadata, audit events, revisions and files are retained.
app.post("/document-control/documents/:documentId/delete", requireAuth, requireAdmin, (req, res) => {
  documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (findErr, doc) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    if (doc.status === "published" || doc.publishedAt) {
      return res.status(409).json({ error: "Publicerade dokument kan inte tas bort. Arkivera dokumentet i stället." });
    }
    if (doc.status === "archived" || doc.status === "deleted") {
      return res.status(409).json({ error: "Dokumentet är redan avslutat." });
    }
    const now = new Date().toISOString();
    documentControlDB.update({ _id: doc._id, status: doc.status }, {
      $set: { status: "deleted", deletedAt: now, deletedBy: req.user.name || req.user.username, updatedAt: now, updatedBy: req.user.name || req.user.username }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte ta bort dokumentet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera sidan." });
      documentControlEvent(doc.documentId, "document-deleted", { documentNumber: doc.documentNumber, title: doc.title, previousStatus: doc.status }, req, (eventErr) => {
        if (eventErr) return res.status(500).json({ error: "Dokumentet togs bort, men händelsen kunde inte loggas." });
        res.json({ success: true, status: "deleted" });
      });
    });
  });
});


app.get("/document-control/users", requireAuth, requireAdmin, (req, res) => {
  usersDB.find({ role: { $in: ["admin", "suAdmin"] } }, (err, users) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa administratörslistan." });
    res.json(users.map(({ _id, username, name, role }) => ({
      id: _id, username, name: name || username, role
    })));
  });
});

app.get("/document-control/documents/:documentId/workflow", requireAuth, (req, res) => {
  documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
    if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    documentControlDB.find({ recordType: "event", documentId: req.params.documentId }).sort({ createdAt: -1 }).exec((eventErr, events) => {
      if (eventErr) return res.status(500).json({ error: "Kunde inte läsa händelsehistoriken." });
      const workflow = doc.workflow || null;
      const isAssigned = workflow && [
        ...(workflow.reviewerIds || []), ...(workflow.approverIds || [])
      ].includes(req.user.id);
      if (!["admin", "suAdmin"].includes(req.user.role) && !isAssigned) {
        return res.status(403).json({ error: "Du saknar behörighet att se granskningsflödet." });
      }
      res.json({ workflow, events });
    });
  });
});

app.post("/document-control/documents/:documentId/submit-review", requireAuth, requireAdmin, (req, res) => {
  const reviewerIds = Array.isArray(req.body?.reviewerIds) ? [...new Set(req.body.reviewerIds.filter((id) => typeof id === "string" && id))] : [];
  const approverIds = Array.isArray(req.body?.approverIds) ? [...new Set(req.body.approverIds.filter((id) => typeof id === "string" && id))] : [];
  if (!reviewerIds.length || !approverIds.length) {
    return res.status(400).json({ error: "Välj minst en granskare och en godkännare." });
  }
  const assignedIds = [...new Set([...reviewerIds, ...approverIds])];
  usersDB.find({ _id: { $in: assignedIds } }, (usersErr, users) => {
    if (usersErr) return res.status(500).json({ error: "Kunde inte kontrollera valda användare." });
    if (users.length !== assignedIds.length || users.some((user) => !["admin", "suAdmin"].includes(user.role))) {
      return res.status(400).json({ error: "Granskare och godkännare måste vara administratörer." });
    }
    documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
      if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
      if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
      if (!doc.currentFileName && !doc.fileName) return res.status(400).json({ error: "Dokumentet saknar en aktuell fil." });
      if (doc.status !== "needs-review") return res.status(409).json({ error: "Dokumentet kan endast skickas till granskning när det är markerat som ej granskat." });
      if (doc.status === "published" && doc.workflow?.revision === (doc.revision || "")) {
        return res.status(409).json({ error: "Dokumentet är redan publicerat. Ladda upp en ny revision för att starta om flödet." });
      }
      const now = new Date().toISOString();
      const workflow = {
        revision: doc.revision || "00",
        fileName: doc.currentFileName || doc.fileName,
        fileStorage: doc.currentFileStorage || doc.fileStorage || "documents",
        reviewerIds, approverIds, reviews: {}, approvals: {},
        submittedAt: now, submittedBy: req.user.id,
        submittedByName: req.user.name || req.user.username
      };
      documentControlDB.update({ documentId: doc.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, {
        $set: { workflow, revision: workflow.revision, status: "in-review", updatedAt: now, updatedBy: req.user.name || req.user.username }
      }, {}, (updateErr) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte starta granskningsflödet." });
        documentControlEvent(doc.documentId, "submitted-for-review", { revision: workflow.revision, reviewerIds, approverIds }, req);
        documentControlNotify(reviewerIds, "Dokument väntar på granskning", doc.documentNumber + " – " + doc.title + " (revision " + (workflow.revision || "—") + ") väntar på din granskning.");
        res.json({ success: true, workflow, status: "in-review" });
      });
    });
  });
});

app.post("/document-control/documents/:documentId/review", requireAuth, (req, res) => {
  const decision = req.body?.decision;
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  if (!["approved", "rejected"].includes(decision) || comment.length > 2000) {
    return res.status(400).json({ error: "Ogiltigt granskningsbeslut eller kommentar." });
  }
  documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    const workflow = doc.workflow;
    if (!workflow || workflow.revision !== (doc.revision || "") || workflow.fileName !== (doc.currentFileName || doc.fileName)) {
      return res.status(409).json({ error: "Granskningsflödet gäller inte längre aktuell revision. Starta ett nytt flöde." });
    }
    if (doc.status !== "in-review" || !(workflow.reviewerIds || []).includes(req.user.id)) {
      return res.status(403).json({ error: "Du är inte tilldelad granskning av den aktuella revisionen." });
    }
    if (workflow.reviews?.[req.user.id]) return res.status(409).json({ error: "Du har redan lämnat ett granskningsbeslut." });
    const now = new Date().toISOString();
    const reviews = { ...(workflow.reviews || {}), [req.user.id]: { decision, comment, decidedAt: now, userName: req.user.name || req.user.username } };
    const rejected = decision === "rejected";
    const allReviewed = !rejected && workflow.reviewerIds.every((id) => reviews[id]?.decision === "approved");
    const nextStatus = rejected ? "needs-review" : allReviewed ? "awaiting-approval" : "in-review";
    const nextWorkflow = { ...workflow, reviews, reviewCompletedAt: allReviewed ? now : workflow.reviewCompletedAt || null };
    documentControlDB.update({ documentId: doc.documentId, status: "in-review" }, {
      $set: { workflow: nextWorkflow, status: nextStatus, updatedAt: now, updatedBy: req.user.name || req.user.username }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte spara granskningsbeslutet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera sidan." });
      documentControlEvent(doc.documentId, "review-" + decision, { revision: workflow.revision, comment }, req);
      if (rejected) {
        documentControlNotify([workflow.submittedBy], "Dokument behöver ändras", doc.documentNumber + " – " + doc.title + " har fått granskningsanmärkning: " + (comment || "Ingen kommentar angavs."));
      } else if (allReviewed) {
        documentControlNotify(workflow.approverIds, "Dokument väntar på godkännande", doc.documentNumber + " – " + doc.title + " (revision " + (workflow.revision || "—") + ") är granskat och väntar på godkännande.");
      }
      res.json({ success: true, status: nextStatus, workflow: nextWorkflow });
    });
  });
});

app.post("/document-control/documents/:documentId/approval", requireAuth, (req, res) => {
  const decision = req.body?.decision;
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  if (!["approved", "rejected"].includes(decision) || comment.length > 2000) {
    return res.status(400).json({ error: "Ogiltigt godkännandebeslut eller kommentar." });
  }
  documentControlDB.findOne({ documentId: req.params.documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    const workflow = doc.workflow;
    if (!workflow || workflow.revision !== (doc.revision || "") || workflow.fileName !== (doc.currentFileName || doc.fileName)) {
      return res.status(409).json({ error: "Godkännandeflödet gäller inte längre aktuell revision. Starta ett nytt flöde." });
    }
    if (doc.status !== "awaiting-approval" || !(workflow.approverIds || []).includes(req.user.id)) {
      return res.status(403).json({ error: "Du är inte tilldelad godkännande av den aktuella revisionen." });
    }
    if (workflow.approvals?.[req.user.id]) return res.status(409).json({ error: "Du har redan lämnat ett godkännandebeslut." });
    const now = new Date().toISOString();
    const approvals = { ...(workflow.approvals || {}), [req.user.id]: { decision, comment, decidedAt: now, userName: req.user.name || req.user.username } };
    const rejected = decision === "rejected";
    const allApproved = !rejected && workflow.approverIds.every((id) => approvals[id]?.decision === "approved");
    const nextStatus = rejected ? "needs-review" : allApproved ? "published" : "awaiting-approval";
    const nextWorkflow = { ...workflow, approvals, approvedAt: allApproved ? now : workflow.approvedAt || null };
    documentControlDB.update({ documentId: doc.documentId, status: "awaiting-approval" }, {
      $set: { workflow: nextWorkflow, status: nextStatus, updatedAt: now, updatedBy: req.user.name || req.user.username, ...(allApproved ? { publishedAt: now, publishedRevision: workflow.revision, publishedFileName: workflow.fileName, publishedFileStorage: workflow.fileStorage || "documents" } : {}) }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte spara godkännandebeslutet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera sidan." });
      documentControlEvent(doc.documentId, "approval-" + decision, { revision: workflow.revision, comment }, req);
      if (rejected) {
        documentControlNotify([workflow.submittedBy], "Dokument behöver ändras", doc.documentNumber + " – " + doc.title + " har inte godkänts: " + (comment || "Ingen kommentar angavs."));
      } else if (allApproved) {
        documentControlNotify([workflow.submittedBy], "Dokument publicerat", doc.documentNumber + " – " + doc.title + " revision " + (workflow.revision || "—") + " är nu godkänd och publicerad.");
      }
      res.json({ success: true, status: nextStatus, workflow: nextWorkflow });
    });
  });
});

// Allocate a unique yearly measurement report number (MP-YYYY-NNN).
app.post("/quality-records/next-measurement-number", requireAuth, requireEditor, (req, res) => {
  const year = new Date().getFullYear();
  const counterId = "measurement-report-" + year;
  documentControlDB.update(
    { _id: counterId, recordType: "quality-record-counter" },
    { $set: { recordType: "quality-record-counter", year }, $inc: { value: 1 } },
    { upsert: true, returnUpdatedDocs: true },
    (err, _count, updated) => {
      if (err || !updated) return res.status(500).json({ error: "Kunde inte skapa protokollnummer." });
      res.json({ protocolNumber: `MP-${year}-${String(updated.value).padStart(3, "0")}` });
    }
  );
});


/* ---------------- DOCUMENT CONTROL PLUGIN WORKFLOW API ---------------- */
// Plugin-facing workflow endpoints mirror the built-in document-control process.
// Every operation checks the plugin permission as well as the user's own role/assignment.
app.post("/plugins/:id/api/documents/reviewers", requireAuth, requirePluginApiPermission("documents.write"), requireAdmin, (_req, res) => {
  usersDB.find({ role: { $in: ["admin", "suAdmin"] } }, (err, users) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa administratörslistan." });
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, users: users.map(({ _id, username, name, role }) => ({ id: _id, username, name: name || username, role })) });
  });
});

app.post("/plugins/:id/api/documents/workflow", requireAuth, requirePluginApiPermission("documents.read"), (req, res) => {
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  if (!documentId || documentId.length > 100) return res.status(400).json({ error: "Ett giltigt dokument-ID krävs." });
  documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
    if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    const workflow = doc.workflow || null;
    const isAdmin = ["admin", "suAdmin"].includes(req.user.role);
    const isAssigned = workflow && [
      ...(workflow.reviewerIds || []), ...(workflow.approverIds || [])
    ].includes(req.user.id);
    if (!isAdmin && !isAssigned) return res.status(403).json({ error: "Du saknar behörighet att se granskningsflödet." });
    documentControlDB.find({ recordType: "event", documentId }).sort({ createdAt: -1 }).exec((eventErr, events) => {
      if (eventErr) return res.status(500).json({ error: "Kunde inte läsa händelsehistoriken." });
      res.set("Cache-Control", "no-store");
      res.json({
        ok: true,
        workflow,
        canManage: isAdmin,
        canReview: Boolean(workflow && (workflow.reviewerIds || []).includes(req.user.id) && !workflow.reviews?.[req.user.id] && doc.status === "in-review"),
        canApprove: Boolean(workflow && (workflow.approverIds || []).includes(req.user.id) && !workflow.approvals?.[req.user.id] && doc.status === "awaiting-approval"),
        events: (events || []).map((event) => ({
          eventType: event.eventType || "",
          actorName: event.actorName || "",
          createdAt: event.createdAt || null,
          details: event.details || {},
        })),
      });
    });
  });
});

app.post("/plugins/:id/api/documents/workflow/submit", requireAuth, requirePluginApiPermission("documents.write"), requireAdmin, (req, res) => {
  const reviewerIds = Array.isArray(req.body?.reviewerIds) ? [...new Set(req.body.reviewerIds.filter((id) => typeof id === "string" && id))] : [];
  const approverIds = Array.isArray(req.body?.approverIds) ? [...new Set(req.body.approverIds.filter((id) => typeof id === "string" && id))] : [];
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  if (!documentId || documentId.length > 100 || !reviewerIds.length || !approverIds.length || reviewerIds.length > 20 || approverIds.length > 20) {
    return res.status(400).json({ error: "Ange dokument, minst en granskare och minst en godkännare." });
  }
  const assignedIds = [...new Set([...reviewerIds, ...approverIds])];
  usersDB.find({ _id: { $in: assignedIds } }, (usersErr, users) => {
    if (usersErr) return res.status(500).json({ error: "Kunde inte kontrollera valda användare." });
    if (users.length !== assignedIds.length || users.some((user) => !["admin", "suAdmin"].includes(user.role))) {
      return res.status(400).json({ error: "Granskare och godkännare måste vara administratörer." });
    }
    documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (docErr, doc) => {
      if (docErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
      if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
      if (!doc.currentFileName && !doc.fileName) return res.status(400).json({ error: "Dokumentet saknar en aktuell fil." });
      if (doc.status !== "needs-review") return res.status(409).json({ error: "Dokumentet kan endast skickas till granskning när det är markerat som ej granskat." });
      const now = new Date().toISOString();
      const workflow = {
        revision: doc.revision || "00",
        fileName: doc.currentFileName || doc.fileName,
        fileStorage: doc.currentFileStorage || doc.fileStorage || "documents",
        reviewerIds, approverIds, reviews: {}, approvals: {},
        submittedAt: now, submittedBy: req.user.id,
        submittedByName: req.user.name || req.user.username,
      };
      documentControlDB.update({ _id: doc._id, status: "needs-review" }, {
        $set: { workflow, revision: workflow.revision, status: "in-review", updatedAt: now, updatedBy: req.user.name || req.user.username }
      }, {}, (updateErr, changed) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte starta granskningsflödet." });
        if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera registret." });
        documentControlEvent(doc.documentId, "submitted-for-review", { revision: workflow.revision }, req);
        documentControlNotify(reviewerIds, "Dokument väntar på granskning", doc.documentNumber + " – " + doc.title + " (revision " + workflow.revision + ") väntar på din granskning.");
        recordPluginApiAudit(req, "Startade dokumentgranskning via plugin-API", "Document", doc.documentId, doc.documentNumber + " – " + doc.title, 200);
        res.set("Cache-Control", "no-store");
        res.json({ ok: true, status: "in-review" });
      });
    });
  });
});

app.post("/plugins/:id/api/documents/workflow/review", requireAuth, requirePluginApiPermission("documents.write"), (req, res) => {
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  const decision = req.body?.decision;
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  if (!documentId || documentId.length > 100 || !["approved", "rejected"].includes(decision) || comment.length > 2000) {
    return res.status(400).json({ error: "Ogiltigt granskningsbeslut eller kommentar." });
  }
  documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    const workflow = doc.workflow;
    if (!workflow || workflow.revision !== (doc.revision || "") || workflow.fileName !== (doc.currentFileName || doc.fileName)) {
      return res.status(409).json({ error: "Granskningsflödet gäller inte längre aktuell revision. Starta ett nytt flöde." });
    }
    if (doc.status !== "in-review" || !(workflow.reviewerIds || []).includes(req.user.id)) {
      return res.status(403).json({ error: "Du är inte tilldelad granskning av den aktuella revisionen." });
    }
    if (workflow.reviews?.[req.user.id]) return res.status(409).json({ error: "Du har redan lämnat ett granskningsbeslut." });
    const now = new Date().toISOString();
    const reviews = { ...(workflow.reviews || {}), [req.user.id]: { decision, comment, decidedAt: now, userName: req.user.name || req.user.username } };
    const rejected = decision === "rejected";
    const allReviewed = !rejected && workflow.reviewerIds.every((id) => reviews[id]?.decision === "approved");
    const nextStatus = rejected ? "needs-review" : allReviewed ? "awaiting-approval" : "in-review";
    const nextWorkflow = { ...workflow, reviews, reviewCompletedAt: allReviewed ? now : workflow.reviewCompletedAt || null };
    documentControlDB.update({ _id: doc._id, status: "in-review" }, {
      $set: { workflow: nextWorkflow, status: nextStatus, updatedAt: now, updatedBy: req.user.name || req.user.username }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte spara granskningsbeslutet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera registret." });
      documentControlEvent(doc.documentId, "review-" + decision, { revision: workflow.revision, comment }, req);
      if (rejected) documentControlNotify([workflow.submittedBy], "Dokument behöver ändras", doc.documentNumber + " – " + doc.title + " har fått granskningsanmärkning: " + (comment || "Ingen kommentar angavs."));
      else if (allReviewed) documentControlNotify(workflow.approverIds, "Dokument väntar på godkännande", doc.documentNumber + " – " + doc.title + " (revision " + workflow.revision + ") är granskat och väntar på godkännande.");
      recordPluginApiAudit(req, "Registrerade dokumentgranskning via plugin-API", "Document", doc.documentId, doc.documentNumber + " – " + doc.title, 200);
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, status: nextStatus });
    });
  });
});

app.post("/plugins/:id/api/documents/workflow/approval", requireAuth, requirePluginApiPermission("documents.write"), (req, res) => {
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  const decision = req.body?.decision;
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  if (!documentId || documentId.length > 100 || !["approved", "rejected"].includes(decision) || comment.length > 2000) {
    return res.status(400).json({ error: "Ogiltigt godkännandebeslut eller kommentar." });
  }
  documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    const workflow = doc.workflow;
    if (!workflow || workflow.revision !== (doc.revision || "") || workflow.fileName !== (doc.currentFileName || doc.fileName)) {
      return res.status(409).json({ error: "Godkännandeflödet gäller inte längre aktuell revision. Starta ett nytt flöde." });
    }
    if (doc.status !== "awaiting-approval" || !(workflow.approverIds || []).includes(req.user.id)) {
      return res.status(403).json({ error: "Du är inte tilldelad godkännande av den aktuella revisionen." });
    }
    if (workflow.approvals?.[req.user.id]) return res.status(409).json({ error: "Du har redan lämnat ett godkännandebeslut." });
    const now = new Date().toISOString();
    const approvals = { ...(workflow.approvals || {}), [req.user.id]: { decision, comment, decidedAt: now, userName: req.user.name || req.user.username } };
    const rejected = decision === "rejected";
    const allApproved = !rejected && workflow.approverIds.every((id) => approvals[id]?.decision === "approved");
    const nextStatus = rejected ? "needs-review" : allApproved ? "published" : "awaiting-approval";
    const nextWorkflow = { ...workflow, approvals, approvedAt: allApproved ? now : workflow.approvedAt || null };
    documentControlDB.update({ _id: doc._id, status: "awaiting-approval" }, {
      $set: {
        workflow: nextWorkflow, status: nextStatus, updatedAt: now, updatedBy: req.user.name || req.user.username,
        ...(allApproved ? { publishedAt: now, publishedRevision: workflow.revision, publishedFileName: workflow.fileName, publishedFileStorage: workflow.fileStorage || "documents" } : {})
      }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte spara godkännandebeslutet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera registret." });
      documentControlEvent(doc.documentId, "approval-" + decision, { revision: workflow.revision, comment }, req);
      if (rejected) documentControlNotify([workflow.submittedBy], "Dokument behöver ändras", doc.documentNumber + " – " + doc.title + " har inte godkänts: " + (comment || "Ingen kommentar angavs."));
      else if (allApproved) documentControlNotify([workflow.submittedBy], "Dokument publicerat", doc.documentNumber + " – " + doc.title + " revision " + workflow.revision + " är nu godkänd och publicerad.");
      recordPluginApiAudit(req, "Registrerade dokumentgodkännande via plugin-API", "Document", doc.documentId, doc.documentNumber + " – " + doc.title, 200);
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, status: nextStatus });
    });
  });
});


// Arkivera ett publicerat dokument via det fristående Dokumentstyrningspluginet.
// Samma regel som den inbyggda modulen: dokumentfil och revisionshistorik bevaras.
app.post("/plugins/:id/api/documents/archive", requireAuth, requirePluginApiPermission("documents.write"), requireAdmin, (req, res) => {
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  if (!documentId || documentId.length > 100) return res.status(400).json({ error: "Ett giltigt dokument-ID krävs." });
  documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (findErr, doc) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    if (doc.status !== "published" || !doc.publishedAt) {
      return res.status(409).json({ error: "Endast publicerade dokument kan arkiveras." });
    }
    const now = new Date().toISOString();
    documentControlDB.update({ _id: doc._id, status: "published" }, {
      $set: {
        status: "archived",
        archivedAt: now,
        archivedBy: req.user.name || req.user.username,
        updatedAt: now,
        updatedBy: req.user.name || req.user.username
      }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte arkivera dokumentet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera registret." });
      documentControlEvent(doc.documentId, "document-archived", {
        documentNumber: doc.documentNumber, title: doc.title
      }, req, (eventErr) => {
        if (eventErr) return res.status(500).json({ error: "Dokumentet arkiverades, men händelsen kunde inte loggas." });
        recordPluginApiAudit(req, "Arkiverade dokument via plugin-API", "Document", doc.documentId, doc.documentNumber + " – " + doc.title, 200);
        res.set("Cache-Control", "no-store");
        res.json({ ok: true, status: "archived" });
      });
    });
  });
});

// Mjuk borttagning av opublicerade dokument. Inga filer, revisioner eller historik raderas.
app.post("/plugins/:id/api/documents/delete", requireAuth, requirePluginApiPermission("documents.write"), requireAdmin, (req, res) => {
  const documentId = typeof req.body?.documentId === "string" ? req.body.documentId.trim() : "";
  if (!documentId || documentId.length > 100) return res.status(400).json({ error: "Ett giltigt dokument-ID krävs." });
  documentControlDB.findOne({ documentId, recordType: { $nin: ["revision", "counter", "event"] } }, (findErr, doc) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa dokumentet." });
    if (!doc) return res.status(404).json({ error: "Dokumentet hittades inte." });
    if (doc.status === "published" || doc.publishedAt) {
      return res.status(409).json({ error: "Publicerade dokument kan inte tas bort. Arkivera dokumentet i stället." });
    }
    if (doc.status === "archived" || doc.status === "deleted") {
      return res.status(409).json({ error: "Dokumentet är redan avslutat." });
    }
    const now = new Date().toISOString();
    documentControlDB.update({ _id: doc._id, status: doc.status }, {
      $set: {
        status: "deleted",
        deletedAt: now,
        deletedBy: req.user.name || req.user.username,
        updatedAt: now,
        updatedBy: req.user.name || req.user.username
      }
    }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte ta bort dokumentet." });
      if (!changed) return res.status(409).json({ error: "Dokumentets status har ändrats. Uppdatera registret." });
      documentControlEvent(doc.documentId, "document-deleted", {
        documentNumber: doc.documentNumber, title: doc.title, previousStatus: doc.status
      }, req, (eventErr) => {
        if (eventErr) return res.status(500).json({ error: "Dokumentet markerades som borttaget, men händelsen kunde inte loggas." });
        recordPluginApiAudit(req, "Markerade dokument som borttagna via plugin-API", "Document", doc.documentId, doc.documentNumber + " – " + doc.title, 200);
        res.set("Cache-Control", "no-store");
        res.json({ ok: true, status: "deleted" });
      });
    });
  });
});

/* ---------------- QUALITY RECORDS ---------------- */
app.get("/quality-records", requireAuth, (req, res) => {
  documentControlDB.find({ recordType: "quality-record" }).sort({ createdAt: -1 }).exec((err, records) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa kvalitetsregistreringarna." });
    const visible = ["admin", "suAdmin"].includes(req.user.role) ? records : records.filter((r) => r.createdById === req.user.id);
    res.json(visible.map((record) => ({
      qualityRecordId: record.qualityRecordId,
      matprotokollId: record.matprotokollId,
      protocolNumber: record.protocolNumber,
      orderNumber: record.orderNumber,
      articleNumber: record.articleNumber,
      drawingNumber: record.drawingNumber,
      reportDate: record.reportDate,
      result: record.result,
      templateDocumentNumber: record.templateDocumentNumber,
      templateRevision: record.templateRevision,
      createdAt: record.createdAt,
      createdBy: record.createdBy,
      sha256: record.sha256
    })));
  });
});
// Skapa en kortlivad engångslänk så webbläsaren kan ladda ner PDF:en direkt
// utan att klienten först behöver läsa in hela filen som en Blob.
app.post("/quality-records/:recordId/download-ticket", requireAuth, (req, res) => {
  documentControlDB.findOne({ recordType: "quality-record", qualityRecordId: req.params.recordId }, (err, record) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa kvalitetsregistreringen." });
    if (!record || (!["admin", "suAdmin"].includes(req.user.role) && record.createdById !== req.user.id)) return res.sendStatus(404);
    const ticket = jwt.sign(
      { purpose: "quality-record-download", recordId: record.qualityRecordId, userId: req.user.id, tokenVersion: req.user.tokenVersion || 0 },
      JWT_SECRET,
      { expiresIn: "60s" }
    );
    res.json({ downloadUrl: `/quality-records/${encodeURIComponent(record.qualityRecordId)}/file-download/${encodeURIComponent(ticket)}` });
  });
});

app.get("/quality-records/:recordId/file-download/:ticket", (req, res) => {
  let ticket;
  try {
    ticket = jwt.verify(req.params.ticket, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Nedladdningslänken har gått ut. Försök igen." });
  }
  if (ticket.purpose !== "quality-record-download" || ticket.recordId !== req.params.recordId) return res.sendStatus(403);
  usersDB.findOne({ _id: ticket.userId }, (userErr, user) => {
    if (userErr) return res.status(500).json({ error: "Kunde inte verifiera användaren." });
    if (!user || (user.tokenVersion || 0) !== (ticket.tokenVersion || 0)) return res.sendStatus(401);
    documentControlDB.findOne({ recordType: "quality-record", qualityRecordId: req.params.recordId }, (err, record) => {
      if (err) return res.status(500).json({ error: "Kunde inte läsa kvalitetsregistreringen." });
      if (!record || (!["admin", "suAdmin"].includes(user.role) && record.createdById !== user._id)) return res.sendStatus(404);
      const filePath = path.join(qualityRecordDir, record.fileName);
      if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Den arkiverade PDF-filen saknas." });
      res.download(filePath, path.basename(record.originalFileName || record.fileName));
    });
  });
});

// Behåll den autentiserade endpointen för befintliga klienter.
app.get("/quality-records/:recordId/file", requireAuth, (req, res) => {
  documentControlDB.findOne({ recordType: "quality-record", qualityRecordId: req.params.recordId }, (err, record) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa kvalitetsregistreringen." });
    if (!record || (!["admin", "suAdmin"].includes(req.user.role) && record.createdById !== req.user.id)) return res.sendStatus(404);
    const filePath = path.join(qualityRecordDir, record.fileName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Den arkiverade PDF-filen saknas." });
    res.download(filePath, path.basename(record.originalFileName || record.fileName));
  });
});
app.post("/quality-records/measurement-report", requireAuth, requireEditor, (req, res) => {
  const disk = multer.diskStorage({ destination: (_req, _file, cb) => cb(null, qualityRecordDir), filename: (_req, _file, cb) => cb(null, "quality-" + randomUUID() + ".pdf") });
  const uploadPdf = multer({ storage: disk, limits: { fileSize: 15 * 1024 * 1024 } }).single("file");
  uploadPdf(req, res, (uploadErr) => {
    if (uploadErr) return res.status(uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "PDF-filen får vara högst 15 MB." : uploadErr.message });
    if (!req.file) return res.status(400).json({ error: "PDF-filen saknas." });
    const header = Buffer.alloc(5); let fd;
    try { fd = fs.openSync(req.file.path, "r"); fs.readSync(fd, header, 0, 5, 0); }
    catch { fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: "Kunde inte läsa PDF-filen." }); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    if (header.toString("ascii") !== "%PDF-") { fs.unlink(req.file.path, () => {}); return res.status(415).json({ error: "Filen är inte en giltig PDF." }); }
    let form, measurements;
    try { form = JSON.parse(req.body?.form || "null"); measurements = JSON.parse(req.body?.measurements || "null"); }
    catch { fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: "Protokolldata kunde inte läsas." }); }
    const matprotokollId = String(req.body?.matprotokollId || "").trim();
    if (!matprotokollId || !form || !Array.isArray(measurements) || !String(form.ordernr || "").trim() || !String(form.artikelnummer || "").trim()) {
      fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: "Protokoll, ordernummer och artikelnummer måste anges." });
    }
    documentControlDB.findOne({ recordType: "quality-record", matprotokollId }, (duplicateErr, duplicate) => {
      if (duplicateErr || duplicate) { fs.unlink(req.file.path, () => {}); return res.status(duplicateErr ? 500 : 409).json({ error: duplicateErr ? "Kunde inte kontrollera befintlig registrering." : "Detta mätprotokoll är redan arkiverat." }); }
      matprotokollDB.findOne({ matprotokollId }, (recordErr, existing) => {
        if (recordErr || existing?.qualityRecordId) { fs.unlink(req.file.path, () => {}); return res.status(recordErr ? 500 : 409).json({ error: recordErr ? "Kunde inte läsa mätprotokollet." : "Mätprotokollet är redan arkiverat." }); }
        const protocolNumber = String(form.protokollnummer || matprotokollId).trim().slice(0,120);
        // Use the protocol number as the archive filename; never overwrite an existing PDF.
        if (!/^[A-Za-z0-9._-]+$/.test(protocolNumber)) {
          fs.unlink(req.file.path, () => {});
          return res.status(400).json({ error: "Protokollnumret innehåller tecken som inte kan användas i ett filnamn." });
        }
        const archiveFileName = protocolNumber + ".pdf";
        const archivePath = path.join(qualityRecordDir, archiveFileName);
        try {
          // linkSync creates the target exclusively, so concurrent uploads cannot overwrite a file.
          fs.linkSync(req.file.path, archivePath);
          fs.unlinkSync(req.file.path);
          req.file.path = archivePath;
          req.file.filename = archiveFileName;
        } catch (fileErr) {
          fs.unlink(req.file.path, () => {});
          if (fileErr.code === "EEXIST") return res.status(409).json({ error: "En PDF med detta protokollnummer finns redan i quality-records." });
          return res.status(500).json({ error: "Kunde inte spara PDF-filen med protokollnumret." });
        }
        const now = new Date().toISOString(), bytes = fs.readFileSync(req.file.path);
        const record = {
          recordType: "quality-record", qualityRecordId: randomUUID(), matprotokollId,
          protocolNumber,
          orderNumber: String(form.ordernr).slice(0,120), articleNumber: String(form.artikelnummer).slice(0,120),
          drawingNumber: String(form.ritningsnummer || "").slice(0,120), reportDate: String(form.datum || "").slice(0,40),
          result: String(form.sammanfattning || "").slice(0,120),
          templateDocumentId: "", templateDocumentNumber: "", templateRevisionId: "",
          templateRevision: "", templateFileName: "", templatePublishedAt: null,
          fileName: req.file.filename,
          originalFileName: archiveFileName,
          sha256: createHash("sha256").update(bytes).digest("hex"), createdAt: now,
          createdById: req.user.id, createdBy: req.user.name || req.user.username, form, measurements
        };
        documentControlDB.insert(record, (insertErr) => {
          if (insertErr) { fs.unlink(req.file.path, () => {}); return res.status(500).json({ error: "Kunde inte arkivera kvalitetsregistreringen." }); }
          matprotokollDB.update({ matprotokollId }, { $set: { pdfSaved: true, qualityRecordId: record.qualityRecordId, qualityRecordCreatedAt: now, createdAt: existing?.createdAt || Date.now(), updatedAt: Date.now(), updatedBy: req.user.name || req.user.username, form, measurements } }, { upsert: true }, (updateErr) => {
            if (updateErr) { documentControlDB.remove({ qualityRecordId: record.qualityRecordId }, {}, () => {}); fs.unlink(req.file.path, () => {}); return res.status(500).json({ error: "Registreringen kunde inte slutföras. Försök igen." }); }
            res.status(201).json({ qualityRecordId: record.qualityRecordId, protocolNumber: record.protocolNumber, createdAt: now, sha256: record.sha256 });
          });
        });
      });
    });
  });
});


/* ---------------- AVVIKELSE-PLUGIN API ---------------- */
function nonconformityEvent(recordId, eventType, details, req) {
  nonconformitiesDB.insert({
    recordType: "event", eventId: randomUUID(), recordId, eventType,
    details: details || {}, actorId: req.user.id,
    actorName: req.user.name || req.user.username,
    createdAt: new Date().toISOString(),
  }, (err) => { if (err) console.error("Kunde inte logga avvikelsehändelse:", err); });
}

function notifyNonconformity(userIds, title, message, recordId) {
  const ids = [...new Set((userIds || []).filter((id) => typeof id === "string" && id))];
  if (!ids.length) return;
  const createdAt = Date.now();
  notificationsDB.insert(ids.map((recipientId) => ({
    recipientId, title, message, priority: "important",
    senderId: "system", senderName: "Pulstavla – avvikelsehantering",
    source: "nonconformity", sourceKey: "nonconformity:" + recordId + ":" + createdAt,
    createdAt, readAt: null,
  })), (err) => { if (err) console.error("Kunde inte skicka avvikelseavisering:", err); });
}

function nonconformityPublicRecord(record) {
  return {
    id: record.recordId, number: record.number || "", title: record.title || "",
    description: record.description || "", immediateAction: record.immediateAction || "", category: record.category || "",
    severity: record.severity || "medium", customer: record.customer || "",
    orderNumber: record.orderNumber || "", articleNumber: record.articleNumber || "",
    responsibleName: record.responsibleName || "", responsibleId: record.responsibleId || "",
    approverId: record.approverId || "", dueDate: record.dueDate || "",
    rootCause: record.rootCause || "", correctiveAction: record.correctiveAction || "",
    preventiveAction: record.preventiveAction || "", status: record.status || "new",
    createdAt: record.createdAt || null, createdBy: record.createdBy || "",
    createdById: record.createdById || "", updatedAt: record.updatedAt || null,
    updatedBy: record.updatedBy || "", submittedAt: record.submittedAt || null,
    approvedAt: record.approvedAt || null, approvalComment: record.approvalComment || "",
  };
}

app.post("/plugins/:id/api/nonconformities/me", requireAuth, requirePluginApiPermission("nonconformities.read"), (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, user: { id: req.user.id, name: req.user.name || req.user.username, role: req.user.role } });
});

app.post("/plugins/:id/api/nonconformities/users", requireAuth, requirePluginApiPermission("nonconformities.read"), (req, res) => {
  usersDB.find({}, (err, users) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa användarlistan." });
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, users: (users || []).filter((user) => ["user", "admin", "suAdmin"].includes(user.role)).map((user) => ({
      id: user._id, name: user.name || user.username, username: user.username, role: user.role,
    })) });
  });
});

app.post("/plugins/:id/api/nonconformities", requireAuth, requirePluginApiPermission("nonconformities.read"), (req, res) => {
  nonconformitiesDB.find({ recordType: "nonconformity" }).sort({ createdAt: -1 }).limit(1000).exec((err, records) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa avvikelseregistret." });
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, records: (records || []).map(nonconformityPublicRecord) });
  });
});

app.post("/plugins/:id/api/nonconformities/history", requireAuth, requirePluginApiPermission("nonconformities.read"), (req, res) => {
  const recordId = String(req.body?.recordId || "").trim();
  if (!recordId || recordId.length > 100) return res.status(400).json({ error: "Ogiltigt avvikelse-ID." });
  nonconformitiesDB.findOne({ recordId, recordType: "nonconformity" }, (findErr, record) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa avvikelsen." });
    if (!record) return res.status(404).json({ error: "Avvikelsen hittades inte." });
    nonconformitiesDB.find({ recordType: "event", recordId }).sort({ createdAt: -1 }).limit(200).exec((eventErr, events) => {
      if (eventErr) return res.status(500).json({ error: "Kunde inte läsa händelsehistoriken." });
      res.set("Cache-Control", "no-store");
      res.json({ ok: true, events: (events || []).map((event) => ({
        eventType: event.eventType, actorName: event.actorName, createdAt: event.createdAt,
        details: event.details || {},
      })) });
    });
  });
});

app.post("/plugins/:id/api/nonconformities/write", requireAuth, requirePluginApiPermission("nonconformities.write"), requireEditor, (req, res) => {
  const input = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const action = input.action === "update" ? "update" : input.action === undefined || input.action === "create" ? "create" : "";
  if (!action) return res.status(400).json({ error: "action måste vara create eller update." });
  const readText = (key, max, required = false) => {
    const value = typeof input[key] === "string" ? input[key].trim() : "";
    if ((required && !value) || value.length > max) throw new Error("Ogiltigt fält: " + key);
    return value;
  };
  if (action === "create") {
    let fields;
    try {
      fields = {
        title: readText("title", 180, true), description: readText("description", 5000, true),
        immediateAction: readText("immediateAction", 5000),
        category: readText("category", 80, true), severity: readText("severity", 20, true),
        customer: readText("customer", 160), orderNumber: readText("orderNumber", 100),
        articleNumber: readText("articleNumber", 100), responsibleName: readText("responsibleName", 120),
        dueDate: readText("dueDate", 10),
      };
    } catch (error) { return res.status(400).json({ error: error.message }); }
    if (!["low", "medium", "high", "critical"].includes(fields.severity) ||
        (fields.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(fields.dueDate))) {
      return res.status(400).json({ error: "Kontrollera allvarlighetsgrad och sista åtgärdsdatum." });
    }
    const year = new Date().getFullYear();
    const counterId = "nonconformity-" + year;
    nonconformitiesDB.update({ _id: counterId, recordType: "counter" },
      { $set: { recordType: "counter", year }, $inc: { value: 1 } },
      { upsert: true, returnUpdatedDocs: true }, (counterErr, _count, counter) => {
        const counterRecord = Array.isArray(counter) ? counter[0] : counter;
        if (counterErr || !counterRecord || !Number.isFinite(counterRecord.value)) return res.status(500).json({ error: "Kunde inte skapa avvikelsenummer." });
        const number = "AVV-" + year + "-" + String(counterRecord.value).padStart(4, "0");
        const now = new Date().toISOString();
        const record = {
          recordType: "nonconformity", recordId: randomUUID(), number, ...fields,
          responsibleId: "", approverId: "", rootCause: "", correctiveAction: "", preventiveAction: "",
          status: "new", createdAt: now, updatedAt: now,
          createdBy: req.user.name || req.user.username, createdById: req.user.id,
        };
        nonconformitiesDB.insert(record, (insertErr, saved) => {
          if (insertErr) return res.status(500).json({ error: "Kunde inte spara avvikelsen." });
          nonconformityEvent(record.recordId, "created", { number }, req);
          recordPluginApiAudit(req, "create", "nonconformity", record.recordId, number, 201);
          res.status(201).json({ ok: true, record: nonconformityPublicRecord(saved) });
        });
      });
    return;
  }

  const recordId = String(input.recordId || "").trim();
  if (!recordId || recordId.length > 100) return res.status(400).json({ error: "Avvikelse-ID saknas." });
  nonconformitiesDB.findOne({ recordId, recordType: "nonconformity" }, (findErr, record) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa avvikelsen." });
    if (!record) return res.status(404).json({ error: "Avvikelsen hittades inte." });
    const isAdmin = ["admin", "suAdmin"].includes(req.user.role);
    if (!isAdmin && record.createdById !== req.user.id && record.responsibleId !== req.user.id) {
      return res.status(403).json({ error: "Du får endast ändra avvikelser som du rapporterat eller ansvarar för." });
    }
    if (record.status === "closed") return res.status(409).json({ error: "En avslutad avvikelse kan inte ändras." });
    if (record.status === "awaiting-approval") return res.status(409).json({ error: "Avvikelsen väntar på godkännande och kan inte ändras innan beslutet är taget." });
    const updates = {};
    const allowed = ["title", "description", "immediateAction", "category", "severity", "customer", "orderNumber", "articleNumber", "responsibleName", "dueDate", "rootCause", "correctiveAction", "preventiveAction", "status"]
    try {
      for (const key of allowed) if (Object.hasOwn(input, key)) {
        const max = ["description", "immediateAction", "rootCause", "correctiveAction", "preventiveAction"].includes(key) ? 5000 : key === "title" ? 180 : 160;
        updates[key] = readText(key, max, key === "title" || key === "description");
      }
    } catch (error) { return res.status(400).json({ error: error.message }); }
    if (Object.hasOwn(input, "status") && !["new", "investigating", "action"].includes(updates.status)) {
      return res.status(400).json({ error: "Ogiltig statusövergång." });
    }
    if (Object.hasOwn(input, "severity") && !["low", "medium", "high", "critical"].includes(updates.severity)) {
      return res.status(400).json({ error: "Ogiltig allvarlighetsgrad." });
    }
    if (Object.hasOwn(input, "dueDate") && updates.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(updates.dueDate)) {
      return res.status(400).json({ error: "Ogiltigt datum." });
    }
    if (Object.hasOwn(input, "responsibleId") || Object.hasOwn(input, "approverId")) {
      if (!isAdmin) return res.status(403).json({ error: "Endast administratörer får tilldela ansvarig och godkännare." });
      const responsibleId = Object.hasOwn(input, "responsibleId") ? String(input.responsibleId || "") : record.responsibleId || "";
      const approverId = Object.hasOwn(input, "approverId") ? String(input.approverId || "") : record.approverId || "";
      if (responsibleId && approverId && responsibleId === approverId) return res.status(400).json({ error: "Ansvarig och godkännare måste vara två olika personer." });
      const ids = [...new Set([responsibleId, approverId].filter(Boolean))];
      usersDB.find({ _id: { $in: ids } }, (usersErr, users) => {
        if (usersErr) return res.status(500).json({ error: "Kunde inte kontrollera valda användare." });
        if (users.length !== ids.length) return res.status(400).json({ error: "En vald användare finns inte." });
        if (Object.hasOwn(input, "responsibleId")) {
          updates.responsibleId = responsibleId;
          const responsibleUser = users.find((user) => user._id === responsibleId);
          updates.responsibleName = responsibleUser ? responsibleUser.name || responsibleUser.username : "";
        }
        if (Object.hasOwn(input, "approverId")) updates.approverId = approverId;
        saveUpdates();
      });
    } else saveUpdates();

    function saveUpdates() {
      if (!Object.keys(updates).length) return res.status(400).json({ error: "Inga ändringar angavs." });
      const now = new Date().toISOString();
      updates.updatedAt = now;
      updates.updatedBy = req.user.name || req.user.username;
      nonconformitiesDB.update({ recordId, recordType: "nonconformity", status: record.status }, { $set: updates }, {}, (updateErr, changed) => {
        if (updateErr) return res.status(500).json({ error: "Kunde inte spara ändringarna." });
        if (!changed) return res.status(409).json({ error: "Avvikelsens status har ändrats. Uppdatera listan." });
        nonconformityEvent(recordId, "updated", { fields: Object.keys(updates).filter((key) => key !== "updatedAt" && key !== "updatedBy") }, req);
        if (updates.responsibleId && updates.responsibleId !== record.responsibleId) notifyNonconformity([updates.responsibleId], "Du har tilldelats en avvikelse", record.number + " – " + record.title + " har tilldelats dig som ansvarig.", recordId);
        if (updates.approverId && updates.approverId !== record.approverId) notifyNonconformity([updates.approverId], "Du är utsedd till godkännare", record.number + " – " + record.title + " kräver ditt godkännande när åtgärden är klar.", recordId);
        recordPluginApiAudit(req, "update", "nonconformity", recordId, record.number);
        res.json({ ok: true, record: nonconformityPublicRecord({ ...record, ...updates }) });
      });
    }
  });
});

app.post("/plugins/:id/api/nonconformities/workflow/submit", requireAuth, requirePluginApiPermission("nonconformities.write"), requireEditor, (req, res) => {
  const recordId = String(req.body?.recordId || "").trim();
  if (!recordId || recordId.length > 100) return res.status(400).json({ error: "Avvikelse-ID saknas." });
  nonconformitiesDB.findOne({ recordId, recordType: "nonconformity" }, (findErr, record) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa avvikelsen." });
    if (!record) return res.status(404).json({ error: "Avvikelsen hittades inte." });
    if (record.status === "closed" || record.status === "awaiting-approval") return res.status(409).json({ error: "Avvikelsen är redan skickad eller avslutad." });
    if (!record.responsibleId || !record.approverId) return res.status(400).json({ error: "Administratören måste först tilldela ansvarig och godkännare." });
    if (record.responsibleId === record.approverId) return res.status(409).json({ error: "Ansvarig och godkännare måste vara två olika personer." });
    if (req.user.id !== record.responsibleId && !["admin", "suAdmin"].includes(req.user.role)) return res.status(403).json({ error: "Endast tilldelad ansvarig kan skicka åtgärden för godkännande." });
    if (!record.rootCause || !record.correctiveAction) return res.status(400).json({ error: "Dokumentera grundorsak och korrigerande åtgärd innan godkännande." });
    const now = new Date().toISOString();
    nonconformitiesDB.update({ recordId, status: record.status }, { $set: { status: "awaiting-approval", submittedAt: now, updatedAt: now, updatedBy: req.user.name || req.user.username } }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte skicka åtgärden för godkännande." });
      if (!changed) return res.status(409).json({ error: "Avvikelsens status har ändrats." });
      nonconformityEvent(recordId, "submitted-for-approval", { approverId: record.approverId }, req);
      notifyNonconformity([record.approverId], "Åtgärd väntar på godkännande", record.number + " – " + record.title + " väntar på ditt godkännande.", recordId);
      recordPluginApiAudit(req, "submit-for-approval", "nonconformity", recordId, record.number);
      res.json({ ok: true, status: "awaiting-approval" });
    });
  });
});

app.post("/plugins/:id/api/nonconformities/workflow/decision", requireAuth, requirePluginApiPermission("nonconformities.write"), requireEditor, (req, res) => {
  const recordId = String(req.body?.recordId || "").trim();
  const decision = req.body?.decision;
  const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
  if (!recordId || !["approved", "rejected"].includes(decision) || comment.length > 2000 || (decision === "rejected" && !comment)) {
    return res.status(400).json({ error: "Ogiltigt beslut. En kommentar krävs vid avslag." });
  }
  nonconformitiesDB.findOne({ recordId, recordType: "nonconformity" }, (findErr, record) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa avvikelsen." });
    if (!record) return res.status(404).json({ error: "Avvikelsen hittades inte." });
    if (record.status !== "awaiting-approval" || !record.approverId || record.approverId !== req.user.id) {
      return res.status(403).json({ error: "Endast tilldelad godkännare kan godkänna eller avslå åtgärden." });
    }
    const now = new Date().toISOString();
    const status = decision === "approved" ? "closed" : "action";
    nonconformitiesDB.update({ recordId, status: "awaiting-approval" }, { $set: {
      status, approvalComment: comment, approvedAt: decision === "approved" ? now : null,
      updatedAt: now, updatedBy: req.user.name || req.user.username,
    } }, {}, (updateErr, changed) => {
      if (updateErr) return res.status(500).json({ error: "Kunde inte spara beslutet." });
      if (!changed) return res.status(409).json({ error: "Avvikelsens status har ändrats." });
      nonconformityEvent(recordId, "approval-" + decision, { comment }, req);
      notifyNonconformity([record.createdById, record.responsibleId], decision === "approved" ? "Avvikelse avslutad" : "Åtgärd behöver kompletteras", record.number + " – " + record.title + (decision === "approved" ? " har godkänts och avslutats." : " har avslagits: " + comment), recordId);
      recordPluginApiAudit(req, "approval-" + decision, "nonconformity", recordId, record.number);
      res.json({ ok: true, status });
    });
  });
});

/* ---------------- KUNDSPECIFIKA MÄTPUNKTSMALLAR ---------------- */
// Mallarna lagras i settingsDB så att de följer med befintliga säkerhetskopior.
app.get("/measurement-templates", requireAuth, (req, res) => {
  settingsDB.findOne({ key: "measurementTemplates" }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa mätpunktsmallar." });
    res.set("Cache-Control", "no-store");
    res.json(Array.isArray(doc?.value) ? doc.value : []);
  });
});

app.put("/measurement-templates", requireAuth, requireAdmin, (req, res) => {
  const submitted = req.body?.templates;
  if (!Array.isArray(submitted) || submitted.length > 300) {
    return res.status(400).json({ error: "Mallistan måste vara en lista med högst 300 mallar." });
  }

  const normalized = [];
  const keys = new Set();
  for (const item of submitted) {
    const articleNumber = String(item?.articleNumber || "").trim().slice(0, 120);
    if (!articleNumber || !Array.isArray(item?.points) || item.points.length < 1 || item.points.length > 20) {
      return res.status(400).json({ error: "Varje mall måste ha artikelnummer och 1–20 mätpunkter." });
    }

    const key = articleNumber.toLocaleLowerCase("sv-SE");
    if (keys.has(key)) return res.status(409).json({ error: "Det finns redan en mätpunktsmall för artikelnumret." });
    keys.add(key);

    const points = item.points.map((point, index) => ({
      mätpunkt: String(point?.mätpunkt || index + 1).trim().slice(0, 80),
      dimensionskrav: String(point?.dimensionskrav || "").trim().slice(0, 80),
      plustolerans: String(point?.plustolerans || "").trim().slice(0, 80),
    }));
    if (points.some((point) => !point.dimensionskrav || !point.plustolerans)) {
      return res.status(400).json({ error: "Alla mallens mätpunkter måste ha nominellt mått och tolerans." });
    }

    normalized.push({
      id: String(item.id || randomUUID()).slice(0, 80),
      articleNumber,
      points,
      updatedAt: new Date().toISOString(),
      updatedBy: String(req.user.name || req.user.username || "").slice(0, 120),
    });
  }

  settingsDB.update(
    { key: "measurementTemplates" },
    { $set: { value: normalized, updatedAt: new Date().toISOString() } },
    { upsert: true },
    (err) => {
      if (err) return res.status(500).json({ error: "Kunde inte spara mätpunktsmallarna." });
      res.set("Cache-Control", "no-store");
      res.json({ success: true, templates: normalized });
    }
  );
});

/* ---------------- MÄTPROTOKOLL ENDPOINTS ---------------- */
// Lista sparade protokoll (bara det som behövs för en väljarlista —
// inte hela mätpunkts-arrayen, så listan förblir snabb att hämta)
app.get("/matprotokoll", requireAuth, (req, res) => {
  // FIX: exkludera bara measurements (kan vara stor) istället för att lita
  // på nästlad dot-notation-projektion ("form.ordernr": 1), som inte är
  // garanterat pålitlig i alla NeDB-versioner.
  matprotokollDB
    .find({}, { measurements: 0 })
    .sort({ updatedAt: -1 })
    .exec((err, docs) => {
      if (err)
        return res.status(500).json({ error: "Kunde inte lista mätprotokoll" });
      const isAdmin = ["admin", "suAdmin"].includes(req.user.role);
      const visibleDocs = isAdmin
        ? docs
        : docs.filter((doc) =>
            doc.updatedById === req.user.id ||
            doc.createdById === req.user.id ||
            doc.updatedBy === req.user.name ||
            doc.form?.upprattadAv === req.user.name
          );
      res.json(visibleDocs);
    });
});

// Hämta ett specifikt protokoll (hela form + measurements)
app.get("/matprotokoll/:matprotokollId", requireAuth, (req, res) => {
  const { matprotokollId } = req.params;

  matprotokollDB.findOne({ matprotokollId }, (err, doc) => {
    if (err) return res.status(500).json({ error: "DB-fel" });
    if (!doc) return res.status(404).json({ error: "Mätprotokoll saknas" });
    const isAdmin = ["admin", "suAdmin"].includes(req.user.role);
    const isOwnRecord =
      doc.updatedById === req.user.id ||
      doc.createdById === req.user.id ||
      doc.updatedBy === req.user.name ||
      doc.form?.upprattadAv === req.user.name;
    if (!isAdmin && !isOwnRecord) {
      return res.status(404).json({ error: "Mätprotokoll saknas" });
    }
    res.json(doc);
  });
});

// Skapa/uppdatera protokoll (upsert på unikt matprotokollId)
app.put("/matprotokoll/:matprotokollId", requireAuth, requireEditor, (req, res) => {
  const { matprotokollId } = req.params;
  const { form, measurements, pdfSaved } = req.body;

  if (!form || !measurements) {
    return res.status(400).json({ error: "form och measurements krävs" });
  }

  const updatedBy = req.user.name;

  // FIX: NeDB (paketet "nedb") stödjer inte $setOnInsert — det gav en
  // okänd-modifierare-krasch (500) på varje sparning. Slår istället upp
  // ev. befintlig post själv för att bevara createdAt, och använder bara
  // $set i uppdateringen.
  qualityRecordsDB.findOne({ recordType: "quality-record", matprotokollId }, (archiveErr, archivedRecord) => {
    if (archiveErr) return res.status(500).json({ error: "Kunde inte kontrollera om mätprotokollet är arkiverat." });
    if (archivedRecord) return res.status(409).json({ error: "Mätprotokollet är arkiverat. Sparade värden får inte ändras." });

    matprotokollDB.findOne({ matprotokollId }, (err, existing) => {
      if (err) return res.status(500).json({ error: "DB-fel" });

      const doc = {
      matprotokollId,
      form,
      measurements,
      updatedBy,
      updatedById: req.user.id,
      createdById: existing?.createdById || req.user.id,
      updatedAt: Date.now(),
      createdAt: existing?.createdAt || Date.now(),
      // Om "pdfSaved" inte skickas med (t.ex. äldre frontend) bevaras det
      // befintliga värdet istället för att tyst nollställas.
      pdfSaved: pdfSaved !== undefined ? !!pdfSaved : !!existing?.pdfSaved,
    };

    matprotokollDB.update(
      { matprotokollId },
      { $set: doc },
      { upsert: true },
      (err) => {
        if (err)
          return res.status(500).json({ error: "Kunde inte spara mätprotokoll" });

        req.auditEvent = {
          action: existing ? "Uppdaterade mätprotokoll" : "Skapade mätprotokoll",
          entityLabel: matprotokollId,
          details: [`Ritningsnummer: ${form.ritningsnummer || form.drawingNumber || ""}`, `Ordernummer: ${form.ordernr || form.orderNumber || ""}`].filter((value) => !value.endsWith(": ")),
        };
        res.json({ success: true, matprotokollId });
      }
      );
    });
  });
});

// Ta bort protokoll
app.delete("/matprotokoll/:matprotokollId", requireAuth, requireEditor, (req, res) => {
  const isAdmin = ["admin", "suAdmin"].includes(req.user.role);

  matprotokollDB.findOne({ matprotokollId: req.params.matprotokollId }, (findErr, doc) => {
    if (findErr) return res.status(500).json({ error: "Kunde inte läsa mätprotokollet." });
    if (!doc) return res.status(404).json({ error: "Mätprotokoll saknas." });

    // PDF-protokoll (både äldre ej arkiverade och arkiverade) får endast
    // tas bort av admin/suAdmin. Vanliga användare kan fortfarande ta bort utkast.
    if (doc.pdfSaved && !isAdmin) {
      return res.status(403).json({ error: "Endast admin eller suAdmin får ta bort PDF-protokoll." });
    }

    req.auditEvent = {
      entityLabel: req.params.matprotokollId,
      details: [
        `Ritningsnummer: ${doc.form?.ritningsnummer || doc.form?.drawingNumber || ""}`,
        `Ordernummer: ${doc.form?.ordernr || doc.form?.orderNumber || ""}`,
      ].filter((value) => !value.endsWith(": ")),
    };
    matprotokollDB.remove(
      { matprotokollId: req.params.matprotokollId },
      {},
      (err, numRemoved) => {
        if (err) return res.status(500).json({ error: "Kunde inte ta bort" });
        res.json({ success: true, removed: numRemoved });
      }
    );
  });
});

/* ---------------- MÄTPROTOKOLL KVALITETSREGISTRERING ---------------- */
// Årlig, atomisk nummerserie för mätprotokoll: MP-YYYY-NNN.
app.post("/quality-records/next-measurement-number", requireAuth, requireEditor, (req, res) => {
  const year = new Date().getFullYear();
  const counterId = "measurement-report-" + year;
  qualityRecordsDB.update(
    { _id: counterId, recordType: "quality-record-counter" },
    { $set: { recordType: "quality-record-counter", year }, $inc: { value: 1 } },
    { upsert: true, returnUpdatedDocs: true },
    (err, _count, updated) => {
      if (err || !updated) return res.status(500).json({ error: "Kunde inte skapa protokollnummer." });
      res.json({ protocolNumber: `MP-${year}-${String(updated.value).padStart(3, "0")}` });
    }
  );
});

// Arkivera PDF-kopian på servern först när användaren godkänt förhandsgranskningen.
app.post("/quality-records/measurement-report", requireAuth, requireEditor, (req, res) => {
  const disk = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, qualityRecordDir),
    filename: (_req, _file, cb) => cb(null, "pending-" + randomUUID() + ".pdf"),
  });
  const uploadPdf = multer({ storage: disk, limits: { fileSize: 15 * 1024 * 1024 } }).single("file");
  uploadPdf(req, res, (uploadErr) => {
    if (uploadErr) return res.status(uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "PDF-filen får vara högst 15 MB." : uploadErr.message });
    if (!req.file) return res.status(400).json({ error: "PDF-filen saknas." });
    const removePending = () => fs.unlink(req.file.path, () => {});
    const header = Buffer.alloc(5);
    let fd;
    try {
      fd = fs.openSync(req.file.path, "r");
      fs.readSync(fd, header, 0, 5, 0);
    } catch {
      removePending();
      return res.status(400).json({ error: "Kunde inte läsa PDF-filen." });
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    if (header.toString("ascii") !== "%PDF-") {
      removePending();
      return res.status(415).json({ error: "Filen är inte en giltig PDF." });
    }

    let form, measurements;
    try {
      form = JSON.parse(req.body?.form || "null");
      measurements = JSON.parse(req.body?.measurements || "null");
    } catch {
      removePending();
      return res.status(400).json({ error: "Protokolldata kunde inte läsas." });
    }
    const matprotokollId = String(req.body?.matprotokollId || "").trim();
    const protocolNumber = String(form?.protokollnummer || "").trim();
    if (!matprotokollId || !/^MP-\d{4}-\d{3,}$/.test(protocolNumber) || !form || !Array.isArray(measurements) || !String(form.ordernr || "").trim() || !String(form.artikelnummer || "").trim()) {
      removePending();
      return res.status(400).json({ error: "Protokollnummer, ordernummer, artikelnummer och mätdata måste anges." });
    }

    qualityRecordsDB.findOne({ recordType: "quality-record", matprotokollId }, (findErr, duplicate) => {
      if (findErr || duplicate) {
        removePending();
        return res.status(findErr ? 500 : 409).json({ error: findErr ? "Kunde inte kontrollera befintlig registrering." : "Detta mätprotokoll är redan arkiverat." });
      }
      qualityRecordsDB.findOne({ recordType: "quality-record", protocolNumber }, (numberErr, numberDuplicate) => {
        if (numberErr || numberDuplicate) {
          removePending();
          return res.status(numberErr ? 500 : 409).json({ error: numberErr ? "Kunde inte kontrollera protokollnumret." : "Protokollnumret används redan. Skapa PDF-förhandsgranskningen på nytt." });
        }

        const fileName = protocolNumber + ".pdf";
        const finalPath = path.join(qualityRecordDir, fileName);
        if (fs.existsSync(finalPath)) {
          removePending();
          return res.status(409).json({ error: "PDF-filen finns redan i kvalitetsregistret." });
        }
        const bytes = fs.readFileSync(req.file.path);
        const record = {
          recordType: "quality-record",
          qualityRecordId: randomUUID(),
          matprotokollId,
          protocolNumber,
          orderNumber: String(form.ordernr).slice(0, 120),
          articleNumber: String(form.artikelnummer).slice(0, 120),
          drawingNumber: String(form.ritningsnummer || "").slice(0, 120),
          reportDate: String(form.datum || "").slice(0, 40),
          fileName,
          originalFileName: fileName,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          createdAt: new Date().toISOString(),
          createdById: req.user.id,
          createdBy: req.user.name || req.user.username,
          form,
          measurements,
        };

        fs.rename(req.file.path, finalPath, (renameErr) => {
          if (renameErr) {
            removePending();
            return res.status(500).json({ error: "Kunde inte flytta PDF-filen till kvalitetsregistret." });
          }
          qualityRecordsDB.insert(record, (insertErr) => {
            if (insertErr) {
              fs.unlink(finalPath, () => {});
              return res.status(500).json({ error: "Kunde inte registrera kvalitetsprotokollet." });
            }
            matprotokollDB.update(
              { matprotokollId },
              { $set: { pdfSaved: true, qualityRecordId: record.qualityRecordId, qualityRecordCreatedAt: record.createdAt, updatedAt: Date.now(), updatedBy: record.createdBy, form, measurements } },
              { upsert: true },
              (updateErr) => {
                if (updateErr) {
                  qualityRecordsDB.remove({ qualityRecordId: record.qualityRecordId }, {}, () => {});
                  fs.unlink(finalPath, () => {});
                  return res.status(500).json({ error: "PDF:en sparades men mätprotokollet kunde inte uppdateras." });
                }
                res.status(201).json({ qualityRecordId: record.qualityRecordId, protocolNumber, fileName, sha256: record.sha256 });
              }
            );
          });
        });
      });
    });
  });
});

app.get("/quality-records/:recordId/file", requireAuth, (req, res) => {
  qualityRecordsDB.findOne({ recordType: "quality-record", qualityRecordId: req.params.recordId }, (err, record) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa kvalitetsregistreringen." });
    if (!record || (![ "admin", "suAdmin" ].includes(req.user.role) && record.createdById !== req.user.id)) return res.sendStatus(404);
    const filePath = path.join(qualityRecordDir, record.fileName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Den arkiverade PDF-filen saknas." });
    res.download(filePath, path.basename(record.originalFileName || record.fileName));
  });
});

app.post("/activities/upload", requireAuth, requireEditor, upload.single("image"), validateUploadedFile(imageFileTypes), (req, res) => {
  console.log("Upload file:", req.file);
  if (!req.file) {
    return res.status(400).json({ error: "Ingen bild vald" });
  }

  res.json({
    filename: req.file.filename,
    url: `/uploads/${req.file.filename}`,
  });
});



/* ---------------- CHECKLIST ENDPOINTS ---------------- */
// Hämta topp-lista med maskiner som checkat för en viss vecka
app.get("/checklist/top", requireAuth, (req, res) => {
  const { week } = req.query;
  if (!week) return res.status(400).json({ error: "Vecka saknas" });

  checklistDB.find({ week }, (err, docs) => {
    if (err)
      return res.status(500).json({ error: "Kunde inte läsa checklistorna" });

    getSettingsObject((err, settings) => {
      if (err)
        return res.status(500).json({ error: "Settings-fel" });

      const machines = settings.machines?.list || [];
      const checklists = settings.checklists || {};

      const topList = docs.map(doc => {
        const doneTasks = Object.values(doc.items || {}).filter(
          item => item && item.user
        ).length;

        const machineObj = machines.find(m => m.name === doc.machine);
        const sections = machineObj
          ? checklists[machineObj.group] || {}
          : {};

        const totalTasks = Object.values(sections)
          .reduce((sum, s) => sum + (s.tasks?.length || 0), 0);

        const percent = totalTasks
          ? Math.round((doneTasks / totalTasks) * 100)
          : 0;

        return {
          machine: doc.machine,
          doneTasks,
          totalTasks,
          percent
        };
      });

      topList.sort((a, b) => b.percent - a.percent);

      res.json(topList);
    });
  });
});

// Hämta checklista för en maskin + vecka
app.get("/checklist/:machine", requireAuth, (req, res) => {
  const { machine } = req.params;
  const { week } = req.query;

  if (!week) return res.status(400).json({ error: "Vecka saknas" });

  checklistDB.findOne({ machine, week }, (err, doc) => {
    if (err) return res.status(500).json({ error: "Kunde inte läsa checklistan" });
    res.json(doc || { machine, week, items: {}, comment: "" });
  });
});

// Skapa eller uppdatera checklistan för en maskin + vecka
app.post("/checklist/:machine", requireAuth, requireEditor, (req, res) => {
  const { machine } = req.params;
  const { week, items = {}, comment = "", machineNumber = "" } = req.body;

  if (!req.user) {
    return res.status(401).json({ error: "Inloggad användare saknas" });
  }

  if (!week) {
    return res.status(400).json({ error: "Vecka saknas" });
  }

  const updatedBy = req.user.name || req.user.username;

  const checklist = {
    machine,
		machineNumber,
    week,
    items,
    comment,
    updatedBy,
    updatedAt: Date.now(),
  };

  checklistDB.update(
    { machine, week },
    { $set: checklist },
    { upsert: true },
    (err, numUpdated, upsert) => {
      if (err) {
        return res.status(500).json({ error: "Kunde inte spara checklistan" });
      }

      io.emit("checklistUpdated", checklist);

      res.json({
        success: true,
        checklist,
        createdNew: !!upsert,
      });
    }
  );
});


// Radera checklistan för en maskin + vecka
app.delete("/checklist/:machine", requireAuth, requireAdmin, (req, res) => {
  const { machine } = req.params;
  const { week } = req.query;

  if (!week) return res.status(400).json({ error: "Vecka saknas" });

  checklistDB.remove({ machine, week }, {}, (err, numRemoved) => {
    if (err) return res.status(500).json({ error: "Kunde inte ta bort checklistan" });
    res.json({ success: true, removed: numRemoved });
  });
});

app.post("/orders/import", requireAuth, requireAdmin, upload.single("file"), validateUploadedFile(spreadsheetFileTypes), cleanupUploadAfterResponse, (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Ingen fil uppladdad" });
  }

  try {
    const workbook = xlsx.readFile(req.file.path);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];

		const rawData = xlsx.utils.sheet_to_json(sheet, {
			range: 7,
			header: [
				"A",
				"SKPL",
				"C",
				"Artikelnr",
				"E",
				"Benämning",
				"G",
				"H",
				"Ordernr",
				"J",
				"Kundnr",
				"Kundnamn",
				"Kundref",
				"N",
				"0",
				"Leveransdatum",
				"Q",
				"Lovad",
				"S",
				"T",
				"KundOrder",
				"V",
				"W",
				"Antal",				
			],
			defval: "",
			raw: false,          // 🔥 Viktig!
			cellDates: true,     // 🔥 Gör Excel-datum till Date
		});

		// 1️⃣ Ta bort helt tomma rader
		let filteredRows = rawData.filter(row =>
			Object.values(row).some(value => value !== "")
		);
		
		const allowedColumns = [
			"Artikelnr",
			"Benämning",
			"Ordernr",
			"Kundnamn",
			"Leveransdatum",
			"Antal"
		];

		filteredRows = filteredRows.map(row => {
			const newRow = {};
			allowedColumns.forEach(col => {
				newRow[col] = row[col];
			});
			return newRow;
		});

		// 2️⃣ Ta bort kolumner som är tomma i ALLA rader
		const keys = Object.keys(filteredRows[0] || {});
		const nonEmptyKeys = keys.filter(key =>
			filteredRows.some(row => row[key] !== "")
		);

		// 3️⃣ Bygg nya objekt utan tomma kolumner
		const cleanedData = filteredRows.map(row => {
			const newRow = {};
			nonEmptyKeys.forEach(key => {
				newRow[key] = row[key];
			});
			return newRow;
		});
		
		function excelDateToJSDate(serial) {
			const excelEpoch = new Date(Date.UTC(1899, 11, 30));
			return new Date(excelEpoch.getTime() + serial * 86400000);
		}

		cleanedData.forEach(row => {
			if (typeof row.Leveransdatum === "number") {
				row.Leveransdatum = excelDateToJSDate(row.Leveransdatum);
			}

			if (row.Leveransdatum instanceof Date) {
				row.Leveransdatum = new Date(row.Leveransdatum);
			}

			if (!row.Leveransdatum) {
				row.Leveransdatum = null;
			}
		});

    // Rensa gamla poster (valfritt)
		ordersDB.remove({}, { multi: true }, () => {
			ordersDB.insert(
				cleanedData.map(row => ({
					...row,
					importedAt: Date.now(),
					importedBy: req.user.name,
				})),
				(err) => {
					if (err) {
						return res.status(500).json({ error: "Kunde inte spara data" });
					}

					io.emit("ordersUpdated");

					res.json({
						success: true,
						rowsImported: cleanedData.length,
					});
				}
			);
		});

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Fel vid läsning av Excel" });
  }
});

app.get("/orders", requireAuth, (req, res) => {
  ordersDB.find({ Leveransdatum: { $ne: null } })
    .sort({ Leveransdatum: 1 }) // 1 = stigande (äldst först)
    .exec((err, docs) => {
      if (err)
        return res.status(500).json({ error: "Kunde inte läsa ordrar" });

      res.json(docs);
    });
});

app.post(
  "/production-orders/import",
  requireAuth,
  requireAdmin,
  upload.single("file"),
  validateUploadedFile(spreadsheetFileTypes),
  cleanupUploadAfterResponse,
  (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: "Ingen fil uppladdad" });
    }

    try {
      const workbook = xlsx.readFile(req.file.path);
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];

      const rawData = xlsx.utils.sheet_to_json(sheet, {
        defval: "",
        raw: false,
        cellDates: true
      });

      // 🔹 Ta bort helt tomma rader
      let filteredRows = rawData.filter(row =>
        Object.values(row).some(value => value !== "")
      );

      function excelDateToJSDate(serial) {
        const excelEpoch = new Date(Date.UTC(1899, 11, 30));
        return new Date(excelEpoch.getTime() + serial * 86400000);
      }

      // FIX: hämta kundordrar (ordersDB) FÖRST, så vi kan slå upp rätt
      // kundnamn per Ordernr innan tillverkningsorder-raderna sparas.
      // Om kundordern inte importerats än (eller Ordernr saknar match)
      // faller vi tillbaka på Excel-filens eget "Kund namn"-fält.
      ordersDB.find({}, (err, customerOrders) => {
        if (err) {
          return res.status(500).json({ error: "Kunde inte läsa kundordrar" });
        }

        const kundByOrdernr = new Map();
        customerOrders.forEach((o) => {
          const key = String(o.Ordernr || "").trim();
          if (key && !kundByOrdernr.has(key)) {
            kundByOrdernr.set(key, o.Kundnamn || o.Kund || "");
          }
        });

        // 🔹 Normalisera data
        filteredRows = filteredRows.map(row => {
          let levDatum = row["Lev. datum"];

          if (typeof levDatum === "number") {
            levDatum = excelDateToJSDate(levDatum);
          }

          if (levDatum instanceof Date) {
            levDatum.setHours(0, 0, 0, 0);
          } else {
            levDatum = null;
          }

          const ordernr = row["TO nr"];
          const matchedKund = kundByOrdernr.get(String(ordernr || "").trim());

          return {
            Ordernr: ordernr,
            // FIX: kundnamn från ordersDB (kundordrar) prioriteras;
            // Excel-filens "Kund namn" används bara som fallback.
            Kundnamn: matchedKund || "",
            Artikelnr: row["Artikel"],
            Benämning: row["Benämning"],
            Antal: Number(row["Ord kv"]) || 0,
            Vecka: row["Vecka"],
            Leveransdatum: row["Lev. datum"],
            Fras3axl: Number(row["3&4a"]) || 0,
            Fras5axl: Number(row["5ax"]) || 0,
            FrasStor: Number(row["Stor"] ?? row["stor"]) || 0,
            Svarv: Number(row["Svar"] ?? row["svar"]) || 0,
            Man: Number(row["Man"] ?? row["man"]) || 0,
            Div: Number(row["Div."] ?? row["div"]) || 0,
            ResTid: Number(row["Res.tid"]) || 0,
            importedAt: Date.now(),
            importedBy: req.user.name
          };
        });

        // 🔥 Ta bort rader med ogiltigt datum
        filteredRows = filteredRows.filter(row => {
          if (!row.Leveransdatum) return false;
          return !isNaN(new Date(row.Leveransdatum).getTime());
        });

        // 🔥 Töm och ersätt
        productionOrdersDB.remove({}, { multi: true }, () => {
          productionOrdersDB.insert(filteredRows, err => {
            if (err)
              return res.status(500).json({ error: "Kunde inte spara" });

            io.emit("productionOrdersUpdated");

            res.json({
              success: true,
              rowsImported: filteredRows.length
            });
          });
        });
      });

    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Fel vid läsning av Excel" });
    }
  }
);

app.get("/production-orders", requireAuth, (req, res) => {
  productionOrdersDB.find({ Leveransdatum: { $ne: null } })
    .sort({ Leveransdatum: 1 })
    .exec((err, docs) => {
      if (err)
        return res.status(500).json({ error: "Kunde inte läsa ordrar" });

      res.json(docs);
    });
});

/* ---------------- NYCKELTAL (KPI) ---------------- */
registerKpis({
  app, io, Datastore, xlsx, fs, dbDir: DB_DIR,
  requireAuth, requireAdmin, requireEditor,
  upload, validateUploadedFile, kpiImportFileTypes,
});

/* ---------------- SERVE VITE BUILD ---------------- */
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));

	app.get(/^(?!\/api|\/uploads|\/docs|\/socket.io).*/, (req, res) => {
		res.sendFile(path.join(distDir, "index.html"));
	});
} else {
  console.warn("⚠️ dist/ saknas – kör `npm run build`");
}

/* ---------------- GRACEFUL SHUTDOWN ---------------- */

function shutdown(signal) {
  console.log(`\n${signal} mottagen. Stänger server...`);

  // FIX: set all users offline in DB before closing,
  // so presence is correct after a restart.
  presenceDB.update(
    {},
    { $set: { online: false } },
    { multi: true },
    (err) => {
      if (err) {
        console.error("Kunde inte nollställa online-status:", err);
      } else {
        console.log("Alla användare satta till offline.");
      }

      // Close HTTP server first (stop accepting new connections)
      server.close(() => {
        console.log("HTTP-server stängd");

        // Then close WebSocket server
        io.close(() => {
          console.log("WebSocket-server stängd");
          process.exit(0);
        });
      });
    }
  );

  // Force exit after 10s if something hangs
  setTimeout(() => {
    console.error("Tvingar process exit...");
    process.exit(1);
  }, 10000);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

/* ---------------- START SERVER ---------------- */
export const serverReady = new Promise((resolve, reject) => {
  server.once("error", reject);
  const onListening = () => {
    server.off("error", reject);
    console.log("Server (HTTP + WebSocket) körs på port", server.address().port);
    resolve(server);
  };
  if (process.env.HOST) {
    server.listen(PORT, process.env.HOST, onListening);
  } else {
    server.listen(PORT, onListening);
  }
});

// Värm lunchcachen vid serverstart om bilden saknas, är gammal eller tillhör
// en annan vecka. Då fungerar återhämtningen även utan att dashboarden öppnas.
serverReady.then(async () => {
  try {
    const meta = await readLunchMeta();
    const checkedAt = meta?.checkedAt || meta?.fetchedAt;
    const lastCheckedAt = checkedAt ? Date.parse(checkedAt) : NaN;
    const imagePath = meta?.imageFile ? path.join(uploadDir, meta.imageFile) : null;
    let imageExists = false;

    if (imagePath) {
      try {
        await fs.promises.access(imagePath, fs.constants.R_OK);
        imageExists = true;
      } catch {
        imageExists = false;
      }
    }

    const cacheIsFresh = meta &&
      meta.week === new Date().getWeek() &&
      meta.year === new Date().getFullYear() &&
      Number.isFinite(lastCheckedAt) &&
      Date.now() - lastCheckedAt < LUNCH_CACHE_CHECK_INTERVAL_MS &&
      imageExists;

    if (!cacheIsFresh) {
      console.log("Lunchbild saknas eller är inaktuell – hämtar från Smakrikt...");
      await refreshLunchCacheOnce();
      console.log("Lunchbildens cache har uppdaterats.");
    }
  } catch (err) {
    console.warn("Kunde inte värma lunch-cache vid serverstart:", err.message);
  }
}).catch((err) => {
  console.warn("Lunch-cache kunde inte initieras vid serverstart:", err.message);
});