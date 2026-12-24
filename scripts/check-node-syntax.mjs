#!/usr/bin/env node

import { isMainModule } from './command-center-utils.mjs';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHECK_DIRS = ['scripts', 'skills'];
const SCRIPT_SUFFIXES = ['.mjs', '.cjs'];

function listScriptFiles() {
    return CHECK_DIRS.flatMap((dir) => listScriptFilesUnder(join(REPO_ROOT, dir))).sort((a, b) =>
        a.label.localeCompare(b.label)
    );
}

function listScriptFilesUnder(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return listScriptFilesUnder(path);
        if (!entry.isFile() || !SCRIPT_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) return [];
        return {
            path,
            label: relative(REPO_ROOT, path).replaceAll('\\', '/')
        };
    });
}

// 守卫：这段会扫全仓并可能 process.exit(1)，被 import 一次就把宿主测试进程掐死。
if (isMainModule(import.meta.url, process.argv[1])) {
    let failed = false;
    let checked = 0;
    for (const file of listScriptFiles()) {
        const result = spawnSync(process.execPath, ['--check', file.path], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            // 单个文件落在无响应的卷上时，不该让整条 lint:scripts 无限等下去。
            timeout: 60_000,
            killSignal: 'SIGKILL'
        });
        checked += 1;
        if (!result.error && result.status === 0) continue;
        failed = true;
        if (result.error) {
            console.error(`Syntax check errored: ${file.label} (${result.error.code || result.error.message})`);
            continue;
        }
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        console.error(output || `Syntax check failed: ${file.label}`);
    }

    // 全过时也要留一行：守卫判假同样是「零输出、退出码 0」，没有这行门禁分不出两者。
    console.log(`Syntax check finished: ${checked} file(s), ${failed ? 'failures reported' : 'all passed'}`);
    if (failed) process.exit(1);
}
