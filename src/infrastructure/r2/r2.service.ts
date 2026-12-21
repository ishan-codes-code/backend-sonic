import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';

@Injectable()
export class R2Service {
  private readonly s3: S3Client;
  private readonly bucketName: string;

  constructor(private readonly configService: ConfigService) {
    this.bucketName = this.configService.get<string>('r2.bucket')!;
    this.s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${this.configService.get<string>('r2.accountId')}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: this.configService.get<string>('r2.accessKey')!,
        secretAccessKey: this.configService.get<string>('r2.secretKey')!,
      },
      // requestChecksumCalculation: 'WHEN_REQUIRED', // ← add this
      // responseChecksumValidation: 'WHEN_REQUIRED', // ← add this
    });
  }

  async uploadFileBuffer(
    buffer: Buffer,
    filename: string,
    options?: { abortSignal?: AbortSignal },
  ) {
    const key = `songs/${filename}`;

    try {
      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: buffer,
        ContentType: 'audio/mp4',
      });

      // A single PUT is atomic: aborting cancels the request and leaves no
      // partial object behind.
      if (options?.abortSignal) {
        await this.s3.send(command, { abortSignal: options.abortSignal });
      } else {
        await this.s3.send(command);
      }
      return key;
    } catch (err) {
      console.error('R2 upload failed:', err);
      throw new Error('R2 upload failed');
    }
  }

  async getSignedUrl(key: string): Promise<string> {
    try {
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });

      return getSignedUrl(this.s3, command, { expiresIn: 300 });
    } catch (err) {
      console.error('Signed URL generation failed:', err);
      throw new Error('Failed to generate signed URL');
    }
  }

  /**
   * Single shared storage-existence check. Takes an r2Key, contacts R2 with
   * HeadObject (no caching, no signing). Returns true when the object exists,
   * false only on confirmed not-found (404/NotFound). Any other error (auth,
   * network, timeout, 5xx) is rethrown and must never become false. When an
   * abortSignal is given it is passed to the send call, so aborting rejects
   * promptly as an abort instead of settling as false.
   */
  async fileExists(key: string, abortSignal?: AbortSignal): Promise<boolean> {
    abortSignal?.throwIfAborted();
    try {
      const command = new HeadObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      if (abortSignal) {
        await this.s3.send(command, { abortSignal });
      } else {
        await this.s3.send(command);
      }
      return true;
    } catch (err: any) {
      // An aborted check rejects as the abort; it is never not-found.
      if (abortSignal?.aborted) throw err;
      if (isR2NotFound(err)) return false;
      throw err;
    }
  }

  /**
   * Lists every key under `prefix`, following all ListObjectsV2 continuation
   * tokens. Returns the complete set or throws; a partial list is never
   * returned as complete.
   */
  async listAllKeys(prefix: string): Promise<Set<string>> {
    const keys = new Set<string>();
    let continuationToken: string | undefined;

    do {
      const response = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const obj of response.Contents ?? []) {
        if (obj.Key) keys.add(obj.Key);
      }

      if (response.IsTruncated) {
        if (!response.NextContinuationToken) {
          throw new Error('R2 listing truncated without continuation token');
        }
        continuationToken = response.NextContinuationToken;
      } else {
        continuationToken = undefined;
      }
    } while (continuationToken);

    return keys;
  }

  /**
   * Lists every key under `prefix` with its size, following all ListObjectsV2
   * continuation tokens. Returns the complete list or throws; a partial list
   * is never returned. Sizes come from the listing itself: no HeadObject per
   * file. Behaviour of listAllKeys is unchanged.
   */
  async listKeysWithSizes(
    prefix: string,
  ): Promise<Array<{ key: string; size: number }>> {
    const entries: Array<{ key: string; size: number }> = [];
    let continuationToken: string | undefined;

    do {
      const response = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const obj of response.Contents ?? []) {
        if (obj.Key) entries.push({ key: obj.Key, size: obj.Size ?? 0 });
      }

      if (response.IsTruncated) {
        if (!response.NextContinuationToken) {
          throw new Error('R2 listing truncated without continuation token');
        }
        continuationToken = response.NextContinuationToken;
      } else {
        continuationToken = undefined;
      }
    } while (continuationToken);

    return entries;
  }

  /**
   * Deletes one object by key. A missing object is success (S3 deletes are
   * idempotent; a confirmed 404 is also treated as success). Any other error
   * is rethrown for the caller to map to a safe response.
   */
  async deleteFile(key: string): Promise<void> {
    try {
      await this.s3.send(
        new DeleteObjectCommand({ Bucket: this.bucketName, Key: key }),
      );
    } catch (err: any) {
      if (isR2NotFound(err)) return;
      throw err;
    }
  }
}

/** True only for confirmed R2 not-found responses (404 / NotFound). */
function isR2NotFound(err: any): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err.$metadata?.httpStatusCode === 404) return true;
  const code = err.Code ?? err.code ?? err.name;
  return code === 'NotFound' || code === 'NoSuchKey' || code === 'NoSuchKeyException';
}
