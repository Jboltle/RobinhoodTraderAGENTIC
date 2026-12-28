"""Environment-driven configuration.

The Listener reads the same repo-root .env as the TypeScript services and the
same channel/author variables the bot used, so there is exactly one config
surface: SUPABASE_DB_URL, DISCORD_USER_TOKEN, DISCORD_ALLOWED_CHANNEL_IDS,
DISCORD_ALLOWED_AUTHOR_IDS, DISCORD_RECAP_CHANNEL_IDS.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

# server/listener/src/listener/config.py -> repo root is four levels up.
REPO_ROOT = Path(__file__).resolve().parents[4]


class ConfigError(Exception):
    """Raised when the environment is unusable."""


@dataclass(frozen=True)
class Settings:
    token: str
    database_url: str
    allowed_channel_ids: frozenset[str]
    # Empty means every author is allowed, matching isAllowed() in
    # server/src/shared/config.ts.
    allowed_author_ids: frozenset[str]
    recap_channel_ids: frozenset[str]

    @property
    def watched_channel_ids(self) -> frozenset[str]:
        return self.allowed_channel_ids | self.recap_channel_ids

    def is_recap_channel(self, channel_id: str) -> bool:
        return channel_id in self.recap_channel_ids

    def author_allowed(self, author_id: str) -> bool:
        return not self.allowed_author_ids or author_id in self.allowed_author_ids


def _normalize_discord_token(raw: str) -> str:
    """Strip common copy-paste mistakes before Discord login.

    Railway and shell env files often wrap values in quotes or include a Bearer
    prefix; those slip past a plain `.strip()` and surface as LoginFailure.
    """
    text = "".join(raw.strip().split())
    for _ in range(4):
        changed = False
        if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
            text = text[1:-1].strip()
            changed = True
        if text.lower().startswith("bearer"):
            text = text[6:].lstrip().removeprefix(":").lstrip()
            changed = True
        if not changed:
            break
    return text


def _validate_discord_token(token: str) -> None:
    if token.lower() in {"preserve", "changeme", "replace-me", "your-token-here"}:
        raise ConfigError(
            "DISCORD_USER_TOKEN looks like a placeholder, not a real token. "
            "Set a fresh Discord user token in Railway (bot tokens will not work)."
        )
    if "${" in token or token.startswith("$"):
        raise ConfigError(
            "DISCORD_USER_TOKEN looks like an unresolved Railway reference. "
            "Use the Variables UI to set the literal token value."
        )
    # User and bot tokens are three base64-ish segments; this catches obvious typos early.
    if token.count(".") != 2:
        raise ConfigError(
            "DISCORD_USER_TOKEN does not look like a Discord token "
            "(expected three dot-separated segments)."
        )


def _id_list(env: dict[str, str] | os._Environ[str], name: str) -> frozenset[str]:
    """Comma-separated Discord IDs. Digits-only catches pasted mentions/typos."""
    out: set[str] = set()
    for part in (env.get(name) or "").split(","):
        text = part.strip()
        if not text:
            continue
        if not text.isdigit():
            raise ConfigError(f"{name}: {text!r} is not a Discord ID (digits only)")
        out.add(text)
    return frozenset(out)


def load_settings(environ: dict[str, str] | None = None) -> Settings:
    env = os.environ if environ is None else environ

    token = _normalize_discord_token(env.get("DISCORD_USER_TOKEN") or "")
    if not token:
        raise ConfigError(
            "DISCORD_USER_TOKEN is not set. This is a user token (the account reads "
            "as a member); see the README's self-bot risk section before setting it."
        )
    _validate_discord_token(token)

    database_url = (env.get("SUPABASE_DB_URL") or "").strip()
    if not database_url:
        raise ConfigError("SUPABASE_DB_URL is not set")

    return Settings(
        token=token,
        database_url=database_url,
        allowed_channel_ids=_id_list(env, "DISCORD_ALLOWED_CHANNEL_IDS"),
        allowed_author_ids=_id_list(env, "DISCORD_ALLOWED_AUTHOR_IDS"),
        recap_channel_ids=_id_list(env, "DISCORD_RECAP_CHANNEL_IDS"),
    )
