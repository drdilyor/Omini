# Omini

A fun Discord bot that chats using a local LLM served by [llama.cpp](https://github.com/ggml-org/llama.cpp)'s `llama-server`.

## Usage
- `!gpt <message>` — ask the bot something
- `!gpt model` — show which model llama-server is running
- Reply to any of the bot's messages to talk to it without the prefix

The bot keeps one running memory shared by all server channels (each DM gets its own): every `!gpt` message and reply to the bot is appended to it (saved in `history.json`, last `MAX_HISTORY` messages), regardless of reply structure.

## Setup (NixOS)
1. Start the LLM in another terminal:
   ```sh
   llama-server -m path/to/model.gguf --port 8080
   ```
2. Create `.env`:
   ```
   BOT_TOKEN=your-discord-bot-token
   ```
   Optional: `LLM_URL` (default `http://127.0.0.1:8080`), `PREFIX` (default `!gpt`), `MAX_HISTORY` (default 80; trimmed to half when passed), `ALLOWED_CHANNELS` (comma-separated channel/thread IDs to answer in; empty = everywhere), `RESET_USERS` (comma-separated Discord user IDs allowed to reset the server memory; default anyone).

The system prompt lives in `prompt.txt` — edits apply immediately, no restart needed.
3. Enable **Message Content Intent** for the bot in the Discord developer portal.
4. Run:
   ```sh
   nix-shell --run 'npm install && npm start'
   ```
