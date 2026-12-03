import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const Env = z.object({
  NODE_ENV: z.string().default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(3000),
  /** Origin the browser uses, for links in email. */
  PUBLIC_URL: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().default('postgres://grade:grade@127.0.0.1:54329/grade'),
  /** Pepper for login-code hashes. Required in production. */
  SECRET: z.string().min(32).optional(),
  COOKIE_SECURE: bool.optional(),

  S3_BUCKET: z.string().default('grade-dev'),
  S3_REGION: z.string().default('us-east-1'),
  /** Set for S3-compatible dev storage; omit for AWS. */
  S3_ENDPOINT: z.string().optional(),
  /** Endpoint the browser can reach, when it differs (e.g. an iPad on the LAN). */
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),

  MAIL_DRIVER: z.enum(['console', 'ses']).optional(),
  MAIL_FROM: z.string().default('Ross Program <no-reply@rossprogram.org>'),
  /** Where people can actually write: emails come from a no-reply address. */
  MAIL_HELP: z.string().default('ross@rossprogram.org'),
  SES_REGION: z.string().default('us-east-1'),

  MAX_UPLOAD_MB: z.coerce.number().positive().default(50),
  /** Sign-in code requests per IP per 15 minutes (verify attempts get twice this). */
  AUTH_REQUESTS_PER_IP: z.coerce.number().int().positive().optional(),
  /** TeX compilation (§5.3): 'lambda' in production, 'local' for the image under Docker, 'none' to leave .tex pending. */
  TEX_COMPILER: z.enum(['lambda', 'local', 'none']).optional(),
  TEX_LAMBDA_FUNCTION: z.string().default('grade-tex'),
  TEX_LAMBDA_REGION: z.string().default('us-east-2'),
  TEX_LOCAL_URL: z.string().default('http://127.0.0.1:9001/2015-03-31/functions/function/invocations'),
  /** Model for problem extraction and splitting (§5.4). */
  SPLIT_MODEL: z.string().default('claude-haiku-5-5'),
  /** Built client to serve in production. */
  CLIENT_DIST: z.string().optional(),
});

export type Config = ReturnType<typeof loadConfig>;

/** Optional repo-root .env for local overrides (real environment variables win). */
function loadDotEnv() {
  try {
    process.loadEnvFile(new URL('../../../.env', import.meta.url));
  } catch {
    /* no .env: defaults apply */
  }
}

export function loadConfig(env?: NodeJS.ProcessEnv) {
  if (!env) loadDotEnv();
  const e = Env.parse(env ?? process.env);
  const production = e.NODE_ENV === 'production';
  if (production && !e.SECRET) throw new Error('SECRET must be set in production');
  const devS3 = !production && !e.S3_ENDPOINT;
  return {
    production,
    host: e.HOST,
    port: e.PORT,
    publicUrl: e.PUBLIC_URL.replace(/\/$/, ''),
    databaseUrl: e.DATABASE_URL,
    secret: e.SECRET ?? 'development-only-secret-do-not-use-in-production',
    cookieSecure: e.COOKIE_SECURE ?? production,
    s3: {
      bucket: e.S3_BUCKET,
      region: e.S3_REGION,
      endpoint: devS3 ? 'http://127.0.0.1:9000' : e.S3_ENDPOINT,
      publicEndpoint: e.S3_PUBLIC_ENDPOINT,
      accessKeyId: e.S3_ACCESS_KEY_ID ?? (devS3 ? 'grade' : undefined),
      secretAccessKey: e.S3_SECRET_ACCESS_KEY ?? (devS3 ? 'grade-dev-secret' : undefined),
      /** Create the bucket on start (dev storage only). */
      ensureBucket: !production,
    },
    mail: {
      driver: e.MAIL_DRIVER ?? (production ? 'ses' : 'console'),
      from: e.MAIL_FROM,
      help: e.MAIL_HELP,
      sesRegion: e.SES_REGION,
    },
    maxUploadBytes: Math.round(e.MAX_UPLOAD_MB * 1024 * 1024),
    // Development signs in far more often from one address (the e2e tests).
    authRequestsPerIp: e.AUTH_REQUESTS_PER_IP ?? (production ? 20 : 1000),
    maxTexBytes: 2 * 1024 * 1024,
    splitModel: e.SPLIT_MODEL,
    tex: {
      // Development uses the image under Docker when it's running (docker compose --profile tex up -d).
      compiler: e.TEX_COMPILER ?? (production ? 'lambda' : 'local'),
      lambdaFunction: e.TEX_LAMBDA_FUNCTION,
      lambdaRegion: e.TEX_LAMBDA_REGION,
      localUrl: e.TEX_LOCAL_URL,
    },
    clientDist: e.CLIENT_DIST,
  };
}
