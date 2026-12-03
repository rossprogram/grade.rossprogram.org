import type { Readable } from 'node:stream';
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config.ts';

/**
 * Object storage as the rest of the system sees it (ARCHITECTURE.md §9).
 * Objects are immutable; keys never reach the client except inside a
 * presigned URL issued after an authorization check.
 */
export interface Storage {
  /** URL the browser PUTs the file to. Size and type are signed, so the upload must match. */
  presignPut(key: string, opts: { contentType: string; contentLength: number }): Promise<string>;
  /** Short-lived download URL. */
  presignGet(key: string, opts?: { filename?: string; contentType?: string }): Promise<string>;
  head(key: string): Promise<{ size: number } | null>;
  /** Bytes [start, end] inclusive, or fewer if the object is shorter. */
  readRange(key: string, start: number, end: number): Promise<Uint8Array>;
  getBytes(key: string): Promise<Uint8Array>;
  getStream(key: string): Promise<Readable>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /** Delete every object under a prefix; returns how many. (Older versions expire on the bucket's lifecycle rule.) */
  deletePrefix(prefix: string): Promise<number>;
}

const UPLOAD_TTL_S = 15 * 60;
const DOWNLOAD_TTL_S = 5 * 60;

export class S3Storage implements Storage {
  private readonly client: S3Client;
  private readonly signer: S3Client;
  private readonly bucket: string;

  constructor(cfg: Config['s3']) {
    const base = {
      region: cfg.region,
      forcePathStyle: Boolean(cfg.endpoint),
      credentials:
        cfg.accessKeyId && cfg.secretAccessKey
          ? { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey }
          : undefined,
      // Don't add checksum headers the browser can't reproduce on presigned PUTs.
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.bucket = cfg.bucket;
    this.client = new S3Client({ ...base, endpoint: cfg.endpoint });
    this.signer = new S3Client({ ...base, endpoint: cfg.publicEndpoint ?? cfg.endpoint });
  }

  async deletePrefix(prefix: string): Promise<number> {
    if (!prefix.endsWith('/') || prefix.length < 3) throw new Error(`refusing to delete prefix ${JSON.stringify(prefix)}`);
    let n = 0;
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (keys.length) {
        const r = await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }));
        if (r.Errors?.length) throw new Error(`could not delete ${r.Errors.length} objects under ${prefix}: ${r.Errors[0]!.Code}`);
        n += keys.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return n;
  }

  /** Dev only: create the bucket and allow browser uploads from any origin. */
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
    await this.client
      .send(
        new PutBucketCorsCommand({
          Bucket: this.bucket,
          CORSConfiguration: {
            CORSRules: [
              { AllowedOrigins: ['*'], AllowedMethods: ['GET', 'PUT'], AllowedHeaders: ['*'], MaxAgeSeconds: 3600 },
            ],
          },
        }),
      )
      .catch(() => {
        /* some S3-compatible servers allow all origins and reject this call */
      });
  }

  presignPut(key: string, opts: { contentType: string; contentLength: number }): Promise<string> {
    return getSignedUrl(
      this.signer,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: opts.contentType,
        ContentLength: opts.contentLength,
      }),
      { expiresIn: UPLOAD_TTL_S, signableHeaders: new Set(['content-type', 'content-length']) },
    );
  }

  presignGet(key: string, opts: { filename?: string; contentType?: string } = {}): Promise<string> {
    return getSignedUrl(
      this.signer,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: opts.contentType,
        ResponseContentDisposition: opts.filename
          ? `inline; filename*=UTF-8''${encodeURIComponent(opts.filename)}`
          : undefined,
      }),
      { expiresIn: DOWNLOAD_TTL_S },
    );
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: r.ContentLength ?? 0 };
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404 || (err as Error).name === 'NotFound') return null;
      throw err;
    }
  }

  async readRange(key: string, start: number, end: number): Promise<Uint8Array> {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=${start}-${end}` }));
    return r.Body!.transformToByteArray();
  }

  async getBytes(key: string): Promise<Uint8Array> {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return r.Body!.transformToByteArray();
  }

  async getStream(key: string): Promise<Readable> {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return r.Body as Readable;
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }
}
