const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const VERSION = "2.14.2";
const URL = \`https://github.com/winsw/winsw/releases/download/v\${VERSION}/WinSW-x64.exe\`;
const SHA256 = "77bc980a0ad882ada588d7682ad4281fcdf4a540e6dd599e35d3a28d1f622448";
const OUTPUT = path.join(__dirname, "PulstavlaService.exe");

async function main() {
  if (fs.existsSync(OUTPUT)) {
    const existing = crypto.createHash("sha256").update(fs.readFileSync(OUTPUT)).digest("hex");
    if (existing === SHA256) {
      process.stdout.write("Verifierad WinSW " + VERSION + " finns redan.\n");
      return;
    }
    fs.unlinkSync(OUTPUT);
  }

  process.stdout.write("Hämtar WinSW " + VERSION + "...\n");
  const response = await fetch(URL, { redirect: "follow" });
  if (!response.ok) throw new Error("WinSW kunde inte hämtas. HTTP " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actual !== SHA256) throw new Error("WinSW SHA-256 stämmer inte. Filen sparas inte.");
  const temporary = OUTPUT + ".download";
  fs.writeFileSync(temporary, bytes, { flag: "w" });
  fs.renameSync(temporary, OUTPUT);
  process.stdout.write("WinSW hämtad och SHA-256 verifierad: " + OUTPUT + "\n");
}

main().catch((error) => {
  process.stderr.write(error.stack || error.message);
  process.exit(1);
});
