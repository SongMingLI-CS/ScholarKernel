import {
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"

export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024
const allowedTypes: Record<string, string[]> = {
  pdf: ["application/pdf"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  txt: ["text/plain"], md: ["text/markdown", "text/plain"],
  tex: ["application/x-tex", "text/x-tex", "text/plain"],
}

export function validateUpload(filename: string, mimeType: string, size: number) {
  const extension = filename.match(/\.([a-z]+)$/i)?.[1].toLowerCase()
  return Boolean(filename.length <= 255 && !/[/\\\p{Cc}]/u.test(filename) && extension &&
    Object.hasOwn(allowedTypes, extension) && allowedTypes[extension].includes(mimeType) &&
    Number.isSafeInteger(size) && size > 0 && size <= MAX_DOCUMENT_BYTES)
}

export interface ObjectStore {
  signUpload(key: string, mimeType: string, size: number): Promise<string>
  matches(key: string, mimeType: string, size: number): Promise<boolean>
  read(key: string, expectedSize: number): Promise<ReadableStream<Uint8Array>>
  delete(key: string): Promise<void>
}

class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client
  constructor(private readonly bucket: string) {
    const { S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey } = process.env
    this.client = new S3Client({
      endpoint: process.env.S3_ENDPOINT || undefined,
      region: process.env.S3_REGION || "auto",
      credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "1",
      requestChecksumCalculation: "WHEN_REQUIRED",
    })
  }

  signUpload(key: string, mimeType: string, size: number) {
    const command = new PutObjectCommand({
      Bucket: this.bucket, Key: key, ContentType: mimeType, ContentLength: size, IfNoneMatch: "*",
    })
    return getSignedUrl(this.client, command, {
      expiresIn: 300, signableHeaders: new Set(["content-type", "content-length", "if-none-match"]),
    })
  }

  async matches(key: string, mimeType: string, size: number) {
    const result = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }))
    return result.ContentLength === size && result.ContentType === mimeType
  }

  async read(key: string, expectedSize: number) {
    const { Body, ContentLength } = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
    if (!Body || ContentLength !== expectedSize || expectedSize > MAX_DOCUMENT_BYTES) {
      Body?.transformToWebStream().cancel()
      throw new Error("InvalidObjectSize")
    }
    return Body.transformToWebStream()
  }

  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
  }
}

let store: ObjectStore | undefined
export function objectStore(): ObjectStore {
  if (!process.env.S3_BUCKET) throw new Error("StorageUnavailable")
  return store ??= new S3ObjectStore(process.env.S3_BUCKET)
}
