# Plannotator Inbox for Orca

One inbox to manage and respond to all your agents. This [Orca](https://github.com/stablyai/orca)
plugin connects your Orca chats to the [Plannotator Inbox](https://plannotator.ai), a window where
agents send you their questions and you answer when you get to it.

An agent in an Orca chat asks you something through the Inbox. You answer there. Your answer
arrives in the chat that asked, by itself, as its next turn.

## Install

You need Orca 1.4.248 or later and Plannotator.

```sh
orca plugin install bakescakes/orca-plannotator-inbox
```

Then, in Orca:

1. Approve the plugin when Orca asks. It runs a worker with your user account's access, stores
   its delivery record in its own plugin storage, and may show a notification.
2. Open the **Plannotator Inbox** panel in the right sidebar, then choose **Settings → Connect agents**. This
   adds one `plannotator-inbox` MCP server to every agent Plannotator supports that is on your
   computer. It is the only time the plugin writes outside its own folders, and **Disconnect**
   puts back what was there. Where the Inbox is off, Connect first has Plannotator turn it on
   with its own `plannotator inbox --open`. See
   [Which agents are connected](docs/how-it-works.md#which-agents-are-connected).
3. Start a new chat. Connections apply to chats started afterwards.
4. The panel's **Settings** asks once whether to use the Orca build of Plannotator, which shows each agent's
   icon in the Inbox. Press **Use it** or **Not now**; replies reach your chats either way.

Use **Open Inbox** in the panel or **Inbox** in the status bar to open Plannotator in your
default browser. **Alerts** in the panel shows replies that need attention and startup issues.

## What you get

- Your answer goes back to the chat that asked, once. If it cannot be delivered, it stays in the
  Inbox and the plugin's panel says why.
- To start new agents from the Inbox as Orca chats, choose Orca under **Start new agents in** in
  the Inbox's Settings → Agents (Plannotator 0.29.9 or later). Plannotator does this itself.
- Each message from an Orca chat ends with an **Open in Orca** link that brings that chat forward.
- Each Orca chat shows the icon of the agent it runs, and a bot's chat shows the bot's picture.
- Inbox projects get the icon of their Orca repository.
- A chat waiting on you gets a waiting mark in the Inbox's Agents list (Plannotator 0.29.1 or
  later, with **Show agent status** on).
- One button, **Connect agents**, connects every agent Plannotator supports.
- It keeps working through Orca and Plannotator updates. CI tests it every day against the newest
  release of each. See [Staying working through updates](docs/updates.md).

## The Orca build of Plannotator

The Inbox's own update progress, and agent icons before Plannotator 0.29.4 (and for Copilot,
OMP, Antigravity and Kimi chats after it), need a build of Plannotator with a few small changes
for Orca. The panel asks once before anything is downloaded.
After **Use it**, the plugin downloads the build from this repository's releases, checks its size
and SHA-256 before using it, and keeps it on the version of the Plannotator installed on your
computer. It is the same Plannotator release with those changes,
built in public by this repository's CI. Nothing is installed over your own `plannotator`, and
your Inbox and its data stay as they are. If you would rather not use it, press **Not now**, or
switch off **Use the Orca build of Plannotator** in Settings: then nothing is downloaded and your
own Plannotator is used as it is, and replies still come back to the chat that asked. Read more in
[The Orca build of Plannotator](docs/orca-build.md).

## Settings

| Setting | Default | |
| --- | --- | --- |
| Deliver replies to Orca chats | on | Off: replies wait in the Inbox. |
| Notify when a reply needs you | on | A desktop notification when a reply is blocked. |
| Add an "Open in Orca" link to Inbox messages | on | Off: no link is added and the listener does not run. |
| Use Orca's repository icons as project pictures | on | Off: project pictures are left alone. |
| Show each Orca chat with its agent's icon | on | A bot's chat with the bot's picture. Off: agent icons are left alone. Needs Plannotator 0.29.4 or later, or the Orca build. |
| Use the Orca build of Plannotator | on | Off: nothing is downloaded, and your own Plannotator is used as it is. |
| Only these projects | empty | One folder per line. Empty: every project. |
| Plannotator data folder | empty | Empty follows Plannotator: `PLANNOTATOR_DATA_DIR`, then `~/.plannotator`. When set, Orca chats send to that Inbox too, unless the agent's own environment names a folder. |
| Orca CLI path | empty | Empty uses the CLI inside this Orca. |

Commands: **Open Inbox**, **Show Status**, **Connect Agents**, **Disconnect Agents**,
**Restart Inbox on the Orca Build**, **Check for a New Orca Build**.

## Limits

- Only native Orca chats on this computer are served. Terminal agents keep Plannotator's own
  integrations, and chats on SSH, WSL or paired hosts are left alone.
- On macOS and Linux, the Orca build’s `plannotator inbox call` can post as a verified Orca chat.
  The shell must run that build and the plugin must be serving its Inbox. Stock CLI calls keep
  Plannotator’s own attribution. See [Sending](docs/how-it-works.md#sending).
- A chat is listened for after its first Inbox message. A reply that arrives while the chat is
  closed waits in the Inbox and is delivered when the chat is open again.
- In the chat, Orca shows a reply as mail from "an agent" with a "?" icon. The subject says what
  arrived, such as `Inbox reply: <thread name>`.
- Between a Plannotator release and its Orca build (minutes to hours), and sometimes after a
  login, the Inbox runs standard Plannotator. Until it moves to the Orca build, the Orca
  additions, such as update progress in the Inbox, are missing.
- Use the plugin in one Orca profile at a time.

The full list is in [Limits](docs/limits.md).

## Uninstall

Uninstalling the plugin leaves the launcher folder and the agent entries. Choose **Settings → Disconnect**
first, then delete `~/.orca-plannotator-inbox`.

## License and credits

MIT; see [LICENSE](LICENSE). This is an independent plugin, not part of Plannotator or Orca.
[Plannotator](https://github.com/backnotprop/plannotator) (MIT or Apache-2.0) is by backnotprop;
the text a chat receives with a reply follows Plannotator's own wording, so that its guide stays
true. Its launcher icon is the [Plannotator favicon](https://github.com/backnotprop/plannotator/blob/a62ef345c8358648b5b5ca5ef187d60cc0939d20/apps/marketing/public/favicon.png).
[Orca](https://github.com/stablyai/orca) (MIT) is by Stably.

The Orca build is a modified Plannotator. Plannotator is licensed MIT or Apache-2.0, and each
build's release carries both license texts (LICENSE-MIT and LICENSE-APACHE).

## More

- [How it works](docs/how-it-works.md)
- [The Orca build of Plannotator](docs/orca-build.md)
- [Staying working through updates](docs/updates.md)
- [Limits](docs/limits.md)
- [Development](docs/development.md)
