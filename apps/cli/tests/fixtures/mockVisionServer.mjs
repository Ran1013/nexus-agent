#!/usr/bin/env node
/**
 * 测试用的最小 OpenAI 兼容 SSE 服务（支持视觉）：
 * /v1/chat/completions 返回固定文本，并把收到的请求体逐条追加写入
 * `MOCK_RECORD` 指定的 JSONL 文件，供测试断言多模态内容块。
 */
import http from 'node:http';
import fs from 'node:fs';

const requestedPort = Number(process.env['MOCK_PORT'] ?? 0);
const recordPath = process.env['MOCK_RECORD'] ?? '';

const server = http.createServer((req, res) => {
  if (!req.url?.includes('/chat/completions')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    if (recordPath) {
      try {
        fs.appendFileSync(recordPath, `${body}\n`);
      } catch {
        /* 记录失败不影响服务本身 */
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunks = [
      { choices: [{ delta: { content: '收到' } }] },
      { choices: [{ delta: { content: '两张图片。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ];
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});

server.listen(requestedPort, '127.0.0.1', () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : requestedPort;
  process.stdout.write(`PORT=${port}\n`);
});
