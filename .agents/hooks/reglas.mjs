// Hook PreToolUse de Antigravity (agy) para feltlist-agent.
// Aplica fronteras mecánicas por rol según docs/sdd.md y AGENTS.md:
// - Siempre: bloquea lectura/escritura/mención de .env y .env.* (permite .env.example).
// - planificador: solo escribe en specs/; MCPs context7 + engram (solo lectura).
// - tester: solo escribe *.spec.ts, *.e2e-spec.ts y test/support/**; sin MCPs; sin git commit/push.
// - implementador: bloquea edición de *.spec.ts / *.e2e-spec.ts; MCP context7; sin git commit/push.
// - evaluador: solo lectura de archivos; comandos read-only o `pnpm test`; MCP engram.
// - auditor: solo lectura estricta; comandos read-only; MCP context7.
// Si el hook falla al parsear, responde deny por seguridad (agy dejaría pasar todo en caso de crash).

const ENV_FILE = /(^|[\\/\s"'`=:(,;|&<>])\.env(?!\.example\b)(\.|\b|$)/i;
const WRITE_TOOLS = new Set(["write_file", "edit_file"]);
const GIT_MUTATING = /\bgit\s+(commit|push|switch|checkout|reset|rebase|merge|branch\s+-[dDmM])\b/i;

const PLANNER_COMMAND = /^(gh issue view\b|orca orchestration )/i;
const READ_ONLY_COMMAND =
  /^(git (diff|log|show|status|rev-parse|branch|ls-files|grep)\b|orca orchestration |(cat|type|head|tail|wc|ls|dir|rg|grep|findstr|sort|uniq|sed -n)\b)/i;
const EVALUATOR_COMMAND =
  /^(git (diff|log|show|status|rev-parse|branch|ls-files|grep)\b|pnpm (test|test:e2e)\b|orca orchestration |(cat|type|head|tail|wc|ls|dir|rg|grep|findstr)\b)/i;

const ENGRAM_READ_TOOLS = new Set([
  "mem_search",
  "mem_context",
  "mem_get_observation",
  "mem_list_projects",
  "mem_current_project",
]);
const ENGRAM_EVALUATOR_TOOLS = new Set([...ENGRAM_READ_TOOLS, "mem_save"]);

const ROLES = {
  planificador: {
    tools: new Set(["run_command", "read_file", "write_file", "edit_file", "call_mcp_tool"]),
    mcpServers: new Set(["context7", "engram"]),
    engramTools: ENGRAM_READ_TOOLS,
    canWritePath: (p) => /(^|\/)specs\//i.test(normalizePath(p)),
    writeDenyMsg: "El planificador solo puede escribir dentro de specs/.",
    commandRegex: PLANNER_COMMAND,
    commandDenyMsg: "El planificador solo puede ejecutar gh issue view y orca orchestration.",
  },
  tester: {
    tools: new Set(["run_command", "manage_task", "read_file", "write_file", "edit_file"]),
    mcpServers: new Set(),
    canWritePath: (p) =>
      /\.(spec|e2e-spec)\.ts$/i.test(normalizePath(p)) ||
      /(^|\/)test\/support\//i.test(normalizePath(p)),
    writeDenyMsg: "El tester solo puede escribir archivos *.spec.ts, *.e2e-spec.ts o test/support/.",
    blockGitMutating: true,
  },
  implementador: {
    tools: new Set([
      "run_command",
      "manage_task",
      "read_file",
      "write_file",
      "edit_file",
      "call_mcp_tool",
    ]),
    mcpServers: new Set(["context7"]),
    canWritePath: (p) => !/\.(spec|e2e-spec)\.ts$/i.test(normalizePath(p)),
    writeDenyMsg: "El implementador no puede modificar archivos de test (*.spec.ts / *.e2e-spec.ts).",
    blockGitMutating: true,
  },
  evaluador: {
    tools: new Set(["run_command", "read_file", "call_mcp_tool"]),
    mcpServers: new Set(["engram"]),
    engramTools: ENGRAM_EVALUATOR_TOOLS,
    commandRegex: EVALUATOR_COMMAND,
    commandDenyMsg: "El evaluador solo corre comandos de lectura (git diff/log/status) o un pnpm test puntual.",
  },
  auditor: {
    tools: new Set(["run_command", "read_file", "call_mcp_tool"]),
    mcpServers: new Set(["context7"]),
    commandRegex: READ_ONLY_COMMAND,
    commandDenyMsg: "El auditor solo corre comandos de lectura (git diff, git log, cat...).",
  },
};

function normalizePath(filePath) {
  return String(filePath ?? "").replace(/\\/g, "/");
}

function roleOf(request) {
  const match = String(request ?? "").match(
    /\.agents\/agents\/(planificador|tester|implementador|evaluador|auditor)\.md/i,
  );
  return match ? ROLES[match[1].toLowerCase()] : null;
}

function strings(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

function stripQuotedContent(command) {
  let out = "";
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'" && next === "'") {
        out += "  ";
        i += 1;
      } else if (ch === "'") {
        quote = null;
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && next) {
        out += "  ";
        i += 1;
      } else if (ch === "`" || (ch === "$" && next === "(")) {
        return null;
      } else if (ch === '"') {
        quote = null;
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    }
    out += ch;
  }
  return quote === null ? out : null;
}

function matchesAllowedCommands(commandLine, regex) {
  const command = commandLine.replace(/\s2>(&1|nul|\/dev\/null)/gi, "");
  const unquoted = stripQuotedContent(command);
  if (unquoted === null || />/.test(unquoted)) return false;
  return unquoted
    .split(/&&|\|\||[;|]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => regex.test(part));
}

function decide(input) {
  const { name, args } = input.toolCall ?? {};
  if (strings(args).some((text) => ENV_FILE.test(text))) {
    return "Los archivos .env* están bloqueados en este repo (AGENTS.md). Usa .env.example.";
  }

  const role = roleOf(input.lastUserInput ?? "");
  if (!role) return null;

  if (!role.tools.has(name)) {
    return `Tu rol no tiene permitida la herramienta ${name}.`;
  }

  if (name === "call_mcp_tool") {
    const server = args?.ServerName;
    if (!role.mcpServers.has(server)) {
      return `Tu rol no usa el MCP ${server}.`;
    }
    if (server === "engram" && role.engramTools && !role.engramTools.has(args?.ToolName)) {
      return `Tu rol no tiene permitido ${args?.ToolName} en Engram.`;
    }
    return null;
  }

  if (WRITE_TOOLS.has(name) && role.canWritePath) {
    const targetPath = args?.Path ?? args?.path ?? "";
    if (!role.canWritePath(targetPath)) {
      return role.writeDenyMsg;
    }
  }

  if (name === "run_command") {
    const cmd = String(args?.CommandLine ?? "");
    if (role.blockGitMutating && GIT_MUTATING.test(cmd)) {
      return "Los commits, cambios de rama y push los ejecuta solo el Orquestador.";
    }
    if (role.commandRegex && !matchesAllowedCommands(cmd, role.commandRegex)) {
      return role.commandDenyMsg;
    }
  }

  return null;
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  let reason;
  try {
    reason = decide(JSON.parse(input));
  } catch {
    reason = "El hook no pudo leer la herramienta: se niega por seguridad.";
  }
  process.stdout.write(JSON.stringify(reason ? { decision: "deny", reason } : {}));
});
