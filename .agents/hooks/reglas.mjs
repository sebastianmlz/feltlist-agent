// Hook PreToolUse de agy para feltlist-agent:
// - Siempre bloquea acceso a archivos .env / .env.* (excepto .env.example).
// - Si el pedido nombra al implementador: permite solo sus herramientas y Context7.
// - Si el pedido nombra al auditor: fuerza modo solo lectura.

const ENV_FILE = /(^|[\\/\s"'`=:(,;|&<>])\.env(?!\.example\b)(\.|\b|$)/i;

const IMPLEMENTER = {
  tools: new Set(["run_command", "read_file", "write_file", "edit_file", "manage_task"]),
  mcpServers: new Set(["context7"]),
};
const AUDITOR = {
  tools: new Set(["run_command", "read_file", "manage_task"]),
  mcpServers: new Set(["context7"]),
};

const READ_ONLY_COMMAND =
  /^(git (diff|log|show|status|rev-parse|branch|ls-files|grep)\b|orca orchestration |(cat|type|head|tail|wc|ls|dir|rg|grep|findstr|sort|uniq|sed -n)\b)/i;

function roleOf(request) {
  if (/^Rol:.*\.agents\/agents\/implementador\.md/m.test(request)) return IMPLEMENTER;
  if (/\.codex\/roles\/auditor\.md/.test(request)) return AUDITOR;
  return null;
}

function strings(value) {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

function readOnly(commandLine) {
  const command = commandLine.replace(/\s2>(&1|nul|\/dev\/null)/gi, "");
  if (/>/.test(command)) return false;
  return command
    .split(/&&|\|\||[;|]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => READ_ONLY_COMMAND.test(part));
}

function decide(input) {
  const { name, args } = input.toolCall ?? {};
  if (strings(args).some((text) => ENV_FILE.test(text))) {
    return "Los archivos .env* están bloqueados en este repo (AGENTS.md). Usa .env.example.";
  }
  const role = roleOf(input.lastUserInput ?? "");
  if (!role) return null;
  if (name === "call_mcp_tool") {
    return role.mcpServers.has(args?.ServerName) ? null : `Tu rol no usa el MCP ${args?.ServerName}.`;
  }
  if (!role.tools.has(name)) return `Tu rol no usa la herramienta ${name}.`;
  if (role === AUDITOR && name === "run_command" && !readOnly(String(args?.CommandLine ?? ""))) {
    return "El auditor solo corre comandos de lectura (git diff, git log, cat...).";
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
