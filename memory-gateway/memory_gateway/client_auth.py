"""Bearer token for gateway clients (seed, eval scoring).

Source, first match wins: the ``MEMORY_GATEWAY_TOKEN`` environment variable, then a token
file (explicit path, else ``MEMORY_GATEWAY_TOKEN_FILE``). No token configured means no
``Authorization`` header. Token values are never logged.
"""
import os
from pathlib import Path


def auth_headers(token_file: str | Path | None = None) -> dict[str, str]:
    token = os.environ.get("MEMORY_GATEWAY_TOKEN", "").strip()
    if not token:
        path = token_file or os.environ.get("MEMORY_GATEWAY_TOKEN_FILE")
        if path:
            token = Path(path).expanduser().read_text().strip()
    return {"Authorization": f"Bearer {token}"} if token else {}
