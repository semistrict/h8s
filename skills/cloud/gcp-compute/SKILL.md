---
name: gcp-compute
scope: cloud
description: Conventions for calling raw GCP Compute Engine v1 REST APIs via `gcp_compute_call` (labels, startup-script bootstrap for `h8s-node`, Spot VMs).
triggers:
  - provision_gcp_node
  - terminate_gcp_node
---

# GCP Compute Engine Conventions

You have direct access to GCP Compute Engine v1 REST via `gcp_compute_call({ method, path, body })` (authenticated by the DO with a short-lived Service Account OAuth2 token; you already know GCE v1 REST paths and payloads).

## Required Conventions

1. **Ownership Labels (Mandatory)**: Every instance inserted at `projects/{project}/zones/{zone}/instances` MUST include `labels: { "h8s-cluster": "default", "h8s-region": "<region>" }`.
2. **Never Delete Foreign Instances**: Verify the instance has label `h8s-cluster=default` before issuing `DELETE`.
3. **Zero-SSH Bootstrap (`metadata.items`)**: Include `key: "startup-script"` starting `h8s-node` with `H8S_TRANSPORT=ws` pointing at `RegionAgentDO` so the VM tethers outbound without opening firewall ports.
4. **Boot Debugging**: If an instance fails to join `list_nodes`, read `GET projects/{project}/zones/{zone}/instances/{name}/serialPort` before recreating it.
