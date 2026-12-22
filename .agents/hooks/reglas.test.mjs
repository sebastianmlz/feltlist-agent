import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK_PATH = resolve(dirname(fileURLToPath(import.meta.url)), 'reglas.mjs');

function evaluateHook(payload) {
  const stdout = execFileSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  return JSON.parse(stdout);
}

test('blocks reading .env files globally', () => {
  const res = evaluateHook({ toolCall: { name: 'read_file', args: { Path: '.env' } } });
  assert.equal(res.decision, 'deny');
});

test('blocks reading .env.local globally', () => {
  const res = evaluateHook({ toolCall: { name: 'read_file', args: { Path: '.env.local' } } });
  assert.equal(res.decision, 'deny');
});

test('allows reading .env.example', () => {
  const res = evaluateHook({ toolCall: { name: 'read_file', args: { Path: '.env.example' } } });
  assert.equal(res.decision, undefined);
});

test('planificador can write inside specs/ but not src/', () => {
  const denied = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/planificador.md',
    toolCall: { name: 'write_file', args: { Path: 'src/catalog/deezer.client.ts' } },
  });
  assert.equal(denied.decision, 'deny');

  const allowed = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/planificador.md',
    toolCall: { name: 'write_file', args: { Path: 'specs/001-deezer-client/design.md' } },
  });
  assert.equal(allowed.decision, undefined);
});

test('planificador cannot call engram mem_save', () => {
  const res = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/planificador.md',
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'engram', ToolName: 'mem_save' } },
  });
  assert.equal(res.decision, 'deny');
});

test('tester can write spec files but not production code', () => {
  const denied = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/tester.md',
    toolCall: { name: 'write_file', args: { Path: 'src/catalog/deezer.client.ts' } },
  });
  assert.equal(denied.decision, 'deny');

  const allowed = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/tester.md',
    toolCall: { name: 'write_file', args: { Path: 'src/catalog/deezer.client.spec.ts' } },
  });
  assert.equal(allowed.decision, undefined);
});

test('implementador cannot edit test files or run git commit', () => {
  const deniedTestEdit = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/implementador.md',
    toolCall: { name: 'edit_file', args: { Path: 'src/catalog/deezer.client.spec.ts' } },
  });
  assert.equal(deniedTestEdit.decision, 'deny');

  const deniedCommit = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/implementador.md',
    toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "wip"' } },
  });
  assert.equal(deniedCommit.decision, 'deny');

  const allowedProdEdit = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/implementador.md',
    toolCall: { name: 'edit_file', args: { Path: 'src/catalog/deezer.client.ts' } },
  });
  assert.equal(allowedProdEdit.decision, undefined);
});

test('evaluador can save to engram but cannot write files', () => {
  const allowedSave = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/evaluador.md',
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'engram', ToolName: 'mem_save' } },
  });
  assert.equal(allowedSave.decision, undefined);

  const deniedWrite = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/evaluador.md',
    toolCall: { name: 'write_file', args: { Path: 'src/app.module.ts' } },
  });
  assert.equal(deniedWrite.decision, 'deny');
});

test('auditor is strictly read-only and cannot access engram', () => {
  const deniedEngram = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/auditor.md',
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'engram', ToolName: 'mem_search' } },
  });
  assert.equal(deniedEngram.decision, 'deny');

  const allowedDiff = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/auditor.md',
    toolCall: { name: 'run_command', args: { CommandLine: 'git diff main...HEAD' } },
  });
  assert.equal(allowedDiff.decision, undefined);

  const deniedRedirect = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/auditor.md',
    toolCall: { name: 'run_command', args: { CommandLine: 'git diff > out.txt' } },
  });
  assert.equal(deniedRedirect.decision, 'deny');

  const deniedChain = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/auditor.md',
    toolCall: { name: 'run_command', args: { CommandLine: 'git status; rm -rf dist' } },
  });
  assert.equal(deniedChain.decision, 'deny');

  const allowedOrcaQuoted = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/auditor.md',
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine:
          "orca orchestration send --type worker_done --subject 'Audit' --body 'a; b | c -> d'",
      },
    },
  });
  assert.equal(allowedOrcaQuoted.decision, undefined);
});

test('planificador can run gh issue view and orca orchestration only', () => {
  const allowedIssue = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/planificador.md',
    toolCall: { name: 'run_command', args: { CommandLine: 'gh issue view 21' } },
  });
  assert.equal(allowedIssue.decision, undefined);

  const allowedOrca = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/planificador.md',
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine:
          "orca orchestration send --type worker_done --subject 'Spec lista' --body 'ok; sin errores'",
      },
    },
  });
  assert.equal(allowedOrca.decision, undefined);

  const deniedTest = evaluateHook({
    lastUserInput: 'Rol: lee .agents/agents/planificador.md',
    toolCall: { name: 'run_command', args: { CommandLine: 'pnpm test' } },
  });
  assert.equal(deniedTest.decision, 'deny');
});
