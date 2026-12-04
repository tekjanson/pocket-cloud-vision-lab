# Vision Lab

On-device Android local AI vision (YOLO11, MobileSAM, Depth Anything V2, SmolVLM) & Vulkan SD-Turbo photo generator

Part of the [Pocket Cloud](https://github.com/tekjanson/pocket-cloud-public) heterogeneous cluster ecosystem. Runs both **standalone** (via vendored `vendor/pocket-cloud-sdk` or `@pocket-cloud/sdk`) and **cluster-hosted** via Pocket Cloud (`./scripts/clusterctl apps deploy vision-lab`).

## Quick Start (Standalone)

```bash
# Optional runtime overrides:
# export POCKET_CLOUD_SDK_DIR=/path/to/pocket-cloud-public/shared
# export POCKET_CLOUD_DATA_DIR=~/.cluster/data
# export POCKET_CLOUD_SITE_CONFIG=none
# export CLUSTER_AGENT_URL=http://127.0.0.1:8080

npm start
```

- Default port: `3700` (base path `/vision-lab`)
- Health endpoint: `GET /vision-lab/api/health`

## Verification

```bash
npm test
```
