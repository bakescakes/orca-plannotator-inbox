import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_ORCA_SESSION, makeFakeOrca } from "./helpers/fake-orca";
import { realProcessTimeout } from "./helpers/real-process-timeout";
import { t3LaunchSetup, until } from "./helpers/t3-launch";

realProcessTimeout();
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

test("a Claude launch uses the repository's exact workspace and replays it after the workspace list changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-launch-workspace-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const saved = { mode: process.env.PLANNOTATOR_ORCA_MODE, config: process.env.PLANNOTATOR_ORCA_CONFIG };
  process.env.PLANNOTATOR_ORCA_MODE = "1";
  process.env.PLANNOTATOR_ORCA_CONFIG = join(dir, "bridge.json");
  cleanup.push(() => {
    if (saved.mode === undefined) delete process.env.PLANNOTATOR_ORCA_MODE;
    else process.env.PLANNOTATOR_ORCA_MODE = saved.mode;
    if (saved.config === undefined) delete process.env.PLANNOTATOR_ORCA_CONFIG;
    else process.env.PLANNOTATOR_ORCA_CONFIG = saved.config;
  });

  const orca = makeFakeOrca(dir, { running: true, repos: [], loseReply: 1, loseAs: "garbage" });
  const inbox = t3LaunchSetup(cleanup, { startIn: "orca", t3: false, pathFirst: orca.binDir });
  const workspace = { id: `repository::${inbox.shop}/../a workspace`, path: inbox.shop };
  const bot = { id: "folder:bot-home", path: inbox.shop };
  orca.set({
    repos: [{ id: "repository", displayName: "Shop", path: inbox.shop }],
    worktrees: { repository: [workspace], "bot-homes": [bot] }
  });
  const root = await inbox.send("Check the shop.", "claude-code");
  await until("the lost launch answer", () => inbox.store.message(root.id)!.launch!.error);
  // Keep the first ID readable by the CLI but make a fresh folder lookup ambiguous.
  orca.set({ worktrees: { repository: [workspace, bot] } });
  await inbox.route(root.launch!.id, "retry");
  expect(await until("the original chat", () => inbox.store.message(root.id)!.launch!.session_ref)).toBe(FAKE_ORCA_SESSION);

  const calls = orca.calls();
  const launches = calls.filter(({ argv }) => argv[0] === "agent" && argv[1] === "launch");
  const selectors = launches.map(({ argv }) => argv[argv.indexOf("--worktree") + 1]);
  const operations = launches.map(({ argv }) => argv[argv.indexOf("--retry-launch") + 1]);
  expect(selectors).toEqual([`id:${workspace.id}`, `id:${workspace.id}`]);
  expect(operations[0]).toBe(operations[1]);
  expect(calls.filter(({ argv }) => argv[0] === "worktree" && argv[1] === "list")).toHaveLength(1);
  expect(Object.keys(orca.state().chats ?? {})).toEqual([FAKE_ORCA_SESSION]);
  expect(inbox.background).toHaveLength(0);
});
