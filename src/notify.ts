/**
 * Avisos al propietario por Discord (el iPhone no recibe push con la firma gratuita: los avisos
 * solo llegan por ahí). Usa el mismo canal que la pasarela: bot (token + canal) antes que
 * webhook. Las credenciales salen del entorno o, si no están, del archivo de entorno de la
 * pasarela, del que solo se leen esas tres claves. Nunca se registran.
 */
import { existsSync, readFileSync } from "node:fs";

export interface Notifier {
  /** ¿Hay canal configurado? */
  ready: boolean;
  /** Manda el texto; devuelve si Discord lo aceptó. Nunca lanza. */
  send(text: string): Promise<boolean>;
}

const KEYS = ["MOBILE_DISCORD_BOT_TOKEN", "MOBILE_DISCORD_CHANNEL_ID", "MOBILE_DISCORD_WEBHOOK"] as const;
type Creds = Partial<Record<(typeof KEYS)[number], string>>;

/** Solo las claves de Discord de un archivo `CLAVE=valor`. */
export function discordCreds(env: Record<string, string | undefined>, file?: string): Creds {
  const out: Creds = {};
  for (const k of KEYS) if (env[k]) out[k] = env[k];
  if ((out.MOBILE_DISCORD_BOT_TOKEN && out.MOBILE_DISCORD_CHANNEL_ID) || out.MOBILE_DISCORD_WEBHOOK || !file || !existsSync(file)) return out;
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
      const key = KEYS.find((k) => k === m?.[1]);
      if (key && !out[key]) out[key] = m![2]!.replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {
    /* sin permiso de lectura: se queda sin canal */
  }
  return out;
}

export function createNotifier(options: { creds: Creds; log(line: string): void; fetch?: typeof fetch }): Notifier {
  const { creds, log } = options;
  const fetcher = options.fetch ?? fetch;
  const bot = creds.MOBILE_DISCORD_BOT_TOKEN && /^\d{15,25}$/.test(creds.MOBILE_DISCORD_CHANNEL_ID ?? "");
  const hook = /^https:\/\/(?:discord\.com|discordapp\.com|canary\.discord\.com)\/api\/webhooks\/\S+$/.test(creds.MOBILE_DISCORD_WEBHOOK ?? "");
  const ready = Boolean(bot || hook);
  return {
    ready,
    async send(text) {
      if (!ready) return false;
      const url = bot ? `https://discord.com/api/v10/channels/${creds.MOBILE_DISCORD_CHANNEL_ID}/messages` : creds.MOBILE_DISCORD_WEBHOOK!;
      const body = JSON.stringify({ content: text.length > 1900 ? `${text.slice(0, 1899)}…` : text, allowed_mentions: { parse: [] } });
      // Un 429 (Discord no lo procesó) se reintenta una vez; cualquier otro fallo no, para no duplicar.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await fetcher(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(bot ? { Authorization: `Bot ${creds.MOBILE_DISCORD_BOT_TOKEN}` } : {}) },
            body,
            signal: AbortSignal.timeout(10_000),
          });
          if (r.ok) return true;
          if (r.status === 429 && attempt === 0) {
            await new Promise((done) => setTimeout(done, 2000));
            continue;
          }
          log(`aviso de Discord no enviado: HTTP ${r.status}`);
          return false;
        } catch {
          log("aviso de Discord no enviado: sin respuesta");
          return false;
        }
      }
      return false;
    },
  };
}
