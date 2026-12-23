# Cortex Code

Run Snowflake's [Cortex Code CLI](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli) (also called CoCo) in T3 Code with your Snowflake connection, skills, and MCP config.

## Set up Cortex Code

1. Install the CLI on the server machine. On macOS, Linux, or WSL:
   ```bash
   curl -LsS https://ai.snowflake.com/static/cc-scripts/install.sh | sh
   ```
2. Run `cortex` in a terminal there and follow the prompts to add a Snowflake connection.
3. Open **Settings → Providers**, enable **Cortex Code**, and refresh. Set **Binary path** if `cortex` isn't on `PATH`.

T3 Code uses Cortex's active connection. To use another one, enter its name under **Snowflake connection**; `cortex connections list` shows the names. Add a second Cortex Code instance to switch between accounts or roles per thread.

T3 Code checks that a connection exists, not that you are signed in to it. A connection that signs in through the browser opens it on the server machine when a thread starts, so use a token or key pair on a remote host.

## Models and effort

- **Models**: **Auto** lets Cortex choose. Your account's other models appear in the picker after your first Cortex Code thread starts.
- **Reasoning**: Sets how much the model thinks, from Minimal to Max.

## Permission modes

| Mode            | Behavior                                                                             |
| --------------- | ------------------------------------------------------------------------------------ |
| **Supervised**  | Cortex asks before edits, commands, and SQL that changes data.                       |
| **Auto**        | Cortex reviews actions itself and asks about risky ones. Your account must offer it. |
| **Full access** | Runs without asking, unless your Snowflake admin turned that off.                    |

- **Auto-accept edits** is not supported (falls back to Supervised). A mode your account doesn't offer also runs Supervised.
- Approvals last for one action or for the session. Permanent rules are left out; add those from `cortex` itself.
- Cortex still asks its own questions, and asks before it carries out a plan, in every mode.

## MCP servers

Cortex Code loads MCP servers only from its own config (`~/.snowflake/cortex/mcp.json`, or `cortex mcp add`). Servers added in **Settings → Tools** don't reach it.

## Token usage and cost

Allow [usage access](./usage.md) for Cortex Code to see its tokens and estimated cost under **Usage**, including sessions you ran in a terminal. Cortex keeps 90 days of history. Costs use the model maker's API prices, so Snowflake's bill can differ; use **Set price** to enter your own rate. When Cortex reports a model only as `auto`, its tokens show as **Unpriced**.

## Not supported

- **Steering**: A message sent during a turn stops that turn and starts the next one.
- **Text generation**: Titles, commit messages, and PR descriptions need another provider.
- **Updates**: Run `cortex update` in a terminal.
