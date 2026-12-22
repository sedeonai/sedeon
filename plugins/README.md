# Extension packages

Put each extension package in its own directory, under the folder for its kind:

| Folder | Kind |
|---|---|
| `packs/` | Domain packs: starting material an organization decides item by item ([pack authoring](../doc/pack-authoring.md)). |
| `adapters/` | Adapters: code that connects residents to an external system ([adapter authoring](../doc/adapter-authoring.md)). |
| `connectors/` | Metric connectors: code that turns a signal into a metric value. |

The server reads a package only when you preview, install or load it. Nothing here runs until it is installed.

With docker compose, `compose.yaml` mounts this directory read-only into the server container at
`/app/plugins`, and one-off `docker compose run --rm server …` commands see it too. Outside docker, the
server reads `./plugins/<kind>/` from its working directory, unless `SEDEON_PACK_PLUGINS_DIR`,
`SEDEON_ADAPTER_PLUGINS_DIR` or `SEDEON_CONNECTOR_PLUGINS_DIR` points elsewhere.

`sedeon-memory/` is not an extension package: it is a Claude Code plugin for sedeon's memory.
