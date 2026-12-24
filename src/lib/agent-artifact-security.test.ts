import { assertArtifactFilepathAllowed, resolveArtifactFilepathWithinOutputDir } from './agent-file-utils';
import { isValidImageFilename } from './image-request-utils';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath as fsRealpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

describe('assertArtifactFilepathAllowed', () => {
    it('accepts artifact files under the generated image directory', () => {
        assert.doesNotThrow(() => assertArtifactFilepathAllowed(path.resolve('generated-images', 'image.png')));
    });

    it('rejects artifact file paths outside the generated image directory', () => {
        assert.throws(() => assertArtifactFilepathAllowed(path.resolve('outside-file.png')), /目录之外/);
    });

    it('rejects path traversal attempts under the generated image directory', () => {
        assert.throws(
            () => assertArtifactFilepathAllowed(path.join('generated-images', '..', '..', 'outside-file.png')),
            /目录之外/
        );
        assert.throws(() => assertArtifactFilepathAllowed('generated-images/../../../outside-file.png'), /目录之外/);
    });
});

describe('resolveArtifactFilepathWithinOutputDir 的真实路径复核', () => {
    let root = '';
    let outputDir = '';
    const savedRoot = process.env.WORKBENCH_ROOT;
    const savedOutput = process.env.IMAGE_OUTPUT_DIR;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'vj-artifact-realpath-'));
        outputDir = path.join(root, 'generated-images');
        await mkdir(outputDir, { recursive: true });
        process.env.WORKBENCH_ROOT = root;
        process.env.IMAGE_OUTPUT_DIR = 'generated-images';
    });
    afterEach(async () => {
        if (savedRoot === undefined) delete process.env.WORKBENCH_ROOT;
        else process.env.WORKBENCH_ROOT = savedRoot;
        if (savedOutput === undefined) delete process.env.IMAGE_OUTPUT_DIR;
        else process.env.IMAGE_OUTPUT_DIR = savedOutput;
        if (root) await rm(root, { recursive: true, force: true });
    });

    it('目录内软链指向外部文件时必须拒绝（字符串校验会被它绕过）', async () => {
        const outside = path.join(root, 'outside-secret.png');
        await writeFile(outside, 'not-an-artifact');
        const link = path.join(outputDir, '1781567999000-aaaaaaaaaaaaaaaa-0.png');
        await symlink(outside, link);

        await assert.rejects(
            () => resolveArtifactFilepathWithinOutputDir(link),
            /目录之外/,
            'realpath 复核被打断时，产物读取接口会跟着符号链接跑到输出目录外'
        );
    });

    it('普通文件解析到真实路径并放行', async () => {
        const file = path.join(outputDir, '1781567999000-aaaaaaaaaaaaaaaa-1.png');
        await writeFile(file, 'png');
        const resolved = await resolveArtifactFilepathWithinOutputDir(file);
        assert.equal(resolved, await fsRealpath(file));
    });

    it('输出目录本身是符号链接时仍放行（macOS 的 /var 就是软链）', async () => {
        const outer = await mkdtemp(path.join(tmpdir(), 'vj-artifact-outside-'));
        try {
            const realDir = path.join(outer, 'real-images');
            await mkdir(realDir, { recursive: true });
            const linkedRoot = path.join(outer, 'link-root');
            await symlink(outer, linkedRoot);
            process.env.WORKBENCH_ROOT = linkedRoot;
            process.env.IMAGE_OUTPUT_DIR = 'real-images';
            // 调用方拿到的是配置里的路径（经过软链根），字符串层先看这个；
            // realpath 复核负责兜住「链到输出目录之外」的情况，这里应当放行。
            const file = path.join(linkedRoot, 'real-images', '1781567999000-aaaaaaaaaaaaaaaa-2.png');
            await writeFile(path.join(realDir, '1781567999000-aaaaaaaaaaaaaaaa-2.png'), 'png');
            const resolved = await resolveArtifactFilepathWithinOutputDir(file);
            assert.equal(resolved, await fsRealpath(path.join(realDir, '1781567999000-aaaaaaaaaaaaaaaa-2.png')));
        } finally {
            await rm(outer, { recursive: true, force: true });
        }
    });
});

describe('isValidImageFilename 的边界', () => {
    it('编码穿越、绝对路径、空字节、超长名与非常用扩展名一律不接受', () => {
        for (const name of [
            '%2e%2e%2f%2e%2e%2fetc%2fpasswd',
            '..\\..\\windows\\system32',
            '/etc/passwd.png',
            'a.png%00.html',
            `${'a'.repeat(200)}.png`,
            '.hidden.png',
            'payload.png.php',
            'shell.svg',
            'no-extension'
        ]) {
            assert.equal(isValidImageFilename(name), false, `应当拒绝：${name}`);
        }
        assert.equal(isValidImageFilename('1781567999000-aaaaaaaaaaaaaaaa-0.png'), true);
    });
});
