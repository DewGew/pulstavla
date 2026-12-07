import net from "node:net";
import tls from "node:tls";

class SmtpSession {
  constructor(socket) {
    this.socket = socket;
    this.buffer = "";
    this.responses = [];
    this.waiters = [];
    socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() || "";
      for (const line of lines) {
        if (/^\d{3} /.test(line)) {
          const response = this.currentResponse || [];
          response.push(line);
          this.currentResponse = null;
          const waiter = this.waiters.shift();
          if (waiter) waiter.resolve(response.join("\n"));
          else this.responses.push(response.join("\n"));
        } else if (/^\d{3}-/.test(line)) {
          this.currentResponse = [...(this.currentResponse || []), line];
        } else if (this.currentResponse) {
          this.currentResponse.push(line);
        }
      }
    });
    socket.on("error", (error) => {
      while (this.waiters.length) this.waiters.shift().reject(error);
    });
    socket.on("close", () => {
      const error = new Error("SMTP-anslutningen stängdes.");
      while (this.waiters.length) this.waiters.shift().reject(error);
    });
  }

  read() {
    if (this.responses.length) return Promise.resolve(this.responses.shift());
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async command(command, expectedCode) {
    this.socket.write(command + "\r\n");
    const response = await this.read();
    if (!response.startsWith(String(expectedCode))) {
      throw new Error(`SMTP-fel (${expectedCode} förväntades): ${response}`);
    }
    return response;
  }
}

function smtpConfig() {
  const host = process.env.SMTP_HOST?.trim();
  const from = process.env.SMTP_FROM?.trim() || process.env.SMTP_USER?.trim();
  if (!host || !from) return null;
  const secure = process.env.SMTP_SECURE !== "false";
  const port = Number(process.env.SMTP_PORT || (secure ? 465 : 587));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SMTP_PORT är ogiltig.");
  }
  return {
    host,
    from,
    port,
    secure,
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
  };
}

function encodeHeader(value) {
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

export async function sendNotificationEmail({ to, title, message, senderName }) {
  const config = smtpConfig();
  if (!config) return { sent: false, reason: "smtp_not_configured" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to || ""))) {
    return { sent: false, reason: "invalid_recipient" };
  }

  let socket;
  let session;
  try {
    socket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host })
      : net.connect({ host: config.host, port: config.port });
    // Listen immediately: the SMTP 220 greeting can arrive before connect resolves.
    session = new SmtpSession(socket);
    socket.setTimeout(20000, () => socket.destroy(new Error("SMTP-timeout.")));
    await new Promise((resolve, reject) => {
      socket.once(config.secure ? "secureConnect" : "connect", resolve);
      socket.once("error", reject);
    });
    await session.read().then((response) => {
      if (!response.startsWith("220")) throw new Error(`SMTP-servern svarade: ${response}`);
    });

    const hello = await session.command("EHLO pulstavla.local", 250);
    if (!config.secure) {
      if (!hello.includes("STARTTLS")) throw new Error("SMTP-servern erbjuder inte STARTTLS.");
      await session.command("STARTTLS", 220);
      const secureSocket = tls.connect({ socket, servername: config.host });
      secureSocket.setTimeout(20000, () => secureSocket.destroy(new Error("SMTP-timeout.")));
      await new Promise((resolve, reject) => {
        secureSocket.once("secureConnect", resolve);
        secureSocket.once("error", reject);
      });
      socket = secureSocket;
      session = new SmtpSession(socket);
      await session.command("EHLO pulstavla.local", 250);
    }

    if (config.user || config.pass) {
      if (!config.user || !config.pass) throw new Error("Både SMTP_USER och SMTP_PASS måste anges.");
      await session.command("AUTH LOGIN", 334);
      await session.command(Buffer.from(config.user).toString("base64"), 334);
      await session.command(Buffer.from(config.pass).toString("base64"), 235);
    }

    await session.command(`MAIL FROM:<${config.from}>`, 250);
    await session.command(`RCPT TO:<${to}>`, 250);
    await session.command("DATA", 354);

    const publicUrl = (process.env.MCP_PUBLIC_BASE_URL || process.env.APP_PUBLIC_URL || "").replace(/\/+$/, "");
    const linkText = publicUrl ? `\n\nÖppna Pulstavlan: ${publicUrl}` : "";
    const htmlLink = publicUrl
      ? `<p><a href="${escapeHtml(publicUrl)}">Öppna Pulstavlan</a></p>`
      : "";
    const textBody = [
      "Du har fått ett nytt meddelande i Pulstavlan.",
      "",
      `Rubrik: ${title}`,
      `Från: ${senderName || "Pulstavlan"}`,
      "",
      message,
      linkText,
    ].join("\n");
    const htmlBody = `<!doctype html><html><body><h2>Nytt meddelande i Pulstavlan</h2><p><strong>${escapeHtml(title)}</strong></p><p>Från: ${escapeHtml(senderName || "Pulstavlan")}</p><p>${escapeHtml(message).replace(/\n/g, "<br>")}</p>${htmlLink}</body></html>`;
    const boundary = `pulstavla_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const data = [
      `From: Pulstavlan <${config.from}>`,
      `To: <${to}>`,
      `Subject: ${encodeHeader("Nytt meddelande i Pulstavlan: " + title)}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(textBody, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trim(),
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(htmlBody, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trim(),
      `--${boundary}--`,
      ".",
    ].join("\r\n").replace(/(^|\r\n)\./g, "$1..");
    socket.write(data + "\r\n");
    await session.read().then((response) => {
      if (!response.startsWith("250")) throw new Error(`SMTP kunde inte acceptera mejlet: ${response}`);
    });
    await session.command("QUIT", 221).catch(() => {});
    return { sent: true };
  } finally {
    if (socket && !socket.destroyed) socket.end();
  }
}
