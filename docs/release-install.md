## Install

You need Codex or Claude Code on your computer, signed in.

**If you have npm**, paste this into a terminal, then run `coldharvest go`:

```sh
npm install -g {package}
```

**No npm?** Find your computer below and paste its lines into a terminal. They download ColdHarvest and start it.

### Mac (Apple silicon: M1 or newer)

Open Terminal: press ⌘ and Space, type `Terminal`, press Enter. If you've never used Apple's developer tools, run `xcode-select --install` once. Then paste:

```sh
mkdir -p ~/.local/share ~/.local/bin &&
  curl -fL https://github.com/cozuya/coldharvest-client/releases/download/v{version}/coldharvest-{version}-darwin-arm64.tar.gz | tar -xz -C ~/.local/share &&
  ~/.local/share/coldharvest-{version}-darwin-arm64/bin/coldharvest --version &&
  ln -sf ~/.local/share/coldharvest-{version}-darwin-arm64/bin/coldharvest ~/.local/bin/coldharvest &&
  ~/.local/bin/coldharvest go
```

### Linux, or Windows with WSL

On Ubuntu or Debian, run `sudo apt install bubblewrap util-linux curl` once. Then paste:

```sh
mkdir -p ~/.local/share ~/.local/bin &&
  curl -fL https://github.com/cozuya/coldharvest-client/releases/download/v{version}/coldharvest-{version}-linux-x64.tar.gz | tar -xz -C ~/.local/share &&
  ~/.local/share/coldharvest-{version}-linux-x64/bin/coldharvest --version &&
  ln -sf ~/.local/share/coldharvest-{version}-linux-x64/bin/coldharvest ~/.local/bin/coldharvest &&
  ~/.local/bin/coldharvest go
```

On an ARM computer, write `linux-arm64` in place of `linux-x64` (three times).

Next time, start it with `~/.local/bin/coldharvest go`.

### Rather click a download?

| Your computer | Click this |
| --- | --- |
| Mac, M1 or newer | [coldharvest-{version}-darwin-arm64.tar.gz](https://github.com/cozuya/coldharvest-client/releases/download/v{version}/coldharvest-{version}-darwin-arm64.tar.gz) |
| Linux or WSL, Intel or AMD | [coldharvest-{version}-linux-x64.tar.gz](https://github.com/cozuya/coldharvest-client/releases/download/v{version}/coldharvest-{version}-linux-x64.tar.gz) |
| Linux or WSL, ARM | [coldharvest-{version}-linux-arm64.tar.gz](https://github.com/cozuya/coldharvest-client/releases/download/v{version}/coldharvest-{version}-linux-arm64.tar.gz) |

Ignore the other files under Assets. Intel Macs aren't supported.

Then, on a Mac, double-click the file in Downloads to unpack it and paste this into Terminal (the first line stops macOS from blocking it):

```sh
xattr -dr com.apple.quarantine ~/Downloads/coldharvest-{version}-darwin-arm64
~/Downloads/coldharvest-{version}-darwin-arm64/bin/coldharvest go
```

On Linux:

```sh
tar -xzf ~/Downloads/coldharvest-{version}-linux-x64.tar.gz -C ~
~/coldharvest-{version}-linux-x64/bin/coldharvest go
```
