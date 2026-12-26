# Development site

https://app.husainaglobal.org/development runs the development branch. Make changes here first.
Use only test accounts, synthetic data and non-production credentials. This is a separate
Compose project on the same host. Its application containers have an internal-only network.
Only the Nginx gateway publishes a port, bound to 127.0.0.1:3190. Production credentials,
queues, submissions and OAuth grants are never imported. Dot and external sends are disabled.

## Release process

1. Start from the development branch. Commit and push to origin development.
2. Run `bash infra/development/publish.sh` on the deployment Mac with a verified SSH connection.
   It checks the branch and pushed commit and builds the sandbox separately. A push to
   development alone does not rebuild either site.
3. Check the development banner, sign-in, campaign edits and inbox before release.
4. Only after explicit approval, promote the reviewed changes to main. The existing
   GitHub workflow deploys main. Never copy test database volumes into production.

## Host setup

The original sandbox at /opt/gazi-development holds the private .env files in
infra/development. Keep them backed up securely. Never regenerate keys over existing
volumes. The host Nginx site includes limits.conf outside the server and host.conf
inside the HTTPS server. Keep the Compose project name gazi-development stable
to preserve database, queue and upload volumes. Check /development/healthz.
Only remove superseded build directories after checking active container mounts.
Do not run compose down with volume removal.

The app uses a distinct browser storage key. Both URLs share a browser origin, so use
a separate browser profile for testing untrusted code. Password-reset emails and
provider actions cannot leave the isolated network. The workspace owner account is
separate from all production identities. seed.sql is for the test database only.
