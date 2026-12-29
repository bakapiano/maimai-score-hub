import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function readFixture<T>(name: string): T {
  return JSON.parse(
    fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8'),
  ) as T;
}

const AccessTokenReqSchema = z.object({
  appId: z.string().min(1),
  clientSecret: z.string().min(1),
});

const MessageReqSchema = z.object({
  msg_type: z.union([z.literal(0), z.literal(2), z.literal(7)]),
  content: z.string().optional(),
  markdown: z.object({ content: z.string().min(1) }).optional(),
  keyboard: z
    .object({
      content: z.object({
        rows: z
          .array(
            z.object({
              buttons: z.array(z.record(z.unknown())).min(1).max(5),
            }),
          )
          .min(1)
          .max(5),
      }),
    })
    .optional(),
  media: z.object({ file_info: z.string().min(1) }).optional(),
  msg_id: z.string().optional(),
  msg_seq: z.number().int().positive().optional(),
});

const FilesReqSchema = z.object({
  file_type: z.literal(1),
  url: z.string().url().optional(),
  file_name: z.string().optional(),
  file_data: z.string().optional(),
  srv_send_msg: z.boolean().optional(),
});

const StreamReqSchema = z.object({
  input_mode: z.literal('replace'),
  input_state: z.union([z.literal(1), z.literal(10)]),
  index: z.number().int().min(0),
  content_type: z.literal('markdown'),
  content_raw: z.string().min(1),
  stream_msg_id: z.string().min(1).optional(),
  msg_id: z.string().min(1),
  msg_seq: z.number().int().positive(),
});

export type RecordedMessage = {
  scene: 'c2c' | 'group';
  targetId: string;
  body: z.infer<typeof MessageReqSchema>;
};

export type RecordedStreamChunk = {
  userOpenId: string;
  body: z.infer<typeof StreamReqSchema>;
};

export type RecordedFileUpload = {
  scene: 'c2c' | 'group';
  targetId: string;
  body: z.infer<typeof FilesReqSchema>;
};

export class MockQqServer {
  private server: http.Server | null = null;
  private url = '';
  readonly messages: RecordedMessage[] = [];
  readonly streams: RecordedStreamChunk[] = [];
  readonly uploads: RecordedFileUpload[] = [];
  readonly ackedInteractions: string[] = [];
  readonly validationErrors: string[] = [];

  private readonly msgSeqSeen = new Set<string>();
  private readonly msgIdCounts = new Map<string, number>();
  private readonly activeStreams = new Map<
    string,
    { lastIndex: number; msgSeq: number; finished: boolean }
  >();

  failNextUrlUploadWith850027 = false;

  reset(): void {
    this.messages.length = 0;
    this.streams.length = 0;
    this.uploads.length = 0;
    this.ackedInteractions.length = 0;
    this.validationErrors.length = 0;
    this.msgSeqSeen.clear();
    this.msgIdCounts.clear();
    this.activeStreams.clear();
    this.failNextUrlUploadWith850027 = false;
  }

  get baseUrl(): string {
    return this.url;
  }

  async start(): Promise<string> {
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind mock QQ server');
    }
    this.url = `http://127.0.0.1:${addr.port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    if (!this.server) {return;}
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  private handleToken(json: unknown, res: http.ServerResponse): void {
    const parsed = AccessTokenReqSchema.safeParse(json);
    if (!parsed.success) {
      this.validationErrors.push(`token: ${parsed.error.message}`);
      this.sendJson(res, 400, { message: 'invalid token req' });
      return;
    }
    this.sendJson(res, 200, readFixture('access_token.json'));
  }

  private handleFiles(
    sceneSeg: string,
    targetId: string,
    json: unknown,
    res: http.ServerResponse,
  ): void {
    const parsed = FilesReqSchema.safeParse(json);
    if (!parsed.success) {
      this.validationErrors.push(`files: ${parsed.error.message}`);
      this.sendJson(res, 400, { message: 'invalid files payload' });
      return;
    }
    const body = parsed.data;
    if (body.file_data && Buffer.from(body.file_data, 'base64').length > 5 * 1024 * 1024) {
      this.validationErrors.push('files: file_data exceeds 5MB');
      this.sendJson(res, 400, { message: 'file too large' });
      return;
    }
    const scene = sceneSeg === 'groups' ? 'group' : 'c2c';
    this.uploads.push({ scene, targetId, body });
    if (body.url && this.failNextUrlUploadWith850027) {
      this.failNextUrlUploadWith850027 = false;
      this.sendJson(res, 400, readFixture('files_850027.json'));
      return;
    }
    this.sendJson(res, 200, {
      file_info: `MOCK_FILE_INFO_${crypto.randomBytes(4).toString('hex')}`,
    });
  }

  private handleStream(
    userOpenId: string,
    json: unknown,
    res: http.ServerResponse,
  ): void {
    const parsed = StreamReqSchema.safeParse(json);
    if (!parsed.success) {
      this.validationErrors.push(`stream: ${parsed.error.message}`);
      this.sendJson(res, 400, { message: 'invalid stream payload' });
      return;
    }
    const body = parsed.data;
    if (body.index === 0) {
      if (body.stream_msg_id) {
        this.validationErrors.push('stream: index=0 must NOT send stream_msg_id');
        this.sendJson(res, 400, { message: 'stream_msg_id forbidden on index 0' });
        return;
      }
      const id = `STREAM_${crypto.randomBytes(6).toString('hex')}`;
      this.activeStreams.set(id, {
        lastIndex: 0,
        msgSeq: body.msg_seq,
        finished: body.input_state === 10,
      });
      this.msgIdCounts.set(body.msg_id, (this.msgIdCounts.get(body.msg_id) ?? 0) + 1);
      this.streams.push({ userOpenId, body });
      this.sendJson(res, 200, { id });
      return;
    }
    const meta = body.stream_msg_id ? this.activeStreams.get(body.stream_msg_id) : undefined;
    if (!body.stream_msg_id || !meta) {
      this.validationErrors.push('stream: index>0 must send server-issued stream_msg_id');
      this.sendJson(res, 400, { message: 'missing or unknown stream_msg_id' });
      return;
    }
    if (meta.msgSeq !== body.msg_seq) {
      this.validationErrors.push('stream: all chunks must share the same msg_seq');
      this.sendJson(res, 400, { message: 'msg_seq mismatch in stream' });
      return;
    }
    if (body.index !== meta.lastIndex + 1) {
      this.validationErrors.push(`stream: expected index ${meta.lastIndex + 1}, got ${body.index}`);
      this.sendJson(res, 400, { message: 'non-sequential stream index' });
      return;
    }
    meta.lastIndex = body.index;
    meta.finished = body.input_state === 10;
    this.streams.push({ userOpenId, body });
    this.sendJson(res, 200, { id: body.stream_msg_id });
  }

  private handleMessages(
    sceneSeg: string,
    targetId: string,
    json: unknown,
    res: http.ServerResponse,
  ): void {
    const parsed = MessageReqSchema.safeParse(json);
    if (!parsed.success) {
      this.validationErrors.push(`msg: ${parsed.error.message}`);
      this.sendJson(res, 400, { message: 'invalid message payload' });
      return;
    }
    const scene = sceneSeg === 'groups' ? 'group' : 'c2c';
    const body = parsed.data;
    if (body.msg_id && body.msg_seq) {
      const dedupKey = `${body.msg_id}:${body.msg_seq}`;
      if (this.msgSeqSeen.has(dedupKey)) {
        this.validationErrors.push(`msg: duplicate msg_id+msg_seq ${dedupKey}`);
        this.sendJson(res, 400, { message: 'duplicate msg_seq' });
        return;
      }
      this.msgSeqSeen.add(dedupKey);
      const count = (this.msgIdCounts.get(body.msg_id) ?? 0) + 1;
      this.msgIdCounts.set(body.msg_id, count);
      const max = scene === 'c2c' ? 4 : 5;
      if (count > max) {
        this.validationErrors.push(`msg: exceeded ${scene} passive limit (${count}/${max})`);
        this.sendJson(res, 400, { message: 'passive reply limit exceeded' });
        return;
      }
    }
    this.messages.push({ scene, targetId, body });
    this.sendJson(res, 200, { id: `BOT_MSG_${this.messages.length}` });
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const reqUrl = new URL(req.url ?? '/', this.url);
    const raw = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    const json = raw ? (JSON.parse(raw) as unknown) : {};

    if (req.method === 'POST' && reqUrl.pathname === '/app/getAppAccessToken') {
      this.handleToken(json, res);
      return;
    }
    const ixMatch = reqUrl.pathname.match(/^\/interactions\/([^/]+)$/);
    if (req.method === 'PUT' && ixMatch) {
      this.ackedInteractions.push(ixMatch[1]);
      this.sendJson(res, 200, {});
      return;
    }
    const fileMatch = reqUrl.pathname.match(/^\/v2\/(users|groups)\/([^/]+)\/files$/);
    if (req.method === 'POST' && fileMatch) {
      this.handleFiles(fileMatch[1], fileMatch[2], json, res);
      return;
    }
    const streamMatch = reqUrl.pathname.match(/^\/v2\/users\/([^/]+)\/stream_messages$/);
    if (req.method === 'POST' && streamMatch) {
      this.handleStream(streamMatch[1], json, res);
      return;
    }
    const msgMatch = reqUrl.pathname.match(/^\/v2\/(users|groups)\/([^/]+)\/messages$/);
    if (req.method === 'POST' && msgMatch) {
      this.handleMessages(msgMatch[1], msgMatch[2], json, res);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  }
}
