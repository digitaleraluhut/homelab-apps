import { execFileSync } from 'node:child_process';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error: plain ES module without types (it runs in the Job as is)
import * as cfg from '../configure/configure.mjs';

// The Job's script, against the admin API as admin.proto (zitadel v4.20.3) defines it; README.md,
// "## Upstream facts", names each source.

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyFile = {
  type: 'serviceaccount',
  keyId: 'key-1',
  key: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
  userId: 'user-1',
};
const deployKey = Buffer.from(JSON.stringify(keyFile)).toString('base64');

describe('pure functions', () => {
  it('decodes the base64 key file and checks its fields (machine_key.go:62-70)', () => {
    expect(cfg.decodeKey(deployKey).userId).toBe('user-1');
    expect(() => cfg.decodeKey(Buffer.from('{"keyId":"k"}').toString('base64'))).toThrow(/field key missing/);
  });

  it('signs a jwt-bearer assertion: RS256, kid, iss = sub = userId, aud = issuer (private-key-jwt.mdx)', () => {
    const jwt: string = cfg.assertion(keyFile, 'https://id.example.org', 1000);
    const [h, b, s] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', kid: 'key-1' });
    expect(JSON.parse(Buffer.from(b, 'base64url').toString())).toEqual({
      iss: 'user-1', sub: 'user-1', aud: 'https://id.example.org', iat: 1000, exp: 1300,
    });
    expect(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('builds AddGitHubProviderRequest with linking allowed and no user creation (admin.proto, idp.proto Options)', () => {
    expect(cfg.githubProvider('cid', 'csecret')).toEqual({
      name: 'GitHub',
      clientId: 'cid',
      clientSecret: 'csecret',
      scopes: ['read:user', 'user:email'],
      providerOptions: { isLinkingAllowed: true, isCreationAllowed: false, isAutoCreation: false, isAutoUpdate: true },
    });
  });

  it('finds the GitHub provider in ListProvidersResponse.result only by name and GitHub config', () => {
    expect(cfg.findGithub({})).toBeUndefined();
    expect(cfg.findGithub({ result: [{ id: 'a', name: 'GitHub', config: { google: {} } }] })).toBeUndefined();
    expect(cfg.findGithub({ result: [{ id: 'b', name: 'GitHub', config: { github: { clientId: 'x' } } }] })).toBe('b');
  });

  it('changes the login policy only when external IdPs are not allowed, keeping every other setting', () => {
    expect(cfg.loginPolicyUpdate({ allowExternalIdp: true })).toBeNull();
    const policy = {
      allowUsernamePassword: true, allowRegister: false, allowExternalIdp: false, forceMfa: false,
      passwordlessType: 'PASSWORDLESS_TYPE_ALLOWED', isDefault: true, hidePasswordReset: false,
      ignoreUnknownUsernames: true, defaultRedirectUri: '', passwordCheckLifetime: '864000s',
      externalLoginCheckLifetime: '864000s', mfaInitSkipLifetime: '2592000s', secondFactorCheckLifetime: '64800s',
      multiFactorCheckLifetime: '43200s', secondFactors: [], multiFactors: [], idps: [], allowDomainDiscovery: true,
      disableLoginWithEmail: false, disableLoginWithPhone: false, forceMfaLocalOnly: false,
    };
    const req = cfg.loginPolicyUpdate(policy);
    expect(req.allowExternalIdp).toBe(true);
    // Exactly the fields of UpdateLoginPolicyRequest (admin.proto), nothing read-only like isDefault or idps.
    expect(Object.keys(req).sort()).toEqual([
      'allowDomainDiscovery', 'allowExternalIdp', 'allowRegister', 'allowUsernamePassword', 'defaultRedirectUri',
      'disableLoginWithEmail', 'disableLoginWithPhone', 'externalLoginCheckLifetime', 'forceMfa', 'forceMfaLocalOnly',
      'hidePasswordReset', 'ignoreUnknownUsernames', 'mfaInitSkipLifetime', 'multiFactorCheckLifetime',
      'passwordCheckLifetime', 'passwordlessType', 'secondFactorCheckLifetime',
    ]);
    expect(req.allowRegister).toBe(false);
    expect(req.ignoreUnknownUsernames).toBe(true);
    expect(req.passwordCheckLifetime).toBe('864000s');
  });
});

describe('github links', () => {
  it('reads [{ userId, githubId, githubLogin }] and refuses incomplete entries', () => {
    expect(cfg.parseLinks('')).toEqual([]);
    expect(cfg.parseLinks('[{"userId":"1","githubId":17176678,"githubLogin":"octo"}]')).toEqual([
      { userId: '1', githubId: '17176678', githubLogin: 'octo' },
    ]);
    expect(() => cfg.parseLinks('[{"userId":"1","githubLogin":"octo"}]')).toThrow(/needs userId, githubId/);
    expect(() => cfg.parseLinks('{}')).toThrow(/not a list/);
  });

  it('builds AddIDPLinkRequest (user/v2) with the numeric GitHub id, unless the link exists', () => {
    const link = { userId: '1', githubId: '42', githubLogin: 'octo' };
    expect(cfg.idpLinkRequest({}, 'idp-1', link)).toEqual({ idpLink: { idpId: 'idp-1', userId: '42', userName: 'octo' } });
    expect(cfg.idpLinkRequest({ result: [{ idpId: 'idp-1', userId: '42', userName: 'octo' }] }, 'idp-1', link)).toBeNull();
    expect(cfg.idpLinkRequest({ result: [{ idpId: 'other', userId: '42' }] }, 'idp-1', link)).not.toBeNull();
  });
});

describe('smtp', () => {
  const want = cfg.smtpConfig('mailpit-smtp.mailpit.svc.cluster.local:1025', 'zitadel@example.org');

  it('builds AddSMTPConfigRequest with host:port, no TLS and no user (admin.proto, command/smtp.go)', () => {
    expect(want).toEqual({
      description: 'homelab mailpit', host: 'mailpit-smtp.mailpit.svc.cluster.local:1025',
      senderAddress: 'zitadel@example.org', senderName: 'Homelab', tls: false, user: '', replyToAddress: '',
    });
  });

  it('adds and activates when missing, updates only on a difference, activates when inactive', () => {
    expect(cfg.smtpPlan({}, want)).toEqual({ add: true, update: false, activate: true });
    // Zitadel omits false and empty values in JSON.
    const same = { id: 's1', description: 'homelab mailpit', host: want.host, senderAddress: want.senderAddress, senderName: 'Homelab', state: 'SMTP_CONFIG_ACTIVE' };
    expect(cfg.smtpPlan({ result: [same] }, want)).toEqual({ id: 's1', add: false, update: false, activate: false });
    expect(cfg.smtpPlan({ result: [{ ...same, host: 'old:25' }] }, want).update).toBe(true);
    expect(cfg.smtpPlan({ result: [{ ...same, state: 'SMTP_CONFIG_INACTIVE' }] }, want).activate).toBe(true);
  });
});

describe('app sign-in (homelab#204), pure functions', () => {
  it('project: roles asserted and required, no org check (project.proto Project, management.proto AddProjectRequest)', () => {
    expect(cfg.projectSettings()).toEqual({
      name: 'homelab-apps', projectRoleAssertion: true, projectRoleCheck: true, hasProjectCheck: false,
    });
    expect(cfg.projectDiffers({ name: 'homelab-apps', projectRoleAssertion: true, projectRoleCheck: true })).toBe(false);
    expect(cfg.projectDiffers({ name: 'homelab-apps', projectRoleAssertion: true })).toBe(true);
  });

  it('roles: only users and developers, only the missing ones are added (owner: no admins)', () => {
    expect(cfg.ROLES).toEqual(['users', 'developers']);
    expect(cfg.missingRoles({ result: [{ key: 'users' }] })).toEqual([
      { roleKey: 'developers', displayName: 'developers', group: 'oauth2-proxy' },
    ]);
    expect(cfg.missingRoles({ result: [{ key: 'users' }, { key: 'developers' }] })).toEqual([]);
  });

  it('apps: the oauth2-proxy callback URLs (users at the root, developers under /developers)', () => {
    expect(cfg.oidcApps('https://oauth.example.org')).toEqual([
      { name: 'oauth2-proxy-users', redirectUri: 'https://oauth.example.org/oauth2/callback' },
      { name: 'oauth2-proxy-developers', redirectUri: 'https://oauth.example.org/developers/oauth2/callback' },
    ]);
  });

  it('apps: code flow, web app, client_secret_basic, roles and user info in the id token (app.proto enums)', () => {
    const c = cfg.oidcConfig('https://oauth.example.org/oauth2/callback');
    expect(c).toMatchObject({
      responseTypes: ['OIDC_RESPONSE_TYPE_CODE'], appType: 'OIDC_APP_TYPE_WEB',
      authMethodType: 'OIDC_AUTH_METHOD_TYPE_BASIC', idTokenRoleAssertion: true, idTokenUserinfoAssertion: true,
    });
    expect(c.grantTypes).toContain('OIDC_GRANT_TYPE_AUTHORIZATION_CODE');
    expect(c).not.toHaveProperty('clientSecret');
  });

  it('apps: a config read back with defaults omitted equals the wanted one; a changed URI differs', () => {
    const want = cfg.oidcConfig('https://oauth.example.org/oauth2/callback');
    const readBack = {
      redirectUris: want.redirectUris, grantTypes: [...want.grantTypes].reverse(), clientId: '1@homelab-apps',
      idTokenRoleAssertion: true, idTokenUserinfoAssertion: true,
    };
    expect(cfg.oidcDiffers(readBack, want)).toBe(false);
    expect(cfg.oidcDiffers({ ...readBack, redirectUris: ['https://elsewhere/cb'] }, want)).toBe(true);
    expect(cfg.oidcDiffers({ ...readBack, idTokenUserinfoAssertion: false }, want)).toBe(true);
  });

  it('action: a function named like the action, roles of this project only, claim "groups"', () => {
    const script = cfg.actionScript('p-1');
    expect(script.startsWith(`function ${cfg.ACTION}(ctx, api) {`)).toBe(true);
    expect(cfg.actionBody('p-1')).toMatchObject({ name: cfg.ACTION, allowedToFail: true });
    // Run it as Zitadel would: grants from two projects, only p-1 counts.
    const claims: Record<string, unknown> = {};
    const ctx = { v1: { user: { grants: { count: 2, grants: [
      { projectId: 'p-1', roles: ['users', 'developers'] }, { projectId: 'other', roles: ['admin'] },
    ] } } } };
    const api = { v1: { claims: { setClaim: (k: string, v: unknown) => { claims[k] = v; } } } };
    new Function('ctx', 'api', `${script}\n${cfg.ACTION}(ctx, api);`)(ctx, api);
    expect(claims).toEqual({ groups: ['users', 'developers'] });
    const none: Record<string, unknown> = {};
    new Function('ctx', 'api', `${script}\n${cfg.ACTION}(ctx, api);`)(
      { v1: { user: { grants: { count: 0, grants: [] } } } },
      { v1: { claims: { setClaim: (k: string, v: unknown) => { none[k] = v; } } } },
    );
    expect(none).toEqual({ groups: [] });
  });

  it('flow: complement token (2), triggers pre userinfo (4) and pre access token (5); other actions kept', () => {
    expect(cfg.FLOW_COMPLEMENT_TOKEN).toBe('2');
    expect(cfg.TRIGGERS).toEqual(['4', '5']);
    const flow = { triggerActions: [{ triggerType: { id: '4' }, actions: [{ id: 'a-other' }] }] };
    expect(cfg.triggerUpdate(flow, '4', 'a-1')).toEqual({ actionIds: ['a-other', 'a-1'] });
    expect(cfg.triggerUpdate(flow, '5', 'a-1')).toEqual({ actionIds: ['a-1'] });
    expect(cfg.triggerUpdate({ triggerActions: [{ triggerType: { id: '4' }, actions: [{ id: 'a-1' }] }] }, '4', 'a-1')).toBeNull();
    expect(cfg.triggerUpdate(undefined, '4', 'a-1')).toEqual({ actionIds: ['a-1'] });
  });

  it('role grants: user ids and known roles only', () => {
    expect(cfg.parseRoleGrants('[{"userId":"7","roles":["users","developers","users"]}]')).toEqual([
      { userId: '7', roles: ['developers', 'users'] },
    ]);
    expect(cfg.parseRoleGrants(undefined)).toEqual([]);
    expect(() => cfg.parseRoleGrants('[{"userId":"7","roles":["admins"]}]')).toThrow(/unknown roles admins/);
    expect(() => cfg.parseRoleGrants('[{"userId":"me@example.org","roles":["users"]}]')).toThrow(/userId/);
  });

  it('role grants: add, update only on a different role set, never touch project grants', () => {
    const want = { userId: '7', roles: ['developers', 'users'] };
    expect(cfg.grantPlan({ result: [] }, 'p-1', want)).toEqual({ add: { projectId: 'p-1', roleKeys: ['developers', 'users'] } });
    expect(cfg.grantPlan({ result: [{ id: 'g', projectId: 'p-1', roleKeys: ['users', 'developers'] }] }, 'p-1', want)).toEqual({ id: 'g' });
    expect(cfg.grantPlan({ result: [{ id: 'g', projectId: 'p-1', roleKeys: ['users'] }] }, 'p-1', want)).toEqual({
      id: 'g', update: { roleKeys: ['developers', 'users'] },
    });
    expect(cfg.grantPlan({ result: [{ id: 'pg', projectId: 'p-1', projectGrantId: 'x', roleKeys: [] }] }, 'p-1', want).add).toBeDefined();
  });

  it('login policy: self-registration is switched off even when external IdPs are already allowed', () => {
    expect(cfg.loginPolicyUpdate({ allowExternalIdp: true, allowRegister: true })).toMatchObject({ allowRegister: false });
    expect(cfg.loginPolicyUpdate({ allowExternalIdp: true, allowRegister: false })).toBeNull();
  });
});

describe('gitea sign-in, pure functions', () => {
  it('the callback sits under gitea\u2019s ROOT_URL at /user/oauth2/zitadel/callback (apps/gitea/src/index.ts)', () => {
    expect(cfg.giteaRedirectUri('https://gitea.example.org')).toBe('https://gitea.example.org/user/oauth2/zitadel/callback');
  });

  it('the Secret object: fixed name gitea-oidc in namespace gitea, base64 data keys client-id and client-secret', () => {
    expect(cfg.giteaSecret('cid', 'csecret')).toEqual({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'gitea-oidc', namespace: 'gitea' },
      data: {
        'client-id': Buffer.from('cid').toString('base64'),
        'client-secret': Buffer.from('csecret').toString('base64'),
      },
    });
  });

  it('paths: the Secret is replaced at its resource path and created at the collection', () => {
    // PUT at the resource path replaces an existing Secret; for a missing one the API server answers
    // 404, because the secret strategy refuses create on update (AllowCreateOnUpdate returns false,
    // kubernetes v1.34.3 pkg/registry/core/secret/strategy.go:72-74). The create is therefore a POST
    // to the collection, which answers 409 only when the Secret is already there (API concepts,
    // "API verbs").
    expect(cfg.giteaSecretPath).toBe('/api/v1/namespaces/gitea/secrets/gitea-oidc');
    expect(cfg.giteaSecretsPath).toBe('/api/v1/namespaces/gitea/secrets');
  });

  it('k8sContext: null without GITEA_BASE_URL; the in-cluster defaults, the files env-overridable', () => {
    expect(cfg.k8sContext({})).toBeNull();
    expect(cfg.K8S_API_DEFAULT).toBe('https://kubernetes.default.svc');
    expect(cfg.K8S_TOKEN_FILE).toBe('/var/run/secrets/kubernetes.io/serviceaccount/token');
    expect(cfg.K8S_CA_FILE).toBe('/var/run/secrets/kubernetes.io/serviceaccount/ca.crt');
    const dir = mkdtempSync(path.join(tmpdir(), 'k8s-ctx-'));
    writeFileSync(path.join(dir, 'token'), ' tok \n');
    writeFileSync(path.join(dir, 'ca.crt'), 'ca-pem');
    const c = cfg.k8sContext({
      GITEA_BASE_URL: 'https://gitea.example.org',
      KUBERNETES_TOKEN_FILE: path.join(dir, 'token'),
      KUBERNETES_CA_FILE: path.join(dir, 'ca.crt'),
    });
    expect(c.api).toBe('https://kubernetes.default.svc');
    expect(c.auth).toBe('tok'); // trimmed, as a projected token file carries a newline
    expect(c.ca.toString()).toBe('ca-pem');
  });
});

describe('a run against an admin API double', () => {
  type Seen = { method: string; path: string; host?: string; pub?: string; auth?: string; body: string };
  const seen: Seen[] = [];
  const state = { providers: [] as any[], allowExternalIdp: false, allowRegister: true, links: [] as string[], refuse: false, smtp: [] as any[], userLinks: [] as any[],
    projects: [] as any[], roles: [] as any[], apps: [] as any[], actions: [] as any[], triggers: {} as Record<string, string[]>, grants: [] as any[], regens: 0 };
  let server: http.Server;
  let api = '';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '', path: req.url ?? '', host: req.headers.host,
          pub: req.headers['x-zitadel-public-host'] as string, auth: req.headers.authorization, body,
        });
        const json = (o: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
        const route = `${req.method} ${req.url}`;
        if (state.refuse) { res.statusCode = 400; return res.end('{"message":"Errors.Invalid.Argument"}'); }
        if (route === 'POST /oauth/v2/token') return json({ access_token: 'tok', token_type: 'Bearer' });
        if (req.headers.authorization !== 'Bearer tok') { res.statusCode = 401; return res.end('{}'); }
        if (route === 'POST /admin/v1/idps/templates/_search') return json({ result: state.providers });
        if (route === 'POST /admin/v1/idps/github') {
          state.providers.push({ id: 'idp-1', name: 'GitHub', config: { github: { clientId: JSON.parse(body).clientId } } });
          return json({ id: 'idp-1' });
        }
        if (route === 'PUT /admin/v1/idps/github/idp-1') return json({});
        if (route === 'GET /admin/v1/policies/login') return json({ policy: { allowExternalIdp: state.allowExternalIdp, allowRegister: state.allowRegister } });
        if (route === 'PUT /admin/v1/policies/login') {
          ({ allowExternalIdp: state.allowExternalIdp, allowRegister: state.allowRegister } = JSON.parse(body));
          return json({});
        }
        if (route === 'POST /admin/v1/policies/login/idps/_search') return json({ result: state.links.map((idpId) => ({ idpId })) });
        if (route === 'POST /admin/v1/policies/login/idps') {
          if (state.links.includes(JSON.parse(body).idpId)) { res.statusCode = 409; return res.end('{"message":"already exists"}'); }
          state.links.push(JSON.parse(body).idpId);
          return json({});
        }
        if (route === 'POST /v2/users/7/links/_search') return json({ result: state.userLinks });
        if (route === 'POST /v2/users/7/links') { state.userLinks.push(JSON.parse(body).idpLink); return json({}); }
        if (route === 'POST /admin/v1/smtp/_search') return json({ result: state.smtp });
        if (route === 'POST /admin/v1/smtp') { state.smtp.push({ ...JSON.parse(body), id: 'smtp-1', state: 'SMTP_CONFIG_INACTIVE' }); return json({ id: 'smtp-1' }); }
        if (route === 'POST /admin/v1/smtp/smtp-1/_activate') { state.smtp[0].state = 'SMTP_CONFIG_ACTIVE'; return json({}); }
        // Management API (management.proto, base path /management/v1); defaults are omitted on read.
        const b = body ? JSON.parse(body) : {};
        if (route === 'POST /management/v1/projects/_search') return json({ result: state.projects });
        if (route === 'POST /management/v1/projects') { state.projects.push({ id: 'p-1', ...b }); return json({ id: 'p-1' }); }
        if (route === 'POST /management/v1/projects/p-1/roles/_search') return json({ result: state.roles });
        if (route === 'POST /management/v1/projects/p-1/roles') { state.roles.push({ key: b.roleKey }); return json({}); }
        if (route === 'POST /management/v1/projects/p-1/apps/_search')
          return json({ result: state.apps.filter((a) => a.name === b.queries[0].nameQuery.name) });
        if (route === 'POST /management/v1/projects/p-1/apps/oidc') {
          const id = `app-${state.apps.length + 1}`;
          const { name, ...config } = b;
          state.apps.push({ id, name, oidcConfig: { ...config, clientId: `${id}@homelab-apps`, devMode: undefined, accessTokenRoleAssertion: undefined } });
          return json({ appId: id, clientId: `${id}@homelab-apps`, clientSecret: 'oidc-secret-value' });
        }
        // RegenerateOIDCClientSecret (management.proto): the response carries only the new clientSecret.
        const regen = route.match(/^POST \/management\/v1\/projects\/p-1\/apps\/(app-\d+)\/oidc_config\/_generate_client_secret$/);
        if (regen) {
          if (!state.apps.some((a) => a.id === regen[1])) { res.statusCode = 404; return res.end('{}'); }
          state.regens += 1;
          return json({ clientSecret: `regenerated-${state.regens}` });
        }
        if (route === 'POST /management/v1/actions/_search') return json({ result: state.actions });
        if (route === 'POST /management/v1/actions') { state.actions.push({ id: 'a-1', ...b }); return json({ id: 'a-1' }); }
        if (route === 'GET /management/v1/flows/2')
          return json({ flow: { triggerActions: Object.entries(state.triggers).map(([id, ids]) => ({ triggerType: { id }, actions: ids.map((i) => ({ id: i })) })) } });
        const trig = route.match(/^POST \/management\/v1\/flows\/2\/trigger\/(\d)$/);
        if (trig) { state.triggers[trig[1]] = b.actionIds; return json({}); }
        if (route === 'POST /management/v1/users/grants/_search') return json({ result: state.grants });
        if (route === 'POST /management/v1/users/7/grants') { state.grants.push({ id: 'g-1', userId: '7', ...b }); return json({ userGrantId: 'g-1' }); }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const env = () => ({
    ZITADEL_HOST: 'id.example.org', ZITADEL_API_URL: api, ZITADEL_DEPLOY_KEY: deployKey,
    GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csecret',
    SMTP_HOST: 'mailpit-smtp.mailpit.svc.cluster.local:1025', SMTP_SENDER: 'zitadel@example.org',
    GITHUB_LINKS: '[{"userId":"7","githubId":"42","githubLogin":"octo"}]',
    OAUTH_BASE_URL: 'https://oauth.example.org', ROLE_GRANTS: '[{"userId":"7","roles":["users","developers"]}]',
  });

  // The Kubernetes API double (https, verified against the CA file the script reads): the gitea
  // Secret and every request it saw. The certificate covers 127.0.0.1 (openssl, as in the cluster
  // where the API server\u2019s certificate is verified against the mounted ca.crt).
  const k8s = { secret: null as any, seen: [] as { method: string; path: string; auth?: string; body: string }[] };
  let k8sServer: https.Server;
  let k8sApi = '';
  let tokenFile = '';
  let caFile = '';

  beforeAll(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'k8s-tls-'));
    const sh = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
    sh(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2',
      '-subj', '/CN=test-ca', '-addext', 'basicConstraints=critical,CA:TRUE']);
    sh(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=kubernetes.default.svc']);
    writeFileSync(path.join(dir, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n');
    sh(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2',
      '-extfile', 'ext.cnf', '-out', 'server.crt']);
    tokenFile = path.join(dir, 'token');
    writeFileSync(tokenFile, 'k8s-token\n');
    caFile = path.join(dir, 'ca.crt');

    k8sServer = https.createServer(
      { key: readFileSync(path.join(dir, 'server.key')), cert: readFileSync(path.join(dir, 'server.crt')) },
      (req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          k8s.seen.push({ method: req.method ?? '', path: req.url ?? '', auth: req.headers.authorization, body });
          const json = (status: number, o: unknown) => {
            res.statusCode = status;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(o));
          };
          if (req.headers.authorization !== 'Bearer k8s-token') return json(401, { kind: 'Status' });
          if (req.method === 'GET' && req.url === cfg.giteaSecretPath)
            return k8s.secret ? json(200, k8s.secret) : json(404, { kind: 'Status', status: 'Failure', reason: 'NotFound' });
          // PUT at the resource path replaces an existing Secret; for a missing one it answers 404,
          // as the API server does: the secret strategy refuses create on update (AllowCreateOnUpdate
          // returns false, kubernetes v1.34.3 pkg/registry/core/secret/strategy.go:72-74; the update
          // path returns NewNotFound, k8s.io/apiserver v0.34.3
          // pkg/registry/generic/registry/store.go:646-649).
          if (req.method === 'PUT' && req.url === cfg.giteaSecretPath) {
            if (!k8s.secret) return json(404, { kind: 'Status', status: 'Failure', reason: 'NotFound' });
            k8s.secret = JSON.parse(body);
            return json(200, k8s.secret);
          }
          // POST to the collection creates a missing Secret (201); 409 when one is already there
          // (API concepts, "API verbs").
          if (req.method === 'POST' && req.url === cfg.giteaSecretsPath) {
            if (k8s.secret) return json(409, { kind: 'Status', status: 'Failure', reason: 'AlreadyExists' });
            k8s.secret = JSON.parse(body);
            return json(201, k8s.secret);
          }
          return json(404, { kind: 'Status', status: 'Failure', reason: 'NotFound' });
        });
      },
    );
    await new Promise<void>((r) => k8sServer.listen(0, '127.0.0.1', r));
    k8sApi = `https://127.0.0.1:${(k8sServer.address() as AddressInfo).port}`;
  });
  afterAll(() => k8sServer.close());

  const giteaEnv = () => ({
    ...env(),
    GITEA_BASE_URL: 'https://gitea.example.org',
    KUBERNETES_API_URL: k8sApi,
    KUBERNETES_TOKEN_FILE: tokenFile,
    KUBERNETES_CA_FILE: caFile,
  });

  it('creates the provider, allows external IdPs and offers GitHub; the public host on every request', async () => {
    const log: string[] = [];
    await cfg.main(env(), (l: string) => log.push(l));
    expect(log).toEqual([
      'token: ok',
      'identity provider GitHub: created (idp-1)',
      'login policy: external identity providers allowed, self-registration off',
      'login policy: GitHub offered',
      'github link: user 7 linked to octo',
      'project homelab-apps: created (p-1)',
      'project role users: added',
      'project role developers: added',
      'oidc app oauth2-proxy-users: created, client id app-1@homelab-apps',
      'oidc app oauth2-proxy-developers: created, client id app-2@homelab-apps',
      'action homelabGroups: created (a-1)',
      'flow complement token, trigger 4: homelabGroups set',
      'flow complement token, trigger 5: homelabGroups set',
      'role grant: user 7 gets developers, users',
      'smtp: added (smtp-1)',
      'smtp: activated',
    ]);
    expect(seen.every((s) => s.host === 'id.example.org' && s.pub === 'id.example.org')).toBe(true);
    const token = new URLSearchParams(seen[0].body);
    expect(token.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(token.get('scope')).toBe('openid urn:zitadel:iam:org:project:id:zitadel:aud');
    expect(JSON.parse(seen[1].body)).toEqual(cfg.providerQuery);
    expect(JSON.parse(seen[2].body).clientSecret).toBe('csecret');
    expect(log.join(' ')).not.toContain('csecret');
    expect(log.join(' ')).not.toContain('oidc-secret-value');
    expect(state.allowRegister).toBe(false);
    expect(state.apps.map((a) => a.oidcConfig.redirectUris)).toEqual([
      ['https://oauth.example.org/oauth2/callback'], ['https://oauth.example.org/developers/oauth2/callback'],
    ]);
  });

  it('is idempotent: a second run updates the provider and changes nothing else', async () => {
    seen.length = 0;
    const log: string[] = [];
    await cfg.main(env(), (l: string) => log.push(l));
    expect(log).toEqual([
      'token: ok',
      'identity provider GitHub: updated (idp-1)',
      'login policy: unchanged (external identity providers allowed, self-registration off)',
      'login policy: GitHub already offered',
      'github link: user 7 already linked to octo',
      'project homelab-apps: unchanged (p-1)',
      'oidc app oauth2-proxy-users: unchanged, client id app-1@homelab-apps',
      'oidc app oauth2-proxy-developers: unchanged, client id app-2@homelab-apps',
      'action homelabGroups: unchanged (a-1)',
      'flow complement token, trigger 4: homelabGroups already set',
      'flow complement token, trigger 5: homelabGroups already set',
      'role grant: user 7 unchanged (developers, users)',
      'smtp: unchanged (smtp-1)',
    ]);
    expect(seen.map((s) => `${s.method} ${s.path}`)).not.toContain('POST /admin/v1/policies/login/idps');
  });

  it('fails with the status and the answer when a call is refused', async () => {
    state.refuse = true;
    await expect(cfg.main(env(), () => {})).rejects.toThrow(/POST \/oauth\/v2\/token: HTTP 400 .*Errors.Invalid.Argument/);
    state.refuse = false;
  });

  it('gitea: no app yet — creates it and writes client id and secret into the Secret, never logging the secret', async () => {
    const log: string[] = [];
    await cfg.main(giteaEnv(), (l: string) => log.push(l));
    expect(log).toContain('oidc app gitea: created, client id app-3@homelab-apps; secret gitea/gitea-oidc written');
    // The two oauth2-proxy apps stay as they were.
    expect(log).toContain('oidc app oauth2-proxy-users: unchanged, client id app-1@homelab-apps');
    expect(log).toContain('oidc app oauth2-proxy-developers: unchanged, client id app-2@homelab-apps');
    expect(state.apps.map((a) => a.oidcConfig.redirectUris)).toContainEqual(['https://gitea.example.org/user/oauth2/zitadel/callback']);
    // The Secret did not exist: the PUT to its resource path answered 404 (the double, like the API
    // server, refuses create on update) and the POST to the collection created it, with the creation
    // response\u2019s client id and secret. If the write went back to PUT alone, the double would have
    // written nothing and the assertions below would fail.
    expect(k8s.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      `PUT ${cfg.giteaSecretPath}`, `POST ${cfg.giteaSecretsPath}`,
    ]);
    expect(k8s.seen.every((s) => s.auth === 'Bearer k8s-token')).toBe(true);
    const written = k8s.secret;
    expect(written.metadata).toEqual({ name: 'gitea-oidc', namespace: 'gitea' });
    expect(Buffer.from(written.data['client-id'], 'base64').toString()).toBe('app-3@homelab-apps');
    expect(Buffer.from(written.data['client-secret'], 'base64').toString()).toBe('oidc-secret-value');
    expect(log.join(' ')).not.toContain('oidc-secret-value');
  });

  it('gitea: app and Secret present — only a GET of the Secret, nothing changes', async () => {
    k8s.seen.length = 0;
    const log: string[] = [];
    await cfg.main(giteaEnv(), (l: string) => log.push(l));
    expect(log).toContain('oidc app gitea: unchanged, client id app-3@homelab-apps');
    expect(log).toContain('secret gitea/gitea-oidc: present');
    expect(k8s.seen.map((s) => `${s.method} ${s.path}`)).toEqual([`GET ${cfg.giteaSecretPath}`]);
    expect(state.regens).toBe(0);
    expect(seen.some((s) => s.path.includes('_generate_client_secret'))).toBe(false);
  });

  it('gitea: app present but the Secret missing — regenerate the secret and write it with the app\u2019s client id', async () => {
    k8s.secret = null;
    k8s.seen.length = 0;
    const log: string[] = [];
    await cfg.main(giteaEnv(), (l: string) => log.push(l));
    expect(log).toContain('oidc app gitea: unchanged, client id app-3@homelab-apps');
    expect(log.some((l) => l.includes('client secret regenerated') && l.includes('gitea/gitea-oidc written'))).toBe(true);
    expect(seen.filter((s) => s.path.endsWith('/oidc_config/_generate_client_secret')).map((s) => s.path))
      .toEqual(['/management/v1/projects/p-1/apps/app-3/oidc_config/_generate_client_secret']);
    // The Secret is missing: the PUT to its resource path answers 404 and the POST creates it, as in
    // the fresh install.
    expect(k8s.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      `GET ${cfg.giteaSecretPath}`, `PUT ${cfg.giteaSecretPath}`, `POST ${cfg.giteaSecretsPath}`,
    ]);
    const written = k8s.secret;
    expect(Buffer.from(written.data['client-id'], 'base64').toString()).toBe('app-3@homelab-apps');
    expect(Buffer.from(written.data['client-secret'], 'base64').toString()).toBe('regenerated-1');
    expect(log.join(' ')).not.toContain('regenerated-1');
  });

  it('gitea: no app but the Secret present (the app was deleted in the console) \u2014 the old Secret is replaced, not rejected with 409', async () => {
    // The state a create-only write could not handle: the app is gone while Secret gitea/gitea-oidc
    // still holds the deleted app\u2019s credentials. The Secret exists, so the PUT replaces it (200,
    // no POST) and the run ends with a consistent pair instead of failing on 409 on every later run.
    k8s.secret = {
      apiVersion: 'v1', kind: 'Secret',
      metadata: { name: 'gitea-oidc', namespace: 'gitea' },
      data: {
        'client-id': Buffer.from('app-3@homelab-apps').toString('base64'),
        'client-secret': Buffer.from('deleted-app-secret').toString('base64'),
      },
    };
    state.apps = state.apps.filter((a) => a.name !== 'gitea');
    k8s.seen.length = 0;
    const log: string[] = [];
    await cfg.main(giteaEnv(), (l: string) => log.push(l));
    expect(log.some((l) => l.includes('oidc app gitea: created') && l.includes('gitea/gitea-oidc written'))).toBe(true);
    expect(k8s.seen.map((s) => `${s.method} ${s.path}`)).toEqual([`PUT ${cfg.giteaSecretPath}`]);
    // Consistent pair: the Secret holds the new app\u2019s client id and the creation response\u2019s secret.
    const app = state.apps.find((a) => a.name === 'gitea');
    const written = k8s.secret;
    expect(Buffer.from(written.data['client-id'], 'base64').toString()).toBe(app.oidcConfig.clientId);
    expect(Buffer.from(written.data['client-secret'], 'base64').toString()).toBe('oidc-secret-value');
    expect(log.join(' ')).not.toContain('oidc-secret-value');
    // The next run finds app and Secret present: nothing changes, no regeneration.
    k8s.seen.length = 0;
    const log2: string[] = [];
    await cfg.main(giteaEnv(), (l: string) => log2.push(l));
    expect(log2).toContain(`oidc app gitea: unchanged, client id ${app.oidcConfig.clientId}`);
    expect(log2).toContain('secret gitea/gitea-oidc: present');
    expect(k8s.seen.map((s) => `${s.method} ${s.path}`)).toEqual([`GET ${cfg.giteaSecretPath}`]);
    expect(state.regens).toBe(1); // only the earlier regenerate test regenerated
  });
});

describe('started as a program', () => {
  it('runs main also when started through a symlink, as a ConfigMap mounts it, and fails without input', () => {
    // A ConfigMap volume is a chain of symlinks; Node resolves the main module to the real path.
    const dir = mkdtempSync(path.join(tmpdir(), 'configure-'));
    const link = path.join(dir, 'configure.mjs');
    symlinkSync(path.join(__dirname, '../configure/configure.mjs'), link);
    const r = spawnSync('node', [link], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/argument|undefined|must be/i);
  });
});

describe('rendered resources', () => {
  const root = path.resolve(__dirname, '../../..');
  type Rendered = { type: string; name: string; inputs: any };
  const rendered: Rendered[] = JSON.parse(
    execFileSync('node', [path.join(root, '.github/scripts/render_app.cjs'), path.join(root, 'apps/zitadel')], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }),
  );
  const one = (type: string, name: string) => rendered.find((r) => r.type === `kubernetes:${type}` && r.name === name)!.inputs;
  const job = one('batch/v1:Job', 'zitadel-configure');
  const pod = job.spec.template.spec;
  const container = pod.containers[0];

  it('reads the three ESC keys through the store pulumi-esc', () => {
    const es = one('external-secrets.io/v1beta1:ExternalSecret', 'zitadel-github-idp');
    expect(es.spec.secretStoreRef).toEqual({ name: 'pulumi-esc', kind: 'ClusterSecretStore' });
    expect(es.spec.data.map((d: any) => d.remoteRef.key)).toEqual([
      'zitadelDeployKey', 'zitadelGithubClientId', 'zitadelGithubClientSecret',
    ]);
  });

  it('mounts exactly the script file the tests run, named after its hash', () => {
    const cm = one('core/v1:ConfigMap', 'zitadel-configure');
    expect(cm.data['configure.mjs']).toBe(readFileSync(path.join(__dirname, '../configure/configure.mjs'), 'utf8'));
    expect(cm.metadata.name).toBe(job.metadata.name);
    expect(job.metadata.name).toMatch(/^zitadel-configure-[0-9a-f]{8}$/);
  });

  it('calls the core Service on its Service port with the public host', () => {
    const svc = rendered.find((r) => r.type === 'kubernetes:core/v1:Service' && r.inputs.metadata?.name === 'zitadel')!.inputs;
    const env = Object.fromEntries(container.env.map((e: any) => [e.name, e]));
    expect(env.ZITADEL_API_URL.value).toBe(`http://zitadel:${svc.spec.ports[0].port}`);
    expect(env.ZITADEL_HOST.value).toBe('id.example.org');
    expect(env.SMTP_HOST.value).toBe('mailpit-smtp.mailpit.svc.cluster.local:1025');
    // The links from the stack config, as the script reads them.
    expect(JSON.parse(env.GITHUB_LINKS.value)).toEqual([
      { userId: '400564965750079627', githubId: '17176678', githubLogin: 'mrsimpson' },
    ]);
    expect(env.SMTP_SENDER.value).toBe('zitadel@example.org');
    expect(env.OAUTH_BASE_URL.value).toBe('https://oauth.example.org');
    expect(JSON.parse(env.ROLE_GRANTS.value)).toEqual([{ userId: '400564965750079627', roles: ['users', 'developers'] }]);
    // gitea\u2019s ROOT_URL (apps/gitea/src/index.ts); the Job configures the gitea app and writes the Secret.
    expect(env.GITEA_BASE_URL.value).toBe('https://gitea.example.org');
    for (const n of ['ZITADEL_DEPLOY_KEY', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'])
      expect(env[n].valueFrom.secretKeyRef.name).toBe('zitadel-github-idp');
  });

  it('gives the Job the service account with the token mounted, and binds the deployer ClusterRole in namespace gitea', () => {
    // The Job\u2019s Kubernetes identity for Secret gitea/gitea-oidc; automount is set for this Job only.
    const sa = one('core/v1:ServiceAccount', 'zitadel-configure');
    expect(sa.metadata.namespace).toBe('zitadel');
    expect(pod.serviceAccountName).toBe('zitadel-configure');
    expect(pod.automountServiceAccountToken).toBe(true);
    // wiki ci-access-rbac.md: the CI may bind only this ClusterRole, only in namespaces labelled
    // homelab/deployer=homelab-apps; the subject is the Job\u2019s service account in namespace zitadel.
    // roleRef.apiGroup is the RBAC API group: the Kubernetes RBAC guide\u2019s RoleBinding examples set
    // it to rbac.authorization.k8s.io (kubernetes.io/docs/reference/access-authn-authz/rbac/). The
    // expected value is derived from the rendered resource\u2019s own type
    // (rbac.authorization.k8s.io/v1:RoleBinding), not written as a literal the program could disagree with.
    const rbEntry = rendered.find(
      (r) => r.type === 'kubernetes:rbac.authorization.k8s.io/v1:RoleBinding' && r.name === 'gitea-oidc',
    )!;
    const [roleRefApiGroup] = rbEntry.type.replace('kubernetes:', '').split('/');
    const rb = rbEntry.inputs;
    expect(rb.metadata.namespace).toBe('gitea');
    expect(rb.roleRef).toEqual({
      apiGroup: roleRefApiGroup,
      kind: 'ClusterRole',
      name: 'ci-access:homelab-apps:deployer',
    });
    expect(rb.subjects).toEqual([{ kind: 'ServiceAccount', name: 'zitadel-configure', namespace: 'zitadel' }]);
  });

  it('runs a digest-pinned image under pod security restricted, without service links', () => {
    expect(container.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(pod.enableServiceLinks).toBe(false);
    expect(pod.securityContext.runAsNonRoot).toBe(true);
    expect(container.securityContext).toMatchObject({
      allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' },
    });
  });
});
