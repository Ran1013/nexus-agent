import { runDaemonProcess } from '@nexus/server';
import { resolveStateRoot } from '@nexus/core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Web 静态资源目录（构建后由 @nexus/server 托管）
const webDist = path.resolve(here, '../../../apps/web/dist');

const portRaw = Number(process.env['PORT']);
const port = Number.isInteger(portRaw) && portRaw > 0 ? portRaw : undefined;

void runDaemonProcess({
  stateRoot: resolveStateRoot(),
  staticDir: webDist,
  port,
});
