# Bellhop on a Windows PC

Good for trying Bellhop, or while you wait for a free server. It runs in Ubuntu inside Windows, and works only while the PC is on,
awake and signed in. It costs nothing.

You need Windows 11 on an Intel or AMD processor, 16 GB of memory (8 GB works for small projects) and 30 GB of free disk. Run
the PowerShell commands below as administrator, from your own Windows account.

This way is new, and has not been tried on many PCs.

## 1. Install Ubuntu

```powershell
wsl --install --no-distribution
```

Restart the PC. Then make an Ubuntu that is only for Bellhop, even if you have another:

```powershell
wsl --update
wsl --install -d Ubuntu-24.04 --name Bellhop
```

It asks for a new user name and password, for Ubuntu only. Type `exit` when it is done.

## 2. Keep it running

Windows stops Ubuntu when no window is open. Run `notepad $env:USERPROFILE\.wslconfig`, choose **Yes** if it asks to make the file, and put this in:

```ini
[general]
instanceIdleTimeout=-1

[wsl2]
vmIdleTimeout=-1
```

Ubuntu gets half of the PC's memory. With 8 GB in the PC, add the line `memory=5GB` at the end.

Then have it start when you sign in to Windows:

```powershell
$run = New-ScheduledTaskAction -Execute "conhost.exe" -Argument "--headless wsl.exe -d Bellhop --exec sleep infinity"
$when = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$how = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName Bellhop -Action $run -Trigger $when -Settings $how
powercfg /change standby-timeout-ac 0
```

The last line stops the PC from sleeping while it is plugged in. On a laptop, also open **Control Panel**, **Power Options**,
**Choose what closing the lid does**, and pick **Do nothing** for when it is plugged in. Keep it somewhere with air around it.

## 3. Install Bellhop

First do steps 2 and 3 of the [install guide](install.md): Tailscale on your phone, and your two tokens. **Leave Tailscale off in Windows
itself.** It gets in the way of the one in Ubuntu.

Open Ubuntu with `wsl -d Bellhop --cd ~`, then:

```sh
curl -fsSLO https://raw.githubusercontent.com/apatel78/Bellhop/main/deploy/setup.sh
sudo bash setup.sh
```

The first time, it only closes Ubuntu off from your Windows files and programs, so Claude cannot reach them. It then asks you to run
`wsl --shutdown` in PowerShell. Do that, open Ubuntu again, and run `sudo bash setup.sh` once more. This time it installs Bellhop. The
install guide's steps 4 and 5 say what it asks, and how to put the app on your phone.

Restart the PC and sign in. If the app opens on your phone after a minute or two, with no window open on the PC, it is done. Skip step 6 of the
guide: your PC was never open to the internet.

Step 7 works here too, except on this PC itself: Orca needs Tailscale to reach the one in Ubuntu, and Tailscale has to stay off in Windows.
Use another computer, or your phone. Orca takes about 1 GB of memory. With 8 GB in the PC, turn it off if jobs run out of memory: the
guide's last table says how.

## Moving to a server later

1. In PowerShell, stop this one and save its questions, answers and history to a file. Two Bellhops on the same repos would get in each other's way.

   ```powershell
   wsl -d Bellhop -u root systemctl stop bellhop
   cmd /c "wsl -d Bellhop -u root cat /var/lib/bellhop/bellhop.db > bellhop-backup.db"
   Unregister-ScheduledTask -TaskName Bellhop
   wsl --terminate Bellhop
   ```

2. In the [Tailscale console](https://console.tailscale.com/admin/machines), remove the machine called `bellhop`, so the new server gets its name.
3. Follow the [install guide](install.md) on the server. Its part about backups says how to put the file there.

Tickets and pull requests come back from GitHub by themselves. When everything works on the server,
`wsl --unregister Bellhop` deletes that Ubuntu and everything in it.
