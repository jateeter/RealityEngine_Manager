# The localAI panel

RealityEngine_Manager#298. The Universe view's **localAI** tab (#393; it was the Perception view's until then) shows what
localAIStack answers from (its RAG collections) and who acts on its behalf
(its agent graph and the OpenClaw gateway's agents), without `curl` or scripts.

localAI serves every engine in the instance registry (RealityEngine_CI#518), so
the panel's documents and agents belong to the universe, not to one engine.

## Where things come from

| What | From |
|---|---|
| localAI | the instance registry's `services.localai_api`, then `LOCAL_AI_API_URL` |
| OpenClaw agents | `openclaw.json` in `OPENCLAW_STATE_DIR` (default `~/.realityengine/openclaw`), each agent's workspace `oc-agent.json` for the machine it follows |
| whether the gateway serves an agent | the gateway's `/v1/models` (`openclaw/<agentId>`), at the instance registry's `services.openclaw_gateway` or `INSTANTIATION_OPENCLAW_URL`, with the token in `OPENCLAW_GATEWAY_TOKEN_FILE` (or `INSTANTIATION_OPENCLAW_TOKEN_FILE`). Without one, the panel shows "?" and says why. |

Every call goes through the Visualizer backend, over the lane's mTLS when
`RE_TLS_*` is set; the browser never calls `:4000` or `:18789`.

## Backend routes (`visualizer/backend/src/localai/`)

| Route | localAI route |
|---|---|
| `GET /api/localai-panel` | `GET /rag/status`, `GET /graph/agent/tools` |
| `GET /api/localai-panel/documents?collection=` | `GET /rag/documents` |
| `POST /api/localai-panel/documents` `{collection, source, text}` | `POST /rag/ingest/text` |
| `POST /api/localai-panel/documents/file` `{collection, filename, contentBase64}` | `POST /rag/ingest/file` (multipart), up to 7 MB |
| `DELETE /api/localai-panel/documents?collection=&source=` | `DELETE /rag/documents` |
| `POST /api/localai-panel/inspect` `{collection, question, k}` | `POST /rag/inspect` |
| `POST /api/localai-panel/agent/turn` `{message}` | `POST /graph/agent` |
| `GET /api/localai-panel/openclaw/agents` | none: the gateway's config and `/v1/models` |

`collection` is `localai_docs` (the default) or `health_docs`; any other is 400.
localAI's own 400 and 404 pass through, and other failures are 502. With no
localAI known, every localAI route answers 503.

## Behaviour

- **Documents.** Each source is shown with its chunk count and origin:
  - default corpus: `data/health/documents`, seeded at every localAI start;
  - added by hand;
  - both, when a hand-added chunk shares a default-corpus name.
- **Removing a source** asks first. For a default-corpus source the question
  says it returns at the next localAI start unless its file is removed from
  `data/health/documents` or `RAG_SEED_ON_STARTUP=false`.
- **Inspect** shows the top-k chunks for a question with their scores. It is a
  read: unlike `/rag/retrieve`, it writes no retrieval signal to the engines.
- **An agent turn** shows each tool call (name, arguments, result) and the
  answer. Like any turn, it lights `localai/agent*` on every engine.
- **OpenClaw agents** are listed with id, name, model, the machine each one
  follows, and whether the gateway serves it. An id longer than 64 characters
  is cut with a hash suffix (localOpenClawStack#76) and is marked ✂.
  - Clone agents (localOpenClawStack#91) are marked.
  - Enabling and disabling agents is not offered: the gateway has no runtime
    switch, only a config edit with its own restart.
