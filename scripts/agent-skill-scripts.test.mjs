import { AGENT_ENDPOINTS } from '../skills/visual-journal-image-agent/scripts/lib/agent-api-paths.mjs';
import { AGENT_ENDPOINTS as SERVER_AGENT_ENDPOINTS } from '../src/lib/agent-api-paths.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillRoot = join(repoRoot, 'skills/visual-journal-image-agent');

describe('Agent endpoint path drift guards', () => {
    it('keeps the Skill endpoint registry identical to the server registry', () => {
        assert.deepEqual(AGENT_ENDPOINTS, SERVER_AGENT_ENDPOINTS);
    });

    it('keeps channel health Skill documentation aligned with the Agent-only contract', () => {
        const readmeText = readFileSync(join(repoRoot, 'README.md'), 'utf8');
        const skillText = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8');
        const apiReference = readFileSync(join(skillRoot, 'references/api.md'), 'utf8');
        const openApiSource = readFileSync(join(repoRoot, 'src/lib/agent-openapi.ts'), 'utf8');

        assert.equal(AGENT_ENDPOINTS.channel_health_diagnostics, '/api/agent/diagnostics/channel-health');
        assert.match(readmeText, /\/api\/agent\/diagnostics\/channel-health/);
        assert.match(skillText, /diagnose-channel-health\.mjs/);
        assert.match(apiReference, /diagnose-channel-health\.mjs/);
        assert.match(skillText, /\/api\/agent\/diagnostics\/channel-health/);
        assert.match(apiReference, /\/api\/agent\/diagnostics\/channel-health/);
        assert.match(readmeText, /不触发上游探测或图片生成/);
        assert.match(readmeText, /不替代页面/);
        assert.match(readmeText, /runtime-capabilities/);
        assert.match(skillText, /不触发上游探测或图片生成/);
        assert.match(apiReference, /不触发上游探测或图片生成/);
        assert.match(skillText, /state_initialized=false/);
        assert.match(apiReference, /state_initialized=false/);
        assert.match(skillText, /不替代页面/);
        assert.match(skillText, /runtime-capabilities/);
        assert.match(apiReference, /不替代页面/);
        assert.match(apiReference, /runtime-capabilities/);
        assert.match(openApiSource, /AgentChannelHealthDiagnosticsResponse/);
        assert.match(openApiSource, /不会触发上游探测或图片生成/);
    });
});
