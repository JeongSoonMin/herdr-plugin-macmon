# herdr-plugin-macmon

Apple Silicon system monitor TUI plugin for [Herdr](https://herdr.dev), powered by [`macmon`](https://github.com/vladkens/macmon).

Displays live **CPU, GPU, RAM** (sparklines & bars), **SoC / System power (W)**, **CPU / GPU temperatures**, Disk/Net I/O, Fans, Battery, and a live **Top Processes** table (`CPU%`, `GPU%`, `PWR`, `MEM`) inside a Herdr popup or split pane.

![Macmon](preview.png)

*Sample-data mock of the TUI — the preview the Herdr gallery shows. The figures are sample data, not real system readings.*

> Looking for the Herdr Desktop (`herdr-app`) sidebar mod? See [`JeongSoonMin/herdr-macmon`](https://github.com/JeongSoonMin/herdr-macmon).

## Prerequisites

- Apple Silicon Mac (macOS)
- Node.js 20+
- [`macmon`](https://github.com/vladkens/macmon):
  ```sh
  brew install macmon
  ```

## Install

```sh
herdr plugin install JeongSoonMin/herdr-plugin-macmon
```

### Keybinding (`~/.config/herdr/config.toml`)

```toml
[[keys.command]]
key = "prefix+shift+m"
type = "plugin_action"
command = "jeongsoonmin.macmon.open"
description = "Macmon split pane"
```

> Note: `jeongsoonmin.macmon.open` opens Macmon in a bottom split pane by default (use `jeongsoonmin.macmon.open-popup` for a modal popup). `herdr plugin install` does not automatically register keybindings, so after adding the block above to `~/.config/herdr/config.toml`, run `herdr server reload-config` (or press `prefix+shift+r`), or invoke directly without a keybinding via `herdr plugin action invoke jeongsoonmin.macmon.open`.

## Keybindings (Inside TUI)

| Key | Action |
| --- | --- |
| `1` / `c` | Sort processes by CPU% |
| `2` / `g` | Sort processes by GPU% |
| `3` / `p` | Sort processes by estimated Power (W) |
| `4` / `m` | Sort processes by Memory (`phys_footprint`) |
| `i` | Toggle polling interval (`2s` / `5s`) |
| `Space` | Pause / resume polling |
| `r` | Refresh immediately |
| `q` / `Esc` | Close popup/pane |

## Standalone Usage

```sh
node bin/macmon.mjs          # interactive TUI
node bin/macmon.mjs --once   # single snapshot
node bin/macmon.mjs --once --json
```

## Development

```sh
npm test   # node --test tests/ (offline parser/collector tests)
```

## License

Licensed under the [MIT License](LICENSE).
