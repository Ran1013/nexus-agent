#!/usr/bin/env node
/**
 * 测试用的最小 OpenAI 兼容 SSE 服务：/v1/chat/completions 返回固定文本。
 */
import http from 'node:http';

const requestedPort = Number(process.env['MOCK_PORT'] ?? 0);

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
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunks = [
      { choices: [{ delta: { content: '你好，' } }] },
      { choices: [{ delta: { content: '我是本地 mock 模型。' } }] },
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
