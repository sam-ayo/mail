# Deploy on the Oracle Cloud VM

The app runs on one Oracle Cloud "Always Free" VM. Caddy gives HTTPS, and Docker Compose runs the app and Caddy. The app runs the scheduled jobs itself (`RUN_JOBS=1`).

- `compose.yaml`: two app containers (`app-a` and `app-b`) and Caddy. The deploy replaces one app container at a time, so the site does not stop.
- `Caddyfile`: HTTPS for `mail.samayo.me` and `mail.demo.samayo.me`, and the security headers.
- `cloud-init.yaml`: the first boot of the VM. It installs Docker, security updates, and fail2ban, and opens ports 80 and 443.
- `deploy.sh`: the only command that the deploy key can run on the VM. It pulls the image of a commit and replaces the app containers one at a time.
- `.github/workflows/deploy.yml`: builds the ARM image, pushes it to GHCR, and deploys it on each push to `main`, after a reviewer approves the `Production` environment.

## Create the VM

The account must be on Pay As You Go. Otherwise Oracle can reclaim an idle Always Free VM, and Oracle gives a trial account ARM capacity last. The Always Free resources stay free.

Always Free resources work only in the home region of the account. The home region of this account is Canada Southeast (Montreal), `ca-montreal-1`.

1. Create a VM in the home region:
   - Shape: `VM.Standard.A1.Flex`, 2 OCPUs, 12 GB memory. This is the full Always Free amount. Select the shape before the image. If you select the image first, the form shows "No shapes are available" until you reload the page.
   - Image: Canonical Ubuntu 24.04. The row has an x86 build and an ARM build with the same date. With the A1 shape selected, the form gives the ARM build.
   - A public subnet with a public IPv4 address. With "Create new virtual cloud network", the form cannot assign the public address. Create the network first, or assign the address after the VM exists.
   - Your SSH public key.
   - Advanced options › Initialization script: the content of `cloud-init.yaml`.
2. In the security list of the subnet, add ingress rules from `0.0.0.0/0` for TCP 80, TCP 443, and UDP 443.
3. Wait about 5 minutes for the first boot. Then make sure that `ssh ubuntu@<IP> docker compose version` works.

If Oracle answers "Out of host capacity", send the request again later. With the `oci` command line tool, a script can send `oci compute instance launch` each few minutes until Oracle accepts it.

## Put the app secrets on the VM

The secrets are in `/opt/mail/app.env`. Only the `ubuntu` user can read the file. `APP_URL`, `PORT`, and `RUN_JOBS` are in `compose.yaml`, so leave them out.

```sh
ssh ubuntu@<IP> 'umask 077 && cat > /opt/mail/app.env' < app.env
```

The names are in `.env.example`, plus `HOSTED_MAILBOXES`, `HOSTED_MAIL_PASSWORD`, `RESEND_API_KEY`, and `RESEND_WEBHOOK_SECRET`.

## Connect GitHub Actions

The `ubuntu` user is in the `docker` group, which is equal to root, and `/opt/mail/app.env` has all the secrets. Thus the deploy key can run only `deploy.sh`, and a reviewer must approve each deploy.

1. Copy the files to the VM. Root owns `deploy.sh`, so the deploy key cannot change it:

   ```sh
   scp deploy/compose.yaml deploy/Caddyfile deploy/deploy.sh ubuntu@<IP>:/tmp/
   ssh ubuntu@<IP> 'mv /tmp/compose.yaml /tmp/Caddyfile /opt/mail/ &&
     sudo install -o root -g root -m 755 /tmp/deploy.sh /opt/mail/deploy.sh && rm /tmp/deploy.sh'
   ```

2. Make an SSH key only for deploys: `ssh-keygen -t ed25519 -N '' -f deploy_key`. Add this line to `/home/ubuntu/.ssh/authorized_keys` on the VM, with the content of `deploy_key.pub` at the end:

   ```
   command="/opt/mail/deploy.sh",restrict ssh-ed25519 AAAA... deploy
   ```

3. In the repository settings, under Environments, open (or add) `Production`:
   - Required reviewers: add yourself. Turn on "Prevent self-review" only if another person can approve.
   - Deployment branches and tags: `main` only.
   - Environment secret `DEPLOY_SSH_KEY`: the content of `deploy_key`.
   - Environment secret `DEPLOY_KNOWN_HOSTS`: the output of `ssh-keyscan <IP>`.
   - Delete the repository secrets with the same names, so that only the deploy job can read them.
   - Keep `DEPLOY_HOST` (the IP address of the VM) as a repository variable. The `if` of the deploy job reads it before the job enters the environment.
4. Delete `deploy_key` from your computer. Run the Deploy workflow (Actions › Deploy › Run workflow), and approve it.
4. After the first push, set the `mail` package in GHCR to public, or keep it private. The deploy logs in with the job token, so both work.

## Move the domain

Before the DNS change, Caddy cannot get certificates. After the change, it gets them in less than a minute.

1. In Netlify DNS, change the `mail` and `mail.demo` records from CNAME to an A record with the IP address of the VM.
2. Make sure that `https://mail.samayo.me` shows the app, and that `docker compose logs caddy` shows the certificates.

## Commands on the VM

```sh
cd /opt/mail
docker compose ps                 # state and health
docker compose logs -f app-a app-b   # app logs
docker compose restart app-a         # restart one app container, then the other
docker compose restart app-b
```

## Change compose.yaml or the Caddyfile

The deploy does not copy `compose.yaml` or the `Caddyfile`. A changed Compose file could mount the host into a container, so a push to `main` must not change it. After a change in the repository, copy the file by hand, and then load it:

```sh
scp deploy/Caddyfile deploy/compose.yaml ubuntu@<IP>:/opt/mail/
ssh ubuntu@<IP> 'cd /opt/mail && docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile && docker compose up -d'
```

After a change of `deploy.sh`, copy it as in step 1 of "Connect GitHub Actions".
