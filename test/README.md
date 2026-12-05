# Main Docker delivery

The root `Dockerfile` builds and runs native Main from source by default. Its
`release` target uses the same runtime base with a prebuilt native release;
root Compose runs that published image. See the [Docker installation guide](../website/src/content/docs/docs/installing.md#docker-compose)
for new installations and [the delivery contract](../docs/code-index/units/public-main-docker.md)
for image contents, packaging and qualification.

## Local test instance

From the repository root:

```sh
docker compose -f test/docker-compose.yml build foxwarm-test
docker compose -f test/docker-compose.yml up -d foxwarm-test
```

This instance uses host port 3002, `test/state` at `/data/state` and
`test/agents` at `/data/agents`. Sign in with `test/state/token`. Main reads its
public URL and listener from `test/state/config.yaml`, for example:

```yaml
url: http://127.0.0.1:3002
bot:
  httpPort: 3001
```

Keep the container listener port aligned with the Compose mapping, and set
`url` to the address clients can reach. When stopping the instance, leave the
configured 30 seconds for Main's Session drain. The [test runner](../docs/testing.md)
uses disposable fixtures rather than this instance's state or port.

## Optional browser features

The image includes Chromium. Optional HEIC/HEIF decoding requires the separate
[native prerequisites](../docs/native-image-prerequisites.md).

To add the optional Code workbench, prepare the assets (including vendor
notices) with the [workbench package](../packages/vscode-web/README.md) under
`test/.temp/code-assets`. Its root must contain `out/`, `extensions/` and the
rest of the workbench payload. Optional Red Hat YAML assets belong at
`/app/packages/vscode-web/assets/extensions/redhat.vscode-yaml`.

```sh
docker compose -f test/docker-compose.yml -f test/docker-compose.code.yml up -d --no-build foxwarm-test
```

The overlay mounts the workbench read-only. Without it, Main runs and Code
reports the missing optional assets.
