# main.py
# Import necessary libraries, similar to how you'd use `require` in Node.js
import json
import logging
import os
from collections import defaultdict
from threading import Lock
from typing import Callable, List, Literal, Optional

import anyio
from fastapi import FastAPI, HTTPException, Response
from pydantic import BaseModel, Field
from fastembed import TextEmbedding, SparseTextEmbedding, LateInteractionTextEmbedding
from functools import lru_cache

# Create an instance of the FastAPI app, like `const app = express();`
app = FastAPI()

logger = logging.getLogger("uvicorn.error")

# Load limits. Override with environment variables to match the machine.
MAX_BATCH_SIZE = int(os.getenv("MAX_BATCH_SIZE", "64"))
# Embedding calls running at once. The rest wait their turn. At least 8, so that a few slow
# document batches cannot hold up every search query on a small machine.
MAX_CONCURRENCY = int(os.getenv("MAX_CONCURRENCY", str(max(8, os.cpu_count() or 8))))
# Calls allowed to wait, and for how long, before the server answers 503 so the client can retry.
MAX_QUEUE = int(os.getenv("MAX_QUEUE", "64"))
QUEUE_TIMEOUT_SECONDS = float(os.getenv("QUEUE_TIMEOUT_SECONDS", "30"))
# Dense models kept in memory. Too few for the models in use means constant reloading.
DENSE_MODEL_CACHE_SIZE = int(os.getenv("DENSE_MODEL_CACHE_SIZE", "3"))

InputType = Literal["query", "document"]

# Prompt templates for models that expect different prefixes for queries and documents.
# fastembed does not add these itself. Models that are not listed here are embedded as-is,
# so existing collections keep producing the same vectors.
PROMPT_TEMPLATES = {
    "google/embeddinggemma-300m": {
        "query": "task: search result | query: {text}",
        "document": "title: none | text: {text}",
    },
    "Qwen/Qwen3-Embedding-0.6B": {
        "query": "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:{text}",
    },
    "Qwen/Qwen3-Embedding-0.6B-Q": {
        "query": "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:{text}",
    },
}

def apply_prompt(texts: List[str], model_name: str, input_type: Optional[InputType]) -> List[str]:
    template = PROMPT_TEMPLATES.get(model_name, {}).get(input_type) if input_type else None
    if not template:
        return texts
    return [template.format(text=text) for text in texts]

# This is a Pydantic model. It's used for request body validation.
# Think of it like a schema definition with Joi or Zod.
class TextPayload(BaseModel):
    texts: List[str] = Field(max_length=MAX_BATCH_SIZE)
    model: Optional[str] = "BAAI/bge-small-en-v1.5"
    # Optional: "query" or "document". Only affects models listed in PROMPT_TEMPLATES.
    input_type: Optional[InputType] = None

class SparsePayload(BaseModel):
    texts: List[str] = Field(max_length=MAX_BATCH_SIZE)
    model: Optional[str] = "prithivida/Splade_PP_en_v1"
    # Optional: "query" uses the model's query encoding (query_embed), anything else embeds as documents.
    input_type: Optional[InputType] = None

class LateInteractionPayload(BaseModel):
    texts: List[str] = Field(max_length=MAX_BATCH_SIZE)
    model: Optional[str] = "colbert-ir/colbertv2.0"
    # Optional: "query" uses the model's query encoding (query_embed), anything else embeds as documents.
    input_type: Optional[InputType] = None

# Cache models to avoid reloading them on every request
@lru_cache(maxsize=DENSE_MODEL_CACHE_SIZE)
def get_embedding_model(model_name: str) -> TextEmbedding:
    # Limit ONNX runtime threads to 1 to reduce idle CPU usage
    return TextEmbedding(model_name=model_name)

@lru_cache(maxsize=1)
def get_sparse_embedding_model(model_name: str) -> SparseTextEmbedding:
    # Limit ONNX runtime threads to 1 to reduce idle CPU usage
    return SparseTextEmbedding(model_name=model_name)

@lru_cache(maxsize=1)
def get_late_interaction_embedding_model(model_name: str) -> LateInteractionTextEmbedding:
    # Limit ONNX runtime threads to 1 to reduce idle CPU usage
    return LateInteractionTextEmbedding(model_name=model_name)

# lru_cache does not stop two requests from loading the same missing model at once,
# which would briefly hold it in memory twice.
_model_locks = defaultdict(Lock)

def load_model(loader: Callable, model_name: str):
    with _model_locks[(loader, model_name)]:
        return loader(model_name)

embedding_slots = anyio.Semaphore(MAX_CONCURRENCY)
embedding_threads = anyio.CapacityLimiter(MAX_CONCURRENCY)

def overloaded(reason: str) -> HTTPException:
    logger.warning("Rejecting request: %s", reason)
    return HTTPException(status_code=503, detail="Embedding server is busy, retry shortly.", headers={"Retry-After": "1"})

def embedding_response(work: Callable, payload: BaseModel) -> Response:
    """
    Builds the JSON here, in the worker thread. ColBERT responses hold millions of numbers, and
    letting FastAPI encode them would block the event loop, including the health check.
    Encoding one item at a time gives other threads a chance to run in between.
    """
    items = [json.dumps(e, allow_nan=False, separators=(",", ":")) for e in work(payload)]
    return Response('{"embeddings":[' + ",".join(items) + "]}", media_type="application/json")

async def run_embedding(work: Callable, payload: BaseModel):
    """
    Runs blocking embedding work in a thread, with a limit on running and waiting requests.
    """
    if embedding_slots.statistics().tasks_waiting >= MAX_QUEUE:
        raise overloaded("queue is full")
    try:
        with anyio.fail_after(QUEUE_TIMEOUT_SECONDS):
            await embedding_slots.acquire()
    except TimeoutError:
        raise overloaded(f"waited more than {QUEUE_TIMEOUT_SECONDS:g}s for a slot")
    try:
        return await anyio.to_thread.run_sync(embedding_response, work, payload, limiter=embedding_threads)
    finally:
        embedding_slots.release()

# Initialize the default embedding model. This might take a moment the first time.
# It's like creating a service instance that you'll reuse.
get_embedding_model("BAAI/bge-small-en-v1.5")
get_sparse_embedding_model("prithivida/Splade_PP_en_v1")
get_late_interaction_embedding_model("colbert-ir/colbertv2.0")


# Define a POST endpoint. This is like `app.post('/embed', (req, res) => { ... });`
@app.post("/embed")
async def get_embeddings(payload: TextPayload):
    return await run_embedding(compute_embeddings, payload)

def compute_embeddings(payload: TextPayload):
    """
    Takes a list of texts and returns their embeddings.
    """
    # The request body is automatically parsed and validated into the `payload` object.
    # If the request body doesn't match the `TextPayload` model, FastAPI returns a 422 error.
    
    # Generate embeddings for the texts in the payload.
    embed_model = load_model(get_embedding_model, payload.model)
    texts = apply_prompt(payload.texts, payload.model, payload.input_type)
    embeddings = list(embed_model.embed(texts))
    
    return [e.tolist() for e in embeddings]

@app.post("/sparse-embed")
async def get_sparse_embeddings(payload: SparsePayload):
    return await run_embedding(compute_sparse_embeddings, payload)

def compute_sparse_embeddings(payload: SparsePayload):
    """
    Takes a list of texts and returns their sparse embeddings.
    """
    # Generate sparse embeddings for the texts in the payload.
    embed_model = load_model(get_sparse_embedding_model, payload.model)
    # Queries are encoded differently from documents, e.g. BM25 gives every query token a weight of 1.0
    # and inference-free SPLADE only looks up token weights instead of running the model.
    if payload.input_type == "query":
        embeddings = list(embed_model.query_embed(payload.texts))
    else:
        embeddings = list(embed_model.embed(payload.texts))
    
    return [e.as_dict() for e in embeddings]

@app.post("/late-interaction-embed")
async def get_late_interaction_embeddings(payload: LateInteractionPayload):
    return await run_embedding(compute_late_interaction_embeddings, payload)

def compute_late_interaction_embeddings(payload: LateInteractionPayload):
    """
    Takes a list of texts and returns their ColBERT embeddings.
    """
    # Generate ColBERT embeddings for the texts in the payload.
    embed_model = load_model(get_late_interaction_embedding_model, payload.model)
    # ColBERT queries use the query marker token and are padded with [MASK] tokens (query augmentation).
    if payload.input_type == "query":
        embeddings = list(embed_model.query_embed(payload.texts))
    else:
        embeddings = list(embed_model.embed(payload.texts))
    
    return [e.tolist() for e in embeddings]

# Health check. Keep this async: a sync endpoint needs a worker thread, so slow requests
# could delay it and make the load balancer drop a server that is only busy.
@app.get("/")
async def read_root():
    return {"message": "FastEmbed API is running."}

@app.get("/models")
def get_available_models():
    """
    Returns a list of available models for each category.
    """
    return {
        "dense": TextEmbedding.list_supported_models(),
        "sparse": SparseTextEmbedding.list_supported_models(),
        "rerank": LateInteractionTextEmbedding.list_supported_models(),
    }