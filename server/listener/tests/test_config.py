import pytest

from listener.config import ConfigError, load_settings

FAKE_TOKEN = f"{'a' * 10}.{'b' * 10}.{'c' * 10}"

BASE_ENV = {
    "DISCORD_USER_TOKEN": FAKE_TOKEN,
    "SUPABASE_DB_URL": "postgresql://postgres:postgres@127.0.0.1:54332/postgres",
}


def test_parses_id_lists_and_watched_union():
    settings = load_settings(
        {
            **BASE_ENV,
            "DISCORD_ALLOWED_CHANNEL_IDS": "200, 201",
            "DISCORD_ALLOWED_AUTHOR_IDS": "7",
            "DISCORD_RECAP_CHANNEL_IDS": "300",
        }
    )
    assert settings.allowed_channel_ids == {"200", "201"}
    assert settings.watched_channel_ids == {"200", "201", "300"}
    assert settings.is_recap_channel("300")
    assert not settings.is_recap_channel("200")


def test_empty_author_list_allows_everyone():
    settings = load_settings(BASE_ENV)
    assert settings.author_allowed("anyone")

    scoped = load_settings({**BASE_ENV, "DISCORD_ALLOWED_AUTHOR_IDS": "7"})
    assert scoped.author_allowed("7")
    assert not scoped.author_allowed("8")


def test_missing_token_raises():
    with pytest.raises(ConfigError, match="DISCORD_USER_TOKEN"):
        load_settings({"SUPABASE_DB_URL": "postgresql://x/y"})


def test_missing_database_url_raises():
    with pytest.raises(ConfigError, match="SUPABASE_DB_URL"):
        load_settings({"DISCORD_USER_TOKEN": FAKE_TOKEN})


def test_non_digit_id_rejected():
    with pytest.raises(ConfigError, match="digits only"):
        load_settings({**BASE_ENV, "DISCORD_ALLOWED_CHANNEL_IDS": "<#200>"})


def test_token_strips_quotes_and_bearer_prefix():
    token = "a" * 10 + "." + "b" * 10 + "." + "c" * 10
    settings = load_settings({**BASE_ENV, "DISCORD_USER_TOKEN": f'Bearer "{token}"'})
    assert settings.token == token


def test_token_rejects_placeholder():
    with pytest.raises(ConfigError, match="placeholder"):
        load_settings({**BASE_ENV, "DISCORD_USER_TOKEN": "preserve"})


def test_token_rejects_bad_shape():
    with pytest.raises(ConfigError, match="three dot-separated"):
        load_settings({**BASE_ENV, "DISCORD_USER_TOKEN": "not-a-discord-token"})
