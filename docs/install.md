---
title: Install Freim Deploy
обновлено: 2026-12-27
связано:
  - docs/first-deploy.md
  - docs/servers.md
---
# Install Freim Deploy

## Server and domain

Use a Debian 12+ or Ubuntu 22.04+ x86_64 VPS with at least 1 GB of RAM and root
access. Point the domain and its wildcard DNS record to the panel server.
Read [Domains and HTTPS](domains.md) for examples.

## Run the installer

From the server, download and inspect the [installer](../install.sh), then run it
with root privileges.

```bash
curl -fLO https://raw.githubusercontent.com/ARTFROST1/FreimDeploy/main/install.sh
sudo bash install.sh
```

The installer verifies the release signature before unpacking it.

## Sign in and deploy

On your computer, open an SSH tunnel to reach the setup wizard.

```bash
ssh -L 9000:127.0.0.1:9000 root@YOUR_SERVER_IP
```

Open [http://127.0.0.1:9000](http://127.0.0.1:9000) and complete the wizard.
Set the administrator password, a GitHub token with read access to the repositories
you want to deploy, and the platform domain. Continue to [Your first site](first-deploy.md).
