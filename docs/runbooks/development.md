# Development site

https://app.husainaglobal.org/development runs the development branch. Make changes here first.
Development uses a one-time copy of production workspace data, owner credentials
and provider settings. Database changes and password changes stay separate after
the copy. The API and workers can reach real provider accounts. Campaign launches,
replies and CRM updates can affect customers. AI calls can incur charges.
Treat development code and data with the same care as production.

The database, signing keys, queues and storage belong to a separate Compose project.
Only the gateway publishes a port, bound to 127.0.0.1:3190. Sessions, pending jobs,
public link access and Dot grants are excluded from the copy.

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
a separate browser profile for testing untrusted code. Auth stays on the private network. Password-reset mail
is unavailable. Keep seed.sql for empty synthetic environments only.
