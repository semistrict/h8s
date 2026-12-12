---
name: aws-ec2
scope: cloud
description: Conventions for calling raw AWS EC2 Query APIs via `aws_ec2_call` (tagging, cloud-init bootstrap for `h8s-node`, spot safety).
triggers:
  - provision_aws_node
  - terminate_aws_node
---

# AWS EC2 Conventions

You have direct access to the AWS EC2 Query API via `aws_ec2_call({ region, action, params })` (SigV4-signed by the DO; you already know EC2 Query API parameters).

## Required Conventions

1. **Ownership Tagging (Mandatory)**: Every instance launched via `RunInstances` MUST include `TagSpecification.1.ResourceType=instance`, `TagSpecification.1.Tag.1.Key=h8s-cluster`, `TagSpecification.1.Tag.1.Value=default`, and `TagSpecification.1.Tag.2.Key=h8s-region`.
2. **Never Terminate Foreign Instances**: Before calling `TerminateInstances`, call `DescribeInstances` and verify the target carries `h8s-cluster=default`.
3. **Zero-SSH Bootstrap (`UserData`)**: Pass base64-encoded cloud-init `UserData` that downloads/starts `h8s-node` with `H8S_TRANSPORT=ws`, `H8S_REGION_ID=<region>`, and the Worker WebSocket URL so the VM tethers outbound to `RegionAgentDO`.
4. **Boot Debugging**: If a newly launched instance never appears in `list_nodes` after 90s, call `GetConsoleOutput` to inspect boot/cloud-init logs before replacing it.
