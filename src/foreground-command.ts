import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { constants } from "node:os";

const POSIX_SYMBOLS = {
  setpgid: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  signal: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
  tcgetpgrp: { args: [FFIType.i32], returns: FFIType.i32 },
  tcsetpgrp: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 }
} as const;

const LAUNCHER = String.raw`
import { dlopen } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { constants } from "node:os";
const [library, definitions, command, ...args] = process.argv.slice(1);
// Wait for mt to record the process group when the caller protects a checkout lock.
process.on("disconnect", () => process.exit(1));
process.once("message", (message) => {
  if (message !== "start") process.exit(1);
  const libc = dlopen(library, JSON.parse(definitions));
  if (libc.symbols.setpgid(0, 0) !== 0) throw new Error("Cannot create foreground process group");
  let terminal;
  try { terminal = openSync("/dev/tty", "r+"); }
  catch (error) { if (error.code !== "ENXIO" && error.code !== "ENOENT" && error.code !== "ENODEV") throw error; }
  if (terminal !== undefined) {
    const previous = libc.symbols.signal(constants.signals.SIGTTOU, 1n);
    try {
      if (libc.symbols.tcsetpgrp(terminal, process.pid) !== 0) throw new Error("Cannot attach foreground terminal");
    } finally {
      libc.symbols.signal(constants.signals.SIGTTOU, previous);
      closeSync(terminal);
    }
  }
  const executable = Bun.which(command);
  if (!executable) { console.error("Command not found: " + command); process.exit(127); }
  process.execve(executable, [command, ...args], process.env);
});
`;

const LAUNCHER_COMMAND = "foreground-launcher";

/** Run the launcher if a compiled mt started itself for that purpose. */
export async function runForegroundLauncher() {
  if (!Bun.isStandaloneExecutable || process.argv[2] !== LAUNCHER_COMMAND) {
    return false;
  }

  // Match the arguments that `bun --eval` gives the launcher.
  process.argv.splice(1, 2);
  await import(`data:text/javascript,${encodeURIComponent(LAUNCHER)}`);

  return true;
}

/**
 * A separate process group in the same Unix session preserves the controlling terminal. Spawn the
 * returned command with IPC. If the caller owns a checkout lock, record the PID before sending
 * "start". Call restore() after exit to return the terminal to its original foreground group.
 */
export function prepareForegroundCommand(command: string, args: string[]) {
  const library = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const libc = dlopen(library, POSIX_SYMBOLS);
  let terminal: number | undefined;

  try {
    terminal = openSync("/dev/tty", "r+");
  } catch (cause) {
    if (!(
      cause instanceof Error &&
      "code" in cause &&
      ["ENXIO", "ENOENT", "ENODEV"].includes(String(cause.code))
    )) {
      libc.close();
      throw cause;
    }
  }

  const originalGroup = terminal === undefined ? undefined : libc.symbols.tcgetpgrp(terminal);

  return {
    args: [
      // A compiled mt has no Bun command line, and its users may not have Bun.
      ...(Bun.isStandaloneExecutable
        ? [LAUNCHER_COMMAND]
        : ["--no-env-file", "--eval", LAUNCHER, "--"]),
      library,
      JSON.stringify(POSIX_SYMBOLS),
      command,
      ...args
    ],
    command: process.execPath,
    restore() {
      try {
        if (terminal !== undefined && originalGroup !== undefined && originalGroup > 0) {
          const previous = libc.symbols.signal(constants.signals.SIGTTOU, 1n);

          try {
            libc.symbols.tcsetpgrp(terminal, originalGroup);
          } finally {
            libc.symbols.signal(constants.signals.SIGTTOU, previous);
          }
        }
      } finally {
        if (terminal !== undefined) {
          closeSync(terminal);
        }

        libc.close();
      }
    }
  };
}
