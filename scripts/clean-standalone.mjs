#!/usr/bin/env node
import { isMainModule } from './command-center-utils.mjs';
import { rm } from 'node:fs/promises';
import path from 'node:path';

// 只有被当成命令跑才删：谁要是 import 这个模块做检查，顺手把 .next/standalone 摘走
// 就等于把正在运行的实例的产物删了（表现为静态资源 404）。
if (isMainModule(import.meta.url, process.argv[1])) {
    await rm(path.join(process.cwd(), '.next', 'standalone'), { recursive: true, force: true });
}
