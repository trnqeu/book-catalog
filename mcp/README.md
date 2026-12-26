# eblioteque-mcp

Local MCP server that lets Claude Code add books to the catalog from a title or a screenshot of an order. It runs on your computer over stdio and exposes nothing to the network.

| Tool | Purpose |
|---|---|
| `search_catalog` | Find books already in the catalog |
| `lookup_edition` | Find an edition on Google Books |
| `add_book` | Add one book, after confirmation |

## Setup

1. `npm install && npm run build`
2. `npm run create-token` saves a token in `~/.config/eblioteque-mcp/token` and prints a `BOOK_INGEST_TOKEN_HASH=...` line. Add that line to `backend/.env` on the server and run `docker compose up -d` there.
3. Create a Google Cloud API key restricted to the **Books API**, without a website restriction. Save it in `~/.config/eblioteque-mcp/google-books-key` (`chmod 600`), and as `GOOGLE_BOOKS_API_KEY` in `backend/.env` on the server. Google gives no quota to requests without a key.
4. `claude mcp add --scope user eblioteque -- "$(which node)" "$PWD/dist/index.js"`

Keep `mcp__eblioteque__add_book` under `permissions.ask` in `~/.claude/settings.json`, so every write needs your approval.

## Security

- The token can only create books: 20 per hour, no edits, no custom cover URLs or descriptions, no duplicates. The server stores only its hash.
- To revoke it, remove `BOOK_INGEST_TOKEN_HASH` on the server and run `docker compose up -d`. To replace it, run `npm run create-token -- --rotate` and update the hash.
- A screenshot pasted in chat is sent to Anthropic: crop out addresses and payment details.
