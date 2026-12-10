import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockSseServer {
  url: string;
  close(): Promise<void>;
  requestCount(): number;
}

/** 启动一个本地 SSE mock 服务器，用于验证两种协议适配器的真实流式解析。 */
export async function startMockSseServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<MockSseServer> {
  let count = 0;
  const server = http.createServer((req, res) => {
    count += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
    requestCount: () => count,
  };
}

export function writeSse(res: http.ServerResponse, payload: string): void {
  res.write(`data: ${payload}\n\n`);
}
