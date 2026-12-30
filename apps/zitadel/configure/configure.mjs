// Configures Zitadel through its REST APIs inside the cluster: GitHub as a linkable identity provider,
// the login policy, mail, app sign-in for oauth2-proxy (project, roles, OIDC apps, the groups claim,
// role grants) and the gitea OIDC app, whose client id and secret go into a Kubernetes Secret
// (src/index.ts). Runs in the Job zitadel-configure; idempotent: a second run changes nothing.
// Node built-ins only. Sources (zitadel v4.20.3, Kubernetes API) are in README.md, "## Upstream facts".
import { createSign } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

/** The service account key file (machine_key.go:62-70), from its base64 form in ESC. */
export function decodeKey(base64) {
  const key = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
  for (const f of ['keyId', 'key', 'userId']) if (!key[f]) throw new Error(`deploy key: field ${f} missing`);
  return key;
}

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** JWT for the jwt-bearer grant (private-key-jwt.mdx): RS256, kid = keyId, iss = sub = userId, aud = issuer. */
export function assertion(key, issuer, now = Math.floor(Date.now() / 1000)) {
  const head = b64url({ alg: 'RS256', kid: key.keyId });
  const body = b64url({ iss: key.userId, sub: key.userId, aud: issuer, iat: now, exp: now + 300 });
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(key.key).toString('base64url');
  return `${head}.${body}.${sig}`;
}

/** Body of AddGitHubProviderRequest / UpdateGitHubProviderRequest (admin.proto), JSON names. */
export function githubProvider(clientId, clientSecret) {
  return {
    name: 'GitHub',
    clientId,
    clientSecret,
    scopes: ['read:user', 'user:email'],
    providerOptions: { isLinkingAllowed: true, isCreationAllowed: false, isAutoCreation: false, isAutoUpdate: true },
  };
}

/** ListProvidersRequest: providers named exactly "GitHub". */
export const providerQuery = {
  queries: [{ idpNameQuery: { name: 'GitHub', method: 'TEXT_QUERY_METHOD_EQUALS' } }],
};

/** The id of the GitHub provider in a ListProvidersResponse, or undefined. */
export function findGithub(list) {
  return (list.result ?? []).find((p) => p.name === 'GitHub' && p.config?.github)?.id;
}

const DURATIONS = [
  'passwordCheckLifetime',
  'externalLoginCheckLifetime',
  'mfaInitSkipLifetime',
  'secondFactorCheckLifetime',
  'multiFactorCheckLifetime',
];
const FLAGS = [
  'allowUsernamePassword',
  'allowRegister',
  'forceMfa',
  'hidePasswordReset',
  'ignoreUnknownUsernames',
  'allowDomainDiscovery',
  'disableLoginWithEmail',
  'disableLoginWithPhone',
  'forceMfaLocalOnly',
];

/**
 * UpdateLoginPolicyRequest from GetLoginPolicyResponse.policy with external IdPs allowed and
 * self-registration off (owner, homelab#204), or null when both already hold. All other settings are
 * kept as read.
 */
export function loginPolicyUpdate(policy) {
  if (policy.allowExternalIdp === true && policy.allowRegister !== true) return null;
  const req = { allowExternalIdp: true };
  for (const f of FLAGS) req[f] = policy[f] === true;
  req.allowRegister = false;
  for (const d of DURATIONS) if (policy[d] !== undefined) req[d] = policy[d];
  if (policy.passwordlessType !== undefined) req.passwordlessType = policy.passwordlessType;
  if (policy.defaultRedirectUri !== undefined) req.defaultRedirectUri = policy.defaultRedirectUri;
  return req;
}

const SMTP_DESCRIPTION = 'homelab mailpit';

/** AddSMTPConfigRequest / UpdateSMTPConfigRequest for the in-cluster Mailpit (no TLS, no auth). */
export function smtpConfig(host, senderAddress) {
  return { description: SMTP_DESCRIPTION, host, senderAddress, senderName: 'Homelab', tls: false, user: '', replyToAddress: '' };
}

/**
 * What to do with the SMTP configuration, from ListSMTPConfigsResponse: add it, update it when a field
 * differs, activate it when it is not active (Zitadel sends only through the active one).
 */
export function smtpPlan(list, want) {
  const have = (list.result ?? []).find((c) => c.description === SMTP_DESCRIPTION);
  if (!have) return { add: true, update: false, activate: true };
  const differs = ['host', 'senderAddress', 'senderName', 'tls', 'user', 'replyToAddress'].some(
    (f) => (have[f] ?? (typeof want[f] === 'boolean' ? false : '')) !== want[f],
  );
  return { id: have.id, add: false, update: differs, activate: have.state !== 'SMTP_CONFIG_ACTIVE' };
}

/**
 * GitHub links to set, from the JSON list in the Pulumi config: [{ userId, githubId, githubLogin }]
 * (userId: the Zitadel user; githubId: the numeric GitHub account id, as GetID returns it).
 */
export function parseLinks(json) {
  const links = JSON.parse(json || '[]');
  if (!Array.isArray(links)) throw new Error('github links: not a list');
  for (const l of links)
    if (!/^\d+$/.test(String(l.userId ?? '')) || !/^\d+$/.test(String(l.githubId ?? '')) || !l.githubLogin)
      throw new Error(`github links: entry ${JSON.stringify(l)} needs userId, githubId (numbers) and githubLogin`);
  return links.map((l) => ({ userId: String(l.userId), githubId: String(l.githubId), githubLogin: l.githubLogin }));
}

/** AddIDPLinkRequest body (user/v2), or null when ListIDPLinksResponse already links this GitHub account. */
export function idpLinkRequest(existing, idpId, link) {
  if ((existing.result ?? []).some((r) => r.idpId === idpId && r.userId === link.githubId)) return null;
  return { idpLink: { idpId, userId: link.githubId, userName: link.githubLogin } };
}

// App sign-in (homelab#204): oauth2-proxy signs people in through Zitadel. One project, one role per
// oauth2-proxy group, one OIDC web app per group, an Action that puts the roles into a "groups" claim,
// and role grants from the Pulumi config. Management API (/management/v1, the service account's org).

export const PROJECT = 'homelab-apps';
export const ROLES = ['users', 'developers'];

/** AddProjectRequest / UpdateProjectRequest: roles asserted in tokens; no role, no sign-in. */
export function projectSettings() {
  return { name: PROJECT, projectRoleAssertion: true, projectRoleCheck: true, hasProjectCheck: false };
}

/** ListProjectsRequest for the project by exact name. */
export const projectQuery = {
  queries: [{ nameQuery: { name: PROJECT, method: 'TEXT_QUERY_METHOD_EQUALS' } }],
};

/** The project from a ListProjectsResponse, or undefined. */
export const findProject = (list) => (list.result ?? []).find((p) => p.name === PROJECT);

/** Whether a Project differs from the wanted settings. */
export function projectDiffers(project, want = projectSettings()) {
  return ['projectRoleAssertion', 'projectRoleCheck', 'hasProjectCheck'].some((f) => (project[f] === true) !== want[f]);
}

/** AddProjectRoleRequest bodies for the roles a ListProjectRolesResponse lacks. */
export function missingRoles(list) {
  const have = new Set((list.result ?? []).map((r) => r.key));
  return ROLES.filter((r) => !have.has(r)).map((r) => ({ roleKey: r, displayName: r, group: 'oauth2-proxy' }));
}

/**
 * The OIDC apps, one per oauth2-proxy group, with the proxy's callback URLs (homelab
 * packages/core/infrastructure/src/oauth2-proxy/helpers.ts: users at the root, other groups under /<group>).
 */
export function oidcApps(oauthBase) {
  return ROLES.map((group) => ({
    name: `oauth2-proxy-${group}`,
    redirectUri: group === 'users' ? `${oauthBase}/oauth2/callback` : `${oauthBase}/${group}/oauth2/callback`,
  }));
}

/** The OIDC settings of an app (AddOIDCAppRequest without name, UpdateOIDCAppConfigRequest without ids). */
export function oidcConfig(redirectUri) {
  return {
    redirectUris: [redirectUri],
    responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
    grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE', 'OIDC_GRANT_TYPE_REFRESH_TOKEN'],
    appType: 'OIDC_APP_TYPE_WEB',
    authMethodType: 'OIDC_AUTH_METHOD_TYPE_BASIC',
    postLogoutRedirectUris: [],
    version: 'OIDC_VERSION_1_0',
    devMode: false,
    accessTokenType: 'OIDC_TOKEN_TYPE_BEARER',
    accessTokenRoleAssertion: false,
    idTokenRoleAssertion: true,
    idTokenUserinfoAssertion: true,
  };
}

/** ListAppsRequest for one app by exact name. */
export const appQuery = (name) => ({ queries: [{ nameQuery: { name, method: 'TEXT_QUERY_METHOD_EQUALS' } }] });

/** The app from a ListAppsResponse, or undefined. */
export const findApp = (list, name) => (list.result ?? []).find((a) => a.name === name && a.oidcConfig);

/**
 * Whether an app's OIDCConfig differs from the wanted one. The JSON gateway omits default values
 * (false, empty lists, enum value 0), so a missing field counts as its default.
 */
export function oidcDiffers(have, want) {
  const defaults = {
    responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
    grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'],
    appType: 'OIDC_APP_TYPE_WEB',
    authMethodType: 'OIDC_AUTH_METHOD_TYPE_BASIC',
    version: 'OIDC_VERSION_1_0',
    accessTokenType: 'OIDC_TOKEN_TYPE_BEARER',
  };
  return Object.keys(want).some((f) => {
    const w = want[f];
    const h = have[f] ?? defaults[f] ?? (Array.isArray(w) ? [] : typeof w === 'boolean' ? false : '');
    return Array.isArray(w) ? JSON.stringify([...h].sort()) !== JSON.stringify([...w].sort()) : h !== w;
  });
}

export const ACTION = 'homelabGroups';
// Flow "Complement token" and its triggers "Pre Userinfo creation", "Pre access token creation"
// (internal/domain/flow.go: ids are the enum values).
export const FLOW_COMPLEMENT_TOKEN = '2';
export const TRIGGERS = ['4', '5'];

/**
 * The Action: the user's roles in this project as a flat string array claim "groups", which
 * oauth2-proxy reads (--oidc-groups-claim, default "groups"). Zitadel calls the function named like
 * the Action (internal/actions/actions.go: vm.Get(name)).
 */
export function actionScript(projectId) {
  return `function ${ACTION}(ctx, api) {
  var groups = [];
  var grants = ctx.v1.user.grants;
  if (grants != undefined && grants.count > 0) {
    grants.grants.forEach(function (g) {
      if (g.projectId == ${JSON.stringify(projectId)}) {
        g.roles.forEach(function (r) { groups.push(r); });
      }
    });
  }
  api.v1.claims.setClaim('groups', groups);
}
`;
}

/**
 * CreateActionRequest / UpdateActionRequest body (without id). Allowed to fail: the flow runs for every
 * token of the org, the console's too; a failing script then only leaves out "groups", and oauth2-proxy
 * lets nobody in without it.
 */
export const actionBody = (projectId) => ({ name: ACTION, script: actionScript(projectId), timeout: '10s', allowedToFail: true });

/** ListActionsRequest for the Action by exact name. */
export const actionQuery = {
  queries: [{ actionNameQuery: { name: ACTION, method: 'TEXT_QUERY_METHOD_EQUALS' } }],
};

/** The Action from a ListActionsResponse, or undefined. */
export const findAction = (list) => (list.result ?? []).find((a) => a.name === ACTION);

/** Whether an Action differs from the wanted body. */
export const actionDiffers = (have, want) =>
  have.script !== want.script || (have.allowedToFail === true) !== want.allowedToFail || have.timeout !== want.timeout;

/**
 * SetTriggerActionsRequest body for one trigger: the action ids already set there plus ours, or null
 * when ours is set. SetTriggerActions replaces the list, so the others are kept.
 */
export function triggerUpdate(flow, triggerType, actionId) {
  const entry = (flow?.triggerActions ?? []).find((t) => t.triggerType?.id === triggerType);
  const ids = (entry?.actions ?? []).map((a) => a.id);
  if (ids.includes(actionId)) return null;
  return { actionIds: [...ids, actionId] };
}

/**
 * Role grants from the JSON list in the Pulumi config: [{ userId, roles }] (userId: the Zitadel user,
 * as the console shows it; roles: a subset of ROLES). Explicit and reviewable (owner, homelab#204).
 */
export function parseRoleGrants(json) {
  const grants = JSON.parse(json || '[]');
  if (!Array.isArray(grants)) throw new Error('role grants: not a list');
  for (const g of grants) {
    if (!/^\d+$/.test(String(g.userId ?? '')) || !Array.isArray(g.roles) || g.roles.length === 0)
      throw new Error(`role grants: entry ${JSON.stringify(g)} needs userId (number) and roles`);
    const unknown = g.roles.filter((r) => !ROLES.includes(r));
    if (unknown.length) throw new Error(`role grants: unknown roles ${unknown.join(', ')} (known: ${ROLES.join(', ')})`);
  }
  return grants.map((g) => ({ userId: String(g.userId), roles: [...new Set(g.roles)].sort() }));
}

/** ListUserGrantRequest: the grants of one user in the project. */
export const userGrantQuery = (userId, projectId) => ({
  queries: [{ userIdQuery: { userId } }, { projectIdQuery: { projectId } }],
});

/**
 * What to do with one user's grant, from ListUserGrantResponse: add it, update its roles when they
 * differ, or nothing. Roles not in the list are removed by the update; a user missing from the list keeps
 * the grant (removing one is a console step).
 */
export function grantPlan(list, projectId, grant) {
  const have = (list.result ?? []).find((g) => g.projectId === projectId && !g.projectGrantId);
  if (!have) return { add: { projectId, roleKeys: grant.roles } };
  const same = JSON.stringify([...(have.roleKeys ?? [])].sort()) === JSON.stringify(grant.roles);
  return same ? { id: have.id } : { id: have.id, update: { roleKeys: grant.roles } };
}

/** Whether a ListLoginPolicyIDPsResponse already links the provider. */
export const linked = (list, idpId) => (list.result ?? []).some((l) => l.idpId === idpId);

// Gitea sign-in (implementation step 1 of the Gitea platform, owner's goal 2026-12-29): one more OIDC
// web app in the project, and its client id and secret in the Kubernetes Secret gitea-oidc in namespace
// gitea, which the gitea app reads. Zitadel returns the client secret only when the app is created;
// when the app exists but the Secret is missing, the secret is regenerated
// (RegenerateOIDCClientSecret). The Job's service account may write that Secret (RoleBinding in the
// gitea namespace, src/index.ts); the API server is the in-cluster one, reached over https with the
// mounted token and CA.

export const GITEA_APP = 'gitea';
export const GITEA_SECRET_NAMESPACE = 'gitea';
export const GITEA_SECRET_NAME = 'gitea-oidc';
export const K8S_API_DEFAULT = 'https://kubernetes.default.svc';
export const K8S_TOKEN_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/token';
export const K8S_CA_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';

/** Gitea's OAuth2 callback for Zitadel; gitea's ROOT_URL is https://gitea.<domain> (apps/gitea/src/index.ts). */
export const giteaRedirectUri = (giteaBase) => `${giteaBase}/user/oauth2/zitadel/callback`;

/**
 * The Secret to write. The data keys are the ones the gitea app reads (apps/gitea/src/index.ts);
 * Secret.data values are base64 (core/v1 Secret, kubernetes.io API reference).
 */
export function giteaSecret(clientId, clientSecret) {
  const keys = ['client-id', 'client-secret'];
  const values = [clientId, clientSecret];
  const data = Object.fromEntries(keys.map((key, i) => [key, Buffer.from(values[i], 'utf8').toString('base64')]));
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: GITEA_SECRET_NAME, namespace: GITEA_SECRET_NAMESPACE },
    data,
  };
}

/**
 * The one Secret's resource path (read and replace) and its collection path (create).
 */
export const giteaSecretPath = `/api/v1/namespaces/${GITEA_SECRET_NAMESPACE}/secrets/${GITEA_SECRET_NAME}`;
export const giteaSecretsPath = `/api/v1/namespaces/${GITEA_SECRET_NAMESPACE}/secrets`;

/**
 * Write the Secret: replace it when it is there, create it when it is not. PUT to the resource path
 * replaces an existing Secret; for a missing one the API server answers 404, because the secret
 * registry strategy refuses create on update (AllowCreateOnUpdate returns false, kubernetes v1.34.3
 * pkg/registry/core/secret/strategy.go:72-74; the update path then returns NewNotFound,
 * k8s.io/apiserver v0.34.3 pkg/registry/generic/registry/store.go:646-649). So after that 404 the
 * Secret is created with a POST to the collection, which answers 409 when one is already there (API
 * concepts, "API verbs"); that 409 throws, since only a concurrent writer could have created the
 * Secret between the PUT and the POST.
 */
const writeGiteaSecret = async (k8s, clientId, clientSecret) => {
  const body = giteaSecret(clientId, clientSecret);
  const put = await k8sCall(k8s.api, 'PUT', giteaSecretPath, { ...k8s, body });
  if (put.status !== 404) return; // 200: the Secret existed and is replaced
  await k8sCall(k8s.api, 'POST', giteaSecretsPath, { ...k8s, body });
};

/**
 * The Kubernetes connection for the gitea Secret, from the Job's service account mount (token and CA
 * files, the in-cluster API server). Null without GITEA_BASE_URL: the gitea app is then not configured.
 * The API URL and the file paths are env-overridable (the tests point them at their double).
 */
export function k8sContext(env) {
  if (!env.GITEA_BASE_URL) return null;
  // api, the CA bundle that verifies the server, and the service account token file that
  // authenticates the requests (k8sCall). The token is read and trimmed; the file carries a newline.
  const pairs = [
    ['api', env.KUBERNETES_API_URL ?? K8S_API_DEFAULT],
    ['ca', readFileSync(env.KUBERNETES_CA_FILE ?? K8S_CA_FILE)],
    ['auth', readFileSync(env.KUBERNETES_TOKEN_FILE ?? K8S_TOKEN_FILE, 'utf8').trim()],
  ];
  return Object.fromEntries(pairs);
}

/**
 * One request to the Kubernetes API server over https (the mounted CA verifies the server, the service
 * account token authenticates). Unlike call(), a 404 is a result, not an error; any other status >= 300
 * throws. Never puts the request body into an error message.
 */
function k8sCall(api, method, path, { auth, ca, body } = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const headers = { Accept: 'application/json' };
  if (auth) headers.Authorization = `Bearer ${auth}`;
  if (text) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(text);
  }
  const url = new URL(path, api);
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, ca }, (res) => {
      let acc = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (acc += c));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status !== 404)
          return reject(new Error(`${method} ${path}: HTTP ${status} ${acc.slice(0, 500)}`));
        resolve({ status, body: acc ? JSON.parse(acc) : {} });
      });
    });
    req.on('error', reject);
    req.setTimeout(30_000, () => req.destroy(new Error(`${method} ${path}: timeout`)));
    req.end(text);
  });
}

/**
 * The gitea OIDC app and its Kubernetes Secret. The client secret is never logged.
 * The states of (app, Secret), and what each ends with — every one ends with the app and the Secret
 * holding the same client id and a valid secret:
 * - no app, no Secret: create the app; the creation response carries the secret, which goes straight
 *   into the Secret (the PUT finds no Secret to replace — 404 — and the POST creates it).
 * - no app, Secret present (the app was deleted in the console, or an earlier run wrote a Secret and
 *   then failed): create the app; the old Secret holds the deleted app's credentials, and the PUT
 *   replaces it (a POST would be rejected with 409 and every run would fail the same way).
 * - app present, Secret missing (GET 404): nobody knows the app's secret any more, so regenerate it
 *   (the response has only clientSecret; the clientId is the app's) and write the Secret.
 * - app present, config differs: update the config (the secret stays), then the Secret check below.
 * - app and Secret present: nothing changes.
 */
async function giteaApp(m, projectId, env, log, k8s) {
  const config = oidcConfig(giteaRedirectUri(env.GITEA_BASE_URL));
  const app = findApp(await m('POST', `/projects/${projectId}/apps/_search`, appQuery(GITEA_APP)), GITEA_APP);
  if (!app) {
    const res = await m('POST', `/projects/${projectId}/apps/oidc`, { name: GITEA_APP, ...config });
    await writeGiteaSecret(k8s, res.clientId, res.clientSecret);
    log(`oidc app ${GITEA_APP}: created, client id ${res.clientId}; secret ${GITEA_SECRET_NAMESPACE}/${GITEA_SECRET_NAME} written`);
    return;
  }
  if (oidcDiffers(app.oidcConfig, config)) {
    await m('PUT', `/projects/${projectId}/apps/${app.id}/oidc_config`, config);
    log(`oidc app ${GITEA_APP}: updated, client id ${app.oidcConfig.clientId}`);
  } else log(`oidc app ${GITEA_APP}: unchanged, client id ${app.oidcConfig.clientId}`);
  const have = await k8sCall(k8s.api, 'GET', giteaSecretPath, k8s);
  if (have.status !== 404) {
    log(`secret ${GITEA_SECRET_NAMESPACE}/${GITEA_SECRET_NAME}: present`);
    return;
  }
  const res = await m('POST', `/projects/${projectId}/apps/${app.id}/oidc_config/_generate_client_secret`, {});
  await writeGiteaSecret(k8s, app.oidcConfig.clientId, res.clientSecret);
  log(`oidc app ${GITEA_APP}: client secret regenerated, secret ${GITEA_SECRET_NAMESPACE}/${GITEA_SECRET_NAME} written`);
}

/** One request to the core Service with the public host as Host (fetch cannot set Host). */
function call(api, host, method, path, { token, json, form } = {}) {
  const body = json !== undefined ? JSON.stringify(json) : form !== undefined ? new URLSearchParams(form).toString() : '';
  const headers = { Host: host, 'X-Zitadel-Public-Host': host, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) {
    headers['Content-Type'] = json !== undefined ? 'application/json' : 'application/x-www-form-urlencoded';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  const url = new URL(path, api);
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        if (res.statusCode >= 300) return reject(new Error(`${method} ${path}: HTTP ${res.statusCode} ${text.slice(0, 500)}`));
        resolve(text ? JSON.parse(text) : {});
      });
    });
    req.on('error', reject);
    req.setTimeout(30_000, () => req.destroy(new Error(`${method} ${path}: timeout`)));
    req.end(body);
  });
}

export async function main(env = process.env, log = console.log) {
  const host = env.ZITADEL_HOST; // id.<domain>, the instance's ExternalDomain
  const api = env.ZITADEL_API_URL; // http://zitadel:<service port>
  const issuer = `https://${host}`;
  const key = decodeKey(env.ZITADEL_DEPLOY_KEY);

  const tokenRes = await call(api, host, 'POST', '/oauth/v2/token', {
    form: {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      scope: 'openid urn:zitadel:iam:org:project:id:zitadel:aud',
      assertion: assertion(key, issuer),
    },
  });
  const token = tokenRes.access_token;
  log('token: ok');

  const provider = githubProvider(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET);
  let id = findGithub(await call(api, host, 'POST', '/admin/v1/idps/templates/_search', { token, json: providerQuery }));
  if (id) {
    await call(api, host, 'PUT', `/admin/v1/idps/github/${id}`, { token, json: provider });
    log(`identity provider GitHub: updated (${id})`);
  } else {
    id = (await call(api, host, 'POST', '/admin/v1/idps/github', { token, json: provider })).id;
    log(`identity provider GitHub: created (${id})`);
  }

  const { policy } = await call(api, host, 'GET', '/admin/v1/policies/login', { token });
  const update = loginPolicyUpdate(policy ?? {});
  if (update) {
    await call(api, host, 'PUT', '/admin/v1/policies/login', { token, json: update });
    log('login policy: external identity providers allowed, self-registration off');
  } else log('login policy: unchanged (external identity providers allowed, self-registration off)');

  if (linked(await call(api, host, 'POST', '/admin/v1/policies/login/idps/_search', { token, json: {} }), id))
    log('login policy: GitHub already offered');
  else {
    await call(api, host, 'POST', '/admin/v1/policies/login/idps', { token, json: { idpId: id } });
    log('login policy: GitHub offered');
  }

  for (const link of parseLinks(env.GITHUB_LINKS)) {
    const existing = await call(api, host, 'POST', `/v2/users/${link.userId}/links/_search`, { token, json: {} });
    const req = idpLinkRequest(existing, id, link);
    if (req) {
      await call(api, host, 'POST', `/v2/users/${link.userId}/links`, { token, json: req });
      log(`github link: user ${link.userId} linked to ${link.githubLogin}`);
    } else log(`github link: user ${link.userId} already linked to ${link.githubLogin}`);
  }

  const k8s = k8sContext(env);
  if (env.OAUTH_BASE_URL || k8s) await appSignIn(api, host, token, env, log, k8s);

  if (env.SMTP_HOST) {
    const want = smtpConfig(env.SMTP_HOST, env.SMTP_SENDER);
    const plan = smtpPlan(await call(api, host, 'POST', '/admin/v1/smtp/_search', { token, json: {} }), want);
    let smtpId = plan.id;
    if (plan.add) {
      smtpId = (await call(api, host, 'POST', '/admin/v1/smtp', { token, json: want })).id;
      log(`smtp: added (${smtpId})`);
    } else if (plan.update) {
      await call(api, host, 'PUT', `/admin/v1/smtp/${smtpId}`, { token, json: want });
      log(`smtp: updated (${smtpId})`);
    } else log(`smtp: unchanged (${smtpId})`);
    if (plan.activate) {
      await call(api, host, 'POST', `/admin/v1/smtp/${smtpId}/_activate`, { token, json: {} });
      log('smtp: activated');
    }
  }
}

/** Project, roles, OIDC apps, the groups Action and role grants (homelab#204), and the gitea app. Logs no secret. */
async function appSignIn(api, host, token, env, log, k8s = null) {
  const m = (method, path, json) => call(api, host, method, `/management/v1${path}`, { token, json });

  const want = projectSettings();
  let project = findProject(await m('POST', '/projects/_search', projectQuery));
  if (!project) {
    project = { id: (await m('POST', '/projects', want)).id };
    log(`project ${PROJECT}: created (${project.id})`);
  } else if (projectDiffers(project, want)) {
    await m('PUT', `/projects/${project.id}`, want);
    log(`project ${PROJECT}: updated (${project.id})`);
  } else log(`project ${PROJECT}: unchanged (${project.id})`);
  const projectId = project.id;

  for (const role of missingRoles(await m('POST', `/projects/${projectId}/roles/_search`, {}))) {
    await m('POST', `/projects/${projectId}/roles`, role);
    log(`project role ${role.roleKey}: added`);
  }

  for (const { name, redirectUri } of oidcApps(env.OAUTH_BASE_URL)) {
    const config = oidcConfig(redirectUri);
    const app = findApp(await m('POST', `/projects/${projectId}/apps/_search`, appQuery(name)), name);
    if (!app) {
      // The response carries the client secret; it is neither logged nor kept (the owner generates a
      // new one in the console and stores it in ESC).
      const res = await m('POST', `/projects/${projectId}/apps/oidc`, { name, ...config });
      log(`oidc app ${name}: created, client id ${res.clientId}`);
    } else if (oidcDiffers(app.oidcConfig, config)) {
      await m('PUT', `/projects/${projectId}/apps/${app.id}/oidc_config`, config);
      log(`oidc app ${name}: updated, client id ${app.oidcConfig.clientId}`);
    } else log(`oidc app ${name}: unchanged, client id ${app.oidcConfig.clientId}`);
  }

  if (env.GITEA_BASE_URL) await giteaApp(m, projectId, env, log, k8s);

  const body = actionBody(projectId);
  const action = findAction(await m('POST', '/actions/_search', actionQuery));
  let actionId = action?.id;
  if (!action) {
    actionId = (await m('POST', '/actions', body)).id;
    log(`action ${ACTION}: created (${actionId})`);
  } else if (actionDiffers(action, body)) {
    await m('PUT', `/actions/${actionId}`, body);
    log(`action ${ACTION}: updated (${actionId})`);
  } else log(`action ${ACTION}: unchanged (${actionId})`);

  const { flow } = await m('GET', `/flows/${FLOW_COMPLEMENT_TOKEN}`);
  for (const trigger of TRIGGERS) {
    const update = triggerUpdate(flow, trigger, actionId);
    if (update) {
      await m('POST', `/flows/${FLOW_COMPLEMENT_TOKEN}/trigger/${trigger}`, update);
      log(`flow complement token, trigger ${trigger}: ${ACTION} set`);
    } else log(`flow complement token, trigger ${trigger}: ${ACTION} already set`);
  }

  for (const grant of parseRoleGrants(env.ROLE_GRANTS)) {
    const plan = grantPlan(await m('POST', '/users/grants/_search', userGrantQuery(grant.userId, projectId)), projectId, grant);
    if (plan.add) {
      await m('POST', `/users/${grant.userId}/grants`, plan.add);
      log(`role grant: user ${grant.userId} gets ${grant.roles.join(', ')}`);
    } else if (plan.update) {
      await m('PUT', `/users/${grant.userId}/grants/${plan.id}`, plan.update);
      log(`role grant: user ${grant.userId} now has ${grant.roles.join(', ')}`);
    } else log(`role grant: user ${grant.userId} unchanged (${grant.roles.join(', ')})`);
  }
}

// Run when started as a program. A ConfigMap mounts the file through symlinks, and Node resolves the
// main module's URL to the real path, so compare with the real path of argv[1].
const started = process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (started) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
