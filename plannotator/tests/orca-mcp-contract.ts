/** Orca build gate: native MCP identity. Run with the pinned Bun in the patched source tree.
 * Registers real tool schemas and calls the pure upstream argument shim only:
 * no transport connection, handler invocation, Inbox store, host or provider call.
 * Unknown identity-filled tools or identity fields require a review of the Orca plugin's MCP command.
 */
import {mkdtempSync, readFileSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";

const PREFIX = "Native MCP contract: ";
function requireContract(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(PREFIX + detail);
}
function same(actual: unknown, expected: unknown): boolean {
  const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)]))
      : value;
  return JSON.stringify(ordered(actual)) === JSON.stringify(ordered(expected));
}
// The shim's tool sets, as each reviewed contract has them. The source must match one of them exactly.
// `resolve-session` (after 0.29.3): the shim originally fills resolve_message's agent_session only when it names moved_to
// (the thread it names must hold a question that session asked). Newer shims also fill the session for a plain
// archive to mark whose Done it is. Neither form fills an author. The plugin's launcher still leaves a plain
// archive untouched for MCP compatibility (bin/inbox-mcp.mjs).
const CONTRACTS: Record<string, Record<string, string[]>> = {
  "0.29": {
    FILLED_TOOLS: ["send_message", "read_thread", "submit_guide", "card", "steps", "thread_pulls", "routine"],
    NO_PROJECT_TOOLS: ["steps"],
    PROJECT_ONLY_TOOLS: ["search"],
    AUTHOR_TOOLS: ["send_message", "submit_guide", "card", "steps", "thread_pulls", "routine"],
  },
  "resolve-session": {
    FILLED_TOOLS: ["send_message", "read_thread", "submit_guide", "card", "steps", "thread_pulls", "routine", "resolve_message"],
    NO_PROJECT_TOOLS: ["steps", "resolve_message"],
    PROJECT_ONLY_TOOLS: ["search"],
    AUTHOR_TOOLS: ["send_message", "submit_guide", "card", "steps", "thread_pulls", "routine"],
  },
};
// `rename-thread` (0.29.21): the shim also fills rename_thread's agent_session (a new name routes for that session), with
// no project and no author (its schema has neither). The plugin's launcher takes the fields from the server's tools/list,
// so it fills rename_thread's session with the Orca chat's own as it does resolve_message's (bin/inbox-mcp.mjs).
CONTRACTS["rename-thread"] = {
  FILLED_TOOLS: [...CONTRACTS["resolve-session"].FILLED_TOOLS, "rename_thread"],
  NO_PROJECT_TOOLS: [...CONTRACTS["resolve-session"].NO_PROJECT_TOOLS, "rename_thread"],
  PROJECT_ONLY_TOOLS: ["search"],
  AUTHOR_TOOLS: CONTRACTS["resolve-session"].AUTHOR_TOOLS,
};
// `add-rule` (after 0.29.28): the shim also fills add_rule's agent_session (the rule is saved for the session whose
// reply asked for it), with no project and no author, as it does rename_thread's. Its schema declares agent_host and
// agent_session, so the plugin's launcher, reading the fields from tools/list, fills them with the Orca chat's own
// (bin/inbox-mcp.mjs), as it does rename_thread's.
CONTRACTS["add-rule"] = {
  FILLED_TOOLS: [...CONTRACTS["rename-thread"].FILLED_TOOLS, "add_rule"],
  NO_PROJECT_TOOLS: [...CONTRACTS["rename-thread"].NO_PROJECT_TOOLS, "add_rule"],
  PROJECT_ONLY_TOOLS: ["search"],
  AUTHOR_TOOLS: CONTRACTS["rename-thread"].AUTHOR_TOOLS,
};
// `space-tools` (0.29.32): the shim also fills who is calling (session, host and name) on the local spaces' tools, with
// no project, as it does steps'. It spreads their names from INBOX_SPACE_TOOLS; the names reviewed are these, so a new
// one stops here. The server lists them only while Plannotator's experimental switch `spaces` is on. Their schemas
// declare all three author fields, so the plugin's launcher, reading the fields from tools/list, makes the Orca chat
// their author as it does on steps (bin/inbox-mcp.mjs).
const SPACE_TOOLS = ["create_space", "send_version", "read_space", "update_state", "ask_question", "post_message",
  "add_decision", "put_reference", "remove_reference", "reply_to_comment", "finish_space"];
CONTRACTS["space-tools"] = {
  FILLED_TOOLS: [...CONTRACTS["add-rule"].FILLED_TOOLS, ...SPACE_TOOLS],
  NO_PROJECT_TOOLS: [...CONTRACTS["add-rule"].NO_PROJECT_TOOLS, ...SPACE_TOOLS],
  PROJECT_ONLY_TOOLS: ["search"],
  AUTHOR_TOOLS: [...CONTRACTS["add-rule"].AUTHOR_TOOLS, ...SPACE_TOOLS],
};
const SET_NAMES = Object.keys(CONTRACTS["0.29"]);
const identityFields = ["agent_host", "agent_session", "agent_name", "project_path"];
const author = ["agent_host", "agent_session", "agent_name"];
const allowed: Record<string, string[]> = {
  send_message: [...author, "project_path"], submit_guide: [...author, "project_path"],
  read_thread: ["agent_session", "project_path"], card: [...author, "project_path"],
  steps: author, thread_pulls: [...author, "project_path"], search: ["project_path"],
  routine: [...author, "project_path"],
};
const inputs: Record<string, Record<string, unknown>> = {
  send_message: {body: "Inert contract fixture.", idempotency_key: "contract-message"},
  submit_guide: {guide: {intent: "Review inert fixture"}, patch: "literal patch", idempotency_key: "contract-guide"},
  read_thread: {asked_by: "me"}, card: {op: "create", title: "Inert fixture", idempotency_key: "contract-card"},
  steps: {thread_id: "msg_contract", steps: []}, thread_pulls: {thread_id: "msg_contract", add: ["owner/repo#7"]},
  search: {query: "inert fixture"}, routine: {op: "list"},
};
const native = {agent_host: "orca", agent_session: "codex_native_contract", agent_name: "Native fixture", project_path: "/inert/native-project"};
const providerThread = "48bd638a-1f29-4667-8a0d-41e4fe6d0026";
const upstream = process.cwd();
const shimPath = join(upstream, "apps/hook/server/inbox-mcp-shim.ts");
requireContract(statSync(shimPath).size <= 512 * 1024, "shim source exceeds bounded inspection; review its identity contract");
const source = readFileSync(shimPath, "utf8");
// The one spread a set may hold, last: INBOX_SPACE_TOOLS, from the one module the shim takes it from. Its names are read
// as narrowly as the sets are, and only when a set spreads it.
const SPREAD = /,\s*\.\.\.INBOX_SPACE_TOOLS\s*,?\s*\]$/;
const SHIM_SPACE_IMPORT = /^import \{ INBOX_SPACE_TOOLS \} from "@plannotator\/shared\/inbox\/spaces\/tools";$/gm;
function spreadNames(from: string, importedAs: RegExp): string {
  const imported = from.match(importedAs) ?? [];
  requireContract(imported.length === 1, "INBOX_SPACE_TOOLS is not imported as reviewed; review shim source before admission");
  const path = join(upstream, "packages/shared/inbox/spaces/tools.ts");
  requireContract(statSync(path).size <= 64 * 1024, "space tool names exceed bounded inspection; review before admission");
  const found = [...readFileSync(path, "utf8").matchAll(/^export const INBOX_SPACE_TOOLS\s*=\s*\[([^\]]*)\]\s*as const\s*;/gm)];
  requireContract(found.length === 1, "INBOX_SPACE_TOOLS declaration changed; review before admission");
  return found[0][1].trim().replace(/,$/, "");
}
// `author-tools` module (after 0.29.52): AUTHOR_TOOLS moved, unchanged, to packages/shared/inbox/author-tools.ts, so
// the server's own callers share the shim's list; the shim imports it and exports it again. Only that exact pair in
// the shim sends the reading there, and only for AUTHOR_TOOLS: the module must declare the set once, exported, as
// narrowly as the shim did, and its one spread is still INBOX_SPACE_TOOLS, from the module beside it.
const MOVED: Record<string, {path: string; imported: RegExp; exported: RegExp; spaceImport: RegExp}> = {
  AUTHOR_TOOLS: {
    path: "packages/shared/inbox/author-tools.ts",
    imported: /^import \{ AUTHOR_TOOLS \} from "@plannotator\/shared\/inbox\/author-tools";$/gm,
    exported: /^export \{ AUTHOR_TOOLS \};$/gm,
    spaceImport: /^import \{ INBOX_SPACE_TOOLS \} from "\.\/spaces\/tools";$/gm,
  },
};
function declarationOf(name: string): {literal: string; from: string; spaceImport: RegExp} {
  // Deliberately narrow extraction: changed representation is a review gate,
  // never a guess that an unrecognized declaration has the old meaning. An exported set is the same declaration
  // (0.29.2 exports AUTHOR_TOOLS for `inbox call`); its literal is still checked below.
  const pattern = (exportedOnly: boolean) =>
    new RegExp("^" + (exportedOnly ? "export " : "(?:export )?") + "const " + name + "\\s*=\\s*new Set\\(\\s*(\\[[^\\]]*\\])\\s*\\)\\s*;", "gm");
  const here = [...source.matchAll(pattern(false))];
  const moved = MOVED[name];
  const importedHere = moved ? (source.match(moved.imported) ?? []).length : 0;
  if (!moved || importedHere === 0) {
    requireContract(here.length === 1, name + " declaration changed; review shim source before admission");
    return {literal: here[0][1], from: source, spaceImport: SHIM_SPACE_IMPORT};
  }
  // Never both: a set declared in the shim and also imported would leave which one the shim uses to a guess.
  requireContract(here.length === 0 && importedHere === 1 && (source.match(moved.exported) ?? []).length === 1
    && !new RegExp("\\b" + name + "\\s*(?:=[^=]|\\.(?:add|delete|clear)\\b)").test(source),
    name + " declaration changed; review shim source before admission");
  const path = join(upstream, moved.path);
  requireContract(statSync(path).size <= 64 * 1024, name + " module exceeds bounded inspection; review before admission");
  const module = readFileSync(path, "utf8");
  const there = [...module.matchAll(pattern(true))];
  requireContract(there.length === 1 && !new RegExp("\\b" + name + "\\s*\\.(?:add|delete|clear)\\b").test(module),
    name + " module declaration changed; review " + moved.path + " before admission");
  return {literal: there[0][1], from: module, spaceImport: moved.spaceImport};
}
const actualSets: Record<string, string[]> = {};
for (const name of SET_NAMES) {
  const declared = declarationOf(name);
  let actual: unknown;
  const literal = SPREAD.test(declared.literal)
    ? declared.literal.replace(SPREAD, () => ", " + spreadNames(declared.from, declared.spaceImport) + "]") : declared.literal;
  try { actual = JSON.parse(literal); }
  catch { throw new Error(PREFIX + name + " is no longer a literal JSON string list; review before admission"); }
  requireContract(Array.isArray(actual) && actual.every(item => typeof item === "string") && new Set(actual).size === actual.length,
    name + " is not an unambiguous literal tool set");
  actualSets[name] = [...(actual as string[])].sort();
}
const contract = Object.keys(CONTRACTS).find((key) => SET_NAMES.every((name) => same(actualSets[name], [...CONTRACTS[key][name]].sort())));
requireContract(contract !== undefined, "the shim's tool sets changed (" + SET_NAMES.map((name) => name + " " + JSON.stringify(actualSets[name])).join(", ") + "); packaged native identity coverage must be reviewed");
// Each contract after the first adds to the one before it.
const reached = (key: string) => Object.keys(CONTRACTS).indexOf(contract) >= Object.keys(CONTRACTS).indexOf(key);
const resolveSession = reached("resolve-session");
if (resolveSession) {
  allowed.resolve_message = ["agent_session"];
  inputs.resolve_message = {message_id: "msg_contract", moved_to: "msg_contract_target"};
}
if (reached("rename-thread")) {
  // Its schema declares agent_host too, but the shim fills the session only (rename_thread is not an AUTHOR tool).
  allowed.rename_thread = ["agent_host", "agent_session"];
  inputs.rename_thread = {thread_id: "msg_contract", name: "Inert fixture"};
}
if (reached("add-rule")) {
  // The same shape as rename_thread: agent_host and agent_session declared, the session alone filled.
  allowed.add_rule = ["agent_host", "agent_session"];
  inputs.add_rule = {rule: "Inert fixture rule.", reply_to: "msg_contract"};
}
const spaceTools = reached("space-tools");
if (spaceTools) {
  const spaceId = "spc_contract";
  Object.assign(inputs, {
    create_space: {title: "Inert fixture", summary: "Inert fixture.", idempotencyKey: "contract-space"},
    send_version: {spaceId, title: "Inert fixture", summary: "Inert fixture.", phases: [{name: "Inert", steps: [{id: "inert", title: "Inert step"}]}]},
    read_space: {spaceId}, update_state: {spaceId, summary: "Inert fixture."}, ask_question: {spaceId, prompt: "Inert fixture?"},
    post_message: {spaceId, text: "Inert fixture."}, add_decision: {spaceId, id: "inert", title: "Inert fixture", chosen: "Inert"},
    put_reference: {spaceId, url: "https://example.com/inert", kind: "issue", provider: "other", key: "INERT-1"},
    remove_reference: {spaceId, url: "https://example.com/inert"}, reply_to_comment: {spaceId, commentId: "inert", text: "Inert fixture."},
    finish_space: {spaceId},
  });
  for (const tool of SPACE_TOOLS) allowed[tool] = author;
}
const sessionOnly = new Set(["rename_thread", "add_rule"]);

const home = mkdtempSync(join(tmpdir(), "orca-mcp-contract-"));
Object.assign(process.env, {
  HOME: home, PLANNOTATOR_TEST_SANDBOX: "1", PLANNOTATOR_INBOX_CONNECT: "0", PLANNOTATOR_INBOX_NOTES: "0",
  PLANNOTATOR_UPDATE_CHECK: "0", PLANNOTATOR_AUTO_UPDATE: "0", NO_ANON_PING: "1", NO_BROWSER: "1",
});
// Imports/registration must remain inert. A future side effect fails this gate.
const deny = () => { throw new Error(PREFIX + "unexpected network/server/process effect in inert proof"); };
globalThis.fetch = deny as typeof fetch;
Bun.serve = deny as typeof Bun.serve;
Bun.spawn = deny as typeof Bun.spawn;
Bun.spawnSync = deny as typeof Bun.spawnSync;
let checks = 4;
try {
  const {createInboxMcpServer} = await import(pathToFileURL(join(upstream, "packages/server/inbox-mcp.ts")).href);
  const {fillInboxToolArguments} = await import(pathToFileURL(shimPath).href);
  const store = new Proxy({}, {get() { throw new Error(PREFIX + "unexpected store access during schema registration"); }});
  const server = createInboxMcpServer({store, baseUrl: "http://127.0.0.1:1", boardOn: () => true, stepsOn: () => true, scheduledOn: () => true,
    ...(spaceTools ? {spacesOn: () => true, spaces: store} : {})});
  const schemaFor = (tool: string) => {
    const schema = server._registeredTools?.[tool]?.inputSchema;
    requireContract(typeof schema?.safeParse === "function", tool + " schema unavailable; review MCP registration");
    return schema;
  };
  const call = (tool: string, args: unknown, meta: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: tool, arguments: args, _meta: meta},
  });
  // After 0.29.28 some tools' schemas are `z.preprocess(mend, object)` (inbox-mcp-mend.ts: `id` for `thread_id`, one
  // `supersedes` string for a list), which lists as the object it wraps. Only that exact shape is looked through; the
  // parse checks below still run the whole schema, mend included, so a mend that touched identity would fail them.
  const shapeOf = (schema: any) => {
    if (schema?.shape && typeof schema.shape === "object") return schema.shape;
    const def = schema?._zod?.def ?? schema?.def;
    if (def?.type === "pipe" && (def.in?._zod?.def ?? def.in?.def)?.type === "transform") {
      const out = def.out;
      if ((out?._zod?.def ?? out?.def)?.type === "object" && out.shape && typeof out.shape === "object") return out.shape;
    }
    return undefined;
  };
  for (const [tool, input] of Object.entries(inputs)) {
    const schema = schemaFor(tool);
    const shape = shapeOf(schema);
    requireContract(shape && typeof shape === "object", tool + " object shape unavailable; review identity fields");
    const declared = Object.keys(shape).filter(key => key === "project_path" || key.startsWith("agent_")).sort();
    requireContract(same(declared, [...allowed[tool]].sort()), tool + " identity field schema changed"); checks++;
    requireContract(schema.safeParse(input).success, tool + " baseline arguments no longer match upstream schema"); checks++;
    for (const field of identityFields) {
      const parsed = schema.safeParse({...input, [field]: native[field as keyof typeof native]});
      if (allowed[tool].includes(field)) {
        requireContract(parsed.success && parsed.data[field] === native[field as keyof typeof native], tool + " rejects/rewrites native " + field);
        requireContract(!schema.safeParse({...input, [field]: 42}).success, tool + " accepts nonstring " + field);
      } else requireContract(!parsed.success, tool + " unexpectedly accepts forbidden identity field " + field);
      checks++;
    }
    requireContract(!schema.safeParse({...input, unknown_native_identity_probe: "not-supported"}).success,
      tool + " schema no longer refuses unknown fields"); checks++;
    const fields = Object.fromEntries(allowed[tool].map(field => [field, native[field as keyof typeof native]]));
    const args = {...input, ...fields};
    const filled = fillInboxToolArguments(call(tool, args, {threadId: providerThread}), "/wrong-cwd", "ses_wrong", null, "codex-mcp-client");
    requireContract(same(filled.params.arguments, args) && schema.safeParse(filled.params.arguments).success,
      tool + " shim changes explicit native identity or adds unknown fields"); checks++;
    const defaults = fillInboxToolArguments(call(tool, input), native.project_path, "ses_wrong",
      {host: "orca", session: native.agent_session, name: native.agent_name}, null);
    const shimFills = sessionOnly.has(tool) ? {agent_session: native.agent_session} : fields;
    requireContract(same(defaults.params.arguments, {...input, ...shimFills}), tool + " default filling contract changed"); checks++;
  }
  // Older shims leave a plain archive untouched. Newer shims add only the caller’s session.
  if (resolveSession) {
    const plain = {message_id: "msg_contract"};
    requireContract(schemaFor("resolve_message").safeParse(plain).success, "resolve_message no longer takes a plain archive"); checks++;
    for (const host of [null, {host: "orca", session: native.agent_session, name: native.agent_name}]) {
      const args = fillInboxToolArguments(call("resolve_message", plain), native.project_path, "ses_known", host, null).params.arguments;
      const attributed = {...plain, agent_session: host?.session ?? "ses_known"};
      requireContract(same(args, plain) || same(args, attributed), "resolve_message's plain archive has unexpected arguments"); checks++;
      requireContract(schemaFor("resolve_message").safeParse(args).success, "resolve_message's archive arguments do not fit its schema"); checks++;
    }
  }
  // Query scope is not author provenance; retain an explicit cross-project read.
  for (const tool of ["read_thread", "search"]) {
    const args = {...inputs[tool], project_path: "/inert/another-project", ...(tool === "read_thread" ? {agent_session: native.agent_session} : {})};
    requireContract(same(fillInboxToolArguments(call(tool, args, {threadId: providerThread}), "/wrong-cwd", "ses_wrong", null, "codex-mcp-client").params.arguments, args),
      tool + " changed explicit query scope"); checks++;
  }
  const all = {query: "inert fixture", all_projects: true};
  requireContract(same(fillInboxToolArguments(call("search", all), "/wrong-cwd", "ses_wrong").params.arguments, all),
    "search all_projects no longer suppresses the project default"); checks++;
  // Confirm the actual null/array normalization risk that the wrapper guards.
  // This deliberately inspects only the pure shim and schema, never a handler.
  for (const value of [undefined, null, []]) {
    const result = fillInboxToolArguments(call("read_thread", value, {threadId: providerThread}), "/wrong-cwd", "ses_wrong", null, "codex-mcp-client");
    requireContract(result.params.arguments && !Array.isArray(result.params.arguments)
      && result.params.arguments.agent_session === providerThread && schemaFor("read_thread").safeParse(result.params.arguments).success,
      "read_thread absent/null/array normalization changed; recheck wrapper argument-shape guard"); checks++;
  }
  console.log(JSON.stringify({ok: true, contract: "native-mcp-identity-v1", shimSets: contract, checks, tools: Object.keys(inputs), sourceSets: SET_NAMES, effects: "schema-registration-and-pure-shim-only"}));
} catch (error) {
  throw new Error(PREFIX + (error instanceof Error ? error.message : "unknown upstream contract failure"));
} finally {
  rmSync(home, {recursive: true, force: true});
}
