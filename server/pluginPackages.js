import fs from "node:fs";
import path from "node:path";
import { unzipSync, strFromU8 } from "fflate";

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const MAX_FILES = 300;
const MAX_UNCOMPRESSED_BYTES = 30 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;

function safeArchivePath(name) {
  if (typeof name !== "string" || !name || name.includes("\\") || name.startsWith("/")) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  const normalized = name.endsWith("/") ? name.slice(0, -1) : name;
  const parts = normalized.split("/");
  return parts.every((part) => part && part !== "." && part !== "..");
}

export function inspectPluginArchive(buffer) {
  let totalBytes = 0;
  let fileCount = 0;
  const files = unzipSync(new Uint8Array(buffer), {
    filter(file) {
      fileCount += 1;
      totalBytes += Number(file.originalSize) || 0;
      if (fileCount > MAX_FILES) throw new Error("Pluginet innehåller för många filer.");
      if (totalBytes > MAX_UNCOMPRESSED_BYTES) throw new Error("Pluginet är för stort när det packas upp.");
      if (!safeArchivePath(file.name)) throw new Error("ZIP-filen innehåller en ogiltig sökväg.");
      return true;
    },
  });

  const manifestBytes = files["manifest.json"];
  if (!manifestBytes || manifestBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error("Pluginet måste innehålla manifest.json (max 64 KB) i ZIP-filens rot.");
  }

  let manifest;
  try {
    manifest = JSON.parse(strFromU8(manifestBytes));
  } catch {
    throw new Error("manifest.json innehåller ogiltig JSON.");
  }

  const id = String(manifest.id || "").trim().toLowerCase();
  const name = String(manifest.name || "").trim();
  const version = String(manifest.version || "").trim();
  const entry = String(manifest.entry || "index.html").trim();

  if (!ID_PATTERN.test(id)) throw new Error("Pluginets id får endast innehålla a-z, 0-9, punkt, bindestreck och understreck.");
  if (!name || name.length > 80) throw new Error("Pluginets namn saknas eller är för långt.");
  if (!/^\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error("Pluginets version måste följa SemVer, exempelvis 1.0.0.");
  if (!safeArchivePath(entry) || !entry.endsWith(".html") || !files[entry]) {
    throw new Error("Pluginets entry måste peka på en HTML-fil i ZIP-paketet.");
  }

  const archiveNames = Object.keys(files);
  const hasServerCode = manifest.serverCode === true || archiveNames.some((file) =>
    /(^|\/)(server|backend)(\/|$)|(^|\/)server\\.(?:js|mjs|cjs)$/i.test(file)
  );

  return {
    id,
    name,
    version,
    description: String(manifest.description || "").trim().slice(0, 500),
    entry,
    permissions: Array.isArray(manifest.permissions)
      ? manifest.permissions.filter((value) => typeof value === "string").slice(0, 20)
      : [],
    hasServerCode,
    files,
  };
}

export async function installPluginArchive(buffer, pluginRoot) {
  const inspected = inspectPluginArchive(buffer);
  const target = path.join(pluginRoot, inspected.id);
  const staging = path.join(pluginRoot, `.install-${inspected.id}-${Date.now()}`);

  await fs.promises.mkdir(pluginRoot, { recursive: true });
  await fs.promises.mkdir(staging, { recursive: false });

  try {
    for (const [relativePath, data] of Object.entries(inspected.files)) {
      if (/^(server|backend)(\/|$)|(^|\/)server\\.(?:js|mjs|cjs)$/i.test(relativePath)) continue;
      const destination = path.resolve(staging, relativePath);
      if (!destination.startsWith(staging + path.sep)) {
        throw new Error("Pluginet innehåller en otillåten filsökväg.");
      }
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      await fs.promises.writeFile(destination, data, { flag: "wx" });
    }

    const record = {
      id: inspected.id,
      name: inspected.name,
      version: inspected.version,
      description: inspected.description,
      entry: inspected.entry,
      permissions: inspected.permissions,
      hasServerCode: inspected.hasServerCode,
      serverCodeApproved: false,
      enabled: !inspected.hasServerCode,
      installedAt: new Date().toISOString(),
    };
    await fs.promises.writeFile(path.join(staging, "installed-plugin.json"), JSON.stringify(record, null, 2), { flag: "wx" });

    // An existing installation is never overwritten implicitly.
    if (fs.existsSync(target)) throw new Error("Ett plugin med samma id är redan installerat. Avinstallera det först.");
    await fs.promises.rename(staging, target);
    return record;
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
