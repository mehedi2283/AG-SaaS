from functools import lru_cache

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    # Secrets come from Docker secrets (/run/secrets/gazi_<field>); env vars GAZI_<FIELD> are for dev only.
    model_config = SettingsConfigDict(env_prefix="GAZI_", secrets_dir="/run/secrets")

    database_dsn: SecretStr  # login role gazi_api: not superuser, not BYPASSRLS
    redis_url: str = "redis://redis:6379/0"
    jwt_secret: SecretStr  # Supabase HS256 secret
    kek: SecretStr  # base64 of 32 random bytes; wraps per-tenant DEKs


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]  # values come from env / secrets files
