# Install Bellhop

This puts Bellhop on a free Oracle Cloud server and its app on your phone. Everything here costs $0 on top of your Claude
subscription.

You need a computer with a terminal for the first setup, and a credit or debit card that Oracle uses to check who you are.

Already have a Linux machine that stays on? With Ubuntu 24.04, 4 GB of memory and 12 GB of free disk, skip step 1.

Have only a Windows PC for now? Start with [Bellhop on a Windows PC](windows.md) instead.

## 1. Make the server

1. Sign up at [oracle.com/cloud/free](https://www.oracle.com/cloud/free/). Your home region can't be changed later, and free
   servers only work there. Oracle refuses prepaid and virtual cards. **Don't upgrade to Pay As You Go**: that account can be charged.

### Make the network first

The server needs a **public subnet**. Without one, Oracle greys out the public IPv4 address when you create the server.

1. In the Oracle console, open the menu, then **Networking**, **Virtual cloud networks**.
2. Choose **Start VCN Wizard** (it may be under **Actions**), then **Create VCN with Internet Connectivity**.
3. Name it `bellhop`, leave everything else as it is, and go through to **Create**.
4. Open the new network and look at its **Subnets**. There are two, and you want the one with **public** in its name.

### Then the server

1. Open the menu, then **Compute**, **Instances**, **Create instance**.
2. **Change image**: Ubuntu, **Canonical Ubuntu 24.04** (not Minimal).
3. **Change shape**: **Ampere**, **VM.Standard.A1.Flex**, with **2 OCPUs** and **12 GB** of memory. That is all of the free allowance.
4. Networking: **Select existing virtual cloud network** and pick `bellhop`. Then **Select existing subnet** and pick the **public** one.
5. Turn on **Automatically assign public IPv4 address**.
6. SSH keys: **Generate a key pair for me**, then **Save private key**.
7. Leave the boot volume at its default of 50 GB, and select **Create**.

**Public IPv4 address greyed out?** The private subnet is selected. Go back to 4 and pick the public one.

**An estimated cost of about $2?** That is the disk. The estimate doesn't seem to take off the free allowance, which covers 50 GB. It is not
a bill, but look at **Billing** after a day or two to be sure it says $0.

**Out of capacity?** Oracle has no free servers left there right now. Under **Placement**, try another availability domain if there is one,
and don't pick a fault domain. Asking for 6 GB of memory can help too, and you can raise it later. Keep 2 OCPUs. Otherwise try again later:
it can take days. The network stays, so only this second part needs repeating. Each try makes a new SSH key, so keep the one from the try that works.

## 2. Get Tailscale

Tailscale is the private network between your phone and the server.

1. Sign up at [tailscale.com](https://tailscale.com) and choose the **Personal** plan. Don't add a card.
2. Install the Tailscale app on your phone, sign in and turn it on.

## 3. Make two tokens

Keep both somewhere safe until step 4, then delete that copy.

**GitHub**: on GitHub, open **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**,
**Generate new token**.

- Expiration: up to 366 days
- Repository access: **Only select repositories**, then the repos Bellhop may work on
- Repository permissions: **Contents**, **Issues** and **Pull requests**, each **Read and write**. Nothing else.

**Claude**: on a computer with [Claude Code](https://code.claude.com/docs), run `claude setup-token`, approve it in the browser,
and copy the token. It starts with `sk-ant-oat` and lasts a year.

Planning chats can use the same Claude token. If you would rather be able to cancel one without the other, run `claude setup-token` a second time.

Also check that paid extra usage is off in your Claude account. Then jobs wait when you reach a plan limit, and nothing is billed.

## 4. Install

The server's public IP address is on its page in the Oracle console. On your computer, with your own file name and address:

```sh
chmod 400 ~/Downloads/ssh-key.key
ssh -i ~/Downloads/ssh-key.key ubuntu@203.0.113.10
```

Then, on the server:

```sh
curl -fsSLO https://raw.githubusercontent.com/apatel78/Bellhop/main/deploy/setup.sh
sudo bash setup.sh
```

It shows a link for joining Tailscale, then asks for your tokens, your repos, and the commands that install and test each one.
It also asks for the Claude token for planning: paste a second one, or press Enter to use the first again. Near the end it may show a second link, for turning on HTTPS. Leave Funnel off there, because Funnel makes the app public.

If your connection drops, connect again and run the last command again. It carries on.

## 5. Put it on your phone

1. With Tailscale on, open the address the script printed, such as `https://bellhop.tail1234.ts.net`. The first visit can take a minute.
2. Add it to your home screen: **Share**, **Add to Home Screen** on an iPhone, or the browser menu on Android.
3. Open it from the home screen, tap the bell and choose **Turn on**, then **Send a test**. An iPhone allows notifications only for an app opened
   from the home screen.
4. Ask it something about one of your repos.

## 6. Close the front door

The server no longer needs to be reachable from the internet.

1. In the [Tailscale console](https://console.tailscale.com/admin/machines), open the menu at the end of the server's row and
   choose **Disable key expiry**. Otherwise the server drops off your network after 180 days.
2. **Check the new way in first.** On a computer with Tailscale on, run `ssh ubuntu@bellhop`. It may ask you to sign in.
3. In the Oracle console, open **Networking**, **Virtual cloud networks**, your network, **Security**, and the default security list.
   Under **Security rules**, remove the ingress rule for TCP port 22.

If you ever lock yourself out, the server's page in the Oracle console has **Console connection**, which works without a network.

## 7. Connect Orca on your computer or phone, if you like

Planning works in the Bellhop app without this. Connecting [Orca](https://github.com/stablyai/orca) also lets you watch jobs as they run, join the same
planning chats, and work on a branch you have taken over.

**Computer**

1. With Tailscale on, run `sudo bash /opt/bellhop/deploy/setup.sh pair` on the server. It prints a link.
2. In Orca, open **Settings**, **Remote hosts**, **Add server**. Paste the link as the **Access link**, and choose **Add server**.

**Phone**: run the same command with `pair phone`, then open the Orca app, choose **Pair** and scan the code. This has not been tried
over Tailscale yet.

Treat the link like a password: anyone on your Tailscale network who has it can open a terminal on the server.

**Pushing from Orca.** When you press **Take over** on a pull request, its branch opens in Orca and Bellhop leaves it alone until you press **Hand back**.
What you commit there stays on the server until you push it, and pushing needs a GitHub token of its own. Make one as in step 3, but with only
**Contents: Read and write**, then run `sudo bash /opt/bellhop/deploy/setup.sh push`. Every Claude chat in Orca can use this token,
so skip it if you don't need it.

## Looking after it

| To | Run on the server |
| --- | --- |
| Update Bellhop | `sudo bash /opt/bellhop/deploy/setup.sh` |
| Type in new tokens, once a year | `sudo bash /opt/bellhop/deploy/setup.sh tokens` |
| Turn off reviews, which use some of your Claude limit | Add the line `auto_review: false` to `/etc/bellhop/config.yaml`, then `sudo systemctl restart bellhop` |
| See what is connected to Orca | `sudo bash /opt/bellhop/deploy/setup.sh pair list` |
| Cut off a lost phone or computer | The same with `pair remove` and its ID from that list. Remove it in the Tailscale console too |
| Turn off Orca and planning | Set `enabled: false` under `orca:` in `/etc/bellhop/config.yaml`, then `sudo systemctl restart bellhop` |
| Add a repo or change a setting | `sudo nano /etc/bellhop/config.yaml`, then `sudo systemctl restart bellhop` |
| Go back to a nightly backup | `sudo bash /opt/bellhop/deploy/setup.sh restore` |
| See what it is doing | `sudo journalctl -u bellhop -f` |

A new repo also has to be added to the GitHub token, on GitHub.

### Backups

Bellhop copies its database every night and keeps the newest seven, on the same server. They hold what is not on GitHub: questions, answers,
planning chats and history. Your tickets, code and pull requests are on GitHub, and your settings and tokens are not in the backups.

**To go back to one**, run `sudo bash /opt/bellhop/deploy/setup.sh restore`. It lists the backups, asks which one, and starts Bellhop again.

- Nothing runs or is filed by itself afterwards. A job that was not finished when the backup was made shows as stopped, with **Try again**.
  A ticket that was on its way to GitHub is on the board, marked **Not filed**. Look on GitHub first, as it may have been done since.
- What you had before the restore is kept as a backup too, called `before-restore-` and the time. To undo a restore, run it again and pick that one.
- If the backup is damaged, nothing changes.

**To keep a copy somewhere else**, run this on your computer. Change `ubuntu` if you log in with another name:

```sh
ssh ubuntu@bellhop 'sudo sh -c "cat \$(ls -t /var/lib/bellhop/backups/bellhop-*.db | head -1)"' > bellhop-backup.db
```

It holds your conversations, so keep it private. On Oracle you can also open your server's boot volume in the console, then **Backups**,
**Create boot volume backup**. Five are free.

**To use that copy on a new server**, install Bellhop there first (steps 1 to 5). Then, on your computer:

```sh
scp bellhop-backup.db ubuntu@bellhop:
```

And on the server:

```sh
sudo bash /opt/bellhop/deploy/setup.sh restore ~/bellhop-backup.db
rm ~/bellhop-backup.db
```

Then turn notifications on again on your phone.

**If the app stops answering**, check that Tailscale is on, then look at the server in the Oracle console. Oracle may take back a free
server that has been nearly idle for 7 days. If it does, start again from step 1, then put back your copy if you kept one.
