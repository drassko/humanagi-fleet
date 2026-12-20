/**
 * Signed links to captures (F-12 §9): a SigV4 presigned GET for
 * `https://objectstore:9000/{bucket}/{key}`, returned under `/files/`, where
 * Nginx forwards it to object storage with the same Host, so the signature
 * holds. Signing needs only the credentials and the endpoint: `api` opens no
 * connection to object storage. Links live SIGNED_LINK_TTL_S (5 minutes).
 */
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SIGNED_LINK_TTL_S } from "@humanagi/shared/files";

export interface ObjectStoreConfig {
  /** https://objectstore:9000, the endpoint Nginx forwards /files/ to. */
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

export interface FileSigner {
  /** A same-origin link to the object, valid SIGNED_LINK_TTL_S seconds. */
  sign(key: string, contentType: string): Promise<string>;
}

/** Images are shown inline; anything else is downloaded (§9). */
const inline = (contentType: string): boolean => contentType.startsWith("image/");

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
  return {
    async sign(key, contentType) {
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          ResponseContentType: contentType,
          ...(inline(contentType) ? {} : { ResponseContentDisposition: "attachment" }),
        }),
        {
          expiresIn: SIGNED_LINK_TTL_S,
          ...(options.now ? { signingDate: options.now() } : {}),
        },
      );
      if (!url.startsWith(`${origin}/`)) throw new Error("a signed link outside the object store");
      return `/files${url.slice(origin.length)}`;
    },
  };
}
