// Production smoke test: from outside (HTTPS, redirects, headers, the
// certificate, refusals), then on the host with its own role (database,
// storage, TeX Lambda, SES). Run after every deploy by deploy-app.ts, or:
//   npm -w @grade/infra run smoke

import { connect } from 'node:tls';
import { outputs, runOnHost } from './ssm.ts';

const SITE = 'https://grade.rossprogram.org';
const HOST = 'grade.rossprogram.org';
const lines: string[] = [];
let failed = false;
async function check(name: string, fn: () => Promise<string>) {
  try {
    lines.push(`ok   ${name}: ${await fn()}`);
  } catch (err) {
    failed = true;
    lines.push(`FAIL ${name}: ${(err as Error).message}`);
  }
}
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};

export async function smoke(): Promise<boolean> {
  await check('https health', async () => {
    const r = await fetch(`${SITE}/api/health`);
    assert(r.status === 200, `status ${r.status}`);
    return '200';
  });
  await check('http redirects to https', async () => {
    const r = await fetch(`http://${HOST}/login`, { redirect: 'manual' });
    assert(r.status === 308 && r.headers.get('location') === `${SITE}/login`, `${r.status} ${r.headers.get('location')}`);
    return '308';
  });
  await check('security headers', async () => {
    const r = await fetch(`${SITE}/login`);
    const h = (k: string) => r.headers.get(k);
    assert(r.status === 200 && (await r.text()).includes('<title>grade.rossprogram.org</title>'), 'page did not load');
    assert(h('strict-transport-security')?.includes('max-age='), 'no HSTS');
    assert(h('x-content-type-options') === 'nosniff', 'no nosniff');
    assert(h('x-frame-options') === 'DENY', 'framing allowed');
    assert(!h('server'), `server header: ${h('server')}`);
    return 'HSTS, nosniff, no framing';
  });
  await check('certificate', async () => {
    const days = await new Promise<number>((resolve, reject) => {
      const s = connect({ host: HOST, port: 443, servername: HOST }, () => {
        const cert = s.getPeerCertificate();
        s.end();
        if (!s.authorized) return reject(new Error(`not trusted: ${s.authorizationError}`));
        resolve(Math.floor((new Date(cert.valid_to).getTime() - Date.now()) / 86400_000));
      });
      s.on('error', reject);
    });
    assert(days > 14, `expires in ${days} days`);
    return `valid, ${days} days left`;
  });
  await check('refuses the signed out and cross-site', async () => {
    assert((await fetch(`${SITE}/api/me`)).status === 401, '/api/me without a session');
    const r = await fetch(`${SITE}/api/auth/logout`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    assert(r.status === 403, `cross-site POST got ${r.status}`);
    return '401, 403';
  });

  const out = await outputs();
  const onHost = await runOnHost(
    out.InstanceId!,
    `set -o pipefail
cd /opt/grade/current
/usr/local/bin/grade-env
sudo -u grade /usr/local/bin/node --env-file=/etc/grade/env packages/worker/src/smoke.ts`,
    'smoke test',
  ).catch((e: Error) => {
    failed = true;
    return e.message;
  });
  lines.push(...onHost.trim().split('\n').filter(Boolean));
  if (lines.some((l) => l.startsWith('FAIL'))) failed = true;
  console.log(lines.join('\n'));
  return !failed;
}

if (import.meta.main) process.exit((await smoke()) ? 0 : 1);
