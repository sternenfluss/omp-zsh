import { discoverAgents, discoverCustomCommands, findAgentByName } from "../agents.ts";
import { nativeKeywords } from "./magic-keywords.ts";

/** Only the template can introduce shell snippets. Never rescan arguments or stdout. */
export function renderCustomCommand(body: string, args: string[], allowShell = false): string {
  let usedPlaceholder = false;
  const rendered = body.replace(/!`([^`\n]+)`|\$@\[(\d*)(?::(\d*))?\]|\$ARGUMENTS|\$@|\$(\d+)/g,
    (token, command, start, count, position) => {
      if (command !== undefined) {
        if (!allowShell) throw new Error("Command contains shell code. Review the file before setting OMP_ZSH_COMMAND_SHELL=1.");
        const result = Bun.spawnSync(["sh", "-c", command, "sh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        if (result.exitCode !== 0) throw new Error(`Command substitution failed (${result.exitCode}): ${result.stderr.toString().trim()}`);
        return result.stdout.toString().trimEnd();
      }
      usedPlaceholder = true;
      if (token === "$@" || token === "$ARGUMENTS") return args.join(" ");
      if (position) return args[Number(position) - 1] ?? "";
      const first = start ? Number(start) - 1 : 0;
      return args.slice(first, count ? first + Number(count) : undefined).join(" ");
    });
  return (!usedPlaceholder && args.length ? `${rendered.trimEnd()}\n\n${args.join(" ")}` : rendered).trim();
}

if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2);
  try {
    // Reserve disabled agent names too. Neither discovery nor completion runs template code.
    const agents = discoverAgents(process.cwd());
    const actor = findAgentByName(agents, name);
    if (actor || nativeKeywords.some(keyword => keyword.word === name)) {
      process.stdout.write(actor ? "actor" : "keyword");
    } else {
      const spec = discoverCustomCommands().find(entry => entry.name === name);
      if (!spec) throw new Error(`Unknown omp-zsh command: :${name} (try :help)`);
      if (spec.agent) {
        const agent = findAgentByName(agents, spec.agent);
        if (!agent || agent.disabled) throw new Error(`Unknown or disabled command agent: ${spec.agent}`);
      }
      const prompt = renderCustomCommand(spec.body, args, process.env.OMP_ZSH_COMMAND_SHELL === "1");
      if (!prompt || prompt.includes("\0")) throw new Error(`Invalid or empty template: ${spec.filePath}`);
      process.stdout.write([spec.subagent ? "worker" : "turn", spec.agent, spec.model, prompt, "end"].join("\0"));
    }
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
