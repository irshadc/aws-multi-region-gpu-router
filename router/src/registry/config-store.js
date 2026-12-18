// Router config documents in S3 (ROUTER_CONFIG_URI, e.g. s3://bucket/config): regions.json, services.json
// and pools.json. Every router reads them on each scan, so any number of routers share one config.
// Writes carry the ETag of the read they are based on (If-Match): when another router changed the
// document in between, the write fails and memory stays as it was.
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as config from '../config.js';

export class ConfigStoreError extends Error {}

export function parseS3Uri(uri) {
  const match = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*?))?\/?$/.exec(uri ?? '');
  if (!match) throw new ConfigStoreError(`${uri} is not an s3://bucket/prefix URI`);
  return { bucket: match[1], prefix: match[2] ?? '' };
}

export class ConfigStore {
  // aws: AWS CLI runner. region: the bucket's region (the router region).
  constructor({ aws, region, uri }) {
    Object.assign(this, { aws, region, ...parseS3Uri(uri) });
  }

  key(name) { return this.prefix ? `${this.prefix}/${name}` : name; }
  where(name) { return `s3://${this.bucket}/${this.key(name)}`; }

  // -> { text, etag }
  async read(name) {
    const file = join(tmpdir(), `router-config-${randomUUID()}`);
    try {
      const meta = await this.aws(this.region, 's3api', 'get-object', '--bucket', this.bucket, '--key', this.key(name), file);
      return { text: await readFile(file, 'utf8'), etag: meta?.ETag ?? null };
    } finally {
      await rm(file, { force: true });
    }
  }

  // etag: from the read this write is based on. -> the new ETag.
  async write(name, text, etag) {
    if (!etag) throw new ConfigStoreError(`${this.where(name)}: a write needs the ETag of a read`);
    const file = join(tmpdir(), `router-config-${randomUUID()}`);
    try {
      await writeFile(file, text);
      const meta = await this.aws(this.region, 's3api', 'put-object', '--bucket', this.bucket, '--key', this.key(name),
        '--body', file, '--content-type', config.CONFIG_CONTENT_TYPE, '--if-match', etag);
      return meta?.ETag ?? null;
    } finally {
      await rm(file, { force: true });
    }
  }
}
