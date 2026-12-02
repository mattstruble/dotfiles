import hashlib
import json
import os
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, model_validator

from .scope import DEFAULT_OWNER_USER, check_project, check_user

# the pi extension's request timeout for a revocation (REVOKE_TIMEOUT_MS in memory.ts);
# keep the two equal
REVOKE_CLIENT_TIMEOUT_S = 60.0


class TokenConfig(BaseModel):
    """One bearer token. Exactly one of ``token_sha256`` (hex digest) or ``token_file``.

    ``kind`` "sandbox" binds the token to ``user`` (default: the owner user), ``project``
    and ``session`` (the latter two required); no ``kind`` means an unbound token, which
    acts as the owner user (user/project/session must then be absent).
    """

    token_sha256: str | None = None
    token_file: str | None = None
    project: str | None = None
    session: str | None = None
    user: str | None = None
    kind: Literal["sandbox"] | None = None

    @model_validator(mode="after")
    def _check(self) -> "TokenConfig":
        if (self.token_sha256 is None) == (self.token_file is None):
            raise ValueError("set exactly one of token_sha256 or token_file")
        if self.kind == "sandbox":
            if not self.project or not self.session:
                raise ValueError("sandbox tokens need non-empty project and session")
        elif self.project is not None or self.session is not None or self.user is not None:
            raise ValueError('user/project/session require kind "sandbox"')
        return self

    def digest(self) -> str:
        """Lower-case hex sha256 of the token. Never log the token itself."""
        if self.token_sha256 is not None:
            return self.token_sha256.strip().lower()
        token = Path(self.token_file).expanduser().read_text().strip()
        return hashlib.sha256(token.encode()).hexdigest()


class Config(BaseModel):
    host: str = "127.0.0.1"
    port: int = 8010
    state_dir: str = "~/.local/share/memory-gateway"
    arms: list[str] = Field(default_factory=lambda: ["graphiti"])
    hindsight_url: str = "http://127.0.0.1:8011"
    hindsight_bank: str = "memory-eval"
    hindsight_latest_only: bool = True
    bedrock_model: str = "us.anthropic.claude-haiku-4-5-20251001-v1:0"
    aws_region: str = "us-east-1"
    entity_model: str = "us.anthropic.claude-haiku-4-5-20251001-v1:0"
    entity_timeout_s: float = 3.0
    cognee_url: str = "http://127.0.0.1:8012"
    wiki_source: str = "~/llm-wiki"
    arm_sources: dict[str, list[str]] = Field(default_factory=dict)
    exclude_patterns: list[str] = Field(default_factory=list)
    arm_timeout_s: float = 20.0
    # budget of one arm's provenance lookup (sandbox labelling) after its recall; on expiry
    # the memories are returned unlabelled
    label_timeout_s: float = 2.0
    ingest_timeout_s: float = 300.0
    # per-call budget of a revocation's forget: it may queue behind an ingest holding the
    # arm's lock, so it must exceed ingest_timeout_s + arm_timeout_s
    revoke_timeout_s: float = 330.0
    # overall deadline of one revocation request, in (0, REVOKE_CLIENT_TIMEOUT_S): the pi
    # extension gives up after that long. With the defaults this deadline, not
    # revoke_timeout_s, is what limits a request; items not finished by then stay unsettled and are reported as
    # pending, and a retry only asks what is still open
    revoke_deadline_s: float = 50.0
    owner_user: str = DEFAULT_OWNER_USER
    tokens: list[TokenConfig] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_revoke_deadline(self) -> "Config":
        if not 0 < self.revoke_deadline_s < REVOKE_CLIENT_TIMEOUT_S:
            raise ValueError(
                f"revoke_deadline_s must be above 0 and below the client timeout "
                f"({REVOKE_CLIENT_TIMEOUT_S:g} s), got {self.revoke_deadline_s}"
            )
        return self

    @model_validator(mode="after")
    def _check_scopes(self) -> "Config":
        check_user(self.owner_user)
        for t in self.tokens:
            if t.kind == "sandbox":
                # strict even for the owner user: only unbound tokens may use other names
                check_project(t.project)
                check_user(t.user or self.owner_user)
        return self

    @property
    def state_path(self) -> Path:
        return Path(self.state_dir).expanduser()

    @property
    def wiki_path(self) -> Path:
        return Path(self.wiki_source).expanduser()


def default_config_path() -> Path:
    return Path(
        os.environ.get("MEMORY_GATEWAY_CONFIG", "~/.config/memory-gateway/config.json")
    ).expanduser()


def load_config(path: Path | None = None) -> Config:
    path = path or default_config_path()
    if path.exists():
        return Config(**json.loads(path.read_text()))
    return Config()


def ensure_state_dir(config: Config) -> Path:
    p = config.state_path
    p.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(p, 0o700)
    return p
