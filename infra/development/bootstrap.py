"""Generate independent secrets locally on the development host. Never import live env files."""
import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from pathlib import Path

os.umask(0o077)
os.chdir(Path(__file__).resolve().parent)
if any(Path(p).exists() for p in (".env",".env.api",".env.db",".env.auth")):
    raise SystemExit("Development config already exists")
base="https://app.husainaglobal.org/development"
secret,auth,api,db=[secrets.token_hex(32) for _ in range(4)]
def enc(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")
def key(role):
    body=enc(b'{"alg":"HS256","typ":"JWT"}')+"."+enc(json.dumps({"role":role,"iss":"supabase","exp":int(time.time())+315360000}).encode())
    return body+"."+enc(hmac.digest(secret.encode(),body.encode(),hashlib.sha256))
def save(path,**values):
    with open(path,"x") as output:
        for k,v in values.items():
            print(f"{k}={v}",file=output)
save(".env.db",POSTGRES_PASSWORD=db,DEV_AUTH_PASSWORD=auth,DEV_API_PASSWORD=api)
save(".env.auth",GOTRUE_API_HOST="0.0.0.0",GOTRUE_API_PORT=9999,API_EXTERNAL_URL=base+"/auth/v1",
     GOTRUE_DB_DRIVER="postgres",GOTRUE_DB_DATABASE_URL=f"postgres://supabase_auth_admin:{auth}@db:5432/postgres?sslmode=disable",
     GOTRUE_SITE_URL=base,GOTRUE_JWT_SECRET=secret,GOTRUE_JWT_AUD="authenticated",
     GOTRUE_JWT_DEFAULT_GROUP_NAME="authenticated",GOTRUE_JWT_ADMIN_ROLES="service_role",
     GOTRUE_DISABLE_SIGNUP="true",GOTRUE_EXTERNAL_EMAIL_ENABLED="true",GOTRUE_MAILER_AUTOCONFIRM="true",
     GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED="true",GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI="pg-functions://postgres/app/custom_access_token_hook")
save(".env.api",GAZI_DATABASE_URL=f"postgresql://gazi_api:{api}@db:5432/postgres",
     GAZI_JWT_SECRET=secret,GAZI_GOTRUE_SERVICE_KEY=key("service_role"),GAZI_APP_URL=base,
     GAZI_KEK=base64.b64encode(secrets.token_bytes(32)).decode(),GAZI_ENVIRONMENT="development")
save(".env",DEV_ANON=key("anon"))
