# zitadel

ZITADEL v4.20.3 identity provider with PostgreSQL on homelab k3s.

Purpose: single identity per person in the homelab — local login (password, passkey, 2FA) or linked external identity (GitHub). Apps talk to ZITADEL via OIDC.

## Upstream facts

| Question | Answer | Source |
|----------|--------|--------|
| Latest release | v4.20.3 (published 2026-11-13) | <https://github.com/zitadel/zitadel/releases/tag/v4.20.3> |
| Image tag and digest (core) | `ghcr.io/zitadel/zitadel:v4.20.3@sha256:1b30fea7ed88826dc0a98dacee4e2f2c8b05201fd26f5e4cb5386615b29f7638` | <https://github.com/zitadel/zitadel/releases/tag/v4.20.3> |
| In-container HTTP port | `8080` (`ZITADEL_PORT` default) | <https://zitadel.com/docs/self-hosting/manage/configure/configure> (defaults.yaml: `Port: 8080`) |
| Components | Single binary — the `zitadel` command handles API (port 8080), gRPC, and UI. Login V2 is a Next.js app on port 3000, running on its own container image (`ghcr.io/zitadel/zitadel-login`) with its own entrypoint. | <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/values.yaml> (login.image.repository = `ghcr.io/zitadel/zitadel-login`) + <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/deployment_login.yaml> (login has no command override) + <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/zitadel.go> (lines 58-68: no `login` subcommand) |
| Database | PostgreSQL 14–18 | <https://zitadel.com/docs/self-hosting/manage/database> |
| Init phase | `zitadel init` creates DB user + database + schemas (idempotent). `zitadel init schema` skips provisioning (managed DB). | <https://zitadel.com/docs/self-hosting/manage/updating_scaling#the-init-phase> |
| Setup phase | `zitadel setup --masterkeyFromEnv --config /config/zitadel.yaml` creates first instance/org/human (idempotent). The `--config` flag is mandatory for ExternalDomain, ExternalPort, TLS settings. FirstInstance settings (org name, admin user, email, password, PasswordChangeRequired) are passed via `ZITADEL_` environment variables — `zitadel setup` reads FirstInstance from `ZITADEL_` env vars only (NewSteps at cmd/setup/config.go:205-217 ignores the config file for FirstInstance). | <https://zitadel.com/docs/self-hosting/manage/updating_scaling#the-setup-phase> + <https://raw.githubusercontent.com/zitadel/zitadel/v4.20.3/cmd/setup/steps.yaml> (env annotations for FirstInstance) + <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/setup/config.go> (lines 205-217: NewSteps reads from `ZITADEL_` prefix) |
| Runtime | `/app/zitadel start --masterkeyFromEnv --config /config/zitadel.yaml` (the Dockerfile ENTRYPOINT is `/app/zitadel`; the root command at cmd/zitadel.go:41 requires a subcommand) | <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/zitadel.go> (lines 41-43: `RunE: ... return errors.New("no additional command provided")`) + <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/start/start.go> + <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/zitadel.go> (line 56: `StringArrayVar(&configFiles, "config", ...)`; line 97: `initConfig` merges them) |
| Login V2 | Requires Login V2 for the console login to work (ZITADEL v4.20.3 requires it). Login V2 is a Next.js app running on its own image (`ghcr.io/zitadel/zitadel-login:v4.20.3`), on port 3000. Authenticated to the core via X.509 certificate-based JWT (SystemAPIUsers mechanism). The console at `/ui/console` uses the login UI at `/ui/v2/login`. | <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/values.yaml> (login.image.repository = `ghcr.io/zitadel/zitadel-login`) + <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/deployment_login.yaml> + <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/secret_login-service-key.yaml> + <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/_helpers.tpl> (loginServiceKeySecretName, SystemAPIUsers.login-client injection) |
| Login V2 container port | `3000` (Next.js app) | <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/_helpers.tpl> (`login.containerPort: 3000`) |
| Login V2 Service port | `8090` (exposed to the gateway; targetPort 3000) | <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/values.yaml> (`login.service.port: 8090`) |
| Login V2 image | `ghcr.io/zitadel/zitadel-login:v4.20.3@sha256:8f730428dfd65cd8979d07ef4e34a59d44978e956692b7dbbc3bba4e4abb4f92` | <https://github.com/zitadel/zitadel/releases/tag/v4.20.3> (login tag = `.Chart.AppVersion` = `v4.20.3`) + Registry API of ghcr.io (image_digest tool) |
| Login V2 probes | Liveness: `/ui/v2/login/healthy`; Readiness: `/ui/v2/login/ready` (both on port 3000) | <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/_helpers.tpl> (`login.livenessProbePath`, `login.readinessProbePath`) |
| Login V2 env vars | `NEXT_PUBLIC_BASE_PATH=/ui/v2/login`, `ZITADEL_EXTERNALDOMAIN` (from env var), `ZITADEL_SESSION_COOKIE_SECRET` (from secret). The `.env` file (mounted at `/.env-file/`) adds `ZITADEL_LOGINCLIENT_KEYFILE`, `AUDIENCE`, `ZITADEL_API_URL`, `CUSTOM_REQUEST_HEADERS`. | <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/deployment_login.yaml> (env section) + <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/configmap_login.yaml> (.env file contents) |
| TLS mode | `external` — Traefik terminates TLS; ZITADEL uses h2c for backend connections | <https://zitadel.com/docs/self-hosting/manage/tls_modes> |
| Protocol | Management console requires HTTP/2. Backend needs h2c (cleartext HTTP/2) from Traefik. | <https://zitadel.com/docs/self-hosting/manage/http2> ("by default HTTP/2 is always encrypted, but … h2c … is possible through h2c") |
| First admin | Created during `zitadel setup`. Settings passed via `ZITADEL_` environment variables (org name, username, email, password, PasswordChangeRequired). `PasswordChangeRequired: true` forces change at first login. FirstInstance settings do NOT come from the config file — `zitadel setup` reads them from `ZITADEL_` env vars only (NewSteps at cmd/setup/config.go:205-217). The generated password includes special characters because ZITADEL's default password complexity policy requires at least one symbol (internal/command/policy_password_complexity_model.go: Validate method, `HasSymbol` check). | <https://raw.githubusercontent.com/zitadel/zitadel/v4.20.3/cmd/setup/steps.yaml> (env var annotations for FirstInstance fields) + <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/setup/config.go> (lines 205-217: `NewSteps` fills Steps struct from `ZITADEL_` env vars) + <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/command/policy_password_complexity_model.go> (Validate method: checks HasSymbol, HasLowercase, HasUppercase, HasNumber) |
| Password policy | ZITADEL's default password complexity policy requires minimum length 8, at least one lowercase, one uppercase, one number, and one symbol. The Pulumi RandomPassword uses `minSpecial: 1, minUpper: 1, minLower: 1, minNumeric: 1` to guarantee every class by construction. | <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/defaults.yaml> (MinLength: 8) + <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/command/policy_password_complexity_model.go> (Validate method: HasSymbol, HasLowercase, HasUppercase, HasNumber checks) |
| Master key | Encrypts sensitive data at rest; **cannot be changed after first run**. Generated once (`tr -dc A-Za-z0-9 </dev/urandom | head -c 32`). Passed via env `ZITADEL_MASTERKEY` **and** the flag `--masterkeyFromEnv` (cmd/key/masterkey.go:31-48: `MasterKey()` reads the variable only when this flag is set; otherwise it reads a file or the `--masterkey` arg). | <https://zitadel.com/docs/self-hosting/deploy/kubernetes> + <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/key/masterkey.go> (lines 31-48: `MasterKey()` function) |
| Config file | ZITADEL reads config files only from the `--config` flag (cmd/zitadel.go:56). The `ZITADEL_CONFIG` env var is not read by anything. Without `--config`, ExternalDomain, ExternalPort, TLS, and FirstInstance from the ConfigMap are ignored. | <https://zitadel.com/docs/self-hosting/manage/configure/configure> + <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/zitadel.go> (line 56) |
| Upgrade (v4 minor) | Update image, run `zitadel setup` (idempotent, handles migrations). | <https://zitadel.com/docs/self-hosting/manage/updating_scaling> ("The setup phase … takes care of database migrations") |
| Upgrade (v3→v4) | Requires following the v3→v4 migration path (OIDC web key staging). Not applicable for fresh installs. | <https://zitadel.com/docs/self-hosting/manage/upgrade-v3-to-v4> |
| Binary path | `zitadel` resolves to `/app/zitadel` (PATH includes `/app`) | <https://github.com/zitadel/zitadel/blob/v4.20.3/apps/api/Dockerfile> (builder stage: `ENV PATH="/app:${PATH}"`, inherited in final stage) |
| Init container image | N/A — no init container needed. The setup Job depends on the init Job, which confirms the database is ready when `zitadel setup` runs. | <https://zitadel.com/docs/self-hosting/manage/updating_scaling#the-init-phase> (init Job runs `zitadel init schema` first) |
| ExposedWebApp Service port | `80` (listens on port 80, forwards to `targetPort` = args.port = 8080) | `@mrsimpson/homelab-core-components/ExposedWebApp.js` (Service creation: `port: 80`, `targetPort: args.port`) |
| Login V2 init container | wait4x HTTP probe against `http://zitadel:80/debug/ready` (h2c). The URL uses the Service port (80), not the container port (8080). | `@mrsimpson/homelab-core-components/ExposedWebApp.js` (Service creation: `port: 80`) + `charts/zitadel/templates/deployment_login.yaml` (wait4x.image) |
| Service links | All pod specs (Jobs, core Deployment, login Deployment) set `enableServiceLinks: false`. Kubernetes injects `ZITADEL_PORT=tcp://ip:port` when this is true (default); ZITADEL reads all `ZITADEL_*` env vars as config via `viper.AutomaticEnv`, and the tcp:// value fails uint16 parsing, crashing the container. The core Deployment gets this via `createExposedWebApp`'s `enableServiceLinks` option (homelab-core-components 0.2.10, homelab#166). | <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/zitadel.go> (viper.AutomaticEnv with prefix ZITADEL_) + <https://github.com/zitadel/zitadel-charts/blob/main/charts/zitadel/templates/deployment_zitadel.yaml> (enableServiceLinks: false) + <https://github.com/digitaleraluhut/homelab> (ExposedWebApp.enableServiceLinks) |
| Admin API (REST) base path and calls | `/admin/v1`; `POST /idps/templates/_search` (ListProviders), `POST /idps/github`, `PUT /idps/github/{id}`, `GET`/`PUT /policies/login`, `POST /policies/login/idps/_search`, `POST /policies/login/idps` | <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/admin.proto> (line 138; 1754, 1951, 1969, 2739, 2762, 2786, 2811) |
| GitHub provider request | top-level `name`, `clientId`, `clientSecret`, `scopes`, `providerOptions` (`isLinkingAllowed`, `isCreationAllowed`, `isAutoCreation`, `isAutoUpdate`); an update without changes writes no event | <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/idp.proto> (Options, lines 557-577); <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/command/instance_idp_model.go> (line 435) |
| Login policy messages | `GetLoginPolicyResponse.policy`; `UpdateLoginPolicyRequest` has the policy's settings without `isDefault`, factors and `idps` | <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/policy.proto> (LoginPolicy); admin.proto (UpdateLoginPolicyRequest) |
| Service account key file | JSON with `type`, `keyId`, `key` (PEM), `expirationDate`, `userId` | <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/domain/machine_key.go> (lines 62-70) |
| Token for the admin API | JWT RS256, header `kid` = keyId, `iss` = `sub` = userId, `aud` = `https://id.<domain>`; `POST /oauth/v2/token` with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, scope `openid urn:zitadel:iam:org:project:id:zitadel:aud` | <https://github.com/zitadel/zitadel/blob/v4.20.3/apps/docs/content/guides/integrate/service-accounts/private-key-jwt.mdx> (lines 90-177); <https://github.com/zitadel/zitadel/blob/v4.20.3/apps/docs/content/apis/openidoauth/scopes.mdx> (line 32) |
| GitHub OAuth scopes | `read:user` (profile), `user:email` (e-mail addresses) | <https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps> |
| Native gRPC through the tunnel | not supported for public hostnames, hence REST inside the cluster instead of the Pulumi Zitadel provider | <https://developers.cloudflare.com/network/grpc-connections/> (Limitations) |
| SMTP configuration (admin API) | `POST /smtp/_search`, `POST /smtp`, `PUT /smtp/{id}`, `POST /smtp/{id}/_activate`; host as `host:port`; only the active configuration is used; the sender domain check is off by default | <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/admin.proto> (lines 490, 511, 553, 659); <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/command/smtp.go> (lines 68-71); <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/defaults.yaml> (line 1281) |
| Linking an IdP to an existing user | Login V2 shows the link section only right after an e-mail verification in the same browser (`checkUserVerification`), so a verified user cannot link afterwards; the user API adds a link directly: `POST /v2/users/{user_id}/links` with `idpLink` (`idpId`, `userId`, `userName`), `POST /v2/users/{user_id}/links/_search`; GitHub's external user id is the numeric account id | <https://github.com/zitadel/zitadel/blob/v4.20.3/apps/login/src/app/(login)/authenticator/set/page.tsx> (lines 105-123); <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/user/v2/user_service.proto> (lines 1313, 1344); <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/idp/providers/github/github.go> (lines 124-125) |
| Management API (REST) for app sign-in | base path `/management/v1` (the service account's org); `POST /projects/_search`, `POST /projects`, `PUT /projects/{id}`, `POST /projects/{project_id}/roles/_search`, `POST /projects/{project_id}/roles`, `POST /projects/{project_id}/apps/_search`, `POST /projects/{project_id}/apps/oidc`, `PUT /projects/{project_id}/apps/{app_id}/oidc_config`, `POST /actions/_search`, `POST /actions`, `PUT /actions/{id}`, `GET /flows/{type}`, `POST /flows/{flow_type}/trigger/{trigger_type}`, `POST /users/grants/_search`, `POST /users/{user_id}/grants`, `PUT /users/{user_id}/grants/{grant_id}` | <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/management.proto> (line 150 base path; rpcs at 2986, 3098, 3127, 3246, 3276, 3577, 3632, 3753, 8245, 8294, 8319, 8465, 8512, 4547, 4579, 4610) |
| Project and OIDC app fields | `projectRoleAssertion`, `projectRoleCheck` (no role, no sign-in), `hasProjectCheck`; OIDC app: `redirectUris`, `responseTypes` `OIDC_RESPONSE_TYPE_CODE`, `grantTypes`, `appType` `OIDC_APP_TYPE_WEB`, `authMethodType` `OIDC_AUTH_METHOD_TYPE_BASIC`, `idTokenRoleAssertion`, `idTokenUserinfoAssertion`; the add response carries `clientId` and `clientSecret` | management.proto (AddProjectRequest 9950, AddOIDCAppRequest 10292, AddOIDCAppResponse 10405, UpdateOIDCAppConfigRequest 10501); <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/app.proto> (OIDCConfig, enums 235-268); <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/project.proto> (Project, ProjectQuery) |
| Actions for the groups claim | flow "Complement token" = `2`, triggers "Pre Userinfo creation" = `4`, "Pre access token creation" = `5`; `SetTriggerActions` replaces the trigger's action list; Zitadel calls the function named like the action; `ctx.v1.user.grants.grants[]` has `projectId` and `roles`; `api.v1.claims.setClaim` | <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/domain/flow.go> (FlowType, TriggerType iota); management.proto SetTriggerActionsRequest (14398); <https://github.com/zitadel/zitadel/blob/v4.20.3/internal/actions/actions.go> (`vm.Get(name)`); <https://github.com/zitadel/zitadel/blob/v4.20.3/apps/docs/content/apis/actions/complement-token.mdx>; <https://github.com/zitadel/zitadel/blob/v4.20.3/apps/docs/content/apis/actions/objects.mdx> (user grant list) |
| Service account rights for app sign-in | `IAM_OWNER` includes `project.create`/`write`, `project.role.write`, `project.app.write`, `org.action.write`, `org.flow.write`, `user.grant.write` | <https://github.com/zitadel/zitadel/blob/v4.20.3/cmd/defaults.yaml> (InternalAuthZ roles, IAM_OWNER) |
| Configure Job image | `docker.io/library/node:24.22-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5` (registry API, 2026-11-20) | <https://hub.docker.com/_/node> |
| Regenerate an OIDC app client secret | `POST /management/v1/projects/{project_id}/apps/{app_id}/oidc_config/_generate_client_secret`; the response carries only `clientSecret` (no clientId), so the client id is the app's `oidcConfig.clientId`. Marked deprecated upstream in favour of the application service v2 GenerateClientSecret, but present and routable in v4.20.3. | <https://github.com/zitadel/zitadel/blob/v4.20.3/proto/zitadel/management.proto> (rpc RegenerateOIDCClientSecret at line 3932; RegenerateOIDCClientSecretRequest/Response at lines 10667-10680) |
| Kubernetes Secret API | `GET /api/v1/namespaces/{namespace}/secrets/{name}` (read; 404 when missing); `PUT` at that resource path replaces an existing Secret but answers 404 when it is missing — the secret strategy refuses create on update (`AllowCreateOnUpdate() bool { return false }`); `POST /api/v1/namespaces/{namespace}/secrets` creates a missing Secret (409 when one is already there); `Secret.data` values are base64-encoded strings | <https://github.com/kubernetes/kubernetes/blob/v1.34.3/pkg/registry/core/secret/strategy.go> (lines 72-74) + <https://github.com/kubernetes/apiserver/blob/v0.34.3/pkg/registry/generic/registry/store.go> (lines 646-649: an update of a missing object returns NewNotFound, i.e. HTTP 404) + <https://kubernetes.io/docs/reference/using-api/api-concepts/> ("API verbs") |
| RBAC API group of roleRef | a RoleBinding's `roleRef.apiGroup` is `rbac.authorization.k8s.io` (the examples on the RBAC guide set it there); the API server rejects a binding whose roleRef group is wrong | <https://kubernetes.io/docs/reference/access-authn-authz/rbac/> (RoleBinding examples) |
| In-cluster API server access | the API server is the Service `kubernetes` in the default namespace, reachable at `kubernetes.default.svc` over https; the pod's service account token is at `/var/run/secrets/kubernetes.io/serviceaccount/token`, the CA bundle at `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` (verify the server against it) | <https://kubernetes.io/docs/tasks/run-application/access-api-from-pod/> |
| CI RoleBinding rights | the homelab-apps CI may bind only ClusterRole `ci-access:homelab-apps:deployer`, and only in namespaces labelled `homelab/deployer=homelab-apps` (apps create their namespace with that label) | wiki `ci-access-rbac.md` (homelab-wiki) |

## GitHub identity provider and mail

GitHub is a linkable identity provider (homelab#149 step 2): a person keeps one Zitadel user and can log in
with password or GitHub. GitHub never creates users (`isCreationAllowed: false`), and Login V2 cannot
link GitHub to an existing user afterwards; links are therefore config (`zitadel:githubLinks`, below).
Verified end to end on 2026-11-22: the owner signs in with GitHub.

- The Job `zitadel-configure-<hash>` runs `configure/configure.mjs` against the REST admin API inside the
  cluster (`http://zitadel:<service port>`, `Host` = `X-Zitadel-Public-Host` = `id.<domain>`): it creates or
  updates the GitHub provider, allows external identity providers in the default login policy and offers
  GitHub there. Idempotent; Pulumi waits for it, so a failure fails the deploy.
- It runs again when the script changes (the hash is in the name) or when `CONFIGURE_REVISION` in
  `src/index.ts` is raised, e.g. after rotating a value in ESC.
- Credentials come from Pulumi ESC `mrsimpson/homelab/dev` through the ExternalSecret `zitadel-github-idp`:
  `zitadelDeployKey` (the key file of the service account `homelab-deploy`, **base64-encoded as one line**),
  `zitadelGithubClientId`, `zitadelGithubClientSecret`.
- Links: `zitadel:githubLinks` in `Pulumi.dev.yaml` lists Zitadel users and their GitHub account
  (`userId`, numeric `githubId` from `https://api.github.com/users/<login>`, `githubLogin`); the Job adds
  missing links. A change to the list runs the Job again. Users then log in with "sign in with GitHub".
- Add a person: create the user in the console (it shows the Benutzer-ID), look up the numeric GitHub id
  (`curl -s https://api.github.com/users/<login>`, field `id`), add an entry to `zitadel:githubLinks`, open a
  PR. After the deploy, the Job's log says `github link: user <id> linked to <login>`
  (`kubectl -n zitadel logs job/zitadel-configure-<hash>`). Removing an entry does not remove the link.
- Mail: the same Job adds and activates an SMTP configuration for the in-cluster Mailpit
  (`mailpit-smtp.mailpit.svc.cluster.local:1025`, sender `zitadel@<domain>`, no TLS, no auth). Verification
  and password mails are read at `https://mail.<domain>` (apps/mailpit); they never leave the cluster.
- One-time owner steps (done 2026-11-20): GitHub OAuth app with callback `https://id.<domain>/idps/callback`;
  service account `homelab-deploy` with a JSON key and the instance role Instance Owner (`IAM_OWNER`).

## App sign-in (oauth2-proxy through Zitadel)

Step A of homelab#204 (owner decisions 2026-12-15: roles only, role grants in code, no self-registration,
no `admins`). The configure Job also sets up, idempotently:

- Login policy: `allowRegister` off; accounts exist only as the owner creates them.
- Project `homelab-apps` with roles `users` and `developers`; "assert roles" and "check roles on
  authentication" on: a person without a role in the project cannot sign in to the apps.
- One OIDC web app per oauth2-proxy group, `oauth2-proxy-users` and `oauth2-proxy-developers`, with the
  proxy's callback URLs (`https://oauth.<domain>/oauth2/callback`, `https://oauth.<domain>/developers/oauth2/callback`),
  code flow, `client_secret_basic`, roles and user info in the id token.
- Action `homelabGroups` on the flow "Complement token" (pre userinfo, pre access token): puts the user's
  roles in this project into the claim `groups` (a string array), which oauth2-proxy reads.
- Role grants from `zitadel:roleGrants` in `Pulumi.dev.yaml`: `[{ userId, roles }]`. A change runs the Job
  again. A user missing from the list keeps an existing grant; remove one in the console.

The Job logs client ids, never client secrets. The secret from the oauth2-proxy apps' creation is discarded
(the gitea app's goes into a Kubernetes Secret, below).

**Owner steps after the deploy (prepares step B, oauth2-proxy):** in the console, project `homelab-apps`,
each app: generate a new client secret and store client id and secret in ESC `mrsimpson/homelab/dev` (names
are fixed in step B). Grant roles by adding people to `zitadel:roleGrants`.

## Gitea sign-in (implementation step 1)

The Gitea platform (owner's goal 2026-12-29: sign in to Gitea with Zitadel). The configure Job also sets
up, idempotently, the contract with the gitea app (apps/gitea, built separately):

- One more OIDC web app named `gitea` in project `homelab-apps`, redirect URI
  `https://gitea.<domain>/user/oauth2/zitadel/callback` (gitea's ROOT_URL is `https://gitea.<domain>`,
  apps/gitea/src/index.ts), same settings as the oauth2-proxy apps: code flow plus refresh token,
  `client_secret_basic`, `idTokenRoleAssertion` and `idTokenUserinfoAssertion` on. The two
  oauth2-proxy apps are not touched.
- The app's client id and secret go into the Kubernetes Secret `gitea-oidc` in namespace `gitea`, keys
  `client-id` and `client-secret`. The write replaces the Secret with a `PUT` to its resource path,
  or creates it with a `POST` to the collection when the PUT answers 404 (Secrets refuse create on
  update), so every state of (app, Secret) ends with a consistent pair: no app → create it and write
  the Secret from the creation response (a leftover Secret from a deleted app is replaced, not
  rejected with 409); app but Secret missing → Zitadel returns the secret only at creation, so the Job
  regenerates it (`RegenerateOIDCClientSecret`) and writes it; app and Secret both present → nothing
  changes. The Job never logs the secret.
- For that the Job runs as the ServiceAccount `zitadel-configure` in namespace `zitadel` with its token
  mounted (`automountServiceAccountToken: true` for this Job only), and namespace `gitea` binds the
  ClusterRole `ci-access:homelab-apps:deployer` to it (RoleBinding `zitadel-configure`). The homelab-apps
  CI may only bind that ClusterRole, in namespaces labelled `homelab/deployer=homelab-apps` (wiki
  `ci-access-rbac.md`); the gitea app creates its namespace with that label.
- Deploy order: namespace `gitea` must exist (apps/gitea creates it) before this stack deploys, else the
  RoleBinding creation fails. The script reaches the API server at `kubernetes.default.svc` over
  https with the mounted token and CA (Node built-ins only); the API URL and the token/CA paths are env
  (`GITEA_BASE_URL` enables the whole step, `KUBERNETES_API_URL`, `KUBERNETES_TOKEN_FILE`,
  `KUBERNETES_CA_FILE` override the defaults, used by the tests).

## Deployment notes

- No oauth2-proxy in front: ZITADEL is the login itself (`AuthType.NONE`).
- Master key: generated at deploy time by Pulumi, encrypted in the stack's state. Never appears in the repository.
- First admin password: stored in a Kubernetes Secret (`zitadel-first-admin-password`), generated at deploy time from a Pulumi-encrypted secret with `minSpecial: 1, minUpper: 1, minLower: 1, minNumeric: 1` (guarantees every character class required by ZITADEL's default password complexity policy). The owner reads it once at first login (and changes it, because `ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORDCHANGEREQUIRED=true`).
- Database: CloudNativePG via `PostgresInstance`. The init Job bootstraps schemas (`zitadel init schema`); the setup Job creates the first instance (`zitadel setup --masterkeyFromEnv --config /config/zitadel.yaml`).
- Login V2: ZITADEL v4.20.3 requires Login V2 for the console login to work. Login V2 is a Next.js app running on its own image (`ghcr.io/zitadel/zitadel-login:v4.20.3`), on port 3000. It authenticates to the core via X.509 certificate-based JWT (SystemAPIUsers mechanism) — an RSA keypair is generated once with `@pulumi/tls`, stored in a Kubernetes Secret, and mounted into both pods (private key for signing in login, public cert for verification in zitadel).
- Login V2 routing: the core `createExposedWebApp` uses `extraRoutes` to route `/ui/v2/login` to the Login V2 Service (port 8090, targetPort 3000). The longest prefix wins in Gateway API, so `/ui/console` routes to zitadel (port 8080) and `/ui/v2/login` routes to login. Login V2 reads its connection config from a `.env` file mounted at `/.env-file/`, which contains `ZITADEL_LOGINCLIENT_KEYFILE`, `AUDIENCE`, `ZITADEL_API_URL`, and `CUSTOM_REQUEST_HEADERS`.
- Session cookie: the Login UI signs its session cookies with a secret generated at deploy time via `@pulumi/random` (64 characters, no special chars).
- Login V2 init container: waits for the core zitadel to be ready using `wait4x` against `http://zitadel:<service-port>/debug/ready` (h2c), where `<service-port>` is the ExposedWebApp Service port (80, derived from `app.service.spec.ports[0].port`). The login `.env` ConfigMap uses the same port for `ZITADEL_API_URL`.
- Exposure: HTTPS at `id.<domain>` via the Cloudflare Tunnel / Traefik Gateway. The Service uses `appProtocol: h2c` for HTTP/2 to the pod.
- The Deployment runs `/app/zitadel start --masterkeyFromEnv --config /config/zitadel.yaml` (the root command refuses to run without a subcommand; `zitadel start` starts the server: cmd/start/start.go; `--config` is mandatory to read ExternalDomain, TLS, FirstInstance etc. from the ConfigMap: cmd/zitadel.go:56,97).
- Config file: mounted at `/config/zitadel.yaml` from a ConfigMap. Contains ExternalDomain, ExternalPort, ExternalSecure, TLS settings, AND the SystemAPIUsers.login-client entry (public cert path for JWT verification). FirstInstance settings (org name, admin user, email, password, PasswordChangeRequired) are passed as `ZITADEL_` environment variables to the setup Job — not from the config file, because `NewSteps` reads FirstInstance only from `ZITADEL_` env vars (cmd/setup/config.go:205-217).
- Health check: `GET /debug/healthz` on port 8080.
- No persistent storage needed: ZITADEL is stateless; all state is in PostgreSQL.
