// The CLI makes a separate HTTP MCP call, so the stdio launcher never sees that call.
// Ask the installed launcher for its usual native caller proof before assigning the Orca host.
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

type OrcaIdentity = { session: string; name: string; project: string; roots: string[] };

export async function orcaCliIdentity(env: Record<string, string | undefined>, dataDir: string | undefined): Promise<OrcaIdentity | null> {
  if (!env.ORCA_STRUCTURED_SESSION || !env.ORCA_AGENT_SESSION_ID || !dataDir) return null;
  // Windows' installed launcher is a batch file. Keep stock CLI behavior there.
  if (process.platform === "win32") return null;
  const override = env.ORCA_PLANNOTATOR_HOME?.trim();
  const shared = override === "~" ? homedir() : override?.startsWith("~/") ? join(homedir(), override.slice(2)) : resolve(override || join(homedir(), ".orca-plannotator-inbox"));
  const launcher = join(shared, "inbox-mcp");
  try {
    const folder = lstatSync(shared);
    const file = lstatSync(launcher);
    const script = lstatSync(join(shared, "inbox-mcp.mjs"));
    if (!folder.isDirectory() || !file.isFile() || !script.isFile()) return null;
    if ([folder, file, script].some((stat) => stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)) return null;
  } catch {
    return null;
  }
  const childEnv: NodeJS.ProcessEnv = { ...env, PLANNOTATOR_DATA_DIR: dataDir };
  delete childEnv.NODE_OPTIONS;
  return new Promise((done) => {
    const child = execFile(launcher, ["--orca-inbox-identity"], { env: childEnv, timeout: 26_000, maxBuffer: 32_768 }, (error, stdout) => {
      if (error) return done(null);
      try {
        const proof = JSON.parse(stdout);
        const expected = env.ORCA_AGENT_SESSION_ID!.trim().replace(/^orca_session_id:/, "");
        if (!proof || proof.session !== expected || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(expected) ||
          typeof proof.name !== "string" || typeof proof.project !== "string" || !isAbsolute(proof.project) ||
          !Array.isArray(proof.roots) || !proof.roots.every((root: unknown) => typeof root === "string" && isAbsolute(root)) ||
          !proof.roots.includes(proof.project)) return done(null);
        done(proof);
      } catch {
        done(null);
      }
    });
    // The proof reads nothing. An older launcher treats this as MCP, so give it EOF.
    child.stdin?.end();
  });
}

export function matchesOrcaCliSession(flag: string | null, session: string): boolean {
  return flag === null || flag === session || flag === `orca:${session}` || flag === `orca_session_id:${session}`;
}
