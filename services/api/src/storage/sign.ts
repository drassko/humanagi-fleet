/**
 * Signed links (F-12 §9): a SigV4 presigned GET for
 * `https://objectstore:9000/{bucket}/{key}`, returned under `/files/`, where
 * Nginx forwards it to object storage with the same Host, so the signature
 * holds. Signing needs only the credentials and the endpoint: `api` opens no
 * connection to object storage. Download links live SIGNED_LINK_TTL_S (5
 * minutes). F-13 (§6, ADR-0048) adds one presigned PUT for a map's point
 * cloud, with its length and type signed, and named downloads for exports.
 */
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SIGNED_LINK_TTL_S, UPLOAD_LINK_TTL_S } from "@humanagi/shared/files";

export interface ObjectStoreConfig {
  /** https://objectstore:9000, the endpoint Nginx forwards /files/ to. */
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

/** The content type of every signed upload: the bytes are stored as sent. */
export const UPLOAD_CONTENT_TYPE = "application/octet-stream";

export interface SignedUpload {
  url: string;
  method: "PUT";
  /** Headers the browser sends with the body (its length is set by the browser and signed). */
  headers: Record<string, string>;
}

export interface FileSigner {
  /**
   * A same-origin link to the object, valid SIGNED_LINK_TTL_S seconds; with
   * `fileName`, a download under that name (the name was checked at import).
   */
  sign(key: string, contentType: string, options?: { fileName?: string }): Promise<string>;
  /** A same-origin PUT of exactly `size` bytes to `key`, valid UPLOAD_LINK_TTL_S seconds. */
  signUpload(key: string, size: number): Promise<SignedUpload>;
}

/** Images are shown inline; anything else is downloaded (§9). */
const inline = (contentType: string): boolean => contentType.startsWith("image/");

/** A file name that needs no quoting in Content-Disposition (F-13's import rule). */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,255}$/;

export function fileSigner(
  config: ObjectStoreConfig,
  options: { now?: () => Date; requestHandler?: S3Client["config"]["requestHandler"] } = {},
): FileSigner {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    ...(options.requestHandler ? { requestHandler: options.requestHandler } : {}),
  });
  const origin = new URL(config.endpoint).origin;
  const signingDate = () => (options.now ? { signingDate: options.now() } : {});
  const sameOrigin = (url: string): string => {
    if (!url.startsWith(`${origin}/`)) throw new Error("a signed link outside the object store");
    return `/files${url.slice(origin.length)}`;
  };
  return {
    async sign(key, contentType, { fileName } = {}) {
      if (fileName !== undefined && !SAFE_FILE_NAME.test(fileName)) {
        throw new Error("a download name that needs quoting");
      }
      const disposition =
        fileName !== undefined
          ? `attachment; filename="${fileName}"`
          : inline(contentType)
            ? undefined
            : "attachment";
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentType: contentType,
          ...(disposition === undefined ? {} : { ResponseContentDisposition: disposition }),
        }),
        { expiresIn: SIGNED_LINK_TTL_S, ...signingDate() },
      );
      return sameOrigin(url);
    },
    async signUpload(key, size) {
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error("an upload size out of range");
      // Content-Length and Content-Type are signed headers, so object storage
      // refuses a body of any other length or type (F-13 §6). No checksum
      // header is signed: the worker's read-back is the check.
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ContentLength: size,
          ContentType: UPLOAD_CONTENT_TYPE,
        }),
        {
          expiresIn: UPLOAD_LINK_TTL_S,
          signableHeaders: new Set(["content-length", "content-type"]),
          ...signingDate(),
        },
      );
      return {
        url: sameOrigin(url),
        method: "PUT",
        headers: { "content-type": UPLOAD_CONTENT_TYPE },
      };
    },
  };
}
