import { describe, expect, it } from 'vitest';
import {
  buildRouterApp,
  createLedger,
  insertRow,
  makeHarness,
  makeMockR2,
  registerUser,
} from './mcp-harness';
import attachmentsRouter from '../src/routes/attachments';

const JPEG_INPUT = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const FAKE_THUMB = Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 9, 8, 7, 0xff, 0xd9]);
const PNG_INPUT = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAEElEQVR4nGP4v9oIjhiQOQDH4g7hZC4qfQAAAABJRU5ErkJggg==',
    'base64',
  ),
);

function makeMockImages(options: {
  result?: Uint8Array;
  error?: { code: number; message: string };
} = {}) {
  const captured: {
    input?: Uint8Array;
    transform?: Record<string, unknown>;
    output?: Record<string, unknown>;
  } = {};
  const counts = { input: 0 };

  const binding = {
    input(stream: ReadableStream<Uint8Array>) {
      counts.input += 1;
      const transformer = {
        transform(transform: Record<string, unknown>) {
          captured.transform = transform;
          return transformer;
        },
        output(output: Record<string, unknown>) {
          captured.output = output;
          return (async () => {
            const reader = stream.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value) {
                chunks.push(value);
                total += value.byteLength;
              }
            }
            const bytes = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
            captured.input = bytes;
            if (options.error) {
              throw Object.assign(new Error(options.error.message), { code: options.error.code });
            }
            const out = options.result ?? FAKE_THUMB;
            return {
              image: () => new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(out.slice());
                  controller.close();
                },
              }),
              response: () => new Response(out.slice()),
              contentType: () => 'image/jpeg',
            };
          })();
        },
      };
      return transformer;
    },
    info: async () => ({}),
    hosted: {},
  } as unknown as ImagesBinding;

  return { binding, captured, counts };
}

async function setupAttachment(
  bytes: Uint8Array,
  options: {
    fileId?: string;
    fileName?: string;
    withImages?: boolean;
    images?: ImagesBinding;
  } = {},
) {
  const fileId = options.fileId ?? 'att-1';
  const fileName = options.fileName ?? 'receipt.jpg';
  const storagePath = `attachments/L1/${fileId}_${fileName}`;
  const h = makeHarness();
  registerUser(h, 'u1', 'u1@example.com');
  createLedger(h, 'u1', 'L1-i', 'L1', '主账本', 'CNY');
  insertRow(h.sqlite, 'attachment_files', {
    id: fileId,
    ledger_id: 'L1-i',
    user_id: 'u1',
    sha256: 'test-sha',
    size_bytes: bytes.length,
    mime_type: fileName.endsWith('.png') ? 'image/png' : 'image/jpeg',
    file_name: fileName,
    storage_path: storagePath,
    attachment_kind: 'transaction',
    created_at: '2026-01-01T00:00:00Z',
  });
  const r2 = makeMockR2();
  await r2.put(`beecount/${storagePath}`, bytes);
  const app = buildRouterApp(attachmentsRouter as never, '/api/v1/attachments', h.db);
  const env: Record<string, unknown> = {
    DB: h.db,
    JWT_SECRET: 'test-secret',
    R2: r2,
  };
  if (options.withImages && options.images) env.IMAGES = options.images;

  const requestThumbnail = () => app.request(
    `/api/v1/attachments/${fileId}/thumbnail`,
    { method: 'GET', headers: { 'X-Test-User': 'u1' } },
    env as never,
  );
  const response = await requestThumbnail();
  return { response, requestThumbnail, h, r2 };
}

describe('GET /attachments/:id/thumbnail', () => {
  it('使用 Cloudflare Images binding 将 R2 原图生成 640px JPEG 缩略图并缓存', async () => {
    const mock = makeMockImages();
    const { response, requestThumbnail, r2 } = await setupAttachment(JPEG_INPUT, {
      withImages: true,
      images: mock.binding,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/jpeg');
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(FAKE_THUMB);
    expect(mock.captured.input).toEqual(JPEG_INPUT);
    expect(mock.captured.transform).toEqual({ width: 640, height: 640, fit: 'scale-down' });
    expect(mock.captured.output).toEqual({ format: 'image/jpeg', quality: 78 });
    expect(mock.counts.input).toBe(1);

    // 第二次请求命中 R2 缩略图缓存：不再调用 Images binding / 不再读取原图
    const second = await requestThumbnail();
    expect(second.status).toBe(200);
    expect(second.headers.get('Content-Type')).toBe('image/jpeg');
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(FAKE_THUMB);
    expect(mock.counts.input).toBe(1);

    // 原图被删除后即使存在缓存也不能绕过 404（对齐上游先查原件的顺序）
    const storagePath = 'attachments/L1/att-1_receipt.jpg';
    await r2.delete(storagePath);
    await r2.delete(`beecount/${storagePath}`);
    const missing = await requestThumbnail();
    expect(missing.status).toBe(404);
  });

  it('Images binding 遇到非图片错误 9412 返回 415', async () => {
    const mock = makeMockImages({ error: { code: 9412, message: 'not an image' } });
    const { response } = await setupAttachment(new Uint8Array([1, 2, 3, 4]), {
      withImages: true,
      images: mock.binding,
    });

    expect(response.status).toBe(415);
    expect((await response.json() as { detail?: string }).detail).toBe('Attachment format cannot be previewed');
  });

  it('Images binding 额度/临时失败时 JPEG 回退原图，PNG 回退纯 JS 缩略图', async () => {
    const quotaError = { code: 9422, message: 'transformation limit exceeded' };
    const jpegMock = makeMockImages({ error: quotaError });
    const jpegResult = await setupAttachment(JPEG_INPUT, {
      withImages: true,
      images: jpegMock.binding,
    });
    expect(jpegResult.response.status).toBe(200);
    expect(jpegResult.response.headers.get('Content-Type')).toBe('image/jpeg');
    expect(new Uint8Array(await jpegResult.response.arrayBuffer())).toEqual(JPEG_INPUT);

    const pngMock = makeMockImages({ error: quotaError });
    const pngResult = await setupAttachment(PNG_INPUT, {
      fileName: 'receipt.png',
      withImages: true,
      images: pngMock.binding,
    });
    expect(pngResult.response.status).toBe(200);
    expect(pngResult.response.headers.get('Content-Type')).toBe('image/jpeg');
    const pngThumb = new Uint8Array(await pngResult.response.arrayBuffer());
    expect(pngThumb[0]).toBe(0xff);
    expect(pngThumb[1]).toBe(0xd8);
    expect(pngThumb[pngThumb.length - 2]).toBe(0xff);
    expect(pngThumb[pngThumb.length - 1]).toBe(0xd9);
  });

  it('未配置 Images binding 时保持原行为：PNG 纯 JS 缩略、非图片 415', async () => {
    const pngResult = await setupAttachment(PNG_INPUT, { fileName: 'receipt.png' });
    expect(pngResult.response.status).toBe(200);
    expect(pngResult.response.headers.get('Content-Type')).toBe('image/jpeg');
    const bytes = new Uint8Array(await pngResult.response.arrayBuffer());
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);

    const invalid = await setupAttachment(new Uint8Array([1, 2, 3, 4]));
    expect(invalid.response.status).toBe(415);
  });
});
