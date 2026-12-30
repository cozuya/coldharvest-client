# This machine's ColdHarvest records

ColdHarvest keeps a private journal of your runs on each machine, so that `ch resume` can finish work an interruption
left. It lives under `~/.local/state/coldharvest` (or `$XDG_STATE_HOME/coldharvest`), and a message about it names the
files. Most of these messages need no repair. Never post the files themselves: they hold your private inputs and
receipts.

## "written by a newer version"

A newer ColdHarvest saved these records, and the one you ran cannot read them. Nothing is lost. Update, then run the
command again. From version 0.1.34, `coldharvest update` does it for both kinds of install; by hand:

- npm: `npm i -g coldharvest@latest`. Right after a release npm can serve the previous version for a few minutes; if
  `coldharvest --version` still shows it, wait a little and install again.
- A standalone archive: install the latest one from
  [the releases page](https://github.com/cozuya/coldharvest-client/releases/latest).

## "interrupted while saving"

A command that was interrupted while saving left its save unfinished. The next command finishes it, or, when the save
was cut short, sets it aside and uses the last complete records. It says so in one line; there is nothing to do.

## "Another command is using this account's journal"

Usually another `ch` command is still running, on this machine or on another machine or container that shares this
home folder: let it finish. A command that stopped abruptly leaves its lock behind, and the next command clears it
whenever it can tell that command has stopped. When it cannot tell, it leaves the lock alone, and so should you:
removing the lock of a command that is still running can lose your records.

1. Make sure no ColdHarvest command is running anywhere that uses this home folder, then run `ch resume` (with the
   same `--slot` as the command that stopped, if it had one).
2. If the message still names the lock, don't remove it yourself: back up the folder and open an issue, as below.

## "getting full" and "archived records"

A busy account's records grow with every attempt. Once they pass 16 MB, ColdHarvest moves what finished attempts no
longer need day to day (their settled requests and finished uploads) into one private archive file per attempt, in
the `.archive` folder beside the records, and keeps a short record of each attempt in place. A command opens an
archive only when it needs that attempt's details: `ch sync` of that attempt, `ch publish` of it (for its privacy
check), and the refresh of its results folder after a check. Listing your runs, choosing an attempt and starting new
work don't.

- Let running ColdHarvest commands finish before you update. Once a newer version archives these records, a command
  still running the older version can no longer save to them.
- "getting full": a save that leaves the records past 48 MB says so once. What stays whole is each slot's newest
  attempt and any attempt with work not yet delivered or uploads not finished, including a closed attempt whose last
  uploads never finished. Finish what you can with `ch resume`; the next save archives what is settled. At 64 MB
  nothing more is saved ("are full"), and your existing records are kept. If the records stay near the limit, open an
  issue as below.
- "The archived records of one attempt … are missing or damaged": one archive file is gone or no longer matches what
  the records say it holds. Only what needs that attempt stops; other attempts, new runs and `ch resume` go on. A
  check that needed it still finishes, and its results folder is brought up to date by `ch sync` once the file is
  back. Don't delete or edit the file. Put it back from a backup if you have one (the folder `chmod 700`, its files
  `chmod 600`); otherwise back up the folder and open an issue as below.
- An older ColdHarvest can't read archived records. It says they were written by a newer version and changes
  nothing: update, as above.

## Records that can't be used

These messages say the records could not be read or saved: "can't be read: the file is damaged", "aren't a private
file of yours", "could not be read or saved" or "don't match what this command expected". Your existing records were
kept.

1. Update to the latest ColdHarvest and try again: an older version cannot always tell newer records from damaged
   ones.
2. For a storage error, free some disk space and check that the folder is yours and writable.
3. For records that aren't private, make the folder and its files yours and readable only by you
   (`chmod 700` on the folder, `chmod 600` on the files), then try again.
4. Otherwise leave the files as they are: don't delete or edit them, and don't start the same work again. Back up the
   folder the message names to a private place, and open an issue at
   [github.com/cozuya/coldharvest-client/issues](https://github.com/cozuya/coldharvest-client/issues) with the message
   and `coldharvest --version`. Research already delivered to coldharvest.io is safe there.

## The run index

The run index lists your runs on this machine. If its files or their lock folder aren't yours and private
to you, fix their owner and permissions as above. If it cannot be read, `ch sync` rebuilds it from the service.
