// Run the admin CLI on the host, with its production environment:
//   npm -w @grade/infra run remote -- superuser you@example.org "Your Name"
//   npm -w @grade/infra run remote -- logs        (recent web and worker logs)

import { outputs, runOnHost } from './ssm.ts';

const args = process.argv.slice(2);
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const out = await outputs();
const script =
  args[0] === 'logs'
    ? 'journalctl -u grade-web -u grade-worker -u caddy -n 80 --no-pager'
    : `set -euo pipefail
cd /opt/grade/current
/usr/local/bin/grade-env
# Node reads the env file as systemd does (values like "Ross Program <ross@…>" aren't shell-safe).
sudo -u grade /usr/local/bin/node --env-file=/etc/grade/env packages/server/src/cli.ts ${args.map(quote).join(' ')}`;
console.log(await runOnHost(out.InstanceId!, script, `remote ${args[0] ?? ''}`));
