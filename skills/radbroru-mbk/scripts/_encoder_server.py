"""Starts Kimodo's text-encoder server (LLM2Vec / Llama-3-8B, 4-bit) with transformers' allocator warm-up switched off.

Why: transformers' caching_allocator_warmup grabs ALL free GPU memory up front and ran out of memory next to desktop apps / another
chat's job; with it off the 4-bit encoder needs only about 5.5 GB. Start it through embed_text.py (which also stops it afterwards).
Run with the kimodo venv python and the F: environment (mbk.py does both).
"""
import transformers.modeling_utils as mu
mu.caching_allocator_warmup = lambda *a, **k: None
import torch
from kimodo.scripts import run_text_encoder_server as s

_orig = s._build_text_encoder


def _build(*a, **k):
    m = _orig(*a, **k)
    print('ENCODER_LOADED mem GiB', round(torch.cuda.memory_allocated() / 2**30, 2), flush=True)
    return m


s._build_text_encoder = _build
s.main()
