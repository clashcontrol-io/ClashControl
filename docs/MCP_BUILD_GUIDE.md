# ClashControl as an MCP server

Everything ClashControl can do is a **command**. An AI gets two entries, because
MCP needs something to call:

| Entry | Does |
|---|---|
| `list_commands {query?}` | Finds commands; with a query also their arguments. |
| `run_command {command, args?, answer?, confirmed_by_user?}` | Runs one. |

There is one registry: `_COMMANDS` in `addons/smart-bridge.js` plus the command
palette of the app (`ClashControl.commands`). A new palette command is available
to every AI at once. To add a command with arguments: write `handlers.<name>`,
add it to `_COMMANDS`, classify it in `bridge-governance.js`
(`tests/ai-tools.test.js` checks all three).

Commands worth knowing: `get_status`, `open_model {path}`, `run_detection`,
`get_clashes`, `look` (a picture of the 3D view), `mouse_in_view` and
`press_key` (select, measure, orbit, walk), `list_controls` and `use_control`
(any button or field on screen), `get_app_state {path}`.

## Set up

Easiest: ClashControl, **Connect AI**. Or by hand (Node 18+):

```bash
node mcp-server.js --install     # writes the Claude Desktop config
```

```json
{ "mcpServers": { "clashcontrol": { "command": "node", "args": ["/path/to/ClashControl/mcp-server.js"] } } }
```

`mcp-server.js` passes calls on to the Smart Bridge (`127.0.0.1:19803`), which
passes them to the open ClashControl window.

## Without a window

```json
{ "mcpServers": { "clashcontrol": { "command": "node", "args": ["/path/to/ClashControl/mcp-server.js", "--mcp", "--headless"] } } }
```

With the downloaded Smart Bridge program: the program itself as `command`,
`["--mcp", "--headless"]` as `args`. If no bridge runs yet, this starts one and
the installed Edge or Chrome, invisible, with the app in it. Both stop with it.

| Variable | Meaning |
|---|---|
| `CLASHCONTROL_BROWSER` | Browser to use |
| `CLASHCONTROL_APP_URL` | The app (default `https://www.clashcontrol.io/`) |
| `CLASHCONTROL_EXPORT_DIR` | Where exports land (default: the working folder) |

## From a script or web page

```js
await ClashControl.tools.call('run_command', { command: 'get_clashes', args: { limit: 10 } })
```

```bash
curl -X POST http://127.0.0.1:19803/call/run_command -d '{"command":"get_status"}'
```

A command can also be called by its own name (`/call/get_status`), as before.

## Safety

Deleting or bulk changes need the user's yes (`confirmed_by_user`), see
[BRIDGE_GOVERNANCE.md](BRIDGE_GOVERNANCE.md). Questions the app would ask in a
dialog go back to the AI as `needsUser`. Password and key fields are never read
or filled. `open_model` only opens `.ifc`, `.ifczip` and `.bcf` files.

Test: `node tests/browser/ai-first.mjs`.
