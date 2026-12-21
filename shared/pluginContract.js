export const PLUGIN_API_VERSION = 1;

// Behörigheter som kan deklareras av externa plugins. Godkända behörigheter exponeras som begränsade API-capabilities.
export const PLUGIN_PERMISSION_CATALOG = Object.freeze({
  "profile.read": { label: "Läsa grundläggande profiluppgifter", description: "Framtida åtkomst till begränsade profiluppgifter.", risk: "low" },
  "activities.read": { label: "Läsa aktiviteter", description: "Läsa aktiviteternas grundfält och kommentarer enligt Pulstavlans befintliga åtkomstnivå.", risk: "low" },
  "activities.write": { label: "Skapa och ändra aktiviteter", description: "Skapa och uppdatera begränsade aktivitetsfält; kommentarer och bilagor hanteras separat.", risk: "high" },
  "orders.read": { label: "Läsa orderinformation", description: "Läsa importerade kundorderfält utan interna importdetaljer.", risk: "low" },
  "documents.read": { label: "Läsa dokument", description: "Läsa dokumentmetadata och revisionshistorik samt ladda ner publicerade filer enligt användarens åtkomstnivå.", risk: "medium" },
  "documents.write": { label: "Hantera dokument", description: "Registrera befintliga filer, ladda upp nya styrda dokument och skapa nya revisioner; kräver administratörsroll.", risk: "high" },
  "measuring-tools.read": { label: "Läsa mätverktyg", description: "Läsa mätverktygsregistret utan fullständig utlånings-, reservations- eller kontrollhistorik.", risk: "low" },
  "measuring-tools.write": { label: "Hantera mätverktyg", description: "Skapa och ändra grunduppgifter; utlåning, reservationer och kontrollhistorik ändras inte.", risk: "high" },
  "nonconformities.read": { label: "Läsa avvikelser", description: "Läsa avvikelseregistret och begränsad händelsehistorik.", risk: "medium" },
  "nonconformities.write": { label: "Registrera och hantera avvikelser", description: "Registrera avvikelser, dokumentera orsaker och åtgärder samt skicka åtgärder för godkännande.", risk: "high" },
});

export const BUILTIN_PLUGINS = Object.freeze([
  { id: "measuring-tools", name: "Mätverktyg", version: "Inbyggd", description: "Register, utlåning och kontroll av mätverktyg.", tab: "measuringTools", publicLoanMenuEnabled: true, publicLoanPageEnabled: true, apiVersion: PLUGIN_API_VERSION, permissions: [] },
  { id: "measurement-protocol", name: "Mätprotokoll", version: "Inbyggd", description: "Skapa och hantera mätprotokoll.", tab: "matprotokoll", apiVersion: PLUGIN_API_VERSION, permissions: [] },
  { id: "checklist", name: "Checklista", version: "Inbyggd", description: "Checklistor för resurser och maskiner.", tab: "checklist", apiVersion: PLUGIN_API_VERSION, permissions: [] },
]);

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;

function isSafeRelativePath(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/") || /^[a-zA-Z]:/.test(value)) return false;
  return value.split("/").every((part) => part && part !== "." && part !== "..");
}

export function normalizePluginManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("manifest.json måste innehålla ett JSON-objekt.");
  const apiVersion = manifest.apiVersion === undefined ? PLUGIN_API_VERSION : Number(manifest.apiVersion);
  if (!Number.isInteger(apiVersion) || apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(`Pluginets API-version stöds inte. Pulstavlan stöder version ${PLUGIN_API_VERSION}.`);
  }
  const id = String(manifest.id || "").trim().toLowerCase();
  const name = String(manifest.name || "").trim();
  const version = String(manifest.version || "").trim();
  const entry = String(manifest.entry || "index.html").trim();
  if (!PLUGIN_ID_PATTERN.test(id)) throw new Error("Pluginets id får endast innehålla a-z, 0-9, punkt, bindestreck och understreck.");
  if (!name || name.length > 80) throw new Error("Pluginets namn saknas eller är för långt.");
  if (!SEMVER_PATTERN.test(version)) throw new Error("Pluginets version måste följa SemVer, exempelvis 1.0.0.");
  if (!isSafeRelativePath(entry) || !entry.endsWith(".html")) throw new Error("Pluginets entry måste vara en säker relativ sökväg till en HTML-fil.");
  const permissions = manifest.permissions === undefined ? [] : manifest.permissions;
  if (!Array.isArray(permissions) || permissions.length > 20 || permissions.some((permission) => typeof permission !== "string" || !Object.hasOwn(PLUGIN_PERMISSION_CATALOG, permission))) {
    throw new Error("Pluginet begär en okänd behörighet. Kontrollera behörighetsnamnen i dokumentationen.");
  }
  const widgets = manifest.widgets === undefined ? [] : manifest.widgets;
  if (!Array.isArray(widgets) || widgets.length > 20) throw new Error("Pluginet får deklarera högst 20 dashboardwidgets.");
  const normalizedWidgets = widgets.map((widget) => {
    if (!widget || typeof widget !== "object" || Array.isArray(widget)) throw new Error("En widgetdeklaration är ogiltig.");
    const widgetId = String(widget.id || "").trim().toLowerCase();
    const label = String(widget.label || "").trim();
    const group = String(widget.group || name).trim();
    const description = String(widget.description || "").trim();
    const icon = String(widget.icon || "🧩").trim();
    const widgetPermissions = widget.permissions === undefined ? [] : widget.permissions;
    if (!Array.isArray(widgetPermissions) || widgetPermissions.length > 8 ||
        widgetPermissions.some((permission) => typeof permission !== "string" || !Object.hasOwn(PLUGIN_PERMISSION_CATALOG, permission) || !permissions.includes(permission))) {
      throw new Error("En widget begär en okänd API-behörighet.");
    }
    const width = Number(widget.size?.w ?? 3);
    const height = Number(widget.size?.h ?? 2);
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(widgetId) || !label || label.length > 80 ||
        !group || group.length > 60 || description.length > 200 || icon.length > 8 ||
        !Number.isInteger(width) || width < 1 || width > 12 ||
        !Number.isInteger(height) || height < 1 || height > 12) {
      throw new Error("En widget har ogiltigt id, namn, grupp, ikon eller storlek.");
    }
    return { id: widgetId, label, group, description, icon, permissions: [...new Set(widgetPermissions)], size: { w: width, h: height } };
  });
  if (new Set(normalizedWidgets.map((widget) => widget.id)).size !== normalizedWidgets.length) {
    throw new Error("Widget-id måste vara unika inom pluginet.");
  }
  return {
    apiVersion, id, name, version,
    description: String(manifest.description || "").trim().slice(0, 500),
    entry,
    permissions: [...new Set(permissions.map((permission) => permission.trim()))],
    widgets: normalizedWidgets,
    serverCode: manifest.serverCode === true,
  };
}

export function withBuiltinPluginDefaults(plugins = []) {
  const merged = [...plugins];
  for (const builtin of BUILTIN_PLUGINS) {
    if (!merged.some((plugin) => plugin.id === builtin.id)) {
      merged.push({ ...builtin, source: "builtin", enabled: true, hasServerCode: false, serverCodeApproved: false });
    }
  }
  return merged;
}

export function toPublicPluginRecord(plugin, options = {}) {
  const approvedPermissions = new Set(
    (Array.isArray(plugin.approvedPermissions) ? plugin.approvedPermissions : [])
      .filter((value) => Array.isArray(plugin.permissions) && plugin.permissions.includes(value) && Object.hasOwn(PLUGIN_PERMISSION_CATALOG, value))
  );
  const capabilities = ["api.ping", ...[...approvedPermissions].map((value) => `api.${value}`)];
  const widgets = (Array.isArray(plugin.widgets) ? plugin.widgets : [])
    .filter((widget) => widget && typeof widget.id === "string" && typeof widget.label === "string")
    .filter((widget) => (Array.isArray(widget.permissions) ? widget.permissions : []).every((permission) => approvedPermissions.has(permission)))
    .slice(0, 20);
  return {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    apiVersion: Number.isInteger(plugin.apiVersion) ? plugin.apiVersion : PLUGIN_API_VERSION,
    description: plugin.description || "",
    entry: plugin.entry || "index.html",
    widgets,
    permissions: Array.isArray(plugin.permissions) ? plugin.permissions.filter((value) => typeof value === "string" && Object.hasOwn(PLUGIN_PERMISSION_CATALOG, value)) : [],
    // Endast uttryckligen begärda OCH godkända behörigheter blir publika capabilities.
    capabilities,
    ...(options.includeAdminDetails ? {
      approvedPermissions: [...approvedPermissions],
    } : {}),
    enabled: plugin.enabled === true,
    hasServerCode: plugin.hasServerCode === true,
    serverCodeApproved: plugin.serverCodeApproved === true,
    source: plugin.source || "zip",
    tab: plugin.tab || null,
    publicLoanMenuEnabled: plugin.publicLoanMenuEnabled !== false,
    publicLoanPageEnabled: plugin.publicLoanPageEnabled !== false,
    installedAt: plugin.installedAt,
  };
}

export function isPluginEnabled(plugins, id) {
  return Array.isArray(plugins) && plugins.some((plugin) => plugin.id === id && plugin.enabled === true);
}
