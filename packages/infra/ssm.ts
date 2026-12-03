import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { GetCommandInvocationCommand, SendCommandCommand, SSMClient } from '@aws-sdk/client-ssm';

// Shared by deploy-app.ts and remote.ts: stack outputs, and running shell
// commands on the host through Systems Manager (there is no SSH).

export const REGION = 'us-east-2';
export const STACK = 'Grade';

if (!process.env.AWS_PROFILE) process.env.AWS_PROFILE = 'ross-deploy'; // never the root key in [default]

export async function outputs(): Promise<Record<string, string>> {
  const cf = new CloudFormationClient({ region: REGION });
  const s = (await cf.send(new DescribeStacksCommand({ StackName: STACK }))).Stacks![0]!;
  return Object.fromEntries((s.Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
}

/** Run a script as root on the host and wait for it; prints its output. Throws on failure. */
export async function runOnHost(instanceId: string, script: string, comment: string): Promise<string> {
  const ssm = new SSMClient({ region: REGION });
  const sent = await ssm.send(
    new SendCommandCommand({
      InstanceIds: [instanceId],
      DocumentName: 'AWS-RunShellScript',
      Comment: comment.slice(0, 100),
      Parameters: { commands: [script], executionTimeout: ['1800'] },
    }),
  );
  const id = sent.Command!.CommandId!;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const r = await ssm.send(new GetCommandInvocationCommand({ CommandId: id, InstanceId: instanceId })).catch((e: Error) => {
      if (e.name === 'InvocationDoesNotExist') return null;
      throw e;
    });
    if (!r || r.Status === 'Pending' || r.Status === 'InProgress' || r.Status === 'Delayed') continue;
    const out = `${r.StandardOutputContent ?? ''}${r.StandardErrorContent ? `\n${r.StandardErrorContent}` : ''}`;
    if (r.Status !== 'Success') throw new Error(`${comment} failed (${r.Status}):\n${out}`);
    return out;
  }
}
