// Ship the current tree to grade.rossprogram.org:
//   npm -w @grade/infra run deploy-app
// Builds the client, packs a release, uploads it to the releases bucket, and
// has the host unpack it, install production dependencies, switch over and
// restart. Migrations run when the web process starts.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { smoke } from './smoke.ts';
import { outputs, REGION, runOnHost } from './ssm.ts';

const root = new URL('../../', import.meta.url).pathname;
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim();

const sha = sh('git', ['rev-parse', '--short', 'HEAD']);
const dirty = sh('git', ['status', '--porcelain']).length > 0;
const release = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${sha}${dirty ? '-dirty' : ''}`;
console.log(`release ${release}`);

console.log('building the client…');
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });

// Every workspace's package.json (so the lockfile matches), the source of
// the packages the host runs, and the built client.
const workspaces = ['shared', 'server', 'worker', 'client', 'infra', 'e2e', 'tex-lambda'];
const files = [
  'package.json',
  'package-lock.json',
  ...workspaces.map((w) => `packages/${w}/package.json`),
  'packages/shared/src',
  'packages/server/src',
  'packages/server/migrations',
  'packages/worker/src',
  'packages/client/dist',
].filter((f) => existsSync(join(root, f)));
const tgz = join(tmpdir(), `grade-${release}.tgz`);
execFileSync('tar', ['-czf', tgz, '--exclude=*.test.ts', ...files], { cwd: root, stdio: 'inherit' });

const out = await outputs();
const key = `releases/${release}.tgz`;
await new S3Client({ region: REGION }).send(new PutObjectCommand({ Bucket: out.ReleasesBucket, Key: key, Body: readFileSync(tgz) }));
console.log(`uploaded s3://${out.ReleasesBucket}/${key}`);

const script = `
set -euo pipefail
dir=/opt/grade/releases/${release}
mkdir -p "$dir"
aws s3 cp --region ${REGION} s3://${out.ReleasesBucket}/${key} /tmp/release.tgz --only-show-errors
tar -xzf /tmp/release.tgz -C "$dir" && rm /tmp/release.tgz
cd "$dir"
export HOME=/root npm_config_cache=/var/cache/grade-npm
/usr/local/bin/npm ci --omit=dev --no-audit --no-fund --loglevel=error
chown -R grade:grade "$dir"
ln -sfn "$dir" /opt/grade/current
systemctl daemon-reload
systemctl restart grade-env
systemctl restart grade-web grade-worker
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3000/api/health >/dev/null; then echo "healthy: ${release}"; break; fi
  sleep 2
done
curl -fsS http://127.0.0.1:3000/api/health >/dev/null || { journalctl -u grade-web -n 50 --no-pager; exit 1; }
# Keep the last five releases.
ls -1dt /opt/grade/releases/* | tail -n +6 | xargs -r rm -rf
`;
console.log('installing on the host…');
console.log(await runOnHost(out.InstanceId!, script, `deploy ${release}`));
console.log('smoke test…');
if (!(await smoke())) {
  console.error(`release ${release} is live but the smoke test failed (above)`);
  process.exit(1);
}
console.log(`done: https://grade.rossprogram.org (${release})`);
