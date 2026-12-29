# AIHubPro core

A small local service that sits in front of the FreeLLMAPI gateway and enforces FREE_ONLY.
It has no third-party dependencies and needs Node 22 or newer.

```
your tools -> AIHubPro core (127.0.0.1:3100) -> gateway (127.0.0.1:3001) -> provider
                                             -> Ollama  (127.0.0.1:11434), for local models
```

## What it does

- Refuses any request unless the exact model is in `config/registry.json` with status
  `verified_free` and a `verifiedOn` date no older than `recheckDays` (30).
- Refuses a missing model and `auto`.
- Sends approved requests to the gateway with that exact model named.
- Reads the gateway's `X-Routed-Via` header. If another approved free model served the request,
  it is recorded as a fallback. If an unapproved model served it, it is recorded as a violation
  and the requested route is blocked until `data/core/blocked.json` is reviewed.
- On HTTP 429 it explains, lists approved local models, and tries nothing else.
- Writes one line per request to `data/core/ledger.jsonl`. Token figures are provider-reported
  only; requests without them are counted separately. Credentials are never written.
- Listens on a loopback address only. FREE_ONLY cannot be switched off in this version.

## Important limit

The gateway treats a requested model as "try this first" and can fall back to any other model
that is enabled in its own Models page. The core detects this after the fact; it cannot undo a
request already sent. Real prevention is therefore:

1. Add provider keys only from accounts with no billing or payment method.
2. In the gateway's Models page, keep enabled only the models listed in `config/registry.json`.

## Commands (run inside this folder)

| Command | What it does |
|---|---|
| `npm test` | Runs the test suite against a simulated gateway. No network, no keys. |
| `npm run setup` | Creates `..\secrets\core.env` with a new core API key and your gateway key (typed hidden). |
| `node tools/ask.mjs <model> "question"` | Sends one question through the core and prints the result. |
| `node tools/check.mjs <provider>` | Shows which approved models of a provider actually answer. |
| `node tools/ctx-test.mjs <model> [sizes]` | Measures how large a context window a local model holds on the GPU. |
| `npm start` | Starts the core on http://127.0.0.1:3100. The gateway must be running. |

## Chat page

Double-click the "AIHubPro Chat" desktop icon, or run `node tools/open-chat.mjs`. It asks the running
core for a one-time login code and opens http://127.0.0.1:3100/ already signed in. The page lists
only approved models, shows which model served each reply and the provider-reported token count,
and keeps chats in memory only. Restarting the core signs the page out; open it from the icon again.

The core refuses requests addressed to anything but 127.0.0.1 or localhost, and refuses requests
sent by other websites.

## Routes

- `POST /v1/chat/completions` (OpenAI format, streaming supported)
- `GET /v1/models` (only models usable right now)
- `GET /usage?days=30`
- `GET /health` (no key needed)

All routes except `/health` need `Authorization: Bearer <CORE_API_KEY>`.

## Adding or re-checking a model

Edit `config/registry.json`. The core re-reads it on the next request; no restart is needed. If the file is invalid, every request is refused until it is fixed. A `verified_free` entry must carry
`evidence` (what proves it is free) and `verifiedOn` (YYYY-MM-DD). Anything else is refused.
