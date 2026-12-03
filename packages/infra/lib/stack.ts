import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import type { Construct } from 'constructs';

export type GradeProps = cdk.StackProps & {
  domain: string; // grade.rossprogram.org
  zoneName: string; // rossprogram.org
  mailFrom: string;
  sesRegion: string;
  sesIdentity: string; // the verified SES domain
};

/**
 * grade.rossprogram.org (ARCHITECTURE.md §1, §9): one EC2 host running the
 * web and worker processes behind Caddy, RDS Postgres, a private S3 bucket,
 * and the TeX Lambda with no network at all.
 */
export class GradeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GradeProps) {
    super(scope, id, props);
    const vpc = ec2.Vpc.fromLookup(this, 'Vpc', { isDefault: true });

    // ── Files ────────────────────────────────────────────────────────────
    // Private; reachable only through presigned URLs the server issues after
    // an authorization check (§9). Versioned, so a bad write can be undone.
    const bucket = new s3.Bucket(this, 'Files', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      cors: [
        {
          allowedOrigins: [`https://${props.domain}`],
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.PUT],
          allowedHeaders: ['*'],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [{ noncurrentVersionExpiration: cdk.Duration.days(35) }],
    });

    // Releases of the app, uploaded by scripts/deploy-app.ts.
    const releases = new s3.Bucket(this, 'Releases', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
    });

    // ── Security groups ──────────────────────────────────────────────────
    const webSg = new ec2.SecurityGroup(this, 'WebSg', { vpc, description: 'grade web host: HTTP(S) only, no SSH' });
    webSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP (redirects to HTTPS; certificate issuance)');
    webSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    webSg.addIngressRule(ec2.Peer.anyIpv6(), ec2.Port.tcp(80), 'HTTP');
    webSg.addIngressRule(ec2.Peer.anyIpv6(), ec2.Port.tcp(443), 'HTTPS');

    const dbSg = new ec2.SecurityGroup(this, 'DbSg', { vpc, description: 'grade database: only the web host', allowAllOutbound: false });
    dbSg.addIngressRule(webSg, ec2.Port.tcp(5432), 'Postgres from the web host');


    // ── Database ─────────────────────────────────────────────────────────
    const db = new rds.DatabaseInstance(this, 'Db', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17_9 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      publiclyAccessible: false,
      securityGroups: [dbSg],
      credentials: rds.Credentials.fromGeneratedSecret('grade', { secretName: 'grade/db' }),
      databaseName: 'grade',
      allocatedStorage: 20,
      maxAllocatedStorage: 100,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      // The privacy policy says backups are kept for 35 days.
      backupRetention: cdk.Duration.days(35),
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      autoMinorVersionUpgrade: true,
      parameters: { 'rds.force_ssl': '1' },
    });

    // ── App secrets ──────────────────────────────────────────────────────
    const appSecret = new secrets.Secret(this, 'AppSecret', {
      secretName: 'grade/app',
      description: 'Pepper for login codes (SECRET)',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    // Filled in by hand: aws secretsmanager put-secret-value --secret-id grade/anthropic ...
    const anthropicSecret = new secrets.Secret(this, 'AnthropicKey', {
      secretName: 'grade/anthropic',
      description: 'Anthropic API key for problem splitting; empty means AI features off',
      secretStringValue: cdk.SecretValue.unsafePlainText('none'),
    });

    // ── TeX compile function ─────────────────────────────────────────────
    // TeX can read any file its process can, including /proc/<runtime>/environ,
    // where Lambda keeps the role's temporary credentials (tested on the
    // deployed function). So the role has no permissions at all, not even logs:
    // those credentials can do nothing. No VPC either, since a VPC function's
    // role must be allowed to manage network interfaces. Without shell escape
    // no engine can open a socket or run a command (LuaTeX: no socket library,
    // "All command execution disabled"), so the function still has no way out.
    const texRole = new iam.Role(this, 'TexRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'grade-tex: deliberately no permissions',
    });
    const tex = new lambda.DockerImageFunction(this, 'Tex', {
      functionName: 'grade-tex',
      description: 'Compiles one TeX source; no network, no shell escape',
      code: lambda.DockerImageCode.fromImageAsset(fileURLToPath(new URL('../../tex-lambda', import.meta.url)), { platform: Platform.LINUX_AMD64 }),
      architecture: lambda.Architecture.X86_64,
      memorySize: 3008,
      ephemeralStorageSize: cdk.Size.gibibytes(2),
      timeout: cdk.Duration.seconds(90),
      environment: { COMPILE_TIMEOUT_MS: '75000' },
      role: texRole,
      reservedConcurrentExecutions: 10,
    });

    // ── Web host ─────────────────────────────────────────────────────────
    const role = new iam.Role(this, 'WebRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      // Shell access through Systems Manager instead of SSH; deploys run as SSM commands.
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    bucket.grantReadWrite(role);
    bucket.grantDelete(role);
    releases.grantRead(role);
    tex.grantInvoke(role);
    db.secret!.grantRead(role);
    appSecret.grantRead(role);
    anthropicSecret.grantRead(role);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ses:SendEmail', 'ses:SendRawEmail'],
        // The From address is verified both as itself and through its domain; SES may check either.
        resources: [
          `arn:aws:ses:${props.sesRegion}:${this.account}:identity/${props.sesIdentity}`,
          `arn:aws:ses:${props.sesRegion}:${this.account}:identity/${props.mailFrom.match(/<(.+)>/)?.[1] ?? props.mailFrom}`,
        ],
      }),
    );

    const userData = ec2.UserData.forLinux();
    const bootstrap = readFileSync(fileURLToPath(new URL('../server/bootstrap.sh', import.meta.url)), 'utf8');
    userData.addCommands(
      `export GRADE_DOMAIN='${props.domain}'`,
      `export GRADE_BUCKET='${bucket.bucketName}'`,
      `export GRADE_REGION='${this.region}'`,
      `export GRADE_DB_SECRET='${db.secret!.secretArn}'`,
      `export GRADE_APP_SECRET='${appSecret.secretArn}'`,
      `export GRADE_ANTHROPIC_SECRET='${anthropicSecret.secretArn}'`,
      `export GRADE_TEX_FUNCTION='${tex.functionName}'`,
      `export GRADE_SES_REGION='${props.sesRegion}'`,
      `export GRADE_MAIL_FROM='${props.mailFrom}'`,
      bootstrap,
    );

    const host = new ec2.Instance(this, 'Web', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.SMALL),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
      securityGroup: webSg,
      role,
      userData,
      userDataCausesReplacement: false,
      requireImdsv2: true,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(20, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) }],
    });
    // Keep the AMI fixed after the first deploy so a new AMI never replaces the host by surprise.
    (host.node.defaultChild as ec2.CfnInstance).addPropertyOverride('ImageId', host.instance.imageId);

    const ip = new ec2.CfnEIP(this, 'WebIp', { instanceId: host.instanceId, tags: [{ key: 'Name', value: props.domain }] });

    // ── DNS ──────────────────────────────────────────────────────────────
    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: props.zoneName });
    new route53.ARecord(this, 'WebDns', {
      zone,
      recordName: props.domain,
      target: route53.RecordTarget.fromIpAddresses(ip.ref),
      ttl: cdk.Duration.minutes(5),
    });

    new cdk.CfnOutput(this, 'InstanceId', { value: host.instanceId });
    new cdk.CfnOutput(this, 'ReleasesBucket', { value: releases.bucketName });
    new cdk.CfnOutput(this, 'FilesBucket', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'PublicIp', { value: ip.ref });
  }
}
