# FastEmbed Embedding Server

A small HTTP API that turns text into vectors. It supports three kinds of embeddings:

| Endpoint | Kind | Default model | Typical use |
|---|---|---|---|
| `POST /embed` | Dense | `BAAI/bge-small-en-v1.5` (384 dims) | Semantic search |
| `POST /sparse-embed` | Sparse | `prithivida/Splade_PP_en_v1` | Keyword-aware / hybrid search |
| `POST /late-interaction-embed` | Late interaction (ColBERT) | `colbert-ir/colbertv2.0` | Reranking |

All requests and responses are JSON. No authentication is built in.

In the examples below, replace `$EMBED_URL` with the server's base URL (for example `http://localhost:8000`).

---

## Quick start

```bash
curl -X POST "$EMBED_URL/embed" \
  -H "Content-Type: application/json" \
  -d '{"texts": ["What is the refund policy?"]}'
```

```json
{ "embeddings": [[0.0123, -0.0456, ...]] }
```

You get one vector per input text, **in the same order** as `texts`.

---

## Request body

All three embedding endpoints take the same body:

| Field | Type | Required | Description |
|---|---|---|---|
| `texts` | `string[]` | Yes | The texts to embed, up to 64 per request. |
| `model` | `string` | No | Model name. Defaults to the model in the table above. |
| `input_type` | `"query"` \| `"document"` | No | Tells the server whether the text is a search query or content being indexed. See below. |

### When to set `input_type`

Some models produce better results when queries and documents are encoded differently.

- **Indexing content** → `"input_type": "document"`
- **Searching** → `"input_type": "query"`

Rules of thumb:

- Always use the **same model** for indexing and searching. Vectors from different models are not comparable.
- If you set `input_type` at search time, set it at index time too (and vice versa).
- For models that don't need it, `input_type` is ignored, so it is always safe to send.

Models where `input_type` changes the result:

| Model | Endpoint | Effect |
|---|---|---|
| `google/embeddinggemma-300m` | `/embed` | Adds the model's query / document prompt |
| `Qwen/Qwen3-Embedding-0.6B`, `Qwen/Qwen3-Embedding-0.6B-Q` | `/embed` | Adds an instruction prefix to queries |
| Any sparse model | `/sparse-embed` | `"query"` uses the model's query encoding |
| Any ColBERT model | `/late-interaction-embed` | `"query"` uses query encoding (with query padding) |

---

## Endpoints

### `POST /embed` — dense vectors

```bash
curl -X POST "$EMBED_URL/embed" \
  -H "Content-Type: application/json" \
  -d '{
        "texts": ["How do I reset my password?"],
        "model": "BAAI/bge-small-en-v1.5",
        "input_type": "query"
      }'
```

Response — one array of floats per text:

```json
{ "embeddings": [[0.0123, -0.0456, 0.0789]] }
```

### `POST /sparse-embed` — sparse vectors

```bash
curl -X POST "$EMBED_URL/sparse-embed" \
  -H "Content-Type: application/json" \
  -d '{"texts": ["password reset"], "input_type": "query"}'
```

Response — one object per text, mapping **token index → weight**:

```json
{ "embeddings": [{ "2361": 1.42, "25141": 0.87 }] }
```

> The keys are token indices sent as **strings** (JSON requires string keys). Most vector databases, Qdrant included, want `{ indices: number[], values: number[] }`. Convert it like this:
>
> ```js
> const toSparse = (obj) => ({
>   indices: Object.keys(obj).map(Number),
>   values: Object.values(obj),
> });
> ```

### `POST /late-interaction-embed` — ColBERT multi-vectors

```bash
curl -X POST "$EMBED_URL/late-interaction-embed" \
  -H "Content-Type: application/json" \
  -d '{"texts": ["password reset"], "input_type": "query"}'
```

Response — for each text, a **list of vectors** (one per token):

```json
{ "embeddings": [[[0.01, 0.02], [0.03, 0.04]]] }
```

These are large. Use them for reranking a short list of candidates, not for embedding a whole corpus unless you need to.

### `GET /models` — list supported models

```bash
curl "$EMBED_URL/models"
```

Returns `{ "dense": [...], "sparse": [...], "rerank": [...] }` — every model the underlying FastEmbed library supports, including its dimensions. Any name from this list can be passed as `model`.

### `GET /` — liveness check

```bash
curl "$EMBED_URL/"
# {"message": "FastEmbed API is running."}
```

---

## Integration examples

### Node.js (axios)

```js
import axios from "axios";

const embed = axios.create({ baseURL: process.env.EMBED_URL, timeout: 60_000 });

export async function embedQuery(text) {
  const { data } = await embed.post("/embed", {
    texts: [text],
    input_type: "query",
  });
  return data.embeddings[0];
}

export async function embedDocuments(texts) {
  const { data } = await embed.post("/embed", {
    texts,
    input_type: "document",
  });
  return data.embeddings;
}
```

### Python (requests)

```python
import os, requests

EMBED_URL = os.environ["EMBED_URL"]

def embed(texts, input_type=None, model=None):
    body = {"texts": texts}
    if input_type:
        body["input_type"] = input_type
    if model:
        body["model"] = model
    r = requests.post(f"{EMBED_URL}/embed", json=body, timeout=60)
    r.raise_for_status()
    return r.json()["embeddings"]

vectors = embed(["first doc", "second doc"], input_type="document")
```

### Hybrid search (dense + sparse)

Call both endpoints with the same texts and store both vectors on the same point:

```js
const [dense, sparse] = await Promise.all([
  embed.post("/embed", { texts, input_type: "document" }),
  embed.post("/sparse-embed", { texts, input_type: "document" }),
]);

const points = texts.map((text, i) => ({
  dense: dense.data.embeddings[i],
  sparse: toSparse(sparse.data.embeddings[i]),
}));
```

---

## Errors

| Status | Meaning | What to do |
|---|---|---|
| `422` | The body is invalid (missing `texts`, more than 64 texts, wrong type, unknown `input_type`). The response says which field. | Fix the request. Don't retry. |
| `500` | The model failed, most often an unknown `model` name. | Check the name against `GET /models`. |
| `502` / `503` / `504` | The server is overloaded, restarting, or the request took too long. | Retry with backoff. |

---

## Good practices

- **Batch your texts.** One request with 32 texts is much faster than 32 requests with one text each. Keep batches to roughly **16–64 texts**; more than 64 is rejected with a `422`.
- **Keep texts short.** Models only read the first few hundred tokens (512 for most). Split long documents into chunks before embedding them.
- **Stick to one or two models.** The server keeps only a few models loaded at a time. Alternating between many models forces it to reload them, which is slow (seconds per request) and uses a lot of memory.
- **The first request for a new model is slow**, because the model is downloaded and loaded. Warm it up before sending real traffic.
- **Set a timeout and retry on 5xx**, with exponential backoff. Don't retry on 4xx.
- **Cache query embeddings** if the same queries repeat; the same text and model always give the same vector.

---

## Running the server yourself

Requires Python 3.10+.

```bash
python -m venv venv
source venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000
```

Limits can be changed with environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `MAX_CONCURRENCY` | number of CPUs, at least 8 | Embedding calls running at once |
| `MAX_QUEUE` | 64 | Calls allowed to wait before new ones get a `503` |
| `QUEUE_TIMEOUT_SECONDS` | 30 | Longest wait before a `503` |
| `MAX_BATCH_SIZE` | 64 | Texts per request |
| `DENSE_MODEL_CACHE_SIZE` | 3 | Dense models kept in memory |

On startup it downloads and loads the three default models, which can take a minute the first time.

`fastembed` is pinned in `requirements.txt` on purpose: upgrading it can change the vectors a model produces, which would make existing indexes inconsistent with new queries. Re-index if you upgrade.
