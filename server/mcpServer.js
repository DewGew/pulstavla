import { McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import * as z from "zod/v4";
import fs from "node:fs/promises";
import path from "node:path";

const findOne = (db, query) => new Promise((resolve, reject) => {
  db.findOne(query, (err, doc) => err ? reject(err) : resolve(doc || null));
});

const findMany = (db, query, projection = {}) => new Promise((resolve, reject) => {
  db.find(query, projection).sort({ updatedAt: -1 }).exec((err, docs) => {
    if (err) reject(err);
    else resolve(docs || []);
  });
});

const findManySorted = (db, query, sort, projection = {}) => new Promise((resolve, reject) => {
  db.find(query, projection).sort(sort).exec((err, docs) => {
    if (err) reject(err);
    else resolve(docs || []);
  });
});

const textResult = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

// Ägarskap verifieras endast med stabila användar-ID:n. Äldre protokoll
// utan ägar-ID:n blir synliga för administratörer tills de har migrerats.
const isProtocolVisibleTo = (doc, user) =>
  ["admin", "suAdmin"].includes(user.role) ||
  doc.updatedById === user.id ||
  doc.createdById === user.id;

const protocolSummary = (doc) => ({
  matprotokollId: doc.matprotokollId,
  ordernr: doc.form?.ordernr || "",
  artikelnummer: doc.form?.artikelnummer || "",
  ritningsnummer: doc.form?.ritningsnummer || "",
  upprattadAv: doc.form?.upprattadAv || "",
  createdAt: doc.createdAt || null,
  updatedAt: doc.updatedAt || null,
  updatedBy: doc.updatedBy || "",
  pdfSaved: Boolean(doc.pdfSaved),
});

export function registerMcpServer(app, { oauth, docsDir, activitiesDB, structuredWidgetsDB, checklistDB, settingsDB, matprotokollDB, measuringToolsDB, presenceDB, usersDB, ordersDB, productionOrdersDB, greenCrossDB, auditLogDB, isMeasuringToolControlOverdue, io }) {
  if (!oauth?.verifyAccessToken || !oauth?.issuer) {
    throw new Error("MCP-servern kräver en giltig OAuth-konfiguration.");
  }

  const metadataUrl = `${oauth.issuer}/.well-known/oauth-protected-resource`;

  app.post("/mcp", async (req, res) => {
    try {
      const match = /^Bearer\s+(.+)$/i.exec(req.get("authorization") || "");
      if (!match) {
        res.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}"`);
        return res.status(401).json({ error: "Bearer token krävs." });
      }

      const user = await oauth.verifyAccessToken(match[1]);
      if (!user) {
        res.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`);
        return res.status(401).json({ error: "Åtkomsttoken är ogiltig eller har återkallats." });
      }

      const scopes = String(user.scope || "").split(/\s+/).filter(Boolean);
      const canWrite = scopes.includes("pulstavla:write");
      const canEdit = ["user", "admin", "suAdmin"].includes(user.role);
      const logMcpChange = (action, area, entityType, entityId, entityLabel, details = []) => new Promise((resolve) => {
        if (!auditLogDB) return resolve();
        auditLogDB.insert({
          timestamp: Date.now(),
          actor: user.name || user.username || "MCP",
          actorId: user.id,
          actorRole: user.role,
          action,
          area,
          entityType,
          entityId: entityId || null,
          entityLabel: entityLabel || "",
          details,
          changedFields: [],
          endpoint: "/mcp",
          method: "POST",
          statusCode: 200,
        }, () => resolve());
      });
      if (!scopes.includes("pulstavla:read")) {
        res.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}", error="insufficient_scope", scope="pulstavla:read"`);
        return res.status(403).json({ error: "Token saknar behörigheten pulstavla:read." });
      }

      const server = new McpServer({
        name: "pulstavla",
        version: "1.0.0",
        instructions: "Du är ansluten till Pulstavlan som den autentiserade användaren. Använd endast data som MCP-verktyg och MCP-resurser returnerar. Respektera användarens befintliga behörigheter.",
      });

      // MCP Resources: skrivskyddade, användarautentiserade vyer av Pulstavlans data.
      const registerJsonResource = (name, resourceUri, title, description, load) => {
        server.registerResource(name, resourceUri, {
          title,
          description,
          mimeType: "application/json",
        }, async (uri) => ({
          contents: [{
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(await load(), null, 2),
          }],
        }));
      };

      registerJsonResource(
        "activities",
        "pulstavla://activities",
        "Aktiviteter",
        "Aktiviteter i Pulstavlan, med fästa aktiviteter först.",
        async () => {
          const activities = await new Promise((resolve, reject) => {
            activitiesDB.find({}).sort({ sticky: -1, createdAt: -1 }).exec((err, docs) => {
              if (err) reject(err);
              else resolve(docs || []);
            });
          });
          return activities;
        },
      );

      registerJsonResource(
        "presence",
        "pulstavla://presence",
        "Personalnärvaro",
        "Personalens närvaro och inloggningsstatus. Innehåller inga autentiseringsuppgifter.",
        async () => {
          const [users, presenceRows] = await Promise.all([
            findMany(usersDB, {}, { password: 0 }),
            findMany(presenceDB, {}),
          ]);
          const presenceByName = new Map(presenceRows.map((entry) => [entry.username, entry]));
          return users.map((entry) => {
            const state = presenceByName.get(entry.username);
            return {
              username: entry.username,
              name: entry.name || "",
              role: entry.role || "",
              present: Boolean(state?.present),
              online: Boolean(state?.online),
            };
          });
        },
      );

      registerJsonResource(
        "customer-orders",
        "pulstavla://customer-orders",
        "Kundorder",
        "Kundorder sorterade efter leveransdatum.",
        async () => findManySorted(ordersDB, { Leveransdatum: { $ne: null } }, { Leveransdatum: 1 }),
      );

      registerJsonResource(
        "production-orders",
        "pulstavla://production-orders",
        "Produktionsorder",
        "Produktionsorder sorterade efter leveransdatum, inklusive planerad resursinformation.",
        async () => findManySorted(productionOrdersDB, { Leveransdatum: { $ne: null } }, { Leveransdatum: 1 }),
      );

      registerJsonResource(
        "machines",
        "pulstavla://machines",
        "Maskiner och resurser",
        "Synliga maskiner och resurser med aktuell status och operatör.",
        async () => {
          const [machineSetting, presenceRows] = await Promise.all([
            findOne(settingsDB, { key: "machines" }),
            findMany(presenceDB, {}),
          ]);
          const presenceByName = new Map(presenceRows.map((entry) => [entry.username, entry]));
          const machines = Array.isArray(machineSetting?.value?.list) ? machineSetting.value.list : [];
          return machines.filter((machine) => machine.visible !== false).map((machine) => {
            const state = presenceByName.get(machine.name);
            return {
              name: machine.name,
              number: machine.number || "",
              group: machine.group || "",
              status: state?.status || "green",
              operator: state?.operator || "",
            };
          });
        },
      );

      registerJsonResource(
        "checklist-templates",
        "pulstavla://checklists/templates",
        "Checklistmallar",
        "Maskinlista och checklistmallar från Pulstavlans inställningar.",
        async () => {
          const settings = await findMany(settingsDB, {});
          const values = Object.fromEntries(settings.map((setting) => [setting.key, setting.value]));
          return { machines: values.machines || {}, checklists: values.checklists || {} };
        },
      );

      // Checklistor är gemensamma per maskin/vecka i Pulstavlans ordinarie
      // API och saknar ägarfält. Begränsa därför inte med visningsnamn:
      // det skulle ge en falsk ägargräns och dölja delade checklistor.
      registerJsonResource(
        "checklist-records",
        "pulstavla://checklists/records",
        "Sparade checklistor",
        "Gemensamma checklistposter per maskin och vecka, enligt samma läsbehörighet som Pulstavlans checklistvy. Högst 500 poster.",
        async () => new Promise((resolve, reject) => {
          checklistDB.find({}).sort({ updatedAt: -1 }).limit(500).exec((err, docs) => {
            if (err) reject(err);
            else resolve(docs || []);
          });
        }),
      );

      registerJsonResource(
        "information-widgets",
        "pulstavla://information-widgets",
        "Information-widgetar",
        "Rubriker, sektioner och innehåll i Pulstavlans Information-widgetar.",
        async () => findMany(structuredWidgetsDB, {}),
      );

      registerJsonResource(
        "measuring-tools",
        "pulstavla://measuring-tools",
        "Mätverktyg",
        "Mätverktyg med aktuell status och kontrollinformation. Låne- och kontrollhistorik utelämnas.",
        async () => {
          const tools = await new Promise((resolve, reject) => {
            measuringToolsDB.find({}).sort({ toolNumber: 1 }).exec((err, docs) => {
              if (err) reject(err);
              else resolve(docs || []);
            });
          });
          return tools.map((tool) => {
            const { loanHistory, controlHistory, ...safeTool } = tool;
            const overdue = Boolean(isMeasuringToolControlOverdue?.(tool));
            return {
              ...safeTool,
              controlBlocked: Boolean(tool.controlBlocked || overdue),
              controlBlockReason: overdue ? "Förfallen kontroll" : (tool.controlBlocked ? "Underkänd kontroll" : ""),
            };
          });
        },
      );

      registerJsonResource(
        "measuring-protocols",
        "pulstavla://measuring-protocols",
        "Mätprotokoll",
        "Mätprotokoll som den inloggade användaren har rätt att se, utan mätpunktsdata.",
        async () => {
          const docs = await findMany(matprotokollDB, {}, { measurements: 0 });
          return docs.filter((doc) => isProtocolVisibleTo(doc, user)).map(protocolSummary);
        },
      );

      registerJsonResource(
        "green-crosses",
        "pulstavla://green-crosses",
        "GreenCross-översikt",
        "GreenCross-kors och perioder med sparade registreringar.",
        async () => {
          const records = await findManySorted(greenCrossDB, {}, { year: -1, month: -1 });
          const crosses = new Map();
          for (const record of records) {
            if (!record.crossId) continue;
            if (!crosses.has(record.crossId)) crosses.set(record.crossId, []);
            crosses.get(record.crossId).push({
              year: record.year,
              month: record.month,
              daysRecorded: Array.isArray(record.cells) ? record.cells.length : 0,
            });
          }
          return Array.from(crosses, ([crossId, periods]) => ({ crossId, periods }));
        },
      );

      // MCP Prompts: återanvändbara arbetsflöden som vägleder klienten till rätt Resources.
      server.registerPrompt(
        "daily_production_review",
        {
          title: "Daglig produktionsgenomgång",
          description: "Analysera dagens kundorder, produktionsorder, resurser och aktiviteter.",
          argsSchema: z.object({
            date: z.string().trim().max(20).optional().describe("Datum för genomgången, exempelvis 2026-12-22."),
          }),
        },
        ({ date }) => ({
          messages: [{
            role: "user",
            content: {
              type: "text",
              text: [
                "Genomför en daglig produktionsgenomgång för Pulstavlan.",
                date ? `Datum: ${date}.` : "Utgå från dagens datum.",
                "Läs resurserna pulstavla://customer-orders, pulstavla://production-orders, pulstavla://machines och pulstavla://activities.",
                "Sammanfatta leveranser och order som kräver uppmärksamhet, resursbelastning, bemannings-/maskinrisker och relevanta aktiviteter.",
                "Skilj tydligt mellan fakta från data och egna bedömningar. Hitta inte på saknade datum eller kapacitetsuppgifter.",
                "Avsluta med en kort prioriterad lista över rekommenderade åtgärder.",
              ].join("\n\n"),
            },
          }],
        }),
      );

      server.registerPrompt(
        "quality_review",
        {
          title: "Kvalitets- och kontrollgenomgång",
          description: "Gå igenom kvalitetsstatus, checklistor, mätverktyg och mätprotokoll.",
          argsSchema: z.object({
            period: z.string().trim().max(80).optional().describe("Period eller datumintervall som ska granskas."),
          }),
        },
        ({ period }) => ({
          messages: [{
            role: "user",
            content: {
              type: "text",
              text: [
                "Genomför en kvalitets- och kontrollgenomgång för Pulstavlan.",
                period ? `Granskningsperiod: ${period}.` : "Använd den period som framgår av tillgängliga uppgifter och ange om perioden är oklar.",
                "Läs pulstavla://green-crosses, pulstavla://checklists/templates, pulstavla://checklists/records, pulstavla://measuring-tools, pulstavla://measuring-protocols och pulstavla://activities.",
                "Använd get_green_cross för att läsa dag-för-dag-status för relevanta kors och perioder. Identifiera röda/gula statusar, uteblivna checklistor, förfallna eller spärrade mätverktyg och mätprotokoll som kan behöva följas upp.",
                "Skilj mellan konstaterade avvikelser och möjliga risker. Dra inga slutsatser som saknar stöd i underlaget.",
                "Avsluta med prioriterade uppföljningspunkter och ange vilken information som saknas.",
              ].join("\n\n"),
            },
          }],
        }),
      );

      server.registerPrompt(
        "staffing_review",
        {
          title: "Personal- och närvarogenomgång",
          description: "Sammanställ närvaro, bemanning, resurser och aktiviteter.",
          argsSchema: z.object({
            date: z.string().trim().max(20).optional().describe("Datum för genomgången, exempelvis 2026-12-22."),
          }),
        },
        ({ date }) => ({
          messages: [{
            role: "user",
            content: {
              type: "text",
              text: [
                "Gör en personal- och närvarogenomgång för Pulstavlan.",
                date ? `Datum: ${date}.` : "Utgå från dagens datum.",
                "Läs pulstavla://presence, pulstavla://machines och pulstavla://activities.",
                "Sammanfatta närvaro och online-status separat, relevanta aktiviteter och eventuella resurs-/bemanningsluckor som faktiskt kan utläsas.",
                "Gissa inte arbetstider, frånvaroorsaker eller kompetenser. Markera när underlaget inte räcker.",
              ].join("\n\n"),
            },
          }],
        }),
      );

      server.registerPrompt(
        "checklist_follow_up",
        {
          title: "Uppföljning av checklistor",
          description: "Identifiera checklistor och kontroller som behöver följas upp.",
          argsSchema: z.object({
            machine: z.string().trim().max(200).optional().describe("Maskin eller resurs som ska granskas."),
            week: z.string().trim().max(40).optional().describe("Vecka eller period som ska granskas."),
          }),
        },
        ({ machine, week }) => ({
          messages: [{
            role: "user",
            content: {
              type: "text",
              text: [
                "Granska Pulstavlans checklistor och identifiera uppföljningsbehov.",
                machine ? `Maskin/resurs: ${machine}.` : "Granska samtliga maskiner/resurser i tillgängligt underlag.",
                week ? `Vecka/period: ${week}.` : "Utgå från de senast registrerade checklistorna och ange vilken period de avser.",
                "Läs pulstavla://checklists/templates, pulstavla://checklists/records och vid behov pulstavla://machines.",
                "Redovisa saknade checklistposter, ej utförda punkter och kommentarer som kräver uppföljning.",
                "Hitta inte på att en kontroll är utförd när uppgiften saknar registrering. Avsluta med en prioriterad åtgärdslista.",
              ].join("\n\n"),
            },
          }],
        }),
      );

      server.registerTool(
        "get_my_profile",
        {
          description: "Hämta profilen för det Pulstavla-konto som är inloggat och har godkänt anslutningen.",
          inputSchema: z.object({}),
        },
        async () => textResult({
          id: user.id,
          username: user.username,
          name: user.name,
          role: user.role,
        }),
      );

      server.registerTool(
        "list_green_crosses",
        {
          description: "Lista GreenCross-kors som har sparad data i Pulstavlan. Returnerar korsets ID och vilka år/månader som har registreringar. Verktyget är endast läsande.",
          inputSchema: z.object({}),
        },
        async () => {
          const records = await findManySorted(greenCrossDB, {}, { year: -1, month: -1 });
          const crosses = new Map();
          for (const record of records) {
            if (!record.crossId) continue;
            if (!crosses.has(record.crossId)) crosses.set(record.crossId, []);
            crosses.get(record.crossId).push({
              year: record.year,
              month: record.month,
              daysRecorded: Array.isArray(record.cells) ? record.cells.length : 0,
            });
          }
          return textResult(Array.from(crosses, ([crossId, periods]) => ({ crossId, periods })));
        },
      );

      server.registerTool(
        "get_green_cross",
        {
          description: "Hämta GreenCross-status för ett visst kors, år och månad. Månad anges 0–11 (januari–december). Returnerar dag-för-dag-status och antal gröna, gula och röda dagar. Verktyget är endast läsande.",
          inputSchema: z.object({
            crossId: z.string().trim().min(1).max(200),
            year: z.number().int().min(2000).max(2100),
            month: z.number().int().min(0).max(11),
          }),
        },
        async ({ crossId, year, month }) => {
          const record = await findOne(greenCrossDB, { crossId, year, month });
          const daysInMonth = new Date(year, month + 1, 0).getDate();
          const sourceCells = Array.isArray(record?.cells) ? record.cells : [];
          const cells = Array.from({ length: daysInMonth }, (_, index) => {
            const status = sourceCells[index] || "default";
            return { day: index + 1, status };
          });
          const counts = {
            green: cells.filter((cell) => cell.status === "green").length,
            yellow: cells.filter((cell) => cell.status === "yellow").length,
            red: cells.filter((cell) => cell.status === "red").length,
            unmarked: cells.filter((cell) => !["green", "yellow", "red"].includes(cell.status)).length,
          };
          return textResult({
            crossId,
            year,
            month,
            monthName: new Intl.DateTimeFormat("sv-SE", { month: "long" }).format(new Date(year, month, 1)),
            counts,
            cells,
            hasSavedRecord: Boolean(record),
          });
        },
      );

      server.registerTool(
        "list_resources",
        {
          description: "Lista synliga resurser/maskiner från Pulstavlans inställningar med aktuell status och operatör.",
          inputSchema: z.object({}),
        },
        async () => {
          const [machineSetting, presenceRows] = await Promise.all([
            findOne(settingsDB, { key: "machines" }),
            findMany(presenceDB, {}),
          ]);
          const presenceByName = new Map(presenceRows.map((entry) => [entry.username, entry]));
          const machines = Array.isArray(machineSetting?.value?.list) ? machineSetting.value.list : [];
          return textResult(machines
            .filter((machine) => machine.visible !== false)
            .map((machine) => {
              const state = presenceByName.get(machine.name);
              return {
                name: machine.name,
                number: machine.number || "",
                group: machine.group || "",
                status: state?.status || "green",
                operator: state?.operator || "",
              };
            }));
        },
      );

      server.registerTool(
        "list_presence",
        {
          description: "Lista användarnas närvaro (närvarande/frånvarande) och inloggningsstatus. Lösenord och andra autentiseringsuppgifter returneras aldrig.",
          inputSchema: z.object({}),
        },
        async () => {
          const [users, presenceRows] = await Promise.all([
            findMany(usersDB, {}, { password: 0 }),
            findMany(presenceDB, {}),
          ]);
          const presenceByName = new Map(presenceRows.map((entry) => [entry.username, entry]));
          return textResult(users.map((entry) => {
            const state = presenceByName.get(entry.username);
            return {
              username: entry.username,
              name: entry.name || "",
              role: entry.role || "",
              present: Boolean(state?.present),
              online: Boolean(state?.online),
            };
          }));
        },
      );

      server.registerTool(
        "list_customer_orders",
        {
          description: "Lista kundorder som visas i Pulstavlans ordervy, sorterade efter leveransdatum stigande.",
          inputSchema: z.object({}),
        },
        async () => {
          const orders = await findManySorted(
            ordersDB,
            { Leveransdatum: { $ne: null } },
            { Leveransdatum: 1 },
          );
          return textResult(orders);
        },
      );

      server.registerTool(
        "list_production_orders",
        {
          description: "Lista tillverkningsorder som visas i Pulstavlans produktionsvy, sorterade efter leveransdatum stigande. Innehåller bland annat planerad tid per resurs.",
          inputSchema: z.object({}),
        },
        async () => {
          const orders = await findManySorted(
            productionOrdersDB,
            { Leveransdatum: { $ne: null } },
            { Leveransdatum: 1 },
          );
          return textResult(orders);
        },
      );


      server.registerTool(
        "list_documents",
        {
          description: "Lista dokument som finns i Pulstavlans dokumentbibliotek. Returnerar namn och filtyp, inte filinnehållet.",
          inputSchema: z.object({}),
        },
        async () => {
          const entries = await fs.readdir(docsDir, { withFileTypes: true });
          const allowed = new Set(["pdf", "doc", "docx", "xls", "xlsx", "png", "jpg", "jpeg", "md"]);
          const documents = entries
            .filter((entry) => entry.isFile() && !entry.name.startsWith("revision-"))
            .map((entry) => {
              const extension = path.extname(entry.name).slice(1).toLowerCase();
              return allowed.has(extension) ? { name: entry.name, fileType: extension } : null;
            })
            .filter(Boolean)
            .sort((a, b) => a.name.localeCompare(b.name, "sv"));
          return textResult(documents);
        },
      );

      server.registerTool(
        "list_measuring_protocols",
        {
          description: "Lista mätprotokoll som den inloggade användaren har rätt att se. Administratörer kan se samtliga protokoll; övriga ser endast sina egna enligt Pulstavlans regler.",
          inputSchema: z.object({}),
        },
        async () => {
          const docs = await findMany(matprotokollDB, {}, { measurements: 0 });
          return textResult(docs.filter((doc) => isProtocolVisibleTo(doc, user)).map(protocolSummary));
        },
      );

      server.registerTool(
        "list_activities",
        {
          description: "Lista aktiviteter i Pulstavlan, sorterade med fästa aktiviteter först och därefter nyaste först.",
          inputSchema: z.object({}),
        },
        async () => {
          const activities = await new Promise((resolve, reject) => {
            activitiesDB.find({})
              .sort({ sticky: -1, createdAt: -1 })
              .exec((err, docs) => {
                if (err) reject(err);
                else resolve(docs || []);
              });
          });
          return textResult(activities);
        },
      );

      server.registerTool(
        "get_activities",
        {
          description: "Hämta en enskild aktivitet från Pulstavlan via aktivitetens ID.",
          inputSchema: z.object({
            activityId: z.string().trim().min(1).max(200),
          }),
        },
        async ({ activityId }) => {
          const activity = await findOne(activitiesDB, { _id: activityId });
          if (!activity) {
            return { content: [{ type: "text", text: "Aktiviteten hittades inte." }], isError: true };
          }
          return textResult(activity);
        },
      );

      server.registerTool(
        "create_activity",
        {
          description: "Skapa en ny aktivitet i Pulstavlan. Kräver OAuth-behörigheten pulstavla:write. Titel krävs. Fråga användaren om en beskrivning om den inte redan har angetts och skicka den i fältet description. Kategorier: Säkerhet, Problem, Underhåll, Förslag eller Övrigt. Ansvarig och fäst överst är endast tillgängliga för administratörer.",
          inputSchema: z.object({
            title: z.string().trim().min(1).max(200),
            category: z.enum(["Säkerhet", "Problem", "Underhåll", "Förslag", "Övrigt"]).optional(),
            deadline: z.string().trim().max(10).optional(),
            description: z.string().max(5000).optional(),
            responsible: z.string().trim().max(200).optional(),
            sticky: z.boolean().optional(),
          }),
        },
        async ({ title, category, deadline, description, responsible, sticky }) => {
          if (!scopes.includes("pulstavla:write")) {
            return {
              content: [{ type: "text", text: "Åtkomst nekad: anslutningen saknar behörigheten pulstavla:write. Återanslut MCP och godkänn skrivbehörigheten." }],
              isError: true,
            };
          }
          if (!["user", "admin", "suAdmin"].includes(user.role)) {
            return { content: [{ type: "text", text: "Användaren saknar behörighet att skapa aktiviteter." }], isError: true };
          }
          const isAdmin = ["admin", "suAdmin"].includes(user.role);
          if (!isAdmin && (responsible?.trim() || sticky === true)) {
            return { content: [{ type: "text", text: "Endast administratörer får ange ansvarig eller fästa en aktivitet överst." }], isError: true };
          }
          if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) {
            return { content: [{ type: "text", text: "Deadline måste anges i formatet ÅÅÅÅ-MM-DD." }], isError: true };
          }

          const activity = {
            title: `${title.trim()} [AI]`,
            category: category || "Övrigt",
            deadline: deadline || "",
            responsible: isAdmin ? (responsible || "") : "",
            description: description || "",
            image: null,
            sticky: isAdmin ? Boolean(sticky) : false,
            done: false,
            createdAt: Date.now(),
            createdBy: user.name || user.username || "",
          };

          const created = await new Promise((resolve, reject) => {
            activitiesDB.insert(activity, (err, doc) => err ? reject(err) : resolve(doc));
          });
          io?.emit("activitiesUpdated");
          await logMcpChange("Skapade aktivitet via MCP", "activities", "Aktivitet", created._id, created.title, [
            `Kategori: ${created.category}`,
            `Ansvarig: ${created.responsible || "Ej angiven"}`,
          ]);
          return textResult({ success: true, activity: created });
        },
      );

      server.registerTool(
        "edit_activity",
        {
          description: "Redigera en befintlig aktivitet i Pulstavlan. Kräver OAuth-behörigheten pulstavla:write. Hämta gärna aktiviteten med get_activities först och använd dess ID. Skicka endast de fält som ska ändras. Tillåtna fält: title, category, deadline, description, responsible, sticky och done. Ansvarig och fäst överst kan endast ändras av administratörer.",
          inputSchema: z.object({
            activityId: z.string().trim().min(1).max(200),
            title: z.string().trim().min(1).max(200).optional(),
            category: z.enum(["Säkerhet", "Problem", "Underhåll", "Förslag", "Övrigt"]).optional(),
            deadline: z.string().trim().max(10).optional(),
            description: z.string().max(5000).optional(),
            responsible: z.string().trim().max(200).optional(),
            sticky: z.boolean().optional(),
            done: z.boolean().optional(),
          }).refine((data) => Object.keys(data).some((key) => key !== "activityId"), {
            message: "Ange minst ett fält att uppdatera.",
          }),
        },
        async ({ activityId, ...changes }) => {
          if (!scopes.includes("pulstavla:write")) {
            return {
              content: [{ type: "text", text: "Åtkomst nekad: anslutningen saknar behörigheten pulstavla:write. Återanslut MCP och godkänn skrivbehörigheten." }],
              isError: true,
            };
          }
          if (!["user", "admin", "suAdmin"].includes(user.role)) {
            return { content: [{ type: "text", text: "Användaren saknar behörighet att redigera aktiviteter." }], isError: true };
          }
          const isAdmin = ["admin", "suAdmin"].includes(user.role);
          if (!isAdmin && (changes.responsible !== undefined || changes.sticky !== undefined)) {
            return { content: [{ type: "text", text: "Endast administratörer får ändra ansvarig eller fästa en aktivitet överst." }], isError: true };
          }
          if (changes.deadline && !/^\d{4}-\d{2}-\d{2}$/.test(changes.deadline)) {
            return { content: [{ type: "text", text: "Deadline måste anges i formatet ÅÅÅÅ-MM-DD." }], isError: true };
          }

          const activity = await findOne(activitiesDB, { _id: activityId });
          if (!activity) {
            return { content: [{ type: "text", text: "Aktiviteten hittades inte." }], isError: true };
          }
          if (activity.sticky && changes.done === true) {
            return { content: [{ type: "text", text: "Sticky-aktiviteter kan inte markeras som klara." }], isError: true };
          }

          const updated = {
            ...changes,
            updatedAt: Date.now(),
            updatedBy: user.name || user.username || "",
          };
          const result = await new Promise((resolve, reject) => {
            activitiesDB.update({ _id: activityId }, { $set: updated }, {}, (err, count) => {
              if (err) reject(err);
              else resolve(count);
            });
          });
          if (!result) {
            return { content: [{ type: "text", text: "Aktiviteten kunde inte uppdateras." }], isError: true };
          }
          io?.emit("activitiesUpdated");
          await logMcpChange("Uppdaterade aktivitet via MCP", "activities", "Aktivitet", activityId, activity.title, [
            `Ändrade fält: ${Object.keys(changes).join(", ")}`,
          ]);
          return textResult({ success: true, activityId, updatedFields: Object.keys(changes), activity: { ...activity, ...updated } });
        },
      );

      server.registerTool(
        "list_information_widgets",
        {
          description: "Lista innehållet i Pulstavlans Information-widgetar, inklusive rubriker och sektioner.",
          inputSchema: z.object({}),
        },
        async () => {
          const widgets = await findMany(structuredWidgetsDB, {});
          return textResult(widgets);
        },
      );

      server.registerTool(
        "get_information_widget",
        {
          description: "Hämta en Information-widget med allt innehåll via dess widgetId.",
          inputSchema: z.object({
            widgetId: z.string().trim().min(1).max(200),
          }),
        },
        async ({ widgetId }) => {
          const widget = await findOne(structuredWidgetsDB, { widgetId });
          if (!widget) {
            return { content: [{ type: "text", text: "Information-widgeten hittades inte." }], isError: true };
          }
          return textResult(widget);
        },
      );

      server.registerTool(
        "list_checklists",
        {
          description: "Hämta checklistornas mallar och maskinlista från Pulstavlans inställningar. Innehåller kontrolltyper och uppgifter per maskin-/maskingrupp.",
          inputSchema: z.object({}),
        },
        async () => {
          const settings = await findMany(settingsDB, {});
          const values = Object.fromEntries(settings.map((setting) => [setting.key, setting.value]));
          return textResult({
            machines: values.machines || {},
            checklists: values.checklists || {},
          });
        },
      );

      server.registerTool(
        "list_checklist_records",
        {
          description: "Lista sparade checklistor med utförda kontroller och kommentarer. Filtrering kan göras på maskin och/eller vecka.",
          inputSchema: z.object({
            machine: z.string().trim().min(1).max(200).optional(),
            week: z.string().trim().min(1).max(40).optional(),
          }),
        },
        async ({ machine, week }) => {
          const query = {};
          if (machine) query.machine = machine;
          if (week) query.week = week;
          const records = await new Promise((resolve, reject) => {
            checklistDB.find(query).sort({ updatedAt: -1 }).exec((err, docs) => {
              if (err) reject(err);
              else resolve(docs || []);
            });
          });
          return textResult(records);
        },
      );

      server.registerTool(
        "get_checklist",
        {
          description: "Hämta en sparad checklista för en viss maskin och vecka, inklusive avklarade uppgifter och kommentar.",
          inputSchema: z.object({
            machine: z.string().trim().min(1).max(200),
            week: z.string().trim().min(1).max(40),
          }),
        },
        async ({ machine, week }) => {
          const checklist = await findOne(checklistDB, { machine, week });
          return textResult(checklist || { machine, week, items: {}, comment: "" });
        },
      );

      server.registerTool(
        "list_measuring_tools",
        {
          description: "Lista mätverktyg i Pulstavlan med aktuell status och kontrollinformation. Historik över lån och kontroller inkluderas inte.",
          inputSchema: z.object({}),
        },
        async () => {
          const tools = await new Promise((resolve, reject) => {
            measuringToolsDB.find({}).sort({ toolNumber: 1 }).exec((err, docs) => {
              if (err) reject(err);
              else resolve(docs || []);
            });
          });
          return textResult(tools.map((tool) => {
            const {
              loanHistory,
              controlHistory,
              ...safeTool
            } = tool;
            const overdue = Boolean(isMeasuringToolControlOverdue?.(tool));
            return {
              ...safeTool,
              controlBlocked: Boolean(tool.controlBlocked || overdue),
              controlBlockReason: overdue ? "Förfallen kontroll" : (tool.controlBlocked ? "Underkänd kontroll" : ""),
            };
          }));
        },
      );

      server.registerTool(
        "get_measuring_protocol",
        {
          description: "Hämta ett mätprotokoll inklusive mätpunkter. Samma ägar- och rollkontroll som i Pulstavlans vanliga gränssnitt används.",
          inputSchema: z.object({
            matprotokollId: z.string().trim().min(1).max(200),
          }),
        },
        async ({ matprotokollId }) => {
          const doc = await findOne(matprotokollDB, { matprotokollId });
          if (!doc || !isProtocolVisibleTo(doc, user)) {
            return { content: [{ type: "text", text: "Mätprotokollet saknas eller användaren saknar behörighet." }], isError: true };
          }
          return textResult({
            matprotokollId: doc.matprotokollId,
            form: doc.form || {},
            measurements: Array.isArray(doc.measurements) ? doc.measurements : [],
            createdAt: doc.createdAt || null,
            updatedAt: doc.updatedAt || null,
            updatedBy: doc.updatedBy || "",
            pdfSaved: Boolean(doc.pdfSaved),
            qualityRecordId: doc.qualityRecordId || null,
          });
        },
      );


      const writeDenied = () => ({
        content: [{ type: "text", text: "Åtkomst nekad: anslutningen saknar pulstavla:write eller användarkontot saknar redigeringsbehörighet." }],
        isError: true,
      });

      server.registerTool(
        "save_measuring_protocol",
        {
          description: "Skapa eller uppdatera ett mätprotokoll. Kräver pulstavla:write och redigeringsbehörighet. Ange matprotokollId, hela form-objektet och measurements som en array. Hämta befintligt protokoll först. Endast egna protokoll får ändras av vanliga användare; administratörer får ändra alla. Arkivstatus och kvalitetsregistermetadata kan inte ändras via MCP.",
          inputSchema: z.object({
            matprotokollId: z.string().trim().min(1).max(200),
            form: z.record(z.string(), z.unknown()),
            measurements: z.array(z.unknown()).max(2000),
          }),
        },
        async ({ matprotokollId, form, measurements }) => {
          if (!canWrite || !canEdit) return writeDenied();
          const existing = await findOne(matprotokollDB, { matprotokollId });
          if (existing && !isProtocolVisibleTo(existing, user)) {
            return { content: [{ type: "text", text: "Mätprotokollet saknas eller användaren saknar behörighet." }], isError: true };
          }
          const now = Date.now();
          const actor = user.name || user.username || "";
          const doc = {
            matprotokollId,
            form,
            measurements,
            updatedBy: actor,
            updatedById: user.id,
            createdById: existing?.createdById || user.id,
            updatedAt: now,
            createdAt: existing?.createdAt || now,
            pdfSaved: Boolean(existing?.pdfSaved),
            ...(existing?.qualityRecordId ? { qualityRecordId: existing.qualityRecordId } : {}),
            ...(existing?.qualityRecordCreatedAt ? { qualityRecordCreatedAt: existing.qualityRecordCreatedAt } : {}),
          };
          await new Promise((resolve, reject) => matprotokollDB.update(
            { matprotokollId }, { $set: doc }, { upsert: true },
            (err) => err ? reject(err) : resolve()
          ));
          await logMcpChange(existing ? "Uppdaterade mätprotokoll via MCP" : "Skapade mätprotokoll via MCP",
            "matprotokoll", "Mätprotokoll", matprotokollId, matprotokollId,
            [`Ordernummer: ${form.ordernr || form.orderNumber || ""}`, `Antal mätvärden: ${measurements.length}`]);
          return textResult({ success: true, matprotokollId, created: !existing, updatedAt: now });
        },
      );

      server.registerTool(
        "save_checklist_record",
        {
          description: "Skapa eller uppdatera en sparad checklista för en maskin och vecka, inklusive utförda uppgifter och kommentar. Kräver pulstavla:write och redigeringsbehörighet. Ändrar endast den sparade checklistposten, aldrig mallar eller maskinlistan.",
          inputSchema: z.object({
            machine: z.string().trim().min(1).max(200),
            week: z.string().trim().min(1).max(40),
            items: z.record(z.string(), z.unknown()).optional(),
            comment: z.string().max(5000).optional(),
            machineNumber: z.string().max(100).optional(),
          }).refine((data) => data.items !== undefined || data.comment !== undefined, {
            message: "Ange items och/eller comment att spara.",
          }),
        },
        async ({ machine, week, items, comment, machineNumber }) => {
          if (!canWrite || !canEdit) return writeDenied();
          const existing = await findOne(checklistDB, { machine, week });
          const record = {
            machine,
            machineNumber: machineNumber ?? existing?.machineNumber ?? "",
            week,
            items: items ?? existing?.items ?? {},
            comment: comment ?? existing?.comment ?? "",
            updatedBy: user.name || user.username || "",
            updatedAt: Date.now(),
          };
          await new Promise((resolve, reject) => checklistDB.update(
            { machine, week }, { $set: record }, { upsert: true },
            (err) => err ? reject(err) : resolve()
          ));
          io?.emit("checklistUpdated", record);
          await logMcpChange(existing ? "Uppdaterade checklista via MCP" : "Skapade checklista via MCP",
            "checklist", "Checklista", null, machine,
            [`Vecka: ${week}`, `Maskin: ${machine}`]);
          return textResult({ success: true, checklist: record, created: !existing });
        },
      );

      server.registerTool(
        "checkout_measuring_tool",
        {
          description: "Låna ett tillgängligt mätverktyg. Kräver pulstavla:write och redigeringsbehörighet. Vanliga användare lånar till sig själva; administratörer kan ange borrowerId. Verktyg med spärrad/förfallen kontroll eller reservation för annan användare kan inte lånas.",
          inputSchema: z.object({
            toolId: z.string().trim().min(1).max(200),
            borrowerId: z.string().trim().min(1).max(200).optional(),
            dueDate: z.string().trim().max(40).optional(),
            note: z.string().trim().max(1000).optional(),
          }),
        },
        async ({ toolId, borrowerId, dueDate, note }) => {
          if (!canWrite || !canEdit) return writeDenied();
          const isAdmin = ["admin", "suAdmin"].includes(user.role);
          if (borrowerId && !isAdmin) return { content: [{ type: "text", text: "Endast administratörer får låna ut till en annan användare." }], isError: true };
          const borrower = await findOne(usersDB, { _id: isAdmin && borrowerId ? borrowerId : user.id });
          if (!borrower || borrower.role === "view") return { content: [{ type: "text", text: "Låntagaren hittades inte eller saknar lånebehörighet." }], isError: true };
          const tool = await findOne(measuringToolsDB, { _id: toolId });
          if (!tool) return { content: [{ type: "text", text: "Mätverktyget hittades inte." }], isError: true };
          const overdue = Boolean(isMeasuringToolControlOverdue?.(tool));
          if (tool.controlBlocked || overdue) return { content: [{ type: "text", text: overdue ? "Verktyget är spärrat eftersom kontrollen har förfallit." : "Verktyget är spärrat efter underkänd kontroll." }], isError: true };
          if (tool.status !== "Disponibel" || tool.activeLoan) return { content: [{ type: "text", text: "Verktyget är inte tillgängligt." }], isError: true };
          if (tool.reservation && tool.reservation.userId !== borrower._id) return { content: [{ type: "text", text: `Verktyget är reserverat för ${tool.reservation.userName}.` }], isError: true };
          const now = Date.now();
          const loan = {
            borrowerId: borrower._id,
            borrowerName: borrower.name || borrower.username,
            borrowerUsername: borrower.username,
            checkedOutAt: now,
            dueDate: dueDate || "",
            checkedOutBy: user.id,
            checkedOutByName: user.name || user.username,
            note: note || "",
          };
          const count = await new Promise((resolve, reject) => measuringToolsDB.update({
            _id: tool._id, status: "Disponibel", activeLoan: null, controlBlocked: { $ne: true },
          }, {
            $set: { status: "Utlånad", activeLoan: loan, updatedAt: now },
            $push: { loanHistory: { ...loan, action: "checkout" } },
          }, {}, (err, updated) => err ? reject(err) : resolve(updated)));
          if (!count) return { content: [{ type: "text", text: "Verktyget hann ändras eller lånas ut av någon annan." }], isError: true };
          io?.emit("measuringToolsUpdated");
          await logMcpChange("Lånade mätverktyg via MCP", "measuring-tools", "Mätverktyg", tool._id, tool.toolNumber || tool.description, [`Låntagare: ${loan.borrowerName}`]);
          return textResult({ success: true, toolId, toolNumber: tool.toolNumber, loan });
        },
      );

      server.registerTool(
        "return_measuring_tool",
        {
          description: "Registrera återlämning av ett mätverktyg. Kräver pulstavla:write och redigeringsbehörighet. Endast låntagaren eller administratör får återlämna verktyget.",
          inputSchema: z.object({
            toolId: z.string().trim().min(1).max(200),
            note: z.string().trim().max(1000).optional(),
          }),
        },
        async ({ toolId, note }) => {
          if (!canWrite || !canEdit) return writeDenied();
          const tool = await findOne(measuringToolsDB, { _id: toolId });
          if (!tool?.activeLoan) return { content: [{ type: "text", text: "Ingen aktiv utlåning hittades." }], isError: true };
          const isAdmin = ["admin", "suAdmin"].includes(user.role);
          if (!isAdmin && tool.activeLoan.borrowerId !== user.id) {
            return { content: [{ type: "text", text: "Endast låntagaren eller administratör kan registrera återlämning." }], isError: true };
          }
          const now = Date.now();
          const returnEntry = {
            ...tool.activeLoan, action: "return", returnedAt: now,
            returnedBy: user.id, returnedByName: user.name || user.username,
            returnNote: note || "",
          };
          const count = await new Promise((resolve, reject) => measuringToolsDB.update({
            _id: tool._id, "activeLoan.borrowerId": tool.activeLoan.borrowerId,
          }, {
            $set: { status: "Disponibel", activeLoan: null, updatedAt: now },
            $push: { loanHistory: returnEntry },
          }, {}, (err, updated) => err ? reject(err) : resolve(updated)));
          if (!count) return { content: [{ type: "text", text: "Utlåningen har redan ändrats." }], isError: true };
          io?.emit("measuringToolsUpdated");
          await logMcpChange("Återlämnade mätverktyg via MCP", "measuring-tools", "Mätverktyg", tool._id, tool.toolNumber || tool.description, [`Återlämnare: ${tool.activeLoan.borrowerName || tool.activeLoan.borrowerUsername}`]);
          return textResult({ success: true, toolId, toolNumber: tool.toolNumber, returnedAt: now });
        },
      );

      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP request failed:", error);
      if (!res.headersSent) res.status(500).json({ error: "MCP-förfrågan kunde inte behandlas." });
    }
  });
}
