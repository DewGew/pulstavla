import express from "express";
import Datastore from "nedb";
import cors from "cors";
import http from "node:http";
import https from "node:https";
import { Server } from "socket.io";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { randomUUID, createHash } from "node:crypto";
import registerKpis from "./server/kpis.js";
import { registerMcpOAuth } from "./server/mcpOAuth.js";
import { registerMcpServer } from "./server/mcpServer.js";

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

// Privat avstängningsväg som endast används av Windows-tjänstens lokala wrapper.
// Den är inte tillgänglig från nätverket och kräver en hemlig engångsnyckel.
const serviceControlToken = process.env.PULSTAVLA_SERVICE_CONTROL_TOKEN;
app.post("/_internal/service-shutdown", (req, res) => {
  const remoteAddress = req.socket?.remoteAddress || "";
  const isLoopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress);
  const suppliedToken = req.get("x-pulstavla-service-token") || "";
  if (!serviceControlToken || !isLoopback || suppliedToken !== serviceControlToken) {
    return res.sendStatus(404);
  }
  res.status(202).json({ success: true });
  setTimeout(() => shutdown("SERVICE_SHUTDOWN"), 75);
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Standardläge behåller projektets nuvarande katalogstruktur. Desktop-versionen
// anger PULSTAVLA_DATA_DIR så att all användardata hamnar utanför programfilerna.
const DATA_DIR = path.resolve(process.env.PULSTAVLA_DATA_DIR || process.cwd());
const DB_DIR = path.join(DATA_DIR, "db");
const uploadDir = path.join(DATA_DIR, "uploads");
const docsDir = path.join(DATA_DIR, "docs");
const qualityRecordDir = path.join(DATA_DIR, "quality-records");
const distDir = path.join(__dirname, "dist");

for (const directory of [DB_DIR, uploadDir, docsDir, qualityRecordDir]) {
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
      csv: !header.includes(0)
    };
    if (!allowed || !signatures[ext]) {
      fs.unlink(req.file.path, () => {});
      return res.status(415).json({ error: "Filinnehållet stämmer inte med en tillåten filtyp." });
    }
    next();
  };
}
const imageFileTypes = { png:true, jpg:true, jpeg:true, webp:true, gif:true };
const documentFileTypes = { pdf:true, doc:true, docx:true, xls:true, xlsx:true, png:true, jpg:true, jpeg:true };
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
    event.action = parts[3] === "checkout" ? "Lånade ut mätverktyg via lånesidan" : "Återlämnade mätverktyg via lånesidan";
  } else if (parts[0] === "measuring-tools" && parts.length === 3 && parts[2] === "reserve" && req.method === "DELETE") {
    event.area = "measuring-tools"; event.entityType = "Mätverktyg"; event.entityId = parts[1];
    event.action = "Hävde reservation av mätverktyg";
  } else if (parts[0] === "measuring-tools" && parts.length === 3 && ["checkout", "return", "reserve", "control"].includes(parts[2]) && req.method === "POST") {
    event.area = "measuring-tools"; event.entityType = "Mätverktyg"; event.entityId = parts[1];
    event.action = ({
      checkout: "Lånade ut mätverktyg", return: "Återlämnade mätverktyg",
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
  if (!["machines", "checklists", "system", "quickLinkUrl", "quickLinkLabel"].includes(key) && req.user.role !== "suAdmin") {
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
      "pdf", "doc", "docx", "xls", "xlsx", "png", "jpg", "jpeg"
    ];

    const documents = entries
      .filter(e => e.isFile())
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
      const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");
      cb(null, path.basename(originalName));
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
  if (path.dirname(filePath) !== docsDir) {
    return res.status(400).json({
      error: "Ogiltigt filnamn."
    });
  }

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

/* ---------------- QUALITY RECORDS DATABASE ---------------- */
const qualityRecordsDB = new Datastore({ filename: path.join(DB_DIR, "qualityRecords.db"), autoload: true });
qualityRecordsDB.persistence.setAutocompactionInterval(5 * 60 * 1000 + 265000);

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

app.get("/public/measuring-tools", (req, res) => {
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

app.post("/public/measuring-tools/:id/checkout", (req, res) => {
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
        dueDate: "",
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

app.post("/public/measuring-tools/:id/return", (req, res) => {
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

  const { name, username, email, password, role, employeeNumber } = req.body;

  // Skapa ett update-objekt med endast de fält som skickats
  const updateFields = {};
  if (name !== undefined) updateFields.name = name;
  if (username !== undefined) updateFields.username = username;
  if (email !== undefined) updateFields.email = email;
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