# The Orca build of Plannotator

This page covers the Orca build of Plannotator: what it is, how the plugin installs, uses and
updates it, and what happens while it is missing.

Standard Plannotator can take messages from an Orca chat, but it cannot show which agent each
chat runs, or follow the plugin's updater in its update display. The Orca build adds that. It is the Plannotator release of the
same number with the changes under [`plannotator/`](../plannotator/) applied, built by this
repository's public CI for macOS, Linux and Windows, and published on its Releases page with a
checksum for each file.

On a new install the panel asks once, before anything is downloaded: **Use it** or **Not now**.
**Not now** switches off **Use the Orca build of Plannotator** in Settings, which is also where
to change your mind later. With it off nothing is downloaded, and your own Plannotator is used as
it is. Where the plugin already keeps an Orca
build, an update of the plugin does not ask.

## Plannotator owns its updates

The plugin never decides which Plannotator release you run. It follows the `plannotator`
installed on your computer: the Orca build in use is always the one of that release. When no
Plannotator is installed, it uses the newest Orca build.

## Install

Once you have pressed **Use it**: on start, at most every six hours after, and within seconds of
your Plannotator changing, the worker reads the list of Orca builds, downloads the one of your Plannotator's release for your
computer, checks its size and SHA-256, runs it once to see that it answers, and only then records
it under `~/.orca-plannotator-inbox/plannotator/`. Nothing is installed over your own
`plannotator`.

## Use

The launcher and **Open Inbox** start the Orca build when one is installed and the worker is
delivering; otherwise they start your own Plannotator. A `PLANNOTATOR_BIN` you set always wins.
If the Inbox is already running on standard Plannotator, the panel offers **Restart Inbox**;
nothing saved is lost.

## After a login

The Inbox may start as standard Plannotator: Plannotator's own login item starts it, and on macOS
the Orca build is sometimes stopped there, or a plain `plannotator` command starts the Inbox
first. When that Inbox is of the same release as the Orca build in use, the worker moves it to the
Orca build by itself, within about half a minute of Orca starting (or of seeing it), the same way
**Restart Inbox** does: nothing saved is lost, and if the build does not answer within 30 seconds
the Inbox runs standard Plannotator again.

The plugin's log says "The Inbox started on standard Plannotator 0.29.1 (pid 812); restarted it
on the Orca build 0.29.1 (orca.1)." and the panel says "moving it to the Orca build" while it
does.

It does this once for each start of the Inbox, at most three times a day, and after a failure not
again for six hours (sooner when the build or your Plannotator changes); the panel then says why
and keeps **Restart Inbox**. **Check for a new build** and **Restart Inbox** move it at once,
whatever these limits say, and count toward them.

## Update

Press **Update** in the Inbox, leave Plannotator's automatic updates on, or run
`plannotator update` in a terminal: each one is Plannotator updating itself, with its own
installer. From the Inbox, the Orca build hands the request to Plannotator's own
`plannotator update` and the plugin then follows; from a terminal, the worker notices the new
release within seconds. If Plannotator's own update fails, nothing changes and the Inbox's update
card says why, in Plannotator's words.

## After an update

If the Orca build of the new release is published, the Inbox restarts on it. It must start and
answer within 30 seconds, or the one before it is put back.

If it is not published yet, the Inbox restarts on the Plannotator you updated to, without the
Orca additions, such as update progress in the Inbox (agent icons show from Plannotator 0.29.4).
Replies still reach your chats. The panel says "Plannotator 0.28.67 is in use. Its Orca build is
not published yet, so the Orca additions (such as update progress in the Inbox) are missing until it is; the Inbox moves to it by itself.", the worker looks every 15
minutes, and when the build arrives the Inbox restarts on it.

CI looks for a new Plannotator release four times an hour, but GitHub starts scheduled runs when
it has room: on this repository they have come hours apart, so the build of a new release can
take that long.

An Orca build that cannot be downloaded or fails its checks is treated the same way, with the
reason shown. A failed download is tried again every 15 minutes; a build that fails its checks is
left alone for six hours (then longer) unless you press **Check for a new build** in the panel,
and a newer build of the release is taken at once.

## Never back

The plugin does not move you to an older release. If the Plannotator installed here is older than
the Orca build in use, the build stays.

## Reduced builds

The Orca changes come in groups, one per feature. When a Plannotator release breaks one group, CI
publishes a build without that group, and only its feature is missing: the rest of the build works
as usual. Its `manifest.json` lists what it serves (`features`) and the groups it leaves out
(`omitted`); manifests without these lists are full builds.

The panel says in one line what a reduced build lacks, such as per-agent icons. While one is in use, the worker looks every 15 minutes, and
installs the full build of the same version (`orca.2` after `orca.1`) as soon as it is published.

## Roll out CLI reply routing

Use a published Orca build for the exact Plannotator version on the machine. Check its
`manifest.json` for `cli-routing`, the recipe tested for release and the matching platform
asset. Verify that asset’s size, SHA-256 and `--version`, then run the
[installed-worker test in a disposable profile](development.md)
with the same plugin source and binary. Keep delivery paused in the live profile until
someone has approved resuming it, since a matching pending reply may go through at once.

1. Record the active plugin key and its retained source, the stock executable, and the
   configured Inbox data folder. Keep the Inbox store and all of that key’s Orca plugin
   storage together across the update. The plugin storage holds the delivery ledger,
   envelopes and activation boundary. Preserve the shared launcher and registration folder.
2. In the active plugin’s Settings, turn off **Deliver replies to Orca chats** and
   **Use the Orca build of Plannotator**. Wait for in-flight deliveries to settle or retain
   their recorded state for reconciliation. Update the existing plugin key in place. For a
   folder install, use `orca plugin install /absolute/path/to/approved-plugin`. For a
   Git install, select the approved version with
   `orca plugin install bakescakes/orca-plannotator-inbox@<tag>`. If Orca requires approval,
   use the exact command it returns once the displayed source and access are approved.
   Verify the same key and both switches before continuing.
3. Turn on **Use the Orca build of Plannotator**, then use **Check for a New Orca Build** in
   the panel. The worker can switch a running Inbox to the matched build. Check the
   panel’s version and build against the verified manifest. Shell posts need the
   absolute path of that verified Orca build, since the worker keeps stock Plannotator on
   PATH. Leave delivery paused until the pending-reply reconciliation is approved.

### Pending replies and rollback

For a hostless post, retain the original reply and inspect its exact parent, its session
spelling, the same Inbox’s registration and the unique live local Orca destination.
Use the existing receipt and mailbox readback before resuming delivery. Leave ambiguous,
unregistered, moved or already delivered items where they are. The worker sends only
the still-owed eligible reply, records acceptance and waits for delivery before
acknowledging the Inbox. Repeated polls reconcile that same request. Avoid reposting a
reply, clearing the ledger, or using **Send again** while an older attempt is unresolved.

To roll back, pause delivery and turn off **Use the Orca build of Plannotator**. If the
new worker is unhealthy, use `orca plugin disable <active-plugin-key>` to stop it while
preserving its storage. Reinstall the retained plugin source under the same key if the
launcher or worker needs reverting. If reverting a running Orca build is necessary,
restart on the known stock executable with the same data folder, after the Orca build
switch is off and a restart is authorized.

```sh
env -u PLANNOTATOR_ORCA_MODE -u PLANNOTATOR_ORCA_CONFIG \
  PLANNOTATOR_DATA_DIR=/absolute/path/to/existing/inbox-data \
  /absolute/path/to/stock/plannotator inbox restart
```

Keep the current Inbox and ledger when rolling back code or settings. Restoring older
copies can discard receipts and offer a reply again. Orca’s uninstall command deletes
the plugin’s saved storage.

## Starting agents in Orca

Plannotator starts new agents as Orca chats itself from 0.29.9: choose Orca under **Start new
agents in** in the Inbox's Settings → Agents, or under **Starts in** on New message. It uses
Orca's public CLI, and the Orca build leaves it as Plannotator has it.

Orca builds published before that started, stopped, resumed and opened Orca chats through a
listener the worker runs on `127.0.0.1`, with a key kept in `~/.orca-plannotator-inbox/bridge/`.
The worker still answers those builds: a launch is recorded before Orca is asked, so a retry never
starts a second chat, and a chat stopped there takes no reply until you write to it again or
resume it. Newer builds use the listener only for Orca's connection health and projects.

## License

The Orca build is a modified Plannotator. Plannotator is licensed MIT or Apache-2.0, and each
build's release carries both license texts (LICENSE-MIT and LICENSE-APACHE).
