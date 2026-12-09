import { readFileSync } from "node:fs";
import { Client, GatewayIntentBits, Partials } from "discord.js";

const TOKEN = process.env.BOT_TOKEN;
const LLM_URL = (process.env.LLM_URL || "http://127.0.0.1:8080").replace(/\/$/, "");
const PREFIX = process.env.PREFIX || "!gpt";
const MAX_CHAIN = Number(process.env.MAX_CHAIN || 20); // max messages of reply history to send
const PROMPT_FILE = new URL("./prompt.txt", import.meta.url);

// Re-read on every request so edits to prompt.txt apply without a restart.
function systemPrompt() {
  try {
    return readFileSync(PROMPT_FILE, "utf8").trim();
  } catch {
    return "You are Omini, a fun and witty member of a Discord server. Keep replies short and casual.";
  }
}

if (!TOKEN) {
  console.error("BOT_TOKEN is missing. Put it in .env");
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel], // needed to receive DMs
});

const stripPrefix = (text) =>
  text.toLowerCase().startsWith(PREFIX) ? text.slice(PREFIX.length).trim() : text.trim();

// "username [roles: Admin, Mod]" — roles highest first, @everyone omitted. No roles in DMs.
function speakerTag(message) {
  const roles = message.member?.roles.cache
    .filter((r) => r.id !== message.guild.id)
    .sort((a, b) => b.position - a.position)
    .map((r) => r.name);
  return roles?.length ? `${message.author.username} [roles: ${roles.join(", ")}]` : message.author.username;
}

// Walk the reply chain upward to build conversation history (oldest first).
async function buildHistory(message) {
  const history = [];
  let current = message;
  while (current && history.length < MAX_CHAIN) {
    const isBot = current.author.id === client.user.id;
    const content = isBot ? current.content : `${speakerTag(current)}: ${stripPrefix(current.content)}`;
    history.unshift({ role: isBot ? "assistant" : "user", content });
    if (!current.reference?.messageId) break;
    try {
      current = await current.fetchReference();
    } catch {
      break; // referenced message deleted or inaccessible
    }
  }
  return history;
}

async function askLLM(messages) {
  const res = await fetch(`${LLM_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "system", content: systemPrompt() }, ...messages],
    }),
  });
  if (!res.ok) throw new Error(`llama-server returned ${res.status}: ${await res.text()}`);
  const data = await res.json();
  let text = data.choices?.[0]?.message?.content ?? "";
  // Strip reasoning blocks some models emit
  text = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return text || "*(no response)*";
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Small models sometimes prefix "Omini:" / "username [roles: ...]:" or wrap the line in quotes.
function cleanReply(text, username) {
  const label = new RegExp(`^\\**(omini|${escapeRe(username)})(\\s*\\[[^\\]]*\\])?\\s*(\\*\\*:|:\\*\\*|:)\\s*`, "i");
  text = text.replace(label, "").trim();
  if (/^"[^"]*"$/.test(text)) text = text.slice(1, -1);
  return text || "...";
}

// Discord limits messages to 2000 chars.
function splitMessage(text, limit = 2000) {
  const parts = [];
  while (text.length > limit) {
    let cut = text.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = text.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    parts.push(text.slice(0, cut));
    text = text.slice(cut).trimStart();
  }
  if (text) parts.push(text);
  return parts;
}

async function isReplyToBot(message) {
  if (!message.reference?.messageId) return false;
  try {
    const ref = await message.fetchReference();
    return ref.author.id === client.user.id;
  } catch {
    return false;
  }
}

client.on("messageCreate", async (message) => {
  if (message.author.bot) return;

  const hasPrefix = message.content.toLowerCase().startsWith(PREFIX);
  if (!hasPrefix && !(await isReplyToBot(message))) return;
  if (hasPrefix && !stripPrefix(message.content)) {
    await message.reply(`Usage: \`${PREFIX} <your message>\``);
    return;
  }

  await message.channel.sendTyping().catch(() => {});
  const typing = setInterval(() => message.channel.sendTyping().catch(() => {}), 8000);

  try {
    const history = await buildHistory(message);
    console.log("→", JSON.stringify(history));
    const answer = cleanReply(await askLLM(history), message.author.username);
    console.log("←", JSON.stringify(answer));
    const [first, ...rest] = splitMessage(answer);
    let last = await message.reply({ content: first, allowedMentions: { repliedUser: true, parse: [] } });
    for (const part of rest) {
      last = await last.reply({ content: part, allowedMentions: { parse: [] } });
    }
  } catch (err) {
    console.error(err);
    const offline = err.cause?.code === "ECONNREFUSED";
    await message
      .reply(offline ? "🧠💤 My brain (llama-server) is offline right now." : "⚠️ Something went wrong talking to the LLM.")
      .catch(() => {});
  } finally {
    clearInterval(typing);
  }
});

client.once("clientReady", () => {
  console.log(`Logged in as ${client.user.tag}. LLM: ${LLM_URL}`);
});

client.login(TOKEN);
