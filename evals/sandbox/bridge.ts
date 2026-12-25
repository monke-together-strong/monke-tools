// Runs inside the sandbox. `init` starts Claude Code with a loopback port to its gateway; `mcp` carries the T3
// tool server's traffic; any other name (gh, mt, ...) is a stand-in CLI. All three talk to the
// runner over the one socket the sandbox can reach.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

const SOCKET = "/run/t3/host.sock";

const connect = (kind: "after" | "cli" | "gateway" | "mcp" | "setup") => {
  const socket = net.connect(SOCKET);
  socket.write(`${kind}\n`);

  return socket;
};

/** A script the runner holds. It hands over `after` only once the agent has finished. */
const ask = async (kind: "after" | "setup") => {
  let script = "";

  for await (const chunk of connect(kind)) {
    script += String(chunk);
  }

  return script;
};

const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf-8" }).stdout ?? "";

/** The current branch, and the last pushed commit of each branch. */
const pushed = () => ({
  branch: git("branch", "--show-current").trim(),
  heads: Object.fromEntries(
    git("ls-remote", "--heads", "origin")
      .trim()
      .split("\n")
      .map((line) => line.split("\trefs/heads/").toReversed())
  )
});

const [mode = "", ...rest] = process.argv.slice(2);

if (mode === "init") {
  const server = net.createServer((client) => {
    const host = connect("gateway");
    client.pipe(host).pipe(client);
    client.on("error", () => host.destroy());
    host.on("error", () => client.destroy());
  });

  await new Promise((done) =>
    server.listen(3128, "127.0.0.1", () => {
      done(undefined);
    })
  );

  const setup = spawnSync("bash", ["-e", "-c", await ask("setup")], {
    stdio: ["ignore", "ignore", "inherit"]
  });

  if (setup.status !== 0) {
    console.error(`setup failed: ${String(setup.status)}`);
    process.exit(97);
  }

  const child = spawn(rest[0] ?? "claude", rest.slice(1), { stdio: "inherit" });
  const code = await new Promise<number | null>((done) => child.on("exit", done));
  const after = spawnSync("bash", ["-c", await ask("after")], { encoding: "utf-8" });
  console.log(JSON.stringify({ output: after.stdout, type: "probe" }));
  process.exit(code ?? 1);
} else if (mode === "mcp") {
  const host = connect("mcp");
  host.pipe(process.stdout);

  createInterface({ input: process.stdin })
    .on("line", (line) => {
      // Pull request tools need to know what is pushed right now.
      const where = line.includes('"pull_request_')
        ? { ...JSON.parse(line), where: pushed() }
        : undefined;

      host.write(`${where ? JSON.stringify(where) : line}\n`);
    })
    .on("close", () => host.end());

  host.on("close", () => process.exit(0));
} else {
  const name = path.basename(mode);
  let stdin = "";

  try {
    // A body is worth more to a mock than the name of the file it is in.
    const flag = rest.findIndex((one) => one === "--body-file" || one === "-F");
    const file = flag === -1 ? undefined : rest[flag + 1];

    if (file && file !== "-") {
      stdin = readFileSync(file, "utf-8");
    } else if (!process.stdin.isTTY && rest.includes("-")) {
      stdin = readFileSync(0, "utf-8");
    }
  } catch {
    // Nothing was piped in.
  }

  const host = connect("cli");
  host.write(
    `${JSON.stringify({
      argv: rest,
      diff: rest[1] === "diff" ? git("diff", "origin/main...HEAD") : undefined,
      name,
      stdin,
      ...(name === "gh" || name === "mt" ? pushed() : {})
    })}\n`
  );
  let reply = "";
  host.on("data", (chunk) => (reply += String(chunk)));
  host.on("end", () => {
    const {
      exit = 0,
      jq,
      stderr = "",
      stdout = ""
    } = JSON.parse(reply) as {
      exit?: number;
      jq?: string;
      stderr?: string;
      stdout?: string;
    };

    // The agent wrote the filter, so it runs in here.
    process.stdout.write(
      jq ? spawnSync("jq", ["-r", "-c", jq], { encoding: "utf-8", input: stdout }).stdout : stdout
    );
    process.stderr.write(stderr);
    process.exitCode = exit;
  });
}
