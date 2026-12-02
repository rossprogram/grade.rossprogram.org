// archiver 8 is ESM with named classes; @types/archiver describes the v7 API.
declare module 'archiver' {
  import { Transform } from 'node:stream';
  export class ZipArchive extends Transform {
    constructor(opts?: { zlib?: { level?: number } });
    append(source: NodeJS.ReadableStream | Buffer | string, data: { name: string }): this;
    finalize(): Promise<void>;
    abort(): this;
  }
}
