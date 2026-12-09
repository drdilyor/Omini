import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { Client, GatewayIntentBits, Partials } from "discord.js";

const TOKEN = process.env.BOT_TOKEN;
const LLM_URL = (process.env.LLM_URL || "http://127.0.0.1:8080").replace(/\/$/, "");
const PREFIX = process.env.PREFIX || "!gpt";
const MAX_HISTORY = Number(process.env.MAX_HISTORY || 80); // messages of memory kept per channel
const RESET_USERS = (process.env.RESET_USERS || "").split(",").filter(Boolean); // user IDs; empty means anyone
// Comma-separated channel/thread IDs the bot answers in. Empty = everywhere (including DMs).
const ALLOWED_CHANNELS = new Set(
  (process.env.ALLOWED_CHANNELS || "").split(",").map((s) => s.trim()).filter(Boolean),
);
const PROMPT_FILE = new URL("./prompt.txt", import.meta.url);
const HISTORY_FILE = new URL("./history.json", import.meta.url);

// Sent after the conversation: without it the model copies the shape of its own recent replies
// (stacked emotes, the same opener, several paragraphs) until every reply looks the same.
const STYLE_REMINDER =
  "Reminder: answer only the last message, as Omini. Write it fresh: don't copy how your earlier replies are built, how they start or end, or which emote they use. Usually one short line. Often no emote; never more than one.";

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

// ---- Per-channel conversation memory (persisted to history.json) ----

let histories = {};
try {
  histories = JSON.parse(readFileSync(HISTORY_FILE, "utf8"));
} catch {
  /* no saved history yet */
}

function saveHistories() {
  const tmp = new URL("./history.json.tmp", import.meta.url);
  writeFileSync(tmp, JSON.stringify(histories));
  renameSync(tmp, HISTORY_FILE);
}

// Trim in big chunks (down to half) rather than one message at a time, so the
// prompt prefix stays identical between requests and llama-server's KV cache is reused.
function trimHistory(history) {
  if (history.length <= MAX_HISTORY) return;
  history.splice(0, history.length - Math.floor(MAX_HISTORY / 2));
  while (history.length && history[0].role !== "user") history.shift();
}

// All server channels share one memory; each DM conversation gets its own.
const contextKey = (message) => (message.guildId ? "shared" : `dm:${message.channelId}`);

// Process one request at a time per context so the history stays in order.
const queues = new Map();
function enqueue(key, task) {
  const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
  queues.set(key, next);
  return next;
}

// ---- Discord ----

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

const speakerTag = (message) => message.author.username;

async function askLLM(messages) {
  const body = JSON.stringify({
    messages: [{ role: "system", content: systemPrompt() }, ...messages, { role: "system", content: STYLE_REMINDER }],
    cache_prompt: true, // reuse KV cache for the shared prompt prefix (llama-server default, made explicit)
    chat_template_kwargs: { enable_thinking: false },
    max_tokens: 500, // "repeat X forever" otherwise runs until the context is full
    dry_multiplier: 0.9,
    // The default breakers include ":", which lets ":garfsmie: :garfsmie: ..." repeat unpenalized.
    dry_sequence_breakers: ["\n"],
  });
  // llama-server answers 503 while it loads the model, which can take a minute after it starts.
  let res;
  for (let attempt = 0; attempt < 60; attempt++) {
    res = await fetch(`${LLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (res.status !== 503) break;
    await res.text();
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!res.ok) throw new Error(`llama-server returned ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const t = data.timings;
  if (t) console.log(`   tokens: ${t.cache_n ?? "?"} cached, ${t.prompt_n} new prompt, ${t.predicted_n} generated`);
  let text = data.choices?.[0]?.message?.content ?? "";
  // Strip reasoning blocks some models emit
  text = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return text || "*(no response)*";
}

async function modelName() {
  const res = await fetch(`${LLM_URL}/props`);
  if (!res.ok) throw new Error(`llama-server returned ${res.status}: ${await res.text()}`);
  const props = await res.json();
  return props.model_path?.split("/").pop().replace(/\.gguf$/, "") || props.model_alias;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Small models sometimes prefix "Omini:" / "username [roles: ...]:" or wrap the line in quotes.
function cleanReply(text, username) {
  const label = new RegExp(`^\\**(omini|${escapeRe(username)})(\\s*\\[[^\\]]*\\])?\\s*(\\*\\*:|:\\*\\*|:)\\s*`, "i");
  text = text.replace(label, "").trim();
  if (/^"[^"]*"$/.test(text)) text = text.slice(1, -1);
  return text || "...";
}

const isSingleEmoji = (text) => /^(\p{RGI_Emoji}|<a?:\w+:\d+>)$/v.test(text);

// The model sees and writes custom emotes as :name:; Discord needs <:name:id>.
const emotesToNames = (text) => text.replace(/<a?:(\w+):\d+>/g, ":$1:");
function namesToEmotes(text, guild) {
  // The model sometimes drops the closing colon, so it's optional; only known emote names are replaced.
  return text.replace(/(?<![<\w]):(\w+):?(?!\d)/g, (match, name) => {
    const find = (cache) =>
      cache?.find((e) => e.name === name) ?? cache?.find((e) => e.name.toLowerCase() === name.toLowerCase());
    const emoji = find(guild?.emojis.cache) ?? find(client.emojis.cache);
    return emoji ? emoji.toString() : match;
  });
}

// username -> user ID of everyone seen talking, so the model can write @name and actually ping them.
const knownUsers = new Map();
const MAX_PINGS = 5;

const mentionsToNames = (message, text) =>
  text.replace(/<@!?(\d+)>/g, (match, id) => {
    const user = message.mentions.users.get(id);
    return user ? `@${user.username}` : match;
  });

// Usernames may end in dots, so "@reeve_." is tried whole before treating the dot as punctuation.
function namesToMentions(text) {
  const ids = new Set();
  const content = text.replace(/(?<!\w)@([\w.]+)/g, (match, name) => {
    const trimmed = name.replace(/\.+$/, "");
    const [username, rest] = knownUsers.has(name.toLowerCase()) ? [name, ""] : [trimmed, name.slice(trimmed.length)];
    const id = knownUsers.get(username.toLowerCase());
    if (!id || (ids.size >= MAX_PINGS && !ids.has(id))) return match;
    ids.add(id);
    return `<@${id}>${rest}`;
  });
  return { content, users: [...ids] };
}

// The model tends to echo the question as its own paragraph, put an emote on a line of its own, and
// sometimes carries on writing the chat for other people ("name: ..."). Drop the echo, turn the first
// emote-only paragraph into a reaction, and stop where it starts speaking for someone else.
// Paragraphs are only compared trimmed, so indentation inside code blocks survives.
function shapeReply(text, question, speakers, guild) {
  const isEcho = (p) => p.trim().toLowerCase() === question.trim().toLowerCase();
  const isSomeoneElse = (p) => speakers.some((name) => p.trim().toLowerCase().startsWith(`${name.toLowerCase()}:`));
  const isEmote = (p) => isSingleEmoji(namesToEmotes(p.trim(), guild));
  const paragraphs = [];
  for (const p of text.split(/\n[ \t]*\n/)) {
    if (isSomeoneElse(p)) break;
    if (p.trim() && !isEcho(p)) paragraphs.push(p);
  }
  const reaction = paragraphs.find(isEmote)?.trim();
  const rest = paragraphs.filter((p) => !isEmote(p)).join("\n\n").trim();
  return { reaction, text: rest || undefined };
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

async function respond(message) {
  await message.channel.sendTyping().catch(() => {});
  const typing = setInterval(() => message.channel.sendTyping().catch(() => {}), 8000);

  try {
    const history = (histories[contextKey(message)] ??= []);
    const said = emotesToNames(mentionsToNames(message, stripPrefix(message.content)));
    const turn = { role: "user", content: `${speakerTag(message)}: ${said}` };
    console.log("→", JSON.stringify(turn.content), `(+${history.length} earlier)`);

    const raw = cleanReply(await askLLM([...history, turn]), message.author.username);
    const speakers = ["omini", message.author.username, ...history.map((m) => m.content.split(":")[0])];
    let { reaction, text } = shapeReply(raw, said, speakers, message.guild);
    if (!reaction && !text) text = raw;
    console.log("←", JSON.stringify(raw), "⇒", JSON.stringify({ reaction, text }));

    // Remember what was shown, so the model doesn't learn the echoes and fake turns from itself.
    history.push(turn, { role: "assistant", content: [text, reaction].filter(Boolean).join(" ") });
    trimHistory(history);
    saveHistories();

    if (reaction) {
      try {
        await message.react(namesToEmotes(reaction, message.guild));
      } catch (err) {
        console.error("react failed, replying instead:", err.message);
        text = [text, reaction].filter(Boolean).join(" ");
      }
    }
    if (!text) return;

    const { content, users } = namesToMentions(namesToEmotes(text, message.guild));
    const [first, ...rest] = splitMessage(content);
    let last = await message.reply({ content: first, allowedMentions: { repliedUser: true, parse: [], users } });
    for (const part of rest) {
      last = await last.reply({ content: part, allowedMentions: { parse: [], users } });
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
}

client.on("messageCreate", async (message) => {
  if (message.author.bot) return;
  if (ALLOWED_CHANNELS.size && !ALLOWED_CHANNELS.has(message.channelId)) return;
  knownUsers.set(message.author.username.toLowerCase(), message.author.id);
  for (const user of message.mentions.users.values()) {
    if (!user.bot) knownUsers.set(user.username.toLowerCase(), user.id);
  }

  const hasPrefix = message.content.toLowerCase().startsWith(PREFIX);
  if (!hasPrefix && !(await isReplyToBot(message))) return;
  if (hasPrefix && !stripPrefix(message.content)) {
    await message.reply(
      `Usage: \`${PREFIX} <your message>\` · \`${PREFIX} reset\` clears the memory · \`${PREFIX} model\` shows the model`,
    );
    return;
  }
  // In a server, a reset from anyone not in RESET_USERS goes to the model like any other message.
  const canReset = !message.guildId || !RESET_USERS.length || RESET_USERS.includes(message.author.id);
  if (hasPrefix && canReset && stripPrefix(message.content).toLowerCase() === "reset") {
    enqueue(contextKey(message), async () => {
      delete histories[contextKey(message)];
      saveHistories();
      console.log(`memory reset (${contextKey(message)}) by ${message.author.username}`);
      await message.reply(message.guildId ? "🧹 Memory wiped." : "🧹 Memory wiped for this DM.").catch(() => {});
    });
    return;
  }

  if (hasPrefix && stripPrefix(message.content).toLowerCase() === "model") {
    const reply = await modelName().then(
      (name) => `🧠 ${name}`,
      (err) => (err.cause?.code === "ECONNREFUSED" ? "🧠💤 My brain (llama-server) is offline right now." : `⚠️ ${err.message}`),
    );
    await message.reply(reply).catch(() => {});
    return;
  }

  enqueue(contextKey(message), () => respond(message));
});

client.once("clientReady", () => {
  console.log(`Logged in as ${client.user.tag}. LLM: ${LLM_URL}. Channels: ${ALLOWED_CHANNELS.size ? [...ALLOWED_CHANNELS].join(", ") : "all"}`);
});

client.login(TOKEN);
